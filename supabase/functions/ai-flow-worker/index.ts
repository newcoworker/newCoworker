/**
 * ai-flow-worker, async executor for AiFlow runs (Phase 5).
 *
 * Scheduled by pg_cron (see 20260608010000_schedule_ai_flow_worker.sql), auth'd
 * with INTERNAL_CRON_SECRET via _shared/cron_auth.ts. Each invocation:
 *
 *   1. reclaim_stale_ai_flow_runs, recover runs whose worker died mid-flight.
 *   2. claim_ai_flow_runs, lease queued runs (FOR UPDATE SKIP LOCKED).
 *   3. for each run: load the flow definition and execute steps sequentially
 *      from `current_step`, driving the run state machine:
 *        queued -> running -> (awaiting_approval ->) done | failed.
 *
 * All PURE decisions (templating, trigger/step planning, SSRF host checks, page
 * extraction parsing, compliance copy) come from the unit-tested
 * supabase/functions/_shared/ai_flows/* modules; this file is the thin IO half:
 * fetch, Telnyx send, Gemini extract, DB writes.
 *
 * Failure model:
 *   - planStep "missing input" / unsafe URL / disabled flow → FAIL (no retry).
 *   - transient IO errors (fetch/Telnyx/RPC throw) → re-queue until MAX_ATTEMPTS,
 *     then dead-letter as failed.
 *   - approval_gate (not yet approved) → awaiting_approval, run paused.
 */
import {
  applyCalendarCheckResult,
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR
} from "../_shared/ai_flows/calendar_check.ts";
import {
  ALREADY_BOOKED_SKIP,
  bookingPrecheckAppliesForRun,
  isPreSendDeferReason,
  parseRecoveryStepIds,
  parseRecoveryStepIndexes,
  RECOVERY_NOT_INCLUDED_SKIP,
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../_shared/ai_flows/skip_if_booked.ts";
import {
  bookingRowMatchesRecipient,
  evaluateReminderRescheduleGuard,
  inviteeIdentityFromWindowText,
  isEventStartDedupeKey,
  reminderGuardMarkerVar,
  reminderHeldOwnerMessage,
  resolveInviteeContact,
  smsShortLinkCodes,
  REMINDER_HELD_LOG_EVENT,
  type InviteeContactPair,
  type ReminderGuardLookups,
  type ReminderGuardMessage
} from "../_shared/ai_flows/reminder_reschedule_guard.ts";
import {
  eventTitleFromWindowText,
  formatReminderEventTime,
  inviteeNameFromWindowText,
  reminderNoPhoneOwnerMessage,
  resolveReminderPhoneFallback,
  websiteHostsFromWindowText,
  type ReminderFallbackContactRow,
  type ReminderFallbackLeadRow,
  type ReminderPhoneResolution,
  type ReminderPhoneSource
} from "../_shared/ai_flows/reminder_phone_fallback.ts";
import { edgeIsVpsReadMode, edgeReadMovedRowsOrNull } from "../_shared/residency.ts";
import {
  BOOKING_LINK_CLICK_LOOKBACK_DAYS,
  BOOKING_LINK_NUDGE_SENT_VAR,
  BOOKING_LINK_REROUTED_VAR,
  bookingLinkCheckAppliesForRun,
  bookingClickNudgeText,
  bookingClickRerouteAlert,
  formatClickTime,
  formatLinkClickSummary,
  isColdLeadOwnerAlert,
  listRecentLinkClicks,
  recentBookingClick
} from "../_shared/ai_flows/booking_link_click.ts";
import { resolveSmsSender } from "../_shared/ai_flows/sender_identity.ts";
import {
  applyBookingPrecheckHoldVars,
  bookingPrecheckHoldState,
  bookingPrecheckReadFromFetch,
  decideBookingPrecheckHold
} from "../_shared/ai_flows/booking_precheck_hold.ts";
import {
  afterBookingPrecheckFetch,
  bulkCircuitDecision,
  calendarRunClass,
  circuitViewFromRow,
  recordWorkerPrecheckTimeout
} from "../_shared/ai_flows/calendar_circuit.ts";
import { geminiTextGenerationConfig } from "../_shared/gemini_thinking.ts";
import {
  deliverDebugMaxUploads,
  nextDebugAttemptSeq,
  planDebugMaxUploads,
  readDebugActionCaptures,
  resolveDebugLevel,
  DEBUG_MAX_RUN_BYTE_CAP,
  type DebugActionCapture,
  type DebugLevel
} from "../_shared/ai_flows/debug_capture.ts";
import { rowboatProjectLabel, tenantHostLabel } from "../_shared/tenant_host.ts";
import {
  resolveFlowEmailScreenshot,
  sendFlowEmailAfterScreenshot,
  type FlowEmailScreenshot
} from "../_shared/email_screenshot_copy.ts";
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.0";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import {
  clinicSheetMarkTarget,
  postClinicSheetMark
} from "../_shared/ai_flows/clinic_sheet_mark.ts";
import {
  clinicNameUnresolved,
  clinicWelcomeEmailAlreadySent,
  isClinicSheetRun
} from "../_shared/ai_flows/clinic_welcome_email.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import {
  enqueuePortalUpdateForTransition,
  partnerFromIntegrationLabel,
  portalReachedEvidence,
  portalReplyVarNames,
  readPortalReachedFlag,
  recordPartnerLink,
  stampPortalReachedFlag,
  type PortalConversionKind
} from "../_shared/portal_updates.ts";
import {
  contactAliasOrFilter,
  contactKeyEmail,
  emailContactKey,
  emailIlikePattern,
  isEmailContactKey,
  isEmptyPhoneValue
} from "../_shared/contact_key.ts";
import {
  acceptSelfNameRetryValue,
  clearBlockedPriorSelfNames,
  isPersonNameField,
  isSelfNameValue,
  isSelfPhone,
  resolveBrowseSelfNameRetries,
  scrubSelfPhones,
  withBrowseSelfNameRetryHint,
  withSelfNameRetryHint
} from "../_shared/ai_flows/extracted_contact.ts";
import { resolveSoloOwner } from "../_shared/solo_owner.ts";
import {
  failurePagesOperator,
  stepLogLevel,
  systemLog,
  type SystemLogLevel
} from "../_shared/system_log.ts";
import {
  isPermanentTelnyxSmsFailure,
  telnyxSmsRejectedOperatorCopy
} from "../_shared/telnyx_permanent_failure.ts";
import { alphaOwnerAlertProfile, withAlphaNoReplyLine } from "../_shared/alpha_sender.ts";
import {
  broadcastTagMatched,
  claimerBroadcastMember,
  filterRosterByLeadTag,
  resolveClaimerPhone,
  selectBroadcastTeam,
  withClaimer,
  type BroadcastMember,
  type BroadcastMemberRow
} from "../_shared/team_broadcast.ts";
import { resolveAssignedAgentMember, resolveRotationLeadTag } from "../_shared/contact_owner_target.ts";
import {
  sendOwnerNotifyFallback,
  type OwnerNotifyFallbackReason,
  type OwnerNotifyFallbackResult
} from "../_shared/owner_notify_fallback.ts";
import {
  telnyxSendSms,
  telnyxSendGroupMms
} from "../_shared/telnyx_sms_compliance.ts";
import { smsTextUnits, MMS_TEXT_UNITS } from "../_shared/sms_text_units.ts";
import {
  smsDestinationCountry,
  smsDestinationMultiplier
} from "../_shared/sms_destination_rates.ts";
import {
  isInternationalSmsDestination,
  internationalGatewayFrom,
  partitionInternationalSmsRecipients,
  INTERNATIONAL_MMS_SKIP_REASON,
  INTERNATIONAL_SMS_NO_GATEWAY_SKIP_REASON
} from "../_shared/sms_international_gateway.ts";
import {
  markUntextableSmsTold,
  readUntextableSms,
  recordUntextableSms,
  untextableSmsOwnerAlert,
  withUntextableSmsNote,
  type UntextableSmsEmailOutcome
} from "../_shared/ai_flows/untextable_sms.ts";
import { resendApiBase } from "../_shared/resend_api_base.ts";
import { normalizeE164 } from "../_shared/normalize_e164.ts";
import {
  correctClaimNotice,
  type ClaimNoticeFacts
} from "../_shared/claim_notice_accuracy.ts";
import { resolveSmsReplyMode } from "../_shared/contact_reply_mode.ts";
import { sendQuotaReservedSms } from "../_shared/sms_operational_meter.ts";
import { sendAdminAlertEmail } from "../_shared/admin_alert_email.ts";
import { resolveRcsAgentId } from "../_shared/channel_settings.ts";
import {
  buildClassifyPrompt,
  buildExtractionPrompt,
  choiceAfterInboxClassifyGuard,
  inboxClassifyGuardText,
  choiceAfterOutreachReplyGuard,
  CLASSIFY_UNCLEAR,
  parseClassifyChoice,
  buildNowScope,
  coerceDialableE164,
  evaluateSmsTrigger,
  evaluateStepCondition,
  emailedLeadContactKey,
  extractLeadIdentity,
  extractLinkByText,
  filterRosterByAvailability,
  attachMemberClocks,
  memberOffIds,
  flowTriggers,
  groupLeadPhone,
  htmlToText,
  isE164,
  isExecutableDefinition,
  LEAD_EMAIL_KEYS,
  localClock,
  seedCalendarGuestVars,
  normalizeMxToE164,
  normalizeNanpToE164,
  parseExtractionJson,
  parseRoutedAgent,
  pickRosterAgent,
  postProcessExtractedField,
  renderTemplate,
  senderPinnedByFromMatches,
  type AvailabilityMode,
  type NowScope,
  type PhoneCountry,
  type RoutedAgent
} from "../_shared/ai_flows/engine.ts";
import {
  applyCompiledClassify,
  applyCompiledExtraction,
  recordCompiledSample,
  type CompileCache,
  type PhoneCountryPin
} from "./compiled_script_io.ts";
import { businessDefaultPhoneCountry } from "../_shared/business_country.ts";
import { callRowboatChatOnce } from "../_shared/sms_rowboat.ts";
import { resolveRowboatBearerForBusiness } from "../_shared/gateway_token.ts";
import {
  countStaleUnflushedNotifyBatchRows,
  fetchUnflushedNotifyBatchRows,
  flushDueNoReplyBatches,
  noReplyBatchGroupKey,
  notifyBatchListSinceIso,
  type NotifyBatchEntry,
  type NotifyBatchSender,
  type NotifyBatchStore
} from "../_shared/ai_flows/notify_batch.ts";
import {
  CALL_NOT_PLACED_SENTINEL,
  EMPTYISH_RECIPIENTS,
  MAX_WAIT_MINUTES,
  SHARE_URL_TOKEN,
  browserStepFailureOutcome,
  emailExtractTransportOutcome,
  planStep,
  resolveCallWindowZone,
  resolveOfferWindow,
  resolveRecipientZone,
  stepOverridesFlowTimeWindow,
  type SendSmsQuietPlan,
  type StepAction
} from "../_shared/ai_flows/steps.ts";
import {
  CALL_REASON,
  callOutcomeAnsweredBy,
  callOutcomeAnsweredByAtVar,
  callOutcomeCompanionVars,
  callOutcomeLabel,
  nameLiveHandoffTeammate,
  waitFinishAnsweredBy
} from "../_shared/ai_flows/call_outcome_meta.ts";
import {
  waitCallFinishedOwnership,
  waitCallOutcomeFromResume,
  waitCallSessionOwnerRunId,
  waitForCallFinishResult
} from "../_shared/ai_flows/wait_for_call_resume.ts";
import { callDialGuard } from "../_shared/ai_flows/call_guards.ts";
import {
  buildPlaceCallOriginatePayload,
  NUMBER_NOT_REACHABLE_ERROR,
  NUMBER_NOT_REACHABLE_PHRASE,
  originateAttemptRetryable
} from "../_shared/voice_outbound.ts";
import { rotateReachOrder } from "../_shared/ai_flows/reach_rotation.ts";
import {
  prependAssignedAgentToLadder,
  selectReachStampMemberId,
  type ReachLadderTarget
} from "../_shared/ai_flows/reach_assigned_agent.ts";
import {
  availableHandoffTargets,
  availableSummaryRecipients,
  flowAlertRecipients,
  handoffTargetAvailable,
  loadRosterAvailability
} from "../_shared/ai_flows/roster_availability.ts";
import { resolveAssignedAgentCopy } from "../_shared/ai_flows/assigned_agent_copy.ts";
import {
  isPartnerLeadClaimStep,
  sendClaimByHandAlert
} from "../_shared/ai_flows/claim_failure_alert.ts";
import {
  browseHealHandoffTone,
  browseHealsFromStepResult,
  healsFromRenderBody,
  pageDeferredBrowseHealHandoff,
  persistBrowseHeals
} from "../_shared/ai_flows/browse_heal.ts";
import {
  findRecentReferralRun,
  flowReferralOptions,
  deliversSellerPhone,
  isFoundStatusReveal,
  leadNoticeSkipReason,
  leadNoticeSlot,
  leadNoticeVar,
  mergeExtractedValue,
  priorLeadNoticeSent,
  realSellerPhone,
  referralDedupeDecision,
  referralIdFromVars,
  rememberReferralId,
  TEAM_PHONE_SLOT,
  teamPhoneSkipReason
} from "../_shared/ai_flows/referral_identity.ts";
import {
  claimClickStamp,
  confirmClaimState,
  HOMELIGHT_CLAIM_CONFIRMED,
  HOMELIGHT_PORTAL_CONFIRMED_VAR,
  HOMELIGHT_CLAIM_FROM_E164,
  inboundClaimCallCounts,
  isHomeLightClaimClick,
  skipClaimClickAfterInboundCall
} from "../_shared/ai_flows/homelight_claim.ts";
import {
  HOMELIGHT_CONTACT_EMAIL_FIELDS,
  HOMELIGHT_CONTACT_MISSING_VAR,
  HOMELIGHT_CONTACT_RETRY_ATTEMPT_VAR,
  HOMELIGHT_CONTACT_RETRY_STARTED_VAR,
  HOMELIGHT_LATE_DETAILS_SENT_VAR,
  applyHomeLightListRowStreet,
  contactBrowseFailureIsTerminal,
  homeLightContactBrowseHandoffLogsAsError,
  contactBrowseRequest,
  contactDetailsComplete,
  contactRetrySendsOwnerAlert,
  decideHomeLightContactRetry,
  decideHomeLightLateDetailsSend,
  findHomeLightMailboxConnectionId,
  absorbHomeLightContactFacts,
  contactExhaustedDespitePresentFacts,
  homeLightContactEmailLookbackMinutes,
  homeLightContactEmailSubject,
  homeLightContactExhaustedLog,
  homeLightContactEmailFullName,
  homeLightLeadFullName,
  homeLightListRowStreet,
  homeLightReminderClaimLine,
  isHomeLightContactDetailsStep,
  isHomeLightContactEmailSubject,
  isHomeLightDetailsNotify,
  lateHomeLightDetailsText,
  readContactRetryState,
  reconcileHomeLightPendingContact,
  HOMELIGHT_CALL_ONLY_CLAIM_TEXT,
  seedHomeLightLeadFullName,
  shouldRefreshHomeLightContact,
  HOMELIGHT_LEAD_FULL_NAME_VAR,
  HOMELIGHT_LEAD_FULL_NAME_FROM_EMAIL_VAR,
  dropMismatchedEmailContact,
  hasEmailContactSource,
  rememberHomeLightEmailContact,
  stepReferencesEmailContact,
  subjectNamesFirstName,
  type DroppedEmailContact
} from "../_shared/ai_flows/homelight_contact_retry.ts";
import { saveLeadOnFirstSight } from "../_shared/ai_flows/lead_contact_sight.ts";
import {
  resolveRetiredBoxGateText,
  shouldSilenceRetiredBoxMail,
  type RetiredBoxLookups
} from "../_shared/ai_flows/retired_box_gate.ts";
import {
  flowHasFollowUpCall,
  inheritLeadAddressFromPriorRuns,
  resolveLeadIdentityForInherit,
  runNeedsLeadAddress
} from "../_shared/ai_flows/lead_address_inherit.ts";
import { flowDealsInLeadPhone, ownershipLeadPhone } from "../_shared/ai_flows/claim_owner_gate.ts";
import {
  applyStandardLeadHeader,
  readLeadAddress,
  restoreShownOwnerAddress,
  shouldSendStreetAddressFollowUp,
  stampOwnerAlert,
  streetAddressFollowUpText,
  streetFollowUpIdempotencyKey
} from "../_shared/ai_flows/lead_alert_header.ts";
import { applyLeadAlertCategoryHeader } from "../_shared/lead_alert_category_header.ts";
import { readStandingAlertFields } from "../_shared/owner_alert_preferences.ts";
import { prepareOwnerAlertMessage } from "../_shared/owner_alert_call_summary.ts";
import { guardOwnerFacingAlertText } from "../_shared/owner_alert_text.ts";
import {
  findActiveContactRefStep,
  resolveContactRef,
  resolveFromMatchesRefValues
} from "../_shared/ai_flows/contact_ref.ts";
import {
  inferContactTimezone,
  leadAddressFromVars,
  persistInferredContactTimezone,
  type ContactTimezonePersistContext
} from "../_shared/ai_flows/contact_timezone.ts";
import {
  locationSlotForStep,
  resolveRunLocationTimezone,
  stepNamesLocation
} from "../_shared/ai_flows/run_location.ts";
import { matchRosterName } from "../_shared/ai_flows/roster_match.ts";
import {
  persistDetectedContactLanguage,
  readContactLanguageState
} from "../_shared/customer_language_persist.ts";
import {
  decideForEach,
  encodeForEachProgress,
  forEachProgressVar,
  forEachResultVars,
  normalizeBrowseUrl,
  parseActionResponse,
  parseForEachProgress,
  parseRenderResponse,
  renderErrorFields,
  renderErrorKind
} from "../_shared/ai_flows/browse.ts";
import {
  applyForceWhenText,
  browseActionSkipShouldExtractFields,
  classifyBrowseActionFailure,
  classifyPageMarkers,
  firstMatchingMarker,
  mergeBrowseActionExtractedFields,
  MISSING_CONTROL_VAR_VALUE
} from "../_shared/ai_flows/page_markers.ts";
import {
  isRecipientOptedOut,
  prepareSmsBody
} from "../_shared/ai_flows/compliance.ts";
import {
  guardLeadOutboundSms,
  smsBodyIncompleteReason
} from "../_shared/sms_outbound_guard.ts";
import {
  cadenceGreetingName,
  cadenceIdempotencySuffix,
  cadenceRecordedPause,
  continueAfterCadenceSend,
  decideFollowUp,
  defaultFirstWeekCadence,
  followUpHumanReplied,
  followUpLatestReplyNotInterested,
  followUpWaitSequenceReplyHold,
  isNurtureCadence,
  matchedNurtureStopTag,
  nurtureEnteredOnSend,
  nurturePauseDays,
  orderNurtureContactRows,
  parseLeadFollowUpCadence,
  pauseOnResponseDays,
  readCadenceState,
  readResponsePauseTrigger,
  responsePauseStampFromMs,
  responsePauseUntilMs,
  usableEmail,
  usablePhone,
  WAIT_SEQUENCE_HOLD_STEP_TYPES,
  WAIT_SEQUENCE_HOLD_VAR,
  WAIT_SEQUENCE_PAUSE_LEAD_VAR,
  WAIT_SEQUENCE_PAUSE_VAR,
  readWaitSequencePauseMs,
  waitSequenceLeadHoldUntilMs,
  writeCadenceState,
  writeResponsePauseMs,
  writeResponsePauseTrigger,
  type CadenceRuntimeState,
  type FoundHumanReply,
  type LeadFollowUpCadence
} from "../_shared/follow_up_cadence.ts";
import { isWaitSequenceHoldFlow } from "../_shared/ai_flows/response_stop.ts";
import {
  DO_NOT_CONTACT_SKIP_REASON,
  applyDoNotContact,
  clipQuote,
  insertDashboardNotice,
  insertInboundIntentNotice,
  isContactDoNotContact,
  isContactEmailDoNotContact,
  resolveInboundIntent
} from "../_shared/do_not_contact.ts";
import {
  fastPathInboundIntent,
  needsReviewOwnerAlert
} from "../_shared/inbound_intent.ts";
import {
  isContactPhoneUnreachable,
  PHONE_UNREACHABLE_SKIP_REASON
} from "../_shared/phone_unreachable.ts";
import {
  APPROVAL_OPTION_LABELS,
  approvalSmsInstruction,
  buildApprovalGateOptions
} from "../_shared/ai_flows/approval_options.ts";
import { approvalActionLabel, approvalParkStamps } from "../_shared/ai_flows/reply_binding.ts";
import {
  alwaysAllowScopeAllowed,
  pickAlwaysAllowRule
} from "../_shared/ai_flows/owner_approval_reply.ts";
import { sendCapAlertOnce, smsCapPeriodKey } from "../_shared/cap_alerts.ts";
import { retrySmsReserveAfterAutoReload } from "../_shared/sms_cap_recovery.ts";
import { sendAiflowFailureAlert } from "../_shared/aiflow_failure_alert.ts";
import {
  deleteShortLinks,
  linkSmsLinksToOutboundLog,
  resolveSmsShorteningSettings,
  shortenSmsBodyUrls
} from "../_shared/sms_short_links.ts";
import {
  applyResumeJitter,
  calendarEventStartMs,
  calendarReminderHoldDecision,
  calendarReminderSendDecision,
  formatInTimeZone,
  nextTimeOfDayMs,
  offerRespondByMs,
  parseHHMM,
  smsQuietDecision,
  timeWindowDecision,
  timeWindowDecisionMultiZone,
  FIRST_TOUCH_DEFER_REASON,
  firstTouchWindowDecision
} from "../_shared/ai_flows/quiet_hours.ts";
import { firstTouchGateApplies, isLeadFacingSmsStep, runHasFirstTouch } from "../_shared/ai_flows/first_touch.ts";
import {
  capacityRetryCountVar,
  capacityRetryPlan
} from "../_shared/ai_flows/capacity_retry.ts";
import {
  BRANCH_ELSE_ARM,
  RESUME_STEP_ID_VAR,
  branchChoiceVar,
  flattenSteps,
  isOnActivePath,
  resolveResumeIndex,
  resumeMarkerFor,
  type FlatStepEntry
} from "../_shared/ai_flows/branching.ts";
import {
  CUSTOMER_CALLED_AT_VAR,
  CUSTOMER_CALLED_FROM_VAR,
  CUSTOMER_CALLED_OWNER_ALERTED_VAR,
  CUSTOMER_CALLED_RUN_SKIP,
  customerCalledBranchVars,
  flowHandlesCustomerCalled,
  flowIsLeadFollowUp,
  isCustomerCalledRun
} from "../_shared/ai_flows/customer_called.ts";
import {
  applyGoalEvent,
  GOAL_JUMP_SKIP,
  GOAL_NOT_MET_SKIP,
  goalReachedVar,
  goalStepMatches,
  goalViaIsRealEvent
} from "../_shared/ai_flows/goal_events.ts";
import {
  EMPTY_EXTRACT_RETRY_HINT,
  geminiAnswerText,
  recoverEmptyExtraction
} from "../_shared/ai_flows/extract_recovery.ts";
import { isTestModeTrigger, simulateTestAction } from "../_shared/ai_flows/test_mode.ts";
import { executeAddTableRow } from "../_shared/ai_flows/custom_table_row.ts";
import {
  SCREENSHOT_REGISTRY_VAR,
  flowMediaSent,
  parseScreenshotRegistry,
  publishNamedScreenshot,
  selectScreenshotPaths,
  type AttachScreenshots
} from "../_shared/ai_flows/screenshot_guard.ts";
import { isBackfillSkipExistingTrigger } from "../_shared/ai_flows/backfill.ts";
import {
  enqueueContactEventRuns,
  holdQueuedContactRunsUntil
} from "../_shared/ai_flows/contact_events.ts";
import {
  contextKeepingDripFields,
  nextDripSlotMs,
  readDripAnchor
} from "../_shared/ai_flows/drip_pacing.ts";
import {
  businessSelfNumbers,
  isBusinessOwnerPhone,
  staffNumberCheck
} from "../_shared/ai_flows/staff_numbers.ts";
import {
  FOLLOW_UP_PENDING_DONE_VAR,
  followUpAppliedText,
  followUpNotAppliedText,
  followUpStaffBlockedText,
  pendingFollowUpFrom,
  referralDisplayNameUpgrade
} from "../_shared/ai_flows/follow_up_reply.ts";
import { applyLifecycleStage } from "../_shared/pipelines/lifecycle.ts";
import { leadSourceLabel } from "../_shared/leads/source_label.ts";
import {
  canonicalizeExtractedSourceField,
  LEAD_SOURCE_DISPLAY_NAMES_VAR,
  overridesFromVars,
  readLeadSourceDisplayNames,
  textForLead
} from "../_shared/leads/public_lead_source.ts";
import {
  duplicateLeadRunExists,
  flowDedupesLeadRuns,
  leadDedupeVarName
} from "../_shared/ai_flows/reentry.ts";
import {
  birthdayDedupeKey,
  birthdayDue,
  contactAge,
  localYearIn
} from "../_shared/ai_flows/birthday.ts";
import { outboundAiCallsAllowedForTier } from "../_shared/outbound_ai_call_tier.ts";
import { browseActionRefusal } from "../_shared/browse_action_tier.ts";
import { blankDetailsFailure, isBlankDetailsFailure } from "../_shared/ai_flows/blank_details.ts";
import { scheduleDue, type ScheduleConfig } from "../_shared/ai_flows/schedule.ts";
import {
  effectiveChatCapMicros,
  geminiCostMicrosFromTokens,
  readChatSpendMicros,
  resolveChatPeriodStart,
  type SpendSupabase
} from "../_shared/chat_spend_cap.ts";
import type {
  AiFlowDefinition,
  BrowseAuth,
  ExtractField,
  FlowStep,
  FlowTimeWindow,
  SendSmsQuietHours,
  SmsTrigger
} from "../_shared/ai_flows/types.ts";
import {
  multiOfferHeadsUpLine,
  resolveClaimAttribution,
  routingOfContext,
  type OfferRouting
} from "../_shared/ai_flows/routing.ts";
import {
  lateClaimOwnerNotice,
  stampOfferEnded,
  stampOfferPark,
  stampOwnerFallback,
  stampPostRouteAi
} from "../_shared/ai_flows/late_claim.ts";
import {
  leadLabelFromVars,
  leadPhoneFromVars,
  leadShortLabel
} from "../_shared/ai_flows/offer_identity.ts";
import {
  freshOfferEvent,
  mergeFreshOfferRouting,
  nextReminderRound,
  reminderClaimHint,
  reminderText
} from "../_shared/ai_flows/offer_reminders.ts";
import { ownerDirectNudgeText } from "../_shared/ai_flows/owner_direct.ts";
import {
  claimedTemplateAssertsSpoke,
  decideClaimOutcome,
  isSpokeCheckStep
} from "../_shared/ai_flows/spoke_check.ts";
import {
  formatContactSaid,
  loadContactSaid,
  SAID_CLAIM_MAX_ITEMS,
  SAID_CLAIM_MAX_LINE_CHARS,
  SAID_OFFER_MAX_ITEMS,
  SAID_OFFER_MAX_LINE_CHARS
} from "../_shared/ai_flows/contact_said.ts";
import { parseEtaMinutes } from "../_shared/ai_flows/claim_timeframe.ts";
import { capturedCallVars, capturedSpoken } from "../_shared/ai_flows/call_capture.ts";
import { isRunsOnlyRequest } from "../_shared/ai_flows/worker_kick.ts";
import { isPlausibleEmail } from "../_shared/email_shape.ts";
import {
  WARM_CALL_PARK_MS,
  alertWarmCallFailed,
  decideWarmCallDialFailure,
  decideWarmCallStep,
  keepWarmCallClaimable,
  warmCallBookingUrl,
  warmCallContinueVar,
  warmCallContinues,
  warmCallEntry,
  warmCallFailureGeneration,
  warmCallFailureIdempotencyKey,
  warmCallFailurePhrase,
  warmCallFailureRecipient,
  resolveWarmCallOwnerFirst,
  warmCallPlaceFailureText,
  warmCallFollowUpBody,
  warmCallOfferRouting,
  type WarmCallOutcome
} from "../_shared/ai_flows/warm_call.ts";

// The actual createClient(url, key) call infers SupabaseClient<any, "public", any>,
// but `ReturnType<typeof createClient>` resolves to <unknown, never, GenericSchema>
// (TS instantiates the generic at its constraints, not its defaults), which is NOT
// assignable. Use a permissive client type so helpers accept the real client.
type Supabase = SupabaseClient<any, any, any>;

const MAX_ATTEMPTS = 4;
const CLAIM_LIMIT = 3;
const FETCH_TIMEOUT_MS = 20_000;
// The /api/internal/aiflow-email-poll and aiflow-calendar-poll routes declare
// maxDuration = 60; give each kick headroom beyond that so the worker never
// aborts a still-running poll.
const EMAIL_POLL_KICK_TIMEOUT_MS = 75_000;
// telnyx-voice-originate dials Telnyx (POST /v2/calls) then reserves budget; a
// few seconds is typical, so allow generous headroom before aborting a sweep.
const OUTBOUND_ORIGINATE_TIMEOUT_MS = 25_000;
// Max jitter added to WALL-CLOCK resumes (flow time window, per-step
// callWindow, sleep untilTime). Those compute the identical second for every
// deferred run, phase-locking whole cohorts onto one instant: on 2026-08-16
// three flows' deferred calls all dialed at 08:30:0x Phoenix and the third
// was rejected at the Telnyx concurrent-channel limit. Five minutes spreads
// a morning cohort into a trickle while staying inside any usable window.
// Duration-anchored waits (sleep minutes / untilIso) stay exact: date-anchored
// booking reminders must not drift.
const WINDOW_RESUME_JITTER_MS = 300_000;
// route_to_team: how many times one step entry will ask Rowboat for a sendable
// next agent (skipping opted-out picks) before giving up to the owner fallback.
const ROUTE_MAX_LOOKUPS = 6;
const ROWBOAT_ROUTE_TIMEOUT_MS = Number(
  Deno.env.get("AIFLOW_ROUTE_ROWBOAT_TIMEOUT_MS") ?? "30000"
);
// Render-service calls can run several navigations plus a login, so they need a
// far larger budget than a static fetch. Must exceed the render service's
// per-navigation timeout (AIFLOW_RENDER_TIMEOUT_MS, default 30s) times the
// worst-case nav count (initial + login + re-nav) or the worker aborts a render
// that would have succeeded.
const RENDER_FETCH_TIMEOUT_MS = Number(
  Deno.env.get("AIFLOW_RENDER_FETCH_TIMEOUT_MS") ?? "120000"
);
// A forEachLink browse runs up to MAX_FOREACH_ITEMS (render-side, default 6)
// sequential `networkidle` navigations plus per-item actions inside ONE HTTP
// response, so the single-page budget would abort the worker fetch mid-loop and
// leave the Clever portal partially updated. Give it a much larger,
// independently configurable budget (default 10 min).
//
// This budget is NOT the binding constraint, and reading it as one is how the
// cap ended up unreachable. The tunnel in front of the render service must also
// allow a response this long, and it does not: tenant tunnels carry no
// `originRequest` block, so they inherit Cloudflare's default ~100s 524. The
// real per-request ceiling is therefore ~100s, which is what MAX_FOREACH_ITEMS
// (render-side) is now sized against. A 524 arrives here as a transport failure
// and the step RETRIES, re-submitting every row the timed-out pass already did.

const RENDER_FOREACH_FETCH_TIMEOUT_MS = Number(
  Deno.env.get("AIFLOW_RENDER_FOREACH_FETCH_TIMEOUT_MS") ?? "600000"
);
// A backlog larger than one capped pass is covered by CHAINING: the render
// service reports what the cap left unvisited (`remaining`), and the worker
// defers the run and re-enters the SAME browse step for another pass. Updated
// cards leave the portal's "Needs Action" list (verified live 2026-08-18 on
// Amy Laidlaw's Clever book), so each pass sees only what is still owed and a
// weekly backlog of 40+ drains in ~7 passes a minute or two apart. The pass
// cap is a runaway valve, not a throughput knob: at the default it allows
// 20 x 6 = 120 item visits per run, far past any real weekly book, and it
// exists so a portal that re-lists updated cards after all (or an unbounded
// list) stops with an honest "still listed" count instead of looping for
// hours. The delay between passes only needs to outlive the claim RPC's poll
// cadence (the cron fires every minute).
const MAX_FOREACH_PASSES = Number(Deno.env.get("AIFLOW_MAX_FOREACH_PASSES") ?? "20");
const FOREACH_CONTINUATION_DELAY_MS = Number(
  Deno.env.get("AIFLOW_FOREACH_CONTINUATION_DELAY_MS") ?? "15000"
);
const MAX_REDIRECTS = 5;

// Storage bucket (private) for browse_extract screenshots; the worker writes
// `${businessId}/${runId}/step-${index}.jpg`, the send_email step downloads it
// by path to attach, and route_to_team signs a short-lived URL so Telnyx can
// fetch it as MMS media. Created by 20260609020000_aiflow_screenshots_bucket.sql.
const SCREENSHOT_BUCKET = "aiflow-screenshots";
// MMS signed-URL lifetime: Telnyx fetches the media at send time (plus carrier
// retries), so an hour is generous. Never templated into user-visible copy.
const SCREENSHOT_MMS_URL_TTL_S = 60 * 60;

// Storage bucket (private) for generate_image outputs; the worker writes
// `${businessId}/${uuid}.png` and saves a signed URL into the step's var so a
// later send_sms (mediaUrlVar → MMS) or send_email body can use it. Created by
// 20260819000000_generated_images_bucket.sql. 32 days: the URL may sit in a
// deferred run's context across sleeps/wait_for_reply, which cap at 30 days
// (MAX_WAIT_MINUTES), the TTL must outlive the longest possible deferral
// plus delivery headroom so the consuming send never holds a dead link.
const GENERATED_IMAGES_BUCKET = "generated-images";
const GENERATED_IMAGE_URL_TTL_S = 32 * 24 * 60 * 60;
// Image model + flat per-image list prices (micro-USD). Image models bill per
// generated image (not per text token), so metering uses these flat costs;
// an unknown override model assumes the priciest tier (never undercount).
const GEMINI_IMAGE_MODEL = Deno.env.get("GEMINI_IMAGE_MODEL") ?? "gemini-3.1-flash-lite-image";
const IMAGE_COST_MICROS: Record<string, number> = {
  "gemini-3.1-flash-lite-image": 34_000,
  "gemini-3.1-flash-image": 67_000,
  "gemini-3-pro-image": 134_000
};
const DEFAULT_IMAGE_COST_MICROS = 134_000;

/**
 * Resolve the render-service URL for a given tenant.
 *
 * The render service is deployed PER-TENANT (one headless-Chromium sidecar on
 * each business's own VPS, exposed at `render-<businessId>.<zone>`), so the
 * shared worker templates the businessId into the URL, exactly like
 * ROWBOAT_CHAT_URL_TEMPLATE does for per-tenant Rowboat. A static
 * `AIFLOW_RENDER_URL` (no `{businessId}` placeholder) still works for
 * single-host / local setups: the substitution is then a no-op.
 *
 * Returns null when neither var is configured (browse falls back to a static
 * fetch, which cannot drive a login form, see browseStep).
 */
function resolveRenderUrl(businessId: string): string | null {
  const tmpl =
    Deno.env.get("AIFLOW_RENDER_URL_TEMPLATE") ?? Deno.env.get("AIFLOW_RENDER_URL");
  if (!tmpl) return null;
  return tmpl.replace(/\{businessId\}/g, encodeURIComponent(businessId));
}

/**
 * Thrown when the render service reports a login failure (bad creds / MFA /
 * captcha). That is a permanent setup error, so the worker fails the run rather
 * than retrying it up to MAX_ATTEMPTS.
 */
class BrowseLoginError extends Error {}
/**
 * Thrown by fetchPage when the render service reports a transient render_failed.
 * Carries the failure screenshot (when the service captured one) so a debug-enabled
 * browse step can surface the stuck page in the run timeline instead of dropping it
 * into the silent retry path.
 */
class RenderFailedError extends Error {
  screenshotBase64?: string;
  pageSource?: string;
  debugActions?: DebugActionCapture[];
  constructor(
    message: string,
    screenshotBase64?: string,
    pageSource?: string,
    debugActions?: DebugActionCapture[]
  ) {
    super(message);
    this.screenshotBase64 = screenshotBase64;
    this.pageSource = pageSource;
    if (debugActions && debugActions.length > 0) this.debugActions = debugActions;
  }
}
/**
 * Thrown when the tenant's shared AI budget (owner chat + SMS + AiFlows) is
 * exhausted for the period, a permanent, owner-actionable state, so the run
 * fails immediately instead of burning retries.
 */
class SpendCapError extends Error {}

/**
 * A THROWN (transient → retryable) step error that still carries diagnostics
 * (e.g. a screenshot/source path of the page the step failed on) so the run
 * loop can record them on the failed step row. Without this, a thrown error
 * goes through the silent retry path and the eventual dead-lettered step shows
 * no page state. `message` is preserved verbatim so last_error / retry
 * classification are unchanged.
 */
class StepDiagnosticError extends Error {
  result?: Record<string, unknown>;
  constructor(message: string, result?: Record<string, unknown>) {
    super(message);
    this.name = "StepDiagnosticError";
    if (result && Object.keys(result).length > 0) this.result = result;
  }
}
// gemini-3.5-flash-lite (GA Jul 21 2026): extraction results feed live sends
// (lead names/phones templated into texts), so the quality jump over
// 2.5-flash-lite is worth the higher list price on this low-volume,
// per-run surface ($0.30/$2.50 vs $0.10/$0.40 per 1M).
const GEMINI_MODEL = Deno.env.get("AIFLOW_EXTRACT_MODEL") ?? "gemini-3.5-flash-lite";

// AiFlow Gemini/Rowboat usage meters into the SAME owner_chat_model_spend pool
// (and the same cap env var) as dashboard chat + SMS, so one fuse covers every
// metered AI surface. See _shared/chat_spend_cap.ts for the rationale.
const AIFLOW_SPEND_METERING_ENABLED =
  (Deno.env.get("AIFLOW_SPEND_METERING_ENABLED") ?? "true").trim().toLowerCase() !== "false";
const CHAT_SPEND_CAP_MICROS = (() => {
  const n = Number(Deno.env.get("OWNER_CHAT_SPEND_CAP_MICROS"));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10_000_000;
})();

type RunRow = {
  id: string;
  flow_id: string;
  business_id: string;
  status: string;
  // The claim RPC returns the whole row. The wait-sequence backstop
  // anchors its reply re-read here so the reply that triggered the run
  // never holds the run's opening send.
  created_at?: string;
  context: Record<string, unknown>;
  current_step: number;
  attempt_count: number;
  error_retry_count: number;
};

type Scope = {
  vars: Record<string, unknown>;
  trigger: Record<string, unknown>;
  /**
   * Relative-date tokens ({{now.*}}), computed once per run in the business
   * timezone. Derived only, buildContext omits it from the persisted context.
   */
  now?: NowScope;
  // The AI coworker's own mailbox, exposed to templates as {{coworker.email}}
  // (e.g. for a body signature or a self-CC). Derived from tenant_mailboxes each
  // run; never persisted in run.context (buildContext omits it).
  coworker?: { email: string };
  // Per-flow opt-in (options.captureStepScreenshots): capture a screenshot on
  // every browse step, and a before/at-failure pair when a browse_action breaks,
  // for the dashboard run "investigate" view. Default off so most flows pay no
  // extra capture latency/storage; turned on for flows being debugged.
  captureScreenshots?: boolean;
  /**
   * Level resolved at claim. Capture sites re-check `definition.options`
   * with `debugMaxActive`, so a run that started inside the window stops
   * after `debugMaxUntil`.
   */
  debugLevel?: DebugLevel;
  /** Bytes of debug-max objects already stored for this run. */
  debugCaptureBytes?: number;
  /**
   * Monotonic capture folder. `attempt_count` is given back on defer, so it
   * cannot name the folder.
   */
  debugAttemptSeq?: number;
  /** Per-action captures waiting to be uploaded at the end of the step. */
  debugFrames?: DebugActionCapture[];
  /** Manifest summary merged onto the step result. Admin-only on read. */
  pendingDebugMax?: Record<string, unknown>;
  // Flow-level business-hours gate (definition.timeWindow): communication steps
  // outside the window defer the run to the next open slot. Derived from the
  // definition each claim; never persisted in run.context (buildContext omits it).
  timeWindow?: FlowTimeWindow;
  // Test run ("Test with a contact"): side-effecting actions are simulated and
  // waits resolve instantly. Derived from trigger.test_mode each claim (the
  // trigger scope persists verbatim, so the flag survives parks/resumes).
  testMode?: boolean;
  /**
   * Named screenshots the CURRENT browser step actually published (or
   * cleared on an empty capture). Lets a continueOnFailure skip tell a
   * fresh capture from a stale same-name shot left by an earlier step:
   * only the stale one is cleared. Transient, never persisted.
   */
  namedScreenshotPublished?: Set<string>;
  // The flow's own name, read each claim. A lead's SOURCE on the Tasks page
  // is derived from it (see _shared/leads/source_label.ts) because the flow
  // that files a lead is what names its origin: "Clever Lead - Accept",
  // "HomeLight Referral". Derived only; buildContext omits it.
  flowName?: string;
  // How BARE (unprefixed) phone digits in extracted text are read, derived
  // once per run from the business row's phone + timezone (see
  // _shared/business_country.ts): "US" keeps the historical NANP coercion,
  // "MX" makes a Mexican tenant's 10-digit leads read as +52 instead of a
  // random US number. Derived only; buildContext omits it.
  phoneCountry?: PhoneCountry;
  /**
   * IANA zone from businesses.timezone, read with the now-scope. Dates a
   * "today" reminder when the step has no clock of its own. Unset when the
   * business row has no zone. Never fall back to UTC for that check.
   */
  businessTimezone?: string;
  /**
   * IANA zone from the run contact's contacts row, loaded once per claim
   * (trigger sender / lead phone / contact ref). The recipient clock: quiet
   * hours, call windows, and flow windows resolve contact first, then the
   * step location, then the business. Unset when the contact has no zone.
   * Derived only; buildContext omits it.
   */
  contactTimezone?: string;
  /**
   * Ambiguous candidate zones for the run contact (a multi-zone area code
   * or a split-state address), when inference finds no unique zone. The
   * send_sms quiet-hours check decides across all of them and never falls
   * through to the step literal, the location, or the business while they
   * are set. Derived only; buildContext omits it.
   */
  contactTimezoneCandidates?: string[];
  /**
   * IANA zone from the CURRENT step's business_locations row (step.locationId),
   * loaded per step in runStep and cached below. A step that names no location
   * uses the run location instead. A named location that cannot be read stays
   * unset, so the business zone decides and the clinic does not fill in. The
   * value is recomputed every step, so one step's location never leaks into
   * the next. Derived only; buildContext omits it.
   */
  locationTimezone?: string;
  /**
   * IANA zone from the RUN's own location (trigger.clinic_location_id), loaded
   * once per claim. The location-slot default when the step names no
   * locationId of its own. A named location that cannot be read does not
   * fall back here; the business zone decides. A sheet-enqueued clinic lead
   * with no step location resolves on the clinic's clock this way. Derived
   * only; buildContext omits it.
   */
  runLocationTimezone?: string;
  /**
   * Per-claim memo for business_locations timezone reads, keyed by location
   * id. Never persisted (buildContext keeps vars/trigger only).
   */
  locationTimezoneCache?: Map<string, string | null>;
  /**
   * Flat step indexes whose send_sms step is lead-facing (not an internal
   * teammate/employee/owner send), computed once per claim from the current
   * flow definition. The first-touch lookup uses it to count only lead
   * texts as a first touch. Derived only; buildContext omits it.
   */
  leadFacingSmsStepIndexes?: ReadonlySet<number>;
  // Whether the booking link click check before mark Inactive applies to
  // this run (flow option checkBookingLinkBeforeInactive, default on).
  // Derived once per claim from the definition; never persisted in run
  // context (buildContext omits it).
  bookingLinkCheckApplies?: boolean;
  // The flow's lead-facing quiet hours, from the first lead-facing
  // send_sms step that carries them. The one extra booking link text
  // reuses them so it respects the same overnight window as the flow's
  // own texts. Derived only; never persisted.
  flowQuietHours?: SendSmsQuietHours;
  // Does this flow deal in lead phone numbers anywhere in its DEFINITION?
  // Read once per claim (flowDealsInLeadPhone), because the alternative,
  // asking the variable bag, only becomes true once the extracting step has
  // run: on HomeLight the roster is raced at step 5 and lead_phone is
  // declared at step 6, so ownership bound to the partner's alert line for
  // every referral in between (Amy C., 2026-08-14). Derived only;
  // buildContext omits it.
  dealsInLeadPhone?: boolean;
  /**
   * The flow definition for this claim. Derived only. buildContext omits it.
   * The HomeLight contact retry uses it to find the referral email step.
   */
  definition?: AiFlowDefinition;
  /**
   * Step in flight for the compiled-script fast path. Derived only.
   * buildContext omits it.
   */
  compiledStep?: { id: string; type: string };
  /**
   * Saved deterministic plan for this claim. Derived only. buildContext omits it.
   */
  compiledCache?: CompileCache;
};

serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!(await assertCronAuth(req))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return new Response("Server misconfigured", { status: 500 });

  const supabase = createClient(supabaseUrl, serviceKey);

  // A KICK from the inbound webhook (options.startImmediately) means "a run is
  // waiting, claim it now". It skips everything below that is periodic: the
  // overdue sweeps and the four mailbox/calendar polls are the cron tick's job,
  // and re-running them on every inbound text of an opted-in flow would multiply
  // that work by the tenant's message volume for no benefit.
  const runsOnly = await isRunsOnlyRequest(req);
  if (runsOnly) {
    const { data: kickClaimed, error: kickErr } = await supabase.rpc("claim_ai_flow_runs", {
      p_limit: CLAIM_LIMIT
    });
    if (kickErr) {
      console.error("claim_ai_flow_runs (kick)", kickErr);
      return new Response("Claim failed", { status: 500 });
    }
    let kickProcessed = 0;
    for (const run of (kickClaimed ?? []) as RunRow[]) {
      try {
        await executeRun(supabase, run);
      } catch (e) {
        await handleRunThrow(supabase, run, e);
      }
      kickProcessed += 1;
    }
    return json({ ok: true, processed: kickProcessed, mode: "runs_only" });
  }

  await supabase.rpc("reclaim_stale_ai_flow_runs", { p_stale_minutes: 15 });
  // Re-queue route_to_team runs whose agent offer deadline lapsed so the next
  // claim escalates them to the following agent (status-driven, like reclaim).
  await supabase.rpc("escalate_overdue_agent_offers");
  // Re-queue wait_for_reply runs whose timeout lapsed with the no-reply
  // sentinel ("" in the step's saveAs var) so the flow's no-reply branch runs.
  await supabase.rpc("resume_overdue_reply_waits");
  // Re-queue place_ai_call runs whose call-end webhook never arrived before
  // the wait ceiling, with the no_answer sentinel (lost-webhook backstop).
  await supabase.rpc("resume_overdue_call_waits");

  // Flush due no-reply owner-alert batches: one summary per burst instead
  // of one text per contact. Failure-isolated like the sweeps below: a
  // flush problem must never stall run processing.
  try {
    const batchFlush = await flushDueNoReplyNotifyBatches(supabase);
    if (batchFlush.flushed > 0 || batchFlush.failed > 0) {
      console.log("notify_batch flush", batchFlush);
    }
  } catch (err) {
    console.error("notify_batch flush failed", err instanceof Error ? err.message : err);
  }

  // Non-SMS trigger sources, all failure-isolated so a bad schedule or a
  // mailbox/calendar outage never stalls run processing below. The email and
  // calendar polls are started here but awaited after the run loop: a busy
  // mailbox can take the route most of its 60s budget, and overlapping them
  // with run execution keeps the tick from stretching by that long
  // (kickTriggerPoll never throws).
  await enqueueDueScheduledRuns(supabase);
  // Birthday-trigger sweep (once per contact per year; dedupe-key bounded).
  await enqueueDueBirthdayRuns(supabase);
  // Scheduled outbound voice calls run on the call path (not the run engine),
  // so they get their own sweep. It calls telnyx-voice-originate with the shared
  // INTERNAL_CRON_SECRET bearer (the same secret this worker is authed with),
  // NOT the service-role key. Failure-isolated like the schedule sweep.
  await enqueueDueOutboundCalls(supabase, supabaseUrl, Deno.env.get("INTERNAL_CRON_SECRET") ?? "");
  const triggerPolls = Promise.all([
    kickTriggerPoll("/api/internal/aiflow-email-poll"),
    kickTriggerPoll("/api/internal/aiflow-calendar-poll"),
    // The email coworker's own pass: same mailboxes, different question
    // (is this a reply on a thread the assistant started), same
    // failure-isolated posture.
    kickTriggerPoll("/api/internal/email-coworker-poll"),
    // Booking reminders (email a day out, text a couple of hours out).
    // Cheap when no appointment is inside a reminder window.
    kickTriggerPoll("/api/internal/booking-reminder-sweep"),
    // Missed-callback reminders (owner page when a promised callback
    // never happened). Cheap when no business opted in or no agreed
    // callback is overdue.
    kickTriggerPoll("/api/internal/missed-callback-sweep"),
    // Clinic Google Sheets (BA Fitness). Cheap when the key is set and the
    // three tabs have not changed. A failed read is logged by the route.
    kickTriggerPoll("/api/internal/clinic-sheet-poll")
  ]);

  const { data: claimed, error: claimErr } = await supabase.rpc("claim_ai_flow_runs", {
    p_limit: CLAIM_LIMIT
  });
  if (claimErr) {
    console.error("claim_ai_flow_runs", claimErr);
    await triggerPolls;
    return new Response("Claim failed", { status: 500 });
  }

  const runs = (claimed ?? []) as RunRow[];
  let processed = 0;
  for (const run of runs) {
    try {
      await executeRun(supabase, run);
    } catch (e) {
      await handleRunThrow(supabase, run, e);
    }
    processed += 1;
  }

  await triggerPolls;
  return json({ ok: true, processed });
});

/**
 * Free a recovery run's idempotency claim so a later re-apply can retry
 * the step: returns a deep copy of the run context with the four recovery
 * marker vars deleted. The caller also passes dedupe_key null to the
 * updateRun, so the unique (flow_id, dedupe_key) index no longer blocks
 * the re-insert. A canceled recovery run that keeps either half is
 * treated as already_recovered by the planner (markers) or refuses the
 * re-insert with a 23505 (key), even though nothing was sent. For a
 * non-recovery run the markers are absent, so the copy is identical.
 */
function releaseRecoveryClaim(context: Record<string, unknown>): Record<string, unknown> {
  const freed = JSON.parse(JSON.stringify(context ?? { trigger: {}, vars: {} })) as {
    vars?: Record<string, unknown>;
  };
  const freedVars = freed.vars ?? {};
  delete freedVars[SKIP_IF_BOOKED_RECOVERY_VAR];
  delete freedVars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR];
  delete freedVars[SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR];
  delete freedVars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR];
  return freed;
}

/**
 * Whether a recovery run may already have sent a listed step, so its
 * idempotency claim must NOT be freed on cancel. A canceled recovery run
 * whose claim was freed re-plans the step on the next apply and sends it
 * a second time. Returns true (fail closed) when any of these holds:
 * - an ai_flow_run_steps row for this run at a listed index with status
 *   done, or pending without a pre-send deferral (a pending row with
 *   deferred_until counts as possibly sent UNLESS its reason is one of
 *   the pre-send defer reasons in isPreSendDeferReason: flow_time_window,
 *   sms_quiet_hours without _emailed, call_window, voice budget, carrier
 *   capacity. A follow_up_cadence defer follows a send the same step
 *   already made, and sms_quiet_hours_emailed means the email went out,
 *   so both count as possibly sent);
 * - any sms_outbound_log or email_log row with run_id = run.id;
 * - run.attempt_count > 1 (the run was reclaimed after a mid-flight
 *   death, so a send may have landed between the claim and the crash);
 * - any of the lookups errors.
 * Keeping the claim on an unknown state risks only a missed retry (a
 * later apply reports the step as already_recovered); freeing it risks
 * a double send.
 */
async function recoverySendMayHaveHappened(
  supabase: Supabase,
  run: RunRow,
  recoverySteps: Set<number>
): Promise<boolean> {
  // A stale reclaim after a mid-flight death: the previous attempt may
  // have sent and then crashed before recording it.
  if (run.attempt_count > 1) return true;
  if (recoverySteps.size === 0) return false;
  try {
    // A step row at a listed index with status done means the step
    // executed. A pending row means the step parked mid-flight, EXCEPT a
    // pre-send deferral: a window/quiet-hours/call-window/budget/capacity
    // deferral records the step pending with deferred_until in the result,
    // and the step was deferred BEFORE sending, so it must not block the
    // claim release (otherwise a parked recovery run whose step was then
    // deleted could never have its claim freed). Any other deferred
    // pending row counts as possibly sent: a follow_up_cadence defer
    // follows a send the same step already made, sms_quiet_hours_emailed
    // means the email went out, and an unrecognized or missing reason
    // fails closed. A pending row with no deferred_until is a genuine
    // mid-flight park, fail closed.
    const { data: stepRows, error: stepErr } = await supabase
      .from("ai_flow_run_steps")
      .select("step_index,status,result")
      .eq("run_id", run.id)
      .in("step_index", [...recoverySteps])
      .in("status", ["done", "pending"]);
    if (stepErr) {
      console.error("recoverySendMayHaveHappened step lookup", stepErr);
      return true;
    }
    for (const row of (stepRows ?? []) as Array<{
      step_index: number;
      status: string;
      result?: Record<string, unknown> | null;
    }>) {
      if (row.status === "done") return true;
      if (row.status === "pending") {
        const result = row.result;
        const deferred =
          result !== null &&
          typeof result === "object" &&
          typeof (result as Record<string, unknown>).deferred_until === "string";
        if (!deferred) return true;
        if (!isPreSendDeferReason((result as Record<string, unknown>).reason)) return true;
      }
    }
    const { data: smsRows, error: smsErr } = await supabase
      .from("sms_outbound_log")
      .select("id")
      .eq("run_id", run.id)
      .limit(1);
    if (smsErr) {
      console.error("recoverySendMayHaveHappened sms lookup", smsErr);
      return true;
    }
    if ((smsRows ?? []).length > 0) return true;
    const { data: emailRows, error: emailErr } = await supabase
      .from("email_log")
      .select("id")
      .eq("run_id", run.id)
      .limit(1);
    if (emailErr) {
      console.error("recoverySendMayHaveHappened email lookup", emailErr);
      return true;
    }
    if ((emailRows ?? []).length > 0) return true;
    return false;
  } catch (e) {
    console.error("recoverySendMayHaveHappened", e);
    return true;
  }
}

/**
 * Record that a recovery run was canceled with its claim kept (dedupe key
 * and markers intact) because a send may already have happened. The
 * original run id and step id are read from the run vars here, before any
 * update that strips the markers, since the run no longer says which
 * original run or step it was recovering after that.
 */
async function logRecoveryClaimKept(
  supabase: Supabase,
  run: RunRow,
  stepIndex: number
): Promise<void> {
  const vars = asRecord(run.context.vars);
  const originalRunId =
    typeof vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] === "string"
      ? (vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] as string)
      : null;
  const stepId = parseRecoveryStepIds(vars)?.get(stepIndex) ?? null;
  await telemetryRecord(supabase, "ai_flow_run_canceled_recovery_claim_kept", {
    run_id: run.id,
    business_id: run.business_id,
    step_index: stepIndex,
    original_run_id: originalRunId,
    step_id: stepId
  });
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "warn",
    event: "ai_flow_run_canceled_recovery_claim_kept",
    message:
      "Recovery run canceled but its claim was kept: a send may already have happened, so the step will not be re-applied",
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      step_index: stepIndex,
      original_run_id: originalRunId,
      step_id: stepId
    }
  });
}

/**
 * Resolve the run contact's clock onto the scope: a stored zone, a unique
 * inference from the lead address or the phone's area code, or ambiguous
 * candidate zones when inference finds no unique zone. A unique inference
 * is persisted onto the contacts row (never over an owner/contact_said
 * zone). Best-effort like the language read: a failure leaves the zone
 * unset and the business zone decides, it never fails the claim.
 * addressOverride selects the address the inference may use: undefined
 * (the default) reads the lead address from vars, null uses no address
 * at all. A caller naming a fixed saved contact passes null, the run's
 * lead address is not that contact's address and must never feed their
 * inference or be persisted onto their row.
 */
async function applyContactTimezoneInference(
  supabase: Supabase,
  businessId: string,
  scope: Scope,
  storedZone: string | null,
  storedSource: string | null,
  phone: string,
  persistContext: ContactTimezonePersistContext,
  addressOverride?: string | null
): Promise<void> {
  const inference = inferContactTimezone({
    storedZone,
    storedSource,
    address:
      addressOverride === undefined
        ? leadAddressFromVars(scope.vars)
        : addressOverride,
    phone
  });
  // The helper owns both scope fields: whichever it does not set, it
  // clears, so a caller that reuses a scope (the mid-claim refresh) never
  // sees the previous phone's zone or candidates leak into the new key's
  // decision.
  if (inference.kind === "stored" || inference.kind === "unique") {
    scope.contactTimezone = inference.zone;
    scope.contactTimezoneCandidates = undefined;
  } else if (inference.kind === "ambiguous") {
    scope.contactTimezone = undefined;
    scope.contactTimezoneCandidates = inference.zones;
  } else {
    scope.contactTimezone = undefined;
    scope.contactTimezoneCandidates = undefined;
  }
  // A test run must not create a real contact or overwrite a live zone:
  // the scope fields above still apply (the inference itself is sound
  // for this run's own decisions), only the persist is skipped,
  // mirroring the read-error rule and the lead-filing testMode guard.
  if (inference.persist && persistContext.readError !== true && !scope.testMode) {
    // A failed contact read leaves exists as a guess: the row may really
    // hold an owner or contact_said zone, so no write goes out on it. The
    // scope fields above still apply (the inference itself is sound), only
    // the persist is skipped.
    await persistInferredContactTimezone(
      supabase,
      businessId,
      phone,
      inference.persist,
      persistContext
    );
  }
}

/** Run as many steps as possible; persist terminal/paused state. */
async function executeRun(supabase: Supabase, run: RunRow): Promise<void> {
  // Kill switch: if the owner paused the business, do NOT execute side-effecting
  // steps (send_sms / notify_owner / http_call), including for runs that were
  // already queued or are resuming after approval. Defer by re-queuing without
  // burning an attempt so the run resumes cleanly once they unpause. Best-effort
  // so a transient write failure here just leaves the run for stale reclaim.
  const { data: bizRow } = await supabase
    .from("businesses")
    .select("is_paused")
    .eq("id", run.business_id)
    .maybeSingle();
  if ((bizRow as { is_paused?: boolean } | null)?.is_paused) {
    try {
      // claim_ai_flow_runs already bumped attempt_count when it leased this run;
      // give it back so deferring while paused doesn't drain the retry budget
      // (otherwise a transient failure right after unpause could dead-letter).
      await updateRun(supabase, run.id, {
        status: "queued",
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
    } catch (e) {
      console.error("executeRun defer-paused updateRun", e);
    }
    await telemetryRecord(supabase, "ai_flow_run_deferred_paused", {
      run_id: run.id,
      business_id: run.business_id
    });
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_run_deferred_paused",
      message: "Run deferred: business is paused (kill switch)",
      payload: { run_id: run.id, flow_id: run.flow_id }
    });
    return;
  }

  const { data: flowRow, error: flowErr } = await supabase
    .from("ai_flows")
    .select("name, definition, enabled, deleted_at")
    .eq("id", run.flow_id)
    .maybeSingle();
  if (flowErr) throw new Error(`load flow: ${flowErr.message}`);
  const flow = flowRow as {
    name?: string | null;
    definition?: unknown;
    enabled?: boolean;
    deleted_at?: string | null;
  } | null;
  // Owner disabled the flow after this run was queued (or mid-flight): stop.
  // Disabling must halt already-queued/approval-resumed runs, not just new
  // triggers, so they can't keep sending SMS / browsing / calling integrations.
  // EXCEPTION: test runs ("Test with a contact") execute on DISABLED flows by
  // design, testing a draft before switching it on is the point, and every
  // side-effecting action is simulated anyway. Soft-deleted flows (deleted_at
  // set) cancel either way, matching the old hard-delete "row missing" path
  // so a queued Test run cannot keep executing after the owner deleted it.
  // A missing flow row also cancels either way.
  const softDeleted = Boolean(flow?.deleted_at);
  if (
    !flow ||
    softDeleted ||
    (!flow.enabled && !isTestModeTrigger(asRecord(run.context.trigger)))
  ) {
    try {
      // Free the trigger's dedupe slot before canceling: if the owner
      // re-enables the flow while the scheduled occurrence is still due or
      // the email message is still inside the poll lookback, it can fire
      // again instead of being silently swallowed by the unique
      // (flow_id, dedupe_key) index. Email runs also leave an evaluation
      // marker that would skip the message on later polls, clear it too.
      const { data: dkRow } = await supabase
        .from("ai_flow_runs")
        .select("dedupe_key")
        .eq("id", run.id)
        .maybeSingle();
      const dedupeKey = (dkRow as { dedupe_key?: string | null } | null)?.dedupe_key;
      // A recovery run canceled here keeps its markers unless they are
      // stripped too: the key is freed below, but the markers alone make
      // the planner treat the step as already_recovered on a later apply.
      const isRecoveryRun =
        asRecord(run.context.vars)[SKIP_IF_BOOKED_RECOVERY_VAR] === "1";
      // Never release the claim after a send: if this recovery run may
      // already have sent a listed step, keep the dedupe key and the
      // markers, or a later re-apply sends the step a second time.
      const recoveryStepsToCheck = isRecoveryRun
        ? parseRecoveryStepIndexes(asRecord(run.context.vars))
        : null;
      const sendMayHaveHappened =
        recoveryStepsToCheck !== null &&
        (await recoverySendMayHaveHappened(supabase, run, recoveryStepsToCheck));
      await updateRun(supabase, run.id, {
        status: "canceled",
        last_error: softDeleted ? "flow deleted" : "flow disabled",
        claimed_at: null,
        ...(sendMayHaveHappened ? {} : { dedupe_key: null }),
        ...(isRecoveryRun && !sendMayHaveHappened ? { context: releaseRecoveryClaim(run.context) } : {})
      });
      if (sendMayHaveHappened) {
        // The run has not executed yet (current_step is the initial
        // cursor), so log the first listed recovery step, not the cursor.
        const firstStep =
          recoveryStepsToCheck !== null && recoveryStepsToCheck.size > 0
            ? Math.min(...recoveryStepsToCheck)
            : run.current_step;
        await logRecoveryClaimKept(supabase, run, firstStep);
      }
      if (dedupeKey?.startsWith("email:")) {
        await supabase
          .from("ai_flow_email_seen")
          .delete()
          .eq("flow_id", run.flow_id)
          .eq("message_id", dedupeKey.slice("email:".length));
      }
    } catch (e) {
      console.error("executeRun cancel-disabled updateRun", e);
    }
    await telemetryRecord(supabase, "ai_flow_run_canceled_disabled", {
      run_id: run.id,
      business_id: run.business_id
    });
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_run_canceled_disabled",
      message: softDeleted
        ? "Run canceled: flow was soft-deleted after the run was queued"
        : "Run canceled: flow was disabled after the run was queued",
      payload: { run_id: run.id, flow_id: run.flow_id, soft_deleted: softDeleted }
    });
    return;
  }
  const definition = flow.definition;
  if (!isExecutableDefinition(definition)) {
    await failRun(supabase, run, "flow definition is missing or invalid");
    return;
  }
  const def: AiFlowDefinition = definition;
  // Whether ANY step in this flow authors its own customer_called
  // handling (a branch arm or `when` that explicitly equals the sentinel).
  // Computed once per claim: when true the platform gate below stays out
  // entirely and the flow author's branch owns the call.
  const flowHandlesCalled = flowHandlesCustomerCalled(def);

  const testMode = isTestModeTrigger(asRecord(run.context.trigger));
  const debugLevel = resolveDebugLevel(def.options, Date.now());
  const storedCaptureBytes = run.context.debugCaptureBytes;
  const debugAttemptSeq = debugLevel === "max" ? nextDebugAttemptSeq(run.context.debugAttemptSeq) : undefined;
  const scope: Scope = {
    vars: asRecord(run.context.vars),
    trigger: asRecord(run.context.trigger),
    // `screens` is the legacy one-shot path. `max` uses attempt folders and
    // must not also write the overwriting step-N.jpg debug objects.
    captureScreenshots: debugLevel === "screens",
    debugLevel,
    debugCaptureBytes: typeof storedCaptureBytes === "number" ? storedCaptureBytes : 0,
    ...(debugAttemptSeq ? { debugAttemptSeq } : {}),
    dealsInLeadPhone: flowDealsInLeadPhone(def),
    // A test run must finish in seconds: its sends are simulated anyway, so
    // the business-hours gate (which would defer the run to the next open
    // slot) is skipped entirely.
    ...(def.timeWindow && !testMode ? { timeWindow: def.timeWindow } : {}),
    definition: def,
    compiledCache: {}
  };
  // asRecord copied the vars. Alert stamps and the follow-up have to land
  // on the object buildContext persists.
  run.context.vars = scope.vars;
  if (testMode) scope.testMode = true;
  // The wait-sequence hold marker describes only the repark this claim
  // woke from (the worker set it when it parked the run right before a
  // held lead-facing send, so an extension reply could move that claim).
  // Clear it in scope on every claim: the first context persist drops it
  // from the row, so a later park (a wait, a sleep) never carries a stale
  // marker an extension could mistake for a held send. Early returns
  // above persist no context, so a run deferred before this point keeps
  // its marker and its held claim together.
  delete scope.vars[WAIT_SEQUENCE_HOLD_VAR];
  if (scope.debugAttemptSeq) {
    run.context.debugAttemptSeq = scope.debugAttemptSeq;
    await persistDebugCounters(supabase, run, scope);
  }
  // The owner's free-text answer to a modify-capable approval gate, so the
  // step we rewound to can act on it (a drafting run_agent reads it as
  // {{vars.approval_note}}). Reflected from context on every claim rather
  // than written once, so it is present for the redraft pass and empty again
  // on a plain approve.
  {
    const appr = asRecord(run.context.approval);
    const note = typeof appr.note === "string" ? appr.note.trim() : "";
    scope.vars[APPROVAL_NOTE_VAR] = note;
  }
  if (typeof flow.name === "string" && flow.name.trim()) scope.flowName = flow.name.trim();
  // Default the claim sentinel to "none" so a claim-gated step
  // (when: { var: "claimed_agent", notEquals: "none" }) stays CLOSED until a
  // route_to_team actually records a claim, an absent var would otherwise trim
  // to "" and spuriously satisfy notEquals. Only seed when missing so a resume
  // (route_to_team waits across invocations) never clobbers a real claim that
  // was already persisted into run.context.vars.
  if (scope.vars.claimed_agent === undefined) {
    scope.vars.claimed_agent = "none";
  }
  // Same seeding rule for the claimer's phone ("none") and stated ETA ("0"):
  // closed/zero until a route_to_team actually records a claim, never
  // clobbering a persisted claim on resume.
  if (scope.vars.claimed_agent_phone === undefined) {
    scope.vars.claimed_agent_phone = "none";
  }
  if (scope.vars.claimed_agent_eta_minutes === undefined) {
    scope.vars.claimed_agent_eta_minutes = "0";
  }
  // Same rule for the business's lead-source display names: a tenant that
  // sets one (tenant A: ReferralExchange shows as "Realestateagents.com")
  // has it seeded into the run vars once, so every render path in the run
  // reads the same map without its own database read. Only seed when
  // missing, so a resume keeps the value already persisted into
  // run.context.vars. A failed read leaves the var unset and the run keeps
  // the built-in spelling.
  if (scope.vars[LEAD_SOURCE_DISPLAY_NAMES_VAR] === undefined) {
    const displayNames = await readLeadSourceDisplayNames(supabase, run.business_id);
    if (displayNames) {
      scope.vars[LEAD_SOURCE_DISPLAY_NAMES_VAR] = JSON.stringify(displayNames);
    }
  }
  // Same rule for a calendar guest: "none" / "" until a per-guest enqueue
  // wrote this run's attendee, so a phone-vs-email branch stays closed on
  // every other run and a resume keeps the guest already stored.
  seedCalendarGuestVars(scope.vars);
  // Engine-provided {{vars.group_lead_phone}}: in a group-text trigger (e.g. a
  // referral service's intro thread) the lead's number never appears in the
  // message TEXT, it's the one thread participant who is neither the sender
  // (the service) nor any of the business's own numbers. Seeded once at run
  // start ("" for non-group triggers or an ambiguous roster) and persisted via
  // buildContext like every other var, so parks/resumes never recompute it.
  // Two safety gates, both required:
  //   - GROUP threads only (3+ participants, the same > 2 rule the inbound
  //     webhook stamps trigger.group with): a 1:1 thread always has a
  //     two-number roster, and an empty/unparseable trigger.from there would
  //     otherwise leave the customer as the sole "group lead".
  //   - The sender must be PINNED by a from_matches trigger condition
  //     (senderPinnedByFromMatches): "roster minus sender minus us = the lead"
  //     only holds when the author declared who the sender is. Without a pin
  //     the sender could BE the lead, and the remainder would be the referral
  //     service, a mis-target this var must never carry.
  if (scope.vars.group_lead_phone === undefined) {
    const participants = Array.isArray(scope.trigger.participants)
      ? scope.trigger.participants
      : [];
    const from = typeof scope.trigger.from === "string" ? scope.trigger.from : "";
    let pinned = false;
    if (participants.length > 2 && from) {
      const triggers = flowTriggers(def);
      // from_matches saved-person refs resolve to live identity values, same
      // as trigger evaluation. Resolution failure fails CLOSED (no pin, var
      // seeds ""), a lookup blip must never mislabel a lead.
      let refValues: ReadonlyMap<string, string[]> | undefined;
      const refConds = triggers
        .filter((t): t is SmsTrigger => t.channel === "sms")
        .flatMap((t) => t.conditions)
        .filter((c) => c.type === "from_matches" && c.ref);
      if (refConds.length > 0) {
        try {
          refValues = await resolveFromMatchesRefValues(supabase, run.business_id, refConds);
        } catch (e) {
          console.error("group_lead_phone ref resolution", e);
        }
      }
      pinned = senderPinnedByFromMatches(triggers, from, refValues);
    }
    scope.vars.group_lead_phone = pinned
      ? groupLeadPhone(participants, [
          from,
          typeof scope.trigger.to === "string" ? scope.trigger.to : "",
          ...(await businessSelfNumbers(supabase, run.business_id))
        ])
      : "";
  }
  // Engine-provided {{vars.contact_language}}: the language this person is
  // known to speak ("en"/"es", "" when unknown), so a flow can pick the right
  // copy WITHOUT the owner having to tell it. Seeded from the triggering
  // sender when the trigger has one; an intake flow whose lead phone only
  // appears mid-run gets it refreshed by its upsert_customer step instead.
  // Persisted via buildContext like every other var, so a park/resume keeps
  // whatever the run has learned.
  // Follow-up cadence street: a fresh cadence run for a portal lead carries
  // lead_address "not given" while the intake run for the same lead already
  // holds the street, so the owner call summary prints no Address line.
  // Inherit the street from the newest prior run for the same lead, but
  // only for flows that place calls or run a follow-up cadence, and only
  // when this run holds no real street yet. A resume never clobbers a
  // street the run already stored, and a read failure fails open to no
  // inheritance. Persisted via buildContext like every other var, so the
  // call briefing, the cadence texts, and the voice-bridge owner summary
  // (which reads the live run vars at hangup) all see it. The identity is
  // resolved from vars, the filed contact id, or a contact-event trigger,
  // and the inherit re-runs mid-claim (see the per-step boundary below)
  // when extract_text or set_vars first names the lead, so a same-claim
  // extract_text then r1_call is covered. Never overwrites a real street
  // already set.
  // The vars identity the inherit was last attempted with. The mid-claim
  // re-run below only fires when new identity appears.
  let lastInheritVarsKey = "";
  const inheritVarsKey = (): string => {
    const phone = typeof scope.vars.lead_phone === "string" ? scope.vars.lead_phone : "";
    const email = typeof scope.vars.lead_email === "string" ? scope.vars.lead_email : "";
    const contactId =
      typeof scope.vars.__lead_contact_id === "string" ? scope.vars.__lead_contact_id : "";
    return `${phone}\n${email}\n${contactId}`;
  };
  if (!testMode && flowHasFollowUpCall(def) && runNeedsLeadAddress(scope.vars)) {
    lastInheritVarsKey = inheritVarsKey();
    const identity = await resolveLeadIdentityForInherit(
      supabase,
      run.business_id,
      scope.vars,
      scope.trigger
    );
    const inherited = await inheritLeadAddressFromPriorRuns(
      supabase,
      run.business_id,
      run.id,
      scope.vars,
      identity
    );
    if (inherited) scope.vars.lead_address = inherited;
  }
  if (scope.vars.contact_language === undefined) {
    const triggerFrom = typeof scope.trigger.from === "string" ? scope.trigger.from : "";
    const groupLead =
      typeof scope.vars.group_lead_phone === "string" ? scope.vars.group_lead_phone : "";
    const languageE164 = groupLead || triggerFrom;
    scope.vars.contact_language = languageE164
      ? await readContactLanguageValue(supabase, run.business_id, languageE164)
      : "";
  }
  // Recipient clock for the whole run: the contact's stored zone, read at
  // claim start from the same contacts row the language comes from, then
  // refreshed at every step boundary when a phone key first appears (an
  // intake or webhook run often extracts the lead phone only mid-claim),
  // with the same inference from the lead address and the phone's area
  // code on every path: a weak stored zone is overridden by a unique
  // inference, an owner or contact_said zone always wins, and an ambiguous
  // inference sets candidate zones. Keys in order: the lead phone already
  // in vars (a resumed run), the group-lead phone, then the trigger sender.
  // A flow whose recipient is only named by a contact ref (no phone
  // anywhere yet) falls back to that ref's row once the flattened steps
  // are computed below, with the same inference run on the ref's stored
  // zone and phone. A read failure leaves the zone unset and the business
  // zone decides; it never fails the claim.
  // An extract that finds no number publishes a no-value spelling (see
  // sanitizeExtractedPhone and the shared EMPTY_PHONE_VALUES set) into
  // lead_phone; it names no contact, so it must not count as a phone key.
  // Otherwise the mid-claim refresh looks "n/a" up, finds no row, and
  // clears a zone already loaded from trigger.from or a toRef contact.
  // The same shared set gates every phone-value read, so the worker and
  // the extractor can never disagree about what "no value" means again.
  const phoneKeyValue = (v: unknown): string => {
    if (typeof v !== "string") return "";
    const t = v.trim();
    return isEmptyPhoneValue(t) ? "" : t;
  };
  const contactPhoneKey = (): string => {
    const leadPhone = phoneKeyValue(scope.vars.lead_phone);
    const groupLead = phoneKeyValue(scope.vars.group_lead_phone);
    const triggerFrom = phoneKeyValue(scope.trigger.from);
    return leadPhone || groupLead || triggerFrom;
  };
  // The phone key the recipient clock was loaded for, so the step loop can
  // tell a newly appeared phone from the one the claim started with.
  let contactZonePhoneKey = "";
  {
    const contactKey = contactPhoneKey();
    if (contactKey) {
      contactZonePhoneKey = contactKey;
      const state = await readContactLanguageState(supabase, run.business_id, contactKey);
      await applyContactTimezoneInference(
        supabase,
        run.business_id,
        scope,
        state.timezone,
        state.timezoneSource,
        contactKey,
        { exists: state.exists, primaryE164: state.primaryE164, readError: state.readError }
      );
    }
  }
  // The lead address the recipient clock was inferred for, alongside the
  // phone key above: an extract mid-claim can set or change the address,
  // and the step loop must re-run the inference when either one changes.
  let contactZoneAddressKey = leadAddressFromVars(scope.vars) ?? "";
  // Run location clock: a sheet-enqueued clinic lead carries the clinic's
  // business_locations id on the trigger (clinic_location_id, stamped by the
  // clinic poller/webhook from clinic_sheet_targets). The row's zone is the
  // location step of the run's clock, contact first, then this, then the
  // business. A missing row or blank zone leaves it unset and the business
  // zone decides; it never fails the claim.
  scope.runLocationTimezone = await resolveRunLocationTimezone(
    supabase,
    run.business_id,
    scope.trigger
  );
  // Resolve (and self-heal) the business's dedicated AI mailbox up front so every
  // outbound email sends AS the coworker, never the platform identity, and so
  // flows can reference {{coworker.email}} in templates.
  const mailbox = await ensureMailboxIdentity(supabase, run.business_id);
  scope.coworker = { email: mailbox.address };
  // Relative-date tokens ({{now.*}}) in the business timezone, so a step can
  // template a follow-up like "tomorrow afternoon" without hard-coding dates.
  // The same row read also fixes how bare phone digits are interpreted for
  // the whole run (scope.phoneCountry): a Mexican tenant's 10-digit leads
  // must read as +52, not as a random US number. A read failure falls back
  // to "US", the do-nothing default.
  try {
    const { data: bizRow } = await supabase
      .from("businesses")
      .select("timezone, phone")
      .eq("id", run.business_id)
      .maybeSingle();
    const biz = bizRow as { timezone?: string | null; phone?: string | null } | null;
    const businessZone = typeof biz?.timezone === "string" ? biz.timezone.trim() : "";
    scope.businessTimezone = businessZone || undefined;
    scope.now = buildNowScope(Date.now(), biz?.timezone ?? null);
    scope.phoneCountry = businessDefaultPhoneCountry({
      phone: biz?.phone ?? null,
      timezone: biz?.timezone ?? null
    });
  } catch (e) {
    console.error("executeRun buildNowScope", e);
    scope.now = buildNowScope(Date.now(), null);
    scope.phoneCountry = "US";
  }
  const approval = asRecord(run.context.approval);
  // route_to_team state: tried[], the currently-offered agent, and last_event
  // (claim/reject/timeout) stamped by the inbound webhook / escalation sweep.
  const routing = asRecord(run.context.routing);

  // Branch arms are stored nested but the run state machine is a flat integer
  // cursor, so execute over the deterministic flattened order (see
  // _shared/ai_flows/branching.ts). For flows without branch steps this is
  // exactly def.steps, index for index.
  const flat = flattenSteps(def.steps);

  // Flat step indexes whose send_sms step is lead-facing: the first-touch
  // lookup counts only those as a first touch on the lead, so a done
  // internal teammate text does not consume the lead's first text.
  // Computed from the current definition each claim, so a flow edited
  // while the run waited uses the new layout (same as the resume marker).
  const leadFacingSmsStepIndexes = new Set<number>();
  flat.forEach((s, i) => {
    if (isLeadFacingSmsStep(s.step)) leadFacingSmsStepIndexes.add(i);
  });
  scope.leadFacingSmsStepIndexes = leadFacingSmsStepIndexes;

  // The booking precheck gate (options.skipIfBooked, default true). A flow
  // that opts out never runs the check and never jumps or suppresses on a
  // booking. A recovery run (skip_if_booked.ts) is exempt too: it replays
  // only steps the original run already skipped, so re-checking would
  // re-skip the very sends it exists to deliver.
  const bookingPrecheckApplies = bookingPrecheckAppliesForRun(def, scope.vars);
  // Booking link click check before mark Inactive (options
  // .checkBookingLinkBeforeInactive, default on): derived once per claim
  // like the booking precheck, so runStep never re-reads the definition.
  scope.bookingLinkCheckApplies = bookingLinkCheckAppliesForRun(def);
  // The flow's lead-facing quiet hours for the one extra booking link
  // text: the first lead-facing send_sms step that carries quietHours. A
  // flow with none falls back to its flow time window in the nudge.
  for (const [i, entry] of flat.entries()) {
    if (!leadFacingSmsStepIndexes.has(i)) continue;
    const entryStep = entry.step;
    if (entryStep.type === "send_sms" && entryStep.quietHours) {
      scope.flowQuietHours = entryStep.quietHours;
      break;
    }
  }
  // Flat step indexes this run may send. Null on a normal run (every step
  // may send); on a recovery run, only the listed already_booked steps.
  const recoverySteps = parseRecoveryStepIndexes(scope.vars);
  // The flat cursor is only meaningful against the definition it was written
  // for. Every park stamps the step ID it points at (RESUME_STEP_ID_VAR); if
  // the flow was edited while this run waited, relocate to that step in the
  // new layout instead of executing whatever now sits at the stale index
  // (which once re-sent a lead the greeting + two nudges back-to-back).
  const resumeMarker = scope.vars[RESUME_STEP_ID_VAR];
  const resolvedIndex = resolveResumeIndex(
    flat,
    run.current_step,
    typeof resumeMarker === "string" ? resumeMarker : null
  );
  if (resolvedIndex === null) {
    // The step this run parked on no longer exists in the edited flow,
    // stopping cleanly beats guessing (and re-sending) from a wrong index.
    // A recovery run canceled here frees its claim too, or a later
    // re-apply refuses the step as already_recovered even though nothing
    // was sent; a normal run keeps its occurrence dedupe key.
    // Never release the claim after a send: if this recovery run may
    // already have sent a listed step, keep the dedupe key and the
    // markers, or a later re-apply sends the step a second time.
    const sendMayHaveHappened =
      recoverySteps !== null &&
      (await recoverySendMayHaveHappened(supabase, run, recoverySteps));
    await updateRun(supabase, run.id, {
      status: "canceled",
      last_error:
        "The flow was edited while this run was waiting and the step it parked on no longer exists, so the run was stopped to avoid sending the wrong messages.",
      claimed_at: null,
      ...(recoverySteps !== null && !sendMayHaveHappened
        ? { dedupe_key: null, context: releaseRecoveryClaim(run.context) }
        : {})
    });
    if (sendMayHaveHappened) {
      await logRecoveryClaimKept(supabase, run, run.current_step);
    }
    await telemetryRecord(supabase, "ai_flow_run_canceled_definition_changed", {
      run_id: run.id,
      business_id: run.business_id,
      step_index: run.current_step
    });
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_run_canceled_definition_changed",
      message: "Run stopped: flow edited mid-run and its parked step was removed",
      payload: { run_id: run.id, flow_id: run.flow_id, step_index: run.current_step }
    });
    return;
  }
  if (resolvedIndex !== run.current_step) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_run_resume_remapped",
      message: `Run resume relocated from step index ${run.current_step} to ${resolvedIndex} after a flow edit`,
      payload: { run_id: run.id, flow_id: run.flow_id, from: run.current_step, to: resolvedIndex }
    });
  }

  // Recovery run (options.skipIfBooked recovery): the step id recorded at
  // plan time must still sit at each listed index. A flow edit between
  // --apply and this tick must not redirect the replay onto a different
  // step, and a recovery run with no step-id record at all is refused the
  // same way (fail closed), stopping cleanly beats sending the wrong step.
  if (recoverySteps !== null) {
    const stepIds = parseRecoveryStepIds(scope.vars);
    const mismatch = [...recoverySteps].find((idx) => {
      const want = stepIds?.get(idx);
      return want === undefined || flat[idx]?.step.id !== want;
    });
    if (mismatch !== undefined) {
      const want = stepIds?.get(mismatch);
      // The recovery markers are stripped from the run below, so read the
      // original run id and the step id first: without them the cancel is
      // untraceable (the run no longer says which original run or step it
      // was recovering). Both are recorded on the telemetry and system_logs
      // payloads for the same reason.
      const originalRunId =
        typeof scope.vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] === "string"
          ? (scope.vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] as string)
          : null;
      const stepId = want ?? null;
      // Free the claim (dedupe_key null, markers stripped) so a later
      // re-apply can retry the step once the flow is fixed; a canceled run
      // that kept the key would refuse every re-apply as already recovered.
      // Never release the claim after a send: if this recovery run may
      // already have sent a listed step, keep the dedupe key and the
      // markers, or a later re-apply sends the step a second time.
      const sendMayHaveHappened = await recoverySendMayHaveHappened(
        supabase,
        run,
        recoverySteps
      );
      await updateRun(supabase, run.id, {
        status: "canceled",
        last_error:
          want === undefined
            ? `Recovery step ${mismatch} has no recorded step id, so the run was stopped instead of sending a step it cannot verify.`
            : `Recovery step ${mismatch} changed since the recovery was planned (expected step ${want}, found ${flat[mismatch]?.step.id ?? "(no step at that index)"}), so the run was stopped instead of sending the wrong step.`,
        claimed_at: null,
        ...(sendMayHaveHappened
          ? {}
          : { dedupe_key: null, context: releaseRecoveryClaim(run.context) })
      });
      if (sendMayHaveHappened) {
        await logRecoveryClaimKept(supabase, run, mismatch);
      }
      await telemetryRecord(supabase, "ai_flow_run_canceled_recovery_step_changed", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: mismatch,
        original_run_id: originalRunId,
        step_id: stepId
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_run_canceled_recovery_step_changed",
        message: `Recovery run stopped: step ${mismatch} changed since planning`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: mismatch,
          original_run_id: originalRunId,
          step_id: stepId
        }
      });
      return;
    }
    // A listed step must also sit on the active branch path in this run's
    // own vars (cloned from the original run, which took that arm). A
    // missing or changed branch choice means the original never reached
    // this step under the current definition: cancel loudly instead of
    // recording branch_not_taken and finishing done, which would silently
    // send nothing. The cancel also frees the dedupe key (dedupe_key null,
    // recovery marker vars stripped), so a later re-apply can retry the
    // step once the flow is fixed; a canceled run that kept the key would
    // refuse every re-apply as already recovered.
    const offPath = [...recoverySteps].find((idx) => {
      const entry = flat[idx];
      return (
        entry !== undefined &&
        entry.branchPath.length > 0 &&
        !isOnActivePath(entry.branchPath, scope.vars)
      );
    });
    if (offPath !== undefined) {
      // The recovery markers are stripped from the run below, so read the
      // original run id and the step id first: without them the cancel is
      // untraceable (the run no longer says which original run or step it
      // was recovering). Both are recorded on the telemetry and system_logs
      // payloads for the same reason.
      const originalRunId =
        typeof scope.vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] === "string"
          ? (scope.vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] as string)
          : null;
      const stepId = stepIds?.get(offPath) ?? null;
      // Never release the claim after a send: if this recovery run may
      // already have sent a listed step, keep the dedupe key and the
      // markers, or a later re-apply sends the step a second time.
      // Otherwise free the claim (dedupe_key null, markers stripped) so a
      // later re-apply can retry the step once the flow is fixed; a
      // canceled run that kept the key would refuse every re-apply as
      // already recovered.
      const sendMayHaveHappened = await recoverySendMayHaveHappened(
        supabase,
        run,
        recoverySteps
      );
      await updateRun(supabase, run.id, {
        status: "canceled",
        last_error: `Recovery step ${offPath} is not on the active branch path (the branch choice is missing or changed since the recovery was planned), so the run was stopped instead of sending a step the original run never reached.`,
        claimed_at: null,
        ...(sendMayHaveHappened
          ? {}
          : { dedupe_key: null, context: releaseRecoveryClaim(run.context) })
      });
      if (sendMayHaveHappened) {
        await logRecoveryClaimKept(supabase, run, offPath);
      }
      await telemetryRecord(supabase, "ai_flow_run_canceled_recovery_step_off_path", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: offPath,
        original_run_id: originalRunId,
        step_id: stepId
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_run_canceled_recovery_step_off_path",
        message: `Recovery run stopped: step ${offPath} is not on the active branch path`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: offPath,
          original_run_id: originalRunId,
          step_id: stepId
        }
      });
      return;
    }
  }

  // Contact-ref fallback for the recipient clock: only when no phone key
  // names the contact (no lead_phone, group_lead_phone or trigger.from). A
  // phone key always wins over a ref, a ref is only a stand-in for a
  // recipient the run knows by saved contact alone. Use the first send_sms
  // step pointing at a saved contact at or after the resume index, on the
  // active branch path: never an earlier step, and never a step in an
  // untaken branch arm, which cannot name the recipient of the sends still
  // to come. Run the same inference the claim start runs on the ref's
  // stored zone and phone, and nothing else: the recipient is a fixed
  // saved contact, so the run's lead address must not feed the inference
  // or be persisted onto their row. A weak stored zone is overridden by a
  // unique area-code inference, and an ambiguous inference sets candidate
  // zones instead of leaving the send to fall through to the step
  // literal, the location, or the business clock. The fallback never
  // runs while a phone key exists: a phone key names the recipient even
  // when its row has no stored zone, so the toRef contact's clock is never
  // borrowed while one exists (#2262). Best-effort, like the phone-key
  // read: no such step leaves the zone unset, and the location, then the
  // business clock decides.
  if (!contactPhoneKey()) {
    const ref = findActiveContactRefStep(flat, resolvedIndex, scope.vars);
    if (ref) {
      try {
        const hit = await resolveContactRef(supabase, run.business_id, ref);
        if (hit) {
          // The ref row exists (it was just resolved), so the persist is
          // an update, never an insert; when the ref is an employee with
          // no contacts row, the update is a silent no-op. The address
          // override is null: the saved contact is inferred only from
          // their own stored zone and phone, never from the run's lead
          // address.
          await applyContactTimezoneInference(
            supabase,
            run.business_id,
            scope,
            hit.timezone ?? null,
            hit.timezoneSource ?? null,
            hit.phone,
            { exists: true, primaryE164: hit.phone },
            null
          );
        }
      } catch (e) {
        console.error("executeRun contact-ref timezone", e);
      }
    }
  }

  /**
   * Stamp the step ID the given index points at into the run vars, so the
   * `current_step` write that follows carries its own remap anchor. Must be
   * called with the SAME index the write persists, a mismatched pair would
   * relocate a resume onto an already-executed step.
   */
  const stampResumeMarker = (i: number) => {
    scope.vars[RESUME_STEP_ID_VAR] = resumeMarkerFor(flat, i);
  };

  let index = resolvedIndex;
  while (index < flat.length) {
    const { step, branchPath } = flat[index];
    // Cooperative owner cancel: the dashboard "Stop this run" flips the row to
    // `canceled` while we hold the claim. Re-read the live status at the TOP
    // of every iteration (before branch-skip bookkeeping too, so a long skip
    // chain can't march to `done`) so a stopped run quits at the next step
    // boundary, the step already in flight completes, nothing after it runs.
    // Every updateRun below is additionally status-guarded, so even a cancel
    // that lands mid-step can never be overwritten, this check is what stops
    // the remaining SIDE EFFECTS, the guard is what protects the STATE. A
    // read failure proceeds (cancel stays best-effort; the write guard holds).
    try {
      const { data: liveRow } = await supabase
        .from("ai_flow_runs")
        .select("status")
        .eq("id", run.id)
        .maybeSingle();
      if ((liveRow as { status?: string } | null)?.status === "canceled") {
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
    } catch (e) {
      console.error("executeRun cancel check", e);
    }
    // Refresh the recipient clock when the phone key or the lead address
    // changes mid-claim: an intake or webhook run extracts the lead phone
    // in an earlier step, and a later extract can set or change the lead
    // address, and the send after it must use the new lead clock, not the
    // clock the claim started with. A missing row and a swallowed read
    // error answer the same way, and the main mid-claim case is a new lead
    // with no row yet, so a missing zone clears the old one instead of
    // leaving the previous key's zone in place. The refresh always runs
    // the same inference the claim start runs on the new key's stored
    // zone: a weak stored zone (area_code, address, location, import, or
    // none) is overridden by a unique address or area-code inference, an
    // owner or contact_said zone always wins, and an ambiguous inference
    // sets candidate zones, so a split area code defers on the multi-zone
    // intersection; only when inference finds nothing does the send fall
    // through to the location, then the business clock. Copying the stored
    // zone straight through would clock the send on a zone the claim start
    // would have replaced. The keys are remembered so a settled phone and
    // address cost no re-read.
    {
      const key = contactPhoneKey();
      const address = leadAddressFromVars(scope.vars) ?? "";
      if (key && (key !== contactZonePhoneKey || address !== contactZoneAddressKey)) {
        contactZonePhoneKey = key;
        contactZoneAddressKey = address;
        try {
          const state = await readContactLanguageState(supabase, run.business_id, key);
          // The helper owns both scope fields: whichever it does not set,
          // it clears, so the previous key's zone or candidates cannot leak
          // into the new key's decision.
          await applyContactTimezoneInference(
            supabase,
            run.business_id,
            scope,
            state.timezone,
            state.timezoneSource,
            key,
            { exists: state.exists, primaryE164: state.primaryE164, readError: state.readError }
          );
        } catch (e) {
          console.error("executeRun contact timezone refresh", e);
        }
      }
    }
    // Follow-up cadence street, mid-claim re-run: a run that started with
    // empty vars (a contact-event trigger carries no vars) only learns the
    // lead phone or email when extract_text or set_vars runs. When new
    // identity appears and the run still holds no real street, inherit
    // again from the newest prior run for that lead. The claim-start call
    // above is the first attempt; this one covers a same-claim
    // extract_text then r1_call. Never overwrites a real street.
    if (
      !testMode &&
      flowHasFollowUpCall(def) &&
      runNeedsLeadAddress(scope.vars) &&
      inheritVarsKey() !== lastInheritVarsKey
    ) {
      lastInheritVarsKey = inheritVarsKey();
      const identity = await resolveLeadIdentityForInherit(
        supabase,
        run.business_id,
        scope.vars,
        scope.trigger
      );
      const inherited = await inheritLeadAddressFromPriorRuns(
        supabase,
        run.business_id,
        run.id,
        scope.vars,
        identity
      );
      if (inherited) scope.vars.lead_address = inherited;
    }
    // File the lead as soon as the run knows a name and a phone or email.
    // The flow's own upsert step is often hours later, and a follow-up
    // command cannot find a person who has no contact row. This write does
    // not text anyone. A test run must not create a real contact.
    if (!scope.testMode) {
      try {
        const sight = await saveLeadOnFirstSight(supabase, {
          businessId: run.business_id,
          vars: scope.vars,
          isStaff: async (phone) => {
            const check = await staffNumberCheck(supabase, run.business_id, [phone], null);
            if (check.readFailed) throw new Error("staff lookup failed");
            return check.staff;
          }
        });
        if (sight.kind === "error") console.error("save lead on first sight", sight.message);
      } catch (e) {
        console.error("save lead on first sight", e);
      }
    }
    // Recovery run (options.skipIfBooked recovery): only the listed
    // already_booked steps send. Every other step is recorded skipped and
    // never runs, so a notify_owner or post-goal step the original run
    // already fired is not replayed. This check runs before the branch
    // check, so on a recovery run every step outside the recovery list is
    // recorded recovery_not_included regardless of branch state.
    if (recoverySteps !== null && !recoverySteps.has(index)) {
      await recordStep(supabase, run, index, step, "skipped", {
        skipped: RECOVERY_NOT_INCLUDED_SKIP
      });
      index += 1;
      stampResumeMarker(index);
      await updateRun(supabase, run.id, {
        current_step: index,
        context: buildContext(scope, approval, routing)
      });
      continue;
    }
    // A step under an untaken (or not-yet-evaluated) branch arm never runs,
    // recorded "skipped" like a when_unmet skip, so run history shows every
    // path with the untaken ones greyed.
    if (branchPath.length > 0 && !isOnActivePath(branchPath, scope.vars)) {
      await recordStep(supabase, run, index, step, "skipped", { skipped: "branch_not_taken" });
      index += 1;
      stampResumeMarker(index);
      await updateRun(supabase, run.id, {
        current_step: index,
        context: buildContext(scope, approval, routing)
      });
      continue;
    }
    // Post-extraction lead-dedupe gate (options.dedupeLeadRuns, once per run,
    // before the FIRST outward touch): if an EARLIER non-failed run of this
    // flow already handled the same person (extracted lead_phone/lead_email,
    // contact-expanded), and, when both runs carry a lead_address, the same
    // property, this run is a re-trigger of a lead someone already owns
    // (realtor.com "Repeat inquiry" relays, Jennifer Phillips Jul 19 2026).
    // Cancel it before it emails/texts anyone or re-offers the lead to the
    // team. Fails OPEN on lookup trouble; test runs are never gated.
    const referralOpts = flowReferralOptions(def);
    if (
      COMM_STEP_TYPES.has(step.type) &&
      !scope.testMode &&
      recoverySteps === null &&
      scope.vars[LEAD_DEDUPE_VAR] !== "1" &&
      (flowDedupesLeadRuns(def) || referralOpts.fields.length > 0) &&
      // A step whose `when` guard is unmet skips inside runStep anyway,
      // don't spend the lookup on a message that won't send.
      (!step.when || evaluateStepCondition(step.when, scope))
    ) {
      // The marker rides scope.vars into every later context persist, so
      // later comm steps never re-pay the check.
      scope.vars[LEAD_DEDUPE_VAR] = "1";
      const leadDedupeVar = leadDedupeVarName(def);
      let isDuplicate = false;
      // When the flow names the fields, those fields plus the window are the
      // identity. The phone/email/address check has no window and treats
      // "none" and a city-only address as a person, which is how Brad Cole
      // (Oct 24 2026) was canceled against Heather (Oct 10). A HomeLight
      // referral id, when both runs have one, is the primary key inside
      // that same window.
      if (referralOpts.fields.length > 0) {
        const decision = referralDedupeDecision({
          vars: scope.vars,
          fields: referralOpts.fields,
          trigger: scope.trigger
        });
        // The text step can read an older alert that is still in the
        // correlation window. That identity is not this lead. Do not cancel
        // the run that the newest link just started.
        if (decision.mismatch) {
          await telemetryRecord(supabase, "ai_flow_run_duplicate_identity_mismatch", {
            run_id: run.id,
            business_id: run.business_id,
            flow_id: run.flow_id,
            step_index: index
          });
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "info",
            event: "ai_flow_run_duplicate_identity_mismatch",
            message:
              "Run kept: the extracted lead does not match the SMS that started this run, so it was not canceled as a duplicate",
            payload: {
              run_id: run.id,
              flow_id: run.flow_id,
              step_index: index,
              extracted_key: decision.extractedKey,
              triggering_key: decision.triggeringKey
            }
          });
        } else {
          isDuplicate = await findRecentReferralRun(supabase, {
            businessId: run.business_id,
            flowId: run.flow_id,
            identity: decision.identity,
            fields: referralOpts.fields,
            windowMinutes: referralOpts.windowMinutes,
            excludeRunId: run.id,
            referralId: decision.referralId
          });
        }
      } else if (flowDedupesLeadRuns(def)) {
        isDuplicate = await duplicateLeadRunExists(
          supabase,
          run.business_id,
          run.flow_id,
          run.id,
          {
            phone: scope.vars.lead_phone,
            email: scope.vars.lead_email,
            address: scope.vars.lead_address,
            // Optional flow-declared identity var, for a source that names the
            // lead before it hands over a phone or email.
            ...(leadDedupeVar
              ? { keyVar: { name: leadDedupeVar, value: scope.vars[leadDedupeVar] } }
              : {})
          }
        );
      }
      if (isDuplicate) {
        appendActionTaken(
          scope,
          "skipped, duplicate of an earlier run for this lead (nothing sent)"
        );
        // Record this and every remaining step as skipped so the dashboard
        // run view shows exactly what the dedupe saved the lead/team from.
        for (let i = index; i < flat.length; i += 1) {
          await recordStep(supabase, run, i, flat[i].step, "skipped", {
            skipped: "duplicate_lead"
          });
        }
        await updateRun(supabase, run.id, {
          status: "canceled",
          last_error: "duplicate lead: an earlier run of this flow already handled this person",
          claimed_at: null,
          context: buildContext(scope, approval, routing)
        });
        await telemetryRecord(supabase, "ai_flow_run_skipped_duplicate_lead", {
          run_id: run.id,
          business_id: run.business_id,
          flow_id: run.flow_id
        });
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_run_skipped_duplicate_lead",
          message:
            "Run canceled before any send: an earlier run of this flow already handled the same lead",
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
        });
        return;
      }
    }
    // Pre-send booking gate. Before an outward touch, and again when the
    // last check is older than 15 minutes, ask whether this lead already
    // has an appointment on a calendar the business reads. A hit in a flow
    // that watches appointment_booked jumps to that goal. A hit in any
    // other flow skips lead-facing sends (the owner is still notified).
    // Calendar-triggered runs are exempt: a reminder or a no-show follow-up
    // is about the appointment, not a pitch to book one. When the calendar
    // cannot be read, hold this message and retry for 30 minutes, then send.
    const precheckStamp = scope.vars[BOOKING_PRECHECK_VAR];
    const precheckStampMs = typeof precheckStamp === "string" ? Date.parse(precheckStamp) : NaN;
    const precheckFresh =
      Number.isFinite(precheckStampMs) &&
      Date.now() - precheckStampMs < BOOKING_PRECHECK_FRESH_MS;
    const calendarTriggered = scope.trigger.channel === "calendar";
    if (
      bookingPrecheckApplies &&
      COMM_STEP_TYPES.has(step.type) &&
      !scope.testMode &&
      !calendarTriggered &&
      !precheckFresh &&
      // A step whose `when` guard is unmet skips inside runStep anyway,
      // don't spend the platform round-trip on a message that won't send.
      (!step.when || evaluateStepCondition(step.when, scope))
    ) {
      const nowMs = Date.now();
      const bulkWait = await bulkCalendarBackoff(supabase, run, scope.trigger, nowMs);
      if (typeof bulkWait === "number") {
        const resumeIso = new Date(bulkWait).toISOString();
        stampResumeMarker(index);
        const held = await updateRun(supabase, run.id, {
          status: "queued",
          current_step: index,
          context: contextKeepingDripFields(buildContext(scope, approval, routing), run.context),
          earliest_claim_at: resumeIso,
          claimed_at: null,
          attempt_count: Math.max(0, run.attempt_count - 1)
        });
        if (!held) {
          await stoppedMidExecutionLog(supabase, run, index);
          return;
        }
        return;
      }
      const precheckStarted = Date.now();
      const read = await readBookingPrecheck(supabase, run, bulkWait === "probe");
      const precheckLatencyMs = Date.now() - precheckStarted;
      const decision = decideBookingPrecheckHold(read, bookingPrecheckHoldState(scope.vars, nowMs));
      applyBookingPrecheckHoldVars(scope.vars, decision, new Date(nowMs).toISOString());
      if (decision.action === "hold") {
        // Do not stamp a fresh "not booked" answer. The next claim rechecks.
        const resumeIso = new Date(decision.resumeAtMs).toISOString();
        stampResumeMarker(index);
        const held = await updateRun(supabase, run.id, {
          status: "queued",
          current_step: index,
          context: contextKeepingDripFields(buildContext(scope, approval, routing), run.context),
          earliest_claim_at: resumeIso,
          claimed_at: null,
          attempt_count: Math.max(0, run.attempt_count - 1)
        });
        if (!held) {
          await stoppedMidExecutionLog(supabase, run, index);
          return;
        }
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: decision.log.level,
          event: decision.log.event,
          message: decision.log.message,
          payload: {
            run_id: run.id,
            flow_id: run.flow_id,
            step_index: index,
            precheck_latency_ms: precheckLatencyMs,
            ...decision.log.payload
          }
        });
        return;
      }
      if (decision.log) {
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: decision.log.level,
          event: decision.log.event,
          message: decision.log.message,
          payload: {
            run_id: run.id,
            flow_id: run.flow_id,
            step_index: index,
            precheck_latency_ms: precheckLatencyMs,
            ...decision.log.payload
          }
        });
      }
    }
    if (
      bookingPrecheckApplies &&
      scope.vars[BOOKING_PRECHECK_BOOKED_VAR] === "1" &&
      COMM_STEP_TYPES.has(step.type) &&
      !scope.testMode &&
      !calendarTriggered
    ) {
      const goalIndex = findBookingGoalAhead(flat, index);
      if (goalIndex !== null) {
        const goalStep = flat[goalIndex].step as Extract<FlowStep, { type: "goal" }>;
        // Record the short-circuited steps exactly like jumpRunToGoal does,
        // so run history shows what the booking saved the lead from.
        for (let i = index; i < goalIndex; i += 1) {
          await recordStep(supabase, run, i, flat[i].step, "skipped", {
            skipped: GOAL_JUMP_SKIP,
            goal_step_id: goalStep.id,
            event: "appointment_booked"
          });
        }
        scope.vars[goalReachedVar(goalStep.id)] = "appointment_booked";
        index = goalIndex;
        stampResumeMarker(index);
        await updateRun(supabase, run.id, {
          current_step: index,
          context: buildContext(scope, approval, routing)
        });
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_booking_precheck_jumped",
          message:
            "The lead already had an upcoming booking on a calendar this business reads, so this run skipped its messages and jumped to its goal",
          payload: { run_id: run.id, flow_id: run.flow_id, from_step: run.current_step, to_step: index }
        });
        continue;
      }
      if (LEAD_FACING_PRECHECK_STEPS.has(step.type)) {
        await recordStep(supabase, run, index, step, "skipped", { skipped: ALREADY_BOOKED_SKIP });
        index += 1;
        stampResumeMarker(index);
        await updateRun(supabase, run.id, {
          current_step: index,
          context: buildContext(scope, approval, routing)
        });
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_booking_precheck_suppressed",
          message:
            "The lead already had an upcoming booking, so this step was not sent",
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index - 1 }
        });
        continue;
      }
    }
    // Event_end thread-activity gate (once per run, before the first
    // lead-facing text, only in flows triggered by a calendar event_end,
    // the no-show-recovery / post-appointment follow-up class): if the
    // recipient's thread has ANY activity since the appointment STARTED,
    // they texted in, or anyone (owner, AI worker, another flow) texted
    // them, the conversation is live, and a canned follow-up would re-send
    // what the thread already handled (KYP Jul 20 2026: the no-show flow
    // texted a rebook link 2h23m after the lead had said "will have to
    // rebook" and the AI had already answered with one). The run stands
    // down entirely: every remaining step is recorded skipped and the run
    // completes with an honest note. Anchored to the event's START because
    // mid-appointment texts ("running late", "have to rebook") are exactly
    // the live-conversation signal this gate exists for. Fails OPEN on
    // lookup trouble; test runs are never gated.
    if (
      step.type === "send_sms" &&
      !scope.testMode &&
      scope.trigger.channel === "calendar" &&
      flowHasEventEndTrigger(def) &&
      // A step whose `when` guard is unmet skips inside runStep anyway.
      (!step.when || evaluateStepCondition(step.when, scope))
    ) {
      // Anchored at the event's START (fallback: end minus a margin) so a
      // mid-appointment text still suppresses, see eventEndActivityAnchorIso.
      const sinceIso = eventEndActivityAnchorIso(scope.trigger);
      const target = renderTemplate(step.to ?? "", scope).trim();
      // Only a concrete lead number is gated, teammate/group/agent sends
      // are internal notifications with their own semantics. The marker is
      // per RECIPIENT, so an earlier send to a different number (a teammate
      // heads-up before the invitee text) never consumes the invitee's gate.
      const markerVar = `${EVENT_END_THREAD_VAR}:${target}`;
      if (sinceIso && isE164(target) && scope.vars[markerVar] !== "1") {
        // Markers ride scope.vars into every later context persist, so
        // re-claims and repeat sends never re-pay the checks.
        scope.vars[markerVar] = "1";
        if (scope.vars[EVENT_END_RUN_VAR] !== "1" && scope.vars[EVENT_END_RUN_VAR] !== "0") {
          scope.vars[EVENT_END_RUN_VAR] = (await runFiredByEventEnd(supabase, run, def))
            ? "1"
            : "0";
        }
        if (
          scope.vars[EVENT_END_RUN_VAR] === "1" &&
          (await threadActiveSince(supabase, run.business_id, target, sinceIso))
        ) {
          appendActionTaken(
            scope,
            "skipped the follow-up text, the conversation was already active after the appointment (nothing sent)"
          );
          // Record this and every remaining step as skipped so the run view
          // shows exactly what the live thread saved the lead from.
          for (let i = index; i < flat.length; i += 1) {
            await recordStep(supabase, run, i, flat[i].step, "skipped", {
              skipped: EVENT_END_THREAD_SKIP
            });
          }
          await updateRun(supabase, run.id, {
            status: "done",
            claimed_at: null,
            context: buildContext(scope, approval, routing)
          });
          await telemetryRecord(supabase, "ai_flow_run_skipped_thread_active", {
            run_id: run.id,
            business_id: run.business_id,
            flow_id: run.flow_id
          });
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "info",
            event: "ai_flow_run_skipped_thread_active",
            message:
              "Post-appointment follow-up skipped: the contact's conversation was already active after the event, so nothing was sent",
            payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, contact: target }
          });
          return;
        }
      }
    }
    // Reminder reschedule guard (NCPO-132, once per recipient, before the
    // first customer send on a calendar event_start run): if this booking
    // already has a reschedule or cancel signal tied to it, an outbound
    // per-booking link, a cancelled booking, or a human move statement
    // after the booking was made, the reminder step is skipped, the owner
    // is notified once, and the run continues (internal steps still run,
    // nothing is held or parked). KYP Dec 22 2026: the owner texted the
    // invitee the Calendly reschedule link asking to move, and the
    // event_start reminder still sent for the original time. The new
    // booking after a reschedule is evaluated against its own links and
    // anchor, so its reminder still sends. Fails OPEN on lookup trouble;
    // test runs and event_end / event_created / non-calendar runs are
    // never gated. See reminder_reschedule_guard.ts for the signals.
    if (
      (step.type === "send_sms" || step.type === "send_whatsapp" || step.type === "send_email") &&
      !scope.testMode &&
      scope.trigger.channel === "calendar" &&
      flowHasEventStartTrigger(def) &&
      // A step whose `when` guard is unmet skips inside runStep anyway.
      (!step.when || evaluateStepCondition(step.when, scope))
    ) {
      // Reminder phone fallback (NCPO-134) resolves BEFORE the guard
      // so a fallback recipient is still held on a reschedule/cancel
      // signal. The no-phone owner alert is deferred until the guard
      // clears: a held booking must not page the owner about a
      // reminder that was never going to send.
      if (step.type === "send_sms" || step.type === "send_whatsapp") {
        await maybeResolveReminderPhoneFallback(supabase, run, def, index, step, scope);
      }
      const reminderSkip = await reminderGuardStepSkip(supabase, run, def, index, step, scope);
      if (reminderSkip === null) {
        await maybeAlertReminderNoPhone(supabase, run, index, step, scope);
      }
      if (reminderSkip !== null) {
        await recordStep(supabase, run, index, step, "skipped", { skipped: reminderSkip });
        index += 1;
        stampResumeMarker(index);
        await updateRun(supabase, run.id, {
          current_step: index,
          context: buildContext(scope, approval, routing)
        });
        continue;
      }
    }
    // One team offer and one lead intro per referral. A second hmlt.co link,
    // or a later step with the same body, does not text again. Resuming the
    // step that already sent it (the offer cascade) still runs.
    if (
      referralOpts.idempotentLeadMessages &&
      !scope.testMode &&
      COMM_STEP_TYPES.has(step.type) &&
      (!step.when || evaluateStepCondition(step.when, scope))
    ) {
      const slot = leadNoticeSlot(step);
      if (slot) {
        const marker = leadNoticeVar(slot);
        const stamped = scope.vars[marker];
        const ownedByThisStep = stamped === step.id;
        let priorRunSent = false;
        if (!ownedByThisStep && (typeof stamped !== "string" || stamped.trim() === "")) {
          const decision = referralDedupeDecision({
            vars: scope.vars,
            fields: referralOpts.fields,
            trigger: scope.trigger
          });
          priorRunSent = await priorLeadNoticeSent(supabase, {
            businessId: run.business_id,
            flowId: run.flow_id,
            runId: run.id,
            slot,
            identity: decision.identity,
            fields: referralOpts.fields,
            windowMinutes: referralOpts.windowMinutes,
            referralId: decision.referralId
          });
        }
        const skipReason = leadNoticeSkipReason({
          slot,
          stepId: step.id,
          stamped,
          priorRunSent
        });
        if (skipReason) {
          appendActionTaken(scope, "skipped a repeat text for this referral (already sent)");
          await recordStep(supabase, run, index, step, "skipped", { skipped: skipReason });
          index += 1;
          stampResumeMarker(index);
          await updateRun(supabase, run.id, {
            current_step: index,
            context: buildContext(scope, approval, routing)
          });
          continue;
        }
      }
      // The offer and a later "contact just arrived" notify are different
      // slots. Once a team text already carried a real seller phone, do not
      // send that reveal again. A phone that shows up only on the later
      // read still sends: the stamp is written only when the phone is real.
      const sellerPhone = realSellerPhone(scope.vars);
      if (sellerPhone && isFoundStatusReveal(step)) {
        const marker = leadNoticeVar(TEAM_PHONE_SLOT);
        const stamped = scope.vars[marker];
        const ownedByThisStep = stamped === step.id;
        let priorRunSent = false;
        if (!ownedByThisStep && (typeof stamped !== "string" || stamped.trim() === "")) {
          const decision = referralDedupeDecision({
            vars: scope.vars,
            fields: referralOpts.fields,
            trigger: scope.trigger
          });
          priorRunSent = await priorLeadNoticeSent(supabase, {
            businessId: run.business_id,
            flowId: run.flow_id,
            runId: run.id,
            slot: TEAM_PHONE_SLOT,
            identity: decision.identity,
            fields: referralOpts.fields,
            windowMinutes: referralOpts.windowMinutes,
            referralId: decision.referralId
          });
        }
        const revealSkip = teamPhoneSkipReason({
          step,
          stepId: step.id,
          stamped,
          priorRunSent,
          phone: sellerPhone
        });
        if (revealSkip) {
          appendActionTaken(
            scope,
            "skipped a repeat reveal: the team already has this seller's phone"
          );
          await recordStep(supabase, run, index, step, "skipped", { skipped: revealSkip });
          index += 1;
          stampResumeMarker(index);
          await updateRun(supabase, run.id, {
            current_step: index,
            context: buildContext(scope, approval, routing)
          });
          continue;
        }
      }
    }
    // Customer-called run-level gate: the lead phoned in (the
    // __customer_called_at stamp), so no lead-facing step may run, even
    // when the flow never authored a customer_called arm. The branch-else
    // hook below catches gates that fall to else; this catches the rest:
    // notEquals / contains arms that MATCH the sentinel, and sends guarded
    // only by `when` (live flow 4ad64fd1's s_text_mountain_last guards on
    // `intent_2 notEquals declined`). Flows that DO handle customer_called
    // are excluded up front (flowHandlesCalled). Flows that are not lead
    // follow-up are excluded too (flowIsLeadFollowUp, P1): a stamped
    // reminder or billing run keeps going, so a stamp written before this
    // deploy, or by a path that did not scope, cannot divert it. Test runs
    // never divert: their sends are simulated. The check is deliberately
    // BEFORE runStep (and its `when` evaluation): a customer-called run
    // ends here with the owner alert, it does not matter whether this
    // particular send would have been skipped by its own guard.
    if (
      !scope.testMode &&
      !flowHandlesCalled &&
      flowIsLeadFollowUp(def) &&
      isCustomerCalledRun(scope.vars) &&
      (await isLeadFacingStep(supabase, run, step, scope))
    ) {
      if (
        await divertCustomerCalledRun(supabase, run, flat, index, step, scope, approval, routing, {
          recordCurrentAsSkipped: true,
          sentinelVars: [CUSTOMER_CALLED_AT_VAR]
        })
      ) {
        return;
      }
    }
    // Wait-sequence lead hold (Item E round 2): a substantive reply to a
    // wait_for_reply sequence stamps __fu_wait_sequence_paused_until
    // without parking the run, so every non-lead-facing step above and
    // below this gate runs immediately (branch, classify, notify_owner,
    // update_contact, goal, a later wait). Only a lead-facing send
    // reached before the hold ends waits: repark the run right before
    // this step until the hold end and resume here, where every gate
    // (branch path, when, booking precheck, customer-called, quiet
    // hours) is re-checked on the resume claim instead of frozen now.
    // The gate sits last before runStep on purpose: the pre-send gates
    // above may skip or complete the run (booked, duplicate, thread
    // active, customer called), and none of that internal work should
    // wait out the hold. A send skipped by its own when-gate holds
    // nothing, so the when check is part of the decision; runStep
    // records that skip. An explicit pauseOnResponse stamp never reaches
    // this gate (its runs are parked by earliest_claim_at and carry no
    // wait-sequence var). Test runs never hold: their sends are
    // simulated and must finish in seconds.
    //
    // Round 3: the stamped var alone cannot be trusted. A wait reply
    // requeues its run before the inbound stamp lands and this worker
    // can claim it first (the stamp then misses or is clobbered), and a
    // reply that arrives while the run is executing never reaches the
    // parked-run stamp at all. So for a hold flow the gate also
    // re-reads the lead's latest substantive reply right before the
    // send and holds when it is inside the 5 day window, which extends
    // the hold for an executing run exactly like a landed stamp. The
    // re-read anchors at the run creation instant, so the reply that
    // triggered the run never holds its opening send. A backstop hold
    // is stamped onto the run vars before the repark, so a held
    // follow_up_cadence step and later extension replies see it.
    if (
      !scope.testMode &&
      WAIT_SEQUENCE_HOLD_STEP_TYPES.has(step.type) &&
      (!step.when || evaluateStepCondition(step.when, scope)) &&
      (readWaitSequencePauseMs(scope.vars) > Date.now() || isWaitSequenceHoldFlow(def))
    ) {
      const leadFacing = await isLeadFacingStep(supabase, run, step, scope);
      let holdUntilMs = waitSequenceLeadHoldUntilMs(scope.vars, {
        nowMs: Date.now(),
        stepType: step.type,
        whenMet: true,
        leadFacing
      });
      if (leadFacing && isWaitSequenceHoldFlow(def)) {
        const identity = waitSequenceLeadIdentity(scope);
        const runCreatedMs =
          typeof run.created_at === "string" ? Date.parse(run.created_at) : NaN;
        const backstop = await followUpWaitSequenceReplyHold(
          supabase,
          run.business_id,
          identity.phone,
          identity.email,
          Number.isFinite(runCreatedMs) ? runCreatedMs : 0,
          Date.now()
        );
        if (backstop !== null && backstop.untilMs > (holdUntilMs ?? 0)) {
          holdUntilMs = backstop.untilMs;
          scope.vars[WAIT_SEQUENCE_PAUSE_VAR] = String(holdUntilMs);
          scope.vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR] = backstop.leadIdentity;
          writeResponsePauseTrigger(scope.vars, backstop.channel, backstop.id);
        }
      }
      if (holdUntilMs !== null) {
        const resumeIso = new Date(holdUntilMs).toISOString();
        await recordStep(supabase, run, index, step, "pending", {
          deferred_until: resumeIso,
          reason: "wait_sequence_reply_pause"
        });
        // Mark the repark so an extension reply moves this claim with the
        // new hold end (response_stop reads the marker); cleared on the
        // next claim. Same park shape as a quiet-hours defer: queued at
        // this step, claim at the resume instant, attempt given back.
        scope.vars[WAIT_SEQUENCE_HOLD_VAR] = String(holdUntilMs);
        stampResumeMarker(index);
        const held = await updateRun(supabase, run.id, {
          status: "queued",
          current_step: index,
          context: buildContext(scope, approval, routing),
          earliest_claim_at: resumeIso,
          claimed_at: null,
          attempt_count: Math.max(0, run.attempt_count - 1)
        });
        if (!held) {
          await stoppedMidExecutionLog(supabase, run, index);
          return;
        }
        await telemetryRecord(supabase, "ai_flow_run_held_wait_sequence_pause", {
          run_id: run.id,
          business_id: run.business_id,
          step_index: index,
          resume_at: resumeIso
        });
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_run_held_wait_sequence_pause",
          message: `Run held until ${resumeIso}: lead replied, so this lead-facing step waits out the reply pause`,
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, resume_at: resumeIso }
        });
        return;
      }
    }
    let outcome: StepOutcome;
    try {
      outcome = await runStep(supabase, run, step, index, scope, approval, routing);
    } catch (e) {
      // A THROWN (transient) error otherwise leaves the step row stuck at
      // "running", so a dead-lettered run shows a phantom in-progress step.
      // Finalize the row as "failed" (carrying any diagnostics the step
      // attached, e.g. a screenshot of the page extraction failed on) before
      // re-throwing into the retry/dead-letter handler. On a re-queue the next
      // attempt flips it back to "running" via recordStep at the step's start.
      //
      // This path is RETRYABLE unless the budget is already spent, so it only
      // earns error level on the attempt that will dead-letter. Same predicate
      // handleRunThrow uses a moment later to decide re-queue vs failRun; keep
      // the two in step.
      const diag = await mergeDebugMax(
        supabase,
        run,
        scope,
        index,
        e instanceof StepDiagnosticError ? e.result : undefined
      );
      const terminal = (run.error_retry_count ?? 0) >= MAX_ATTEMPTS;
      await recordStep(
        supabase,
        run,
        index,
        step,
        "failed",
        diag,
        e instanceof Error ? e.message : String(e),
        terminal
      );
      // A thrown failure is retried. Page the owner once, on the attempt
      // that will dead-letter, so a portal 404 is not silent and is not
      // texted four times. A claim click always pages. Any other step pages
      // when the flow opted in (alertOnRunFailure), with the lead details
      // captured so far. HomeLight's alert is an SMS, which the generic
      // opt-in page does not cover.
      const failureReason = e instanceof Error ? e.message : String(e);
      if (
        terminal &&
        !scope.testMode &&
        (isPartnerLeadClaimStep(step) || referralOpts.alertOnRunFailure) &&
        (await alertClaimFailure(
          supabase,
          run,
          scope,
          isPartnerLeadClaimStep(step) ? undefined : failureReason
        ))
      ) {
        if (e instanceof Error) (e as Error & { claimAlertSent?: boolean }).claimAlertSent = true;
      }
      throw e;
    }
    if (
      referralOpts.idempotentLeadMessages &&
      (outcome.kind === "pause" || (outcome.kind === "ok" && !outcome.skipped))
    ) {
      const slot = leadNoticeSlot(step);
      if (slot) scope.vars[leadNoticeVar(slot)] = step.id;
      if (
        realSellerPhone(scope.vars) &&
        (deliversSellerPhone(step) || isFoundStatusReveal(step))
      ) {
        scope.vars[leadNoticeVar(TEAM_PHONE_SLOT)] = step.id;
      }
    }
    if (outcome.kind === "fail") {
      const channel = typeof scope.trigger.channel === "string" ? scope.trigger.channel : null;
      const windowText =
        typeof scope.trigger.windowText === "string" ? scope.trigger.windowText : null;
      const page = failurePagesOperator({ error: outcome.error, channel, windowText });
      const level: SystemLogLevel = page ? "error" : "info";
      await recordStep(
        supabase,
        run,
        index,
        step,
        "failed",
        await mergeDebugMax(supabase, run, scope, index, outcome.result),
        outcome.error,
        true,
        level
      );
      // A claim step that failed ON the click says "claim it by hand". One that
      // clicked and then read nothing (failWhenBlank) already owns the lead, so
      // its alert carries the reason instead.
      const failureReason = outcome.error;
      const blankRead = isBlankDetailsFailure(failureReason);
      const skipGenericAlert =
        !scope.testMode &&
        (isPartnerLeadClaimStep(step) || referralOpts.alertOnRunFailure || blankRead) &&
        (await alertClaimFailure(
          supabase,
          run,
          scope,
          isPartnerLeadClaimStep(step) && !blankRead ? undefined : failureReason
        ));
      await failRun(
        supabase,
        run,
        outcome.error,
        scope,
        approval,
        routing,
        level,
        skipGenericAlert
      );
      return;
    }
    if (outcome.kind === "pause") {
      if (step.type === "approval_gate") {
        const alwaysAllowRuleId = await matchingAlwaysAllowForGate(supabase, run, flat, index);
        if (alwaysAllowRuleId) {
          approval.decision = "approve";
          approval.consumed = true; // pragma: allowlist secret
          approval.decided_by = `always_allow:${alwaysAllowRuleId}`;
          approval.decided_at = new Date().toISOString();
          approval.note = null;
          await recordStep(supabase, run, index, step, "done", {
            approved: true, // pragma: allowlist secret
            always_allow_rule_id: alwaysAllowRuleId
          });
          index += 1;
          stampResumeMarker(index);
          continue;
        }
      }
      await recordStep(supabase, run, index, step, "pending");
      // Dynamic reply options for THIS gate, persisted on the run so the
      // inbound webhook and dashboard render/parse exactly what was offered:
      // approve/skip always lead, "bypass quiet hours" appears only when a
      // later send_sms step has quiet hours configured AND it is currently
      // inside that window (no point offering to skip a window we're not in),
      // and cancel is always the LAST digit.
      const nowMs = Date.now();
      const gateOptions = buildApprovalGateOptions({
        offerQuietBypass: flat
          .slice(index + 1)
          .map((e) => e.step)
          .some(
            (s) =>
              s.type === "send_sms" &&
              s.quietHours != null &&
              // Later steps may carry their own locationId, which this gate
              // cannot know without a query per step, so the run location
              // stands in for the location slot here; the step's own send
              // still resolves its full clock when it runs. Ambiguous candidate
              // zones decide together, so the bypass is offered when any
              // candidate zone is inside quiet hours.
              !smsQuietDecision(nowMs, {
                timezone: resolveRecipientZone(
                  { ...scope, locationTimezone: scope.runLocationTimezone },
                  s.quietHours.timezone,
                  s.quietHours.lockTimezone === true
                ),
                noSendAfter: s.quietHours.noSendAfter,
                resumeAt: s.quietHours.resumeAt,
                // A locked literal decides alone: the ambiguous-candidates
                // branch would offer the bypass whenever ANY candidate zone
                // is inside quiet hours, even when the locked clock is not.
                candidateTimezones:
                  s.quietHours.lockTimezone === true
                    ? undefined
                    : scope.contactTimezoneCandidates
              }).allowed
          )
      });
      approval.options = gateOptions;
      // Resolve allowModify's step ID to its INDEX in the flattened plan and
      // persist it, so the inbound webhook can rewind without loading the
      // definition. Stored for the same reason the option list is: the reply
      // must be read against what the owner was actually offered, not against
      // whatever today's code would build.
      const gateStep = flat[index]?.step;
      // Parking this gate texts the owner, so it honors the same per-key
      // cooldown a notify_owner step does, through the same claim RPC. A gate
      // that is cooling down skips silently: the run continues past it
      // WITHOUT sending, which for a draft-and-approve flow means the second
      // message on a thread the owner is already deciding about does not text
      // them again.
      if (gateStep?.type === "approval_gate" && gateStep.cooldown) {
        const key = renderTemplate(gateStep.cooldown.key, scope, { collapseEmpty: true }).trim();
        if (key) {
          const { data: claimed, error: claimErr } = await supabase.rpc(
            "ai_flow_claim_notify_cooldown",
            {
              p_business_id: run.business_id,
              p_flow_id: run.flow_id,
              p_step_id: gateStep.id,
              p_cooldown_key: key,
              p_minutes: gateStep.cooldown.minutes
            }
          );
          if (claimErr) {
            console.warn("approval_gate: cooldown claim failed, parking anyway", claimErr.message);
          } else if (claimed === false) {
            await telemetryRecord(supabase, "ai_flow_approval_cooldown_skip", {
              run_id: run.id,
              business_id: run.business_id,
              step_id: gateStep.id
            });
            // A cooling gate must ALSO skip the step it guards. Merely
            // advancing past the gate would let the very next step send an
            // UNAPPROVED draft, which is the one thing this gate exists to
            // prevent: nothing reaches a stranger from the owner's address
            // without a human saying so. "Not asking again" has to mean "and
            // not sending either", which is exactly the gate's own `skip`
            // decision, so it takes that path rather than a new one. The
            // steps after the guarded one still run, so the mail is still
            // filed.
            await recordStep(supabase, run, index, gateStep, "skipped", {
              skipped: "approval_cooldown"
            });
            index += 1;
            // EVERY step the gate guards, not just the first. A gate fronting
            // two sends that skipped only one would deliver the second
            // unapproved, which is precisely what this path exists to stop.
            const cooledSkips =
              gateStep.type === "approval_gate" ? (gateStep.guardsNextSteps ?? 1) : 1;
            for (let n = 0; n < cooledSkips && index < flat.length; n += 1) {
              await recordStep(supabase, run, index, flat[index].step, "skipped", {
                skipped: "approval_cooldown_gated_step"
              });
              index += 1;
            }
            stampResumeMarker(index);
            continue;
          }
        }
      }
      const redraftId =
        gateStep?.type === "approval_gate" ? gateStep.allowModify?.redraftStepId : undefined;
      const redraftIndex = redraftId ? flat.findIndex((e) => e.step.id === redraftId) : -1;
      if (redraftIndex >= 0 && redraftId) {
        approval.redraft_step_index = redraftIndex;
        // The ID too, because the inbound rewind must re-point the resume
        // marker (withResumeMarkerVar) and the marker is keyed by step id.
        approval.redraft_step_id = redraftId;
      }
      // SMS replies expire, and they only match when this prompt is still
      // the latest thing the owner was asked. prompted_at is the prompt
      // clock: later Slack writes bump updated_at and must not extend it.
      const guardCount = Math.max(
        1,
        gateStep?.type === "approval_gate" ? (gateStep.guardsNextSteps ?? 1) : 1
      );
      const guardedTypes = flat.slice(index + 1, index + 1 + guardCount).map((e) => e.step.type);
      const stamps = approvalParkStamps(Date.now());
      approval.prompted_at = stamps.prompted_at;
      approval.expires_at = stamps.expires_at;
      approval.action_label = approvalActionLabel({
        flowName: scope.flowName ?? "",
        leadName: leadLabelFromVars(scope.vars),
        guardedTypes
      });
      approval.action_kinds = guardedTypes;
      approval.flow_id = run.flow_id;
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "awaiting_approval",
        current_step: index,
        context: buildContext(scope, approval, routing),
        claimed_at: null
      });
      if (!parked) {
        // The owner stopped the run while this step executed, the park write
        // matched nothing, so the approval prompt must not go out either.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      // Offer the owner an SMS approval path alongside the dashboard buttons.
      // Best-effort + idempotent: a send failure must not unwind the parked
      // state (that would re-run the gate on retry), and the idempotency key
      // dedupes resends if the run is ever re-queued and re-pauses at this
      // same gate.
      const approvalPrompt =
        typeof approval.prompt === "string" && approval.prompt.trim()
          ? approval.prompt
          : "This automation step is waiting for your approval.";
      try {
        await sendOwnerSms(
          supabase,
          run,
          `${approvalPrompt}\n\n${approvalSmsInstruction(gateOptions, {
            allowModify: redraftIndex >= 0
          })}`,
          `aiflow-approval:${run.id}:${index}`
        );
      } catch (e) {
        console.error("approval prompt SMS failed after park", e);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_approval_sms_failed",
          message: `Approval prompt SMS failed after park: ${e instanceof Error ? e.message : String(e)}`,
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
        });
      }
      // Offer the SAME approval in the tenant's Slack alert channel, with a
      // button per stored option (the shared list, so numbering/labels can
      // never diverge from SMS or the dashboard). Best-effort like the SMS
      // prompt: a Slack failure must not unwind the park. A re-park of this
      // exact gate (run re-queued and paused again) skips the repost, keyed
      // by the step index stored alongside the message ts.
      {
        const priorApproval = (run.context as {
          approval?: { slack_message_ts?: unknown; slack_step_index?: unknown };
        } | null)?.approval;
        const alreadyPosted =
          typeof priorApproval?.slack_message_ts === "string" &&
          priorApproval?.slack_step_index === index;
        const bridgeUrl = (Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "").trim().replace(/\/$/, "");
        const bridgeBearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
        if (!alreadyPosted && bridgeUrl && bridgeBearer) {
          try {
            const buttons = gateOptions.map((option) => ({
              type: "button",
              action_id: `aiflow_approval:${option}`,
              value: JSON.stringify({ r: run.id, o: option }),
              ...(option === "approve" ? { style: "primary" } : {}),
              ...(option === "cancel" ? { style: "danger" } : {}),
              text: { type: "plain_text", text: APPROVAL_OPTION_LABELS[option] }
            }));
            const blocks: unknown[] = [
              {
                type: "section",
                text: { type: "mrkdwn", text: `*Approval needed*\n${approvalPrompt}` }
              },
              { type: "actions", block_id: `aiflow_approval:${run.id}`, elements: buttons },
              ...(redraftIndex >= 0
                ? [
                    {
                      type: "context",
                      elements: [
                        {
                          type: "mrkdwn",
                          text: "To change the draft instead, reply in this thread and mention @New Coworker with what to adjust."
                        }
                      ]
                    }
                  ]
                : [])
            ];
            const slackRes = await fetch(`${bridgeUrl}/api/internal/slack-send`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${bridgeBearer}`,
                // CSRF gate: src/proxy.ts allows server-to-server bearer
                // POSTs only when Origin matches NEXT_PUBLIC_APP_URL.
                Origin: bridgeUrl
              },
              body: JSON.stringify({
                businessId: run.business_id,
                text: `Approval needed: ${approvalPrompt}`,
                blocks
              })
            });
            const slackJson = slackRes.ok
              ? ((await slackRes.json().catch(() => null)) as {
                  data?: { ok?: boolean; ts?: string; channelId?: string };
                } | null)
              : null;
            const slackTs = slackJson?.data?.ok === true ? slackJson.data.ts : null;
            if (typeof slackTs === "string" && slackTs.length > 0) {
              // Anchor the thread for free-text modify replies (channel AND
              // ts: Slack ts values are only unique per channel), and stamp
              // the step index so a re-park of THIS gate does not repost.
              // The guarded updateRun keeps a canceled run canceled.
              approval.slack_message_ts = slackTs;
              approval.slack_channel_id = slackJson?.data?.channelId ?? null;
              approval.slack_step_index = index;
              await updateRun(supabase, run.id, {
                context: buildContext(scope, approval, routing)
              });
            }
          } catch (e) {
            console.warn(
              "approval prompt Slack post failed after park",
              e instanceof Error ? e.message : String(e)
            );
          }
        }
      }
      await telemetryRecord(supabase, "ai_flow_run_awaiting_approval", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_run_awaiting_approval",
        message: "Run parked: waiting for owner approval",
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
      });
      return;
    }
    if (outcome.kind === "pause_agent") {
      await recordStep(supabase, run, index, step, "pending");
      // Stamp which step this offer parked on so a later late-claim can rewind
      // the run precisely to THIS route_to_team step (a flow may have several,
      // only one of which ran). Survives the owner fallback so the run stays
      // late-claimable after it's handed back.
      routing.step_index = index;
      // Durable copy of the route step index that is NOT cleared when a claim
      // finalizes (unlike step_index). A retroactive UNCLAIM ("86") re-opens a
      // claimed-and-completed run and rewinds it to this step, so it needs the
      // index to survive past the claim.
      routing.route_step_index = index;
      // Persist the parked state BEFORE sending the offer so an inbound 1/2
      // reply can always be matched to this run (state before side effect).
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "awaiting_agent",
        current_step: index,
        context: buildContext(scope, approval, routing),
        awaiting_agent_e164: outcome.e164,
        respond_by_at: new Date(Date.now() + outcome.respondByMs).toISOString(),
        claimed_at: null
      });
      if (!parked) {
        // The owner stopped the run while this step executed, the park write
        // matched nothing, so the agent offer must not go out either.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      // A send failure here leaves the run parked; the escalation sweep moves on
      // to the next agent at the deadline rather than stranding the lead, so we
      // log and stop instead of unwinding the durable parked state.
      try {
        if (outcome.operational) {
          // Owner-direct alert/nudge: owner traffic rides the operational
          // (never refused) path, same as every other owner notice.
          await sendOwnerSms(
            supabase,
            run,
            outcome.offerText,
            outcome.idempotencyKey,
            outcome.mediaUrls
          );
        } else {
          await sendOfferSms(
            supabase,
            run,
            outcome.e164,
            outcome.offerText,
            outcome.idempotencyKey,
            outcome.mediaUrls
          );
        }
      } catch (e) {
        console.error("route_to_team offer send failed after park", e);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_offer_sms_failed",
          message: `route_to_team offer send failed after park: ${e instanceof Error ? e.message : String(e)}`,
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, agent: outcome.e164 }
        });
      }
      await telemetryRecord(supabase, "ai_flow_run_awaiting_agent", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index,
        agent: outcome.e164
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_run_awaiting_agent",
        message: `Run parked: lead offered to team agent ${outcome.e164}`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, agent: outcome.e164 }
      });
      return;
    }
    if (outcome.kind === "pause_agent_broadcast") {
      await recordStep(supabase, run, index, step, "pending");
      // Same rewind stamps as the single-offer park: a late claim / "86"
      // re-opens the run at THIS route step.
      routing.step_index = index;
      routing.route_step_index = index;
      // Park BEFORE any offer goes out (state before side effect) so an
      // inbound 1/2 from any recipient always matches the run. No single
      // awaiting_agent_e164 fits a broadcast, the webhook matches replies
      // against routing.offered_all instead.
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "awaiting_agent",
        current_step: index,
        context: buildContext(scope, approval, routing),
        awaiting_agent_e164: null,
        respond_by_at: new Date(Date.now() + outcome.respondByMs).toISOString(),
        claimed_at: null
      });
      if (!parked) {
        // The owner stopped the run while this step executed, no offers may
        // go out either.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      // Per-recipient send failures are logged and skipped, not unwound: the
      // parked state is durable and the deadline sweep rescues the lead (owner
      // fallback) even if EVERY send failed.
      for (const r of outcome.recipients) {
        try {
          await sendOfferSms(supabase, run, r.e164, r.offerText, r.idempotencyKey, r.mediaUrls);
        } catch (e) {
          console.error("route_to_team broadcast offer send failed after park", e);
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "warn",
            event: "ai_flow_offer_sms_failed",
            message: `route_to_team broadcast offer send failed after park: ${e instanceof Error ? e.message : String(e)}`,
            payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, agent: r.e164 }
          });
        }
      }
      // A re-park after a "2" (empty recipients) is bookkeeping, not a new
      // offer, don't re-announce it.
      if (outcome.recipients.length > 0) {
        const agents = outcome.recipients.map((r) => r.e164);
        await telemetryRecord(supabase, "ai_flow_run_awaiting_agent", {
          run_id: run.id,
          business_id: run.business_id,
          step_index: index,
          agents
        });
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_run_awaiting_agent",
          message: `Run parked: lead offered to ${agents.length} team agents simultaneously`,
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, agents }
        });
      }
      return;
    }
    if (outcome.kind === "pause_reply") {
      const respondByIso = new Date(Date.now() + outcome.respondByMs).toISOString();
      await recordStep(supabase, run, index, step, "pending", {
        waiting_for: outcome.e164,
        save_as: outcome.saveAs,
        respond_by: respondByIso
      });
      // Persist the parked state; the inbound webhook matches the lead's next
      // text to this run via context.waiting_reply.from and re-queues it with
      // the reply in context.vars[saveAs]. The timeout sweep
      // (resume_overdue_reply_waits) re-queues with the no_reply sentinel at
      // respond_by_at. Attempt giveback like defer, waiting is not a failure.
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "awaiting_reply",
        current_step: index,
        context: {
          ...buildContext(scope, approval, routing),
          waiting_reply: {
            from: outcome.e164,
            save_as: outcome.saveAs,
            marker: outcome.marker,
            step_index: index,
            prompted_at: new Date().toISOString()
          }
        },
        respond_by_at: respondByIso,
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
      if (!parked) {
        // Owner stopped the run while this step executed; don't log/telemeter
        // a park that never landed.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      await telemetryRecord(supabase, "ai_flow_run_awaiting_reply", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_run_awaiting_reply",
        message: `Run parked: waiting for a reply from ${outcome.e164} (until ${respondByIso})`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: index,
          from: outcome.e164,
          respond_by: respondByIso
        }
      });
      return;
    }
    if (outcome.kind === "pause_call") {
      const respondByIso = new Date(Date.now() + outcome.respondByMs).toISOString();
      await recordStep(supabase, run, index, step, "pending", {
        calling: outcome.e164,
        call_control_id: outcome.callControlId || null,
        save_as: outcome.saveAs,
        respond_by: respondByIso
      });
      // Persist the parked state; hangup and the voice-bridge teardown resume
      // the run with the call outcome in context.vars[saveAs] via the session's
      // flow_run link. The timeout sweep (resume_overdue_call_waits) re-queues
      // with the no_answer sentinel at respond_by_at. Attempt giveback like defer,
      // waiting on a live call is not a failure.
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "awaiting_call",
        current_step: index,
        context: {
          ...buildContext(scope, approval, routing),
          waiting_call: {
            to: outcome.e164,
            call_control_id: outcome.callControlId || null,
            save_as: outcome.saveAs,
            marker: outcome.marker,
            step_index: index
          }
        },
        respond_by_at: respondByIso,
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
      if (!parked) {
        // Owner stopped the run while the call was being placed; the call
        // itself proceeds (hanging up a live callee mid-greeting would be
        // worse), but nothing resumes, the outcome write no-ops on a
        // canceled run.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      await telemetryRecord(supabase, "ai_flow_run_awaiting_call", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_run_awaiting_call",
        message: `Run parked: AI call to ${outcome.e164} in progress (outcome by ${respondByIso})`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: index,
          to: outcome.e164,
          call_control_id: outcome.callControlId || null,
          respond_by: respondByIso
        }
      });
      return;
    }
    if (outcome.kind === "defer") {
      const resumeIso = new Date(outcome.resumeAtMs).toISOString();
      await recordStep(
        supabase,
        run,
        index,
        step,
        "pending",
        await mergeDebugMax(supabase, run, scope, index, {
          deferred_until: resumeIso,
          reason: outcome.reason,
          ...(outcome.detail ?? {}),
          // A deferring step may attach diagnostics (the forEachLink
          // list-page evidence and finalUrl); they ride on the pending step
          // row so the investigate view can show them while the run waits.
          ...(outcome.result ?? {})
        })
      );
      // Park the whole run until the resume time: the claim RPC skips queued
      // runs whose earliest_claim_at is in the future. Give back the attempt
      // the claim charged (same as the paused-business defer), waiting out
      // quiet hours is not a failure and must not drain any budget.
      stampResumeMarker(index);
      const deferred = await updateRun(supabase, run.id, {
        status: "queued",
        current_step: index,
        context: buildContext(scope, approval, routing),
        earliest_claim_at: resumeIso,
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
      if (!deferred) {
        // Owner stopped the run while this step executed; the re-queue lost
        // to the cancel, so don't log/telemeter a deferral that never landed.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      const deferEvent = outcome.event ?? "ai_flow_run_deferred_quiet_hours";
      await telemetryRecord(supabase, deferEvent, {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index,
        resume_at: resumeIso
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: deferEvent,
        message: `Run deferred until ${resumeIso} (${outcome.reason})`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, resume_at: resumeIso }
      });
      return;
    }
    await recordStep(
      supabase,
      run,
      index,
      step,
      outcome.skipped ? "skipped" : "done",
      await mergeDebugMax(supabase, run, scope, index, outcome.result)
    );
    // Customer-called diversion, branch trigger: a branch that fell to
    // "else" while a var it reads holds the customer_called sentinel ends
    // the run here (owner alerted with the call summary, or parked until
    // the summary lands). The branch step already recorded done above;
    // the diversion either parks or completes the run, so nothing after
    // the gate runs. The run-level gate before runStep is the second
    // trigger (notEquals / contains / `when` shapes); both share
    // divertCustomerCalledRun, and the once-per-run alert marker keeps
    // them from paging the owner twice.
    if (step.type === "branch" && !scope.testMode) {
      if (
        await maybeDivertCustomerCalledRun(
          supabase,
          run,
          flat,
          index,
          step,
          scope,
          approval,
          routing
        )
      ) {
        return;
      }
    }
    // Untextable-lead honesty, the owner half. A lead text skipped as
    // unreachable (send_sms recorded it in scope.vars) must reach the owner
    // once per run: through the flow's own next owner alert when one is
    // about to fire (the planner appends the note to it), otherwise through a
    // standalone alert right now. Never for test runs, which simulate sends.
    if (!scope.testMode) {
      await untextableSmsOwnerFollowUp(supabase, run, flat, index, step, scope, outcome);
    }
    index += 1;
    if (outcome.endRun) {
      // Late claim: jump to the end so the run completes as done without
      // replaying the steps after route_to_team.
      index = flat.length;
    } else if (outcome.skipNextStep) {
      // Approval gate decided "skip": every step the gate guards is recorded
      // as skipped without running. Usually one, but a gate can declare that
      // it covers more (guardsNextSteps) when a single approval fronts several
      // actions. Skipping only the first would run the rest unapproved, which
      // for the HQ sales arm meant an email to a stranger.
      const toSkip = typeof outcome.skipNextStep === "number" ? outcome.skipNextStep : 1;
      for (let n = 0; n < toSkip && index < flat.length; n += 1) {
        await recordStep(supabase, run, index, flat[index].step, "skipped", {
          skipped: "approval_skipped"
        });
        index += 1;
      }
    }
    stampResumeMarker(index);
    await updateRun(supabase, run.id, {
      current_step: index,
      context: buildContext(scope, approval, routing)
    });
    // HomeLight late delivery, after the epilogue: a run that already told
    // the team the contact details were missing, and now has a complete
    // contact from a later step, sends the details to the owner and the
    // team exactly once. Best-effort: a hook failure must never break the
    // run. When the flow window is closed, the hook parks instead of
    // sending: the run defers until the next open slot and resumes at the
    // computed next index (after the endRun jump and the skipNextStep
    // skipping above, so a parked run never replays steps it should not
    // or runs steps an approval skipped), and the hook sends once the run
    // resumes inside the window. The step already completed, so it is
    // recorded done above, not re-recorded here.
    if (outcome.kind === "ok" && !outcome.skipped) {
      try {
        const late = await maybeSendLateHomeLightDetails(supabase, run, scope);
        if (late.parked && late.resumeAtMs !== undefined) {
          const resumeIso = new Date(late.resumeAtMs).toISOString();
          // Park the whole run until the resume time: the claim RPC skips
          // queued runs whose earliest_claim_at is in the future. Give
          // back the attempt the claim charged, waiting out the window is
          // not a failure and must not drain any budget.
          stampResumeMarker(index);
          const parked = await updateRun(supabase, run.id, {
            status: "queued",
            current_step: index,
            context: buildContext(scope, approval, routing),
            earliest_claim_at: resumeIso,
            claimed_at: null,
            attempt_count: Math.max(0, run.attempt_count - 1)
          });
          if (!parked) {
            // Owner stopped the run while this step executed; the re-queue
            // lost to the cancel, so don't log/telemeter a deferral that
            // never landed.
            await stoppedMidExecutionLog(supabase, run, index);
            return;
          }
          await telemetryRecord(supabase, "ai_flow_run_deferred_quiet_hours", {
            run_id: run.id,
            business_id: run.business_id,
            step_index: index,
            resume_at: resumeIso
          });
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "info",
            event: "ai_flow_run_deferred_quiet_hours",
            message: `Run deferred until ${resumeIso} (flow_time_window)`,
            payload: {
              run_id: run.id,
              flow_id: run.flow_id,
              step_index: index,
              resume_at: resumeIso
            }
          });
          return;
        }
      } catch (e) {
        console.error("late HomeLight details delivery failed", e);
      }
    }
  }

  // A park that lands at or past the last step still has to deliver: the
  // resumed run never enters the loop above, so the hook runs once more
  // here before the run completes. When the window is still closed it
  // parks again at the same position; otherwise it sends once (the sent
  // stamp makes that exactly once per run) or does nothing when no late
  // delivery is pending. Best-effort, like the post-epilogue call: a hook
  // failure must never break the run.
  try {
    const late = await maybeSendLateHomeLightDetails(supabase, run, scope);
    if (late.parked && late.resumeAtMs !== undefined) {
      const resumeIso = new Date(late.resumeAtMs).toISOString();
      stampResumeMarker(index);
      const parked = await updateRun(supabase, run.id, {
        status: "queued",
        current_step: index,
        context: buildContext(scope, approval, routing),
        earliest_claim_at: resumeIso,
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
      if (!parked) {
        // Owner stopped the run while the hook ran; the re-queue lost to
        // the cancel, so don't log/telemeter a deferral that never landed.
        await stoppedMidExecutionLog(supabase, run, index);
        return;
      }
      await telemetryRecord(supabase, "ai_flow_run_deferred_quiet_hours", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index,
        resume_at: resumeIso
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_run_deferred_quiet_hours",
        message: `Run deferred until ${resumeIso} (flow_time_window)`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: index,
          resume_at: resumeIso
        }
      });
      return;
    }
  } catch (e) {
    console.error("late HomeLight details", e);
  }

  stampResumeMarker(index);
  const finished = await updateRun(supabase, run.id, {
    status: "done",
    current_step: index,
    context: buildContext(scope, approval, routing),
    claimed_at: null
  });
  if (!finished) {
    // Owner stopped the run as its last step executed; it stays `canceled`
    // rather than flipping to done, and the logs say so.
    await stoppedMidExecutionLog(supabase, run, index);
    return;
  }
  await telemetryRecord(supabase, "ai_flow_run_done", {
    run_id: run.id,
    business_id: run.business_id,
    steps: index
  });
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "info",
    event: "ai_flow_run_done",
    message: `Run completed (${index} steps)`,
    payload: { run_id: run.id, flow_id: run.flow_id, steps: index }
  });
}

/**
 * scope.vars flag set when an approval gate is answered with "bypass quiet
 * hours": every later send_sms step in the run sends immediately instead of
 * deferring/emailing inside the quiet window. Underscore-prefixed like the
 * other engine-internal vars (e.g. the after-hours email markers).
 */
const BYPASS_QUIET_HOURS_VAR = "_bypass_quiet_hours";
/**
 * The owner's instruction when they answered an approval gate with free
 * text instead of a digit. Templatable (listed in ENGINE_PROVIDED_VARS),
 * because the point is for the rewound drafting step to read it.
 */
const APPROVAL_NOTE_VAR = "approval_note";

/**
 * When the pre-send booking gate last ran, as an ISO timestamp. A value
 * the clock cannot parse (the old "1" marker) is stale, so the next comm
 * step checks again. Steps inside one pass share one check.
 */
const BOOKING_PRECHECK_VAR = BOOKING_PRECHECK_STAMP_VAR;
/** Recheck a later follow-up once the previous answer is this old. */
const BOOKING_PRECHECK_FRESH_MS = 15 * 60 * 1000;
/**
 * Lead-facing sends a booking suppresses when the flow has no
 * appointment_booked goal to jump to. Owner notices still go out.
 */
const LEAD_FACING_PRECHECK_STEPS = new Set<string>([
  "send_sms",
  "send_whatsapp",
  "send_email",
  "reply_to_comment",
  "place_ai_call"
]);

/**
 * Marker var: the post-extraction lead-dedupe gate (options.dedupeLeadRuns)
 * already ran for this run, later comm steps and re-claims never re-pay the
 * lookup. Stamped whether or not a duplicate was found.
 */
const LEAD_DEDUPE_VAR = "__lead_dedupe";

/** Account owner display name. Empty on a lookup miss, which fails the page check open. */
async function businessOwnerName(supabase: Supabase, businessId: string): Promise<string> {
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("owner_name")
      .eq("id", businessId)
      .maybeSingle();
    if (error || !data) return "";
    const name = (data as { owner_name?: unknown }).owner_name;
    return typeof name === "string" ? name.trim() : "";
  } catch (e) {
    console.error("businessOwnerName", e);
    return "";
  }
}

/** ISO time this run dispatched its own HomeLight claim click. Empty before that. */
function homeLightClaimClickedAt(scope: Scope): string {
  const raw = scope.vars.homelight_claim_clicked_at;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Record whether the HomeLight PORTAL showed the claim. Sticky: once a read
 * saw it claimed, a later read of a stale list cannot flip it back. A claim
 * call alone never sets it (the robot can ring the seller's voicemail with
 * the referral still unclaimed), so owner texts that say "confirmed" key on
 * this var, not on `claim_state`.
 */
function stampPortalConfirmed(
  out: Record<string, string>,
  vars: Record<string, unknown>,
  portalConfirmed: boolean
): void {
  const already = String(vars[HOMELIGHT_PORTAL_CONFIRMED_VAR] ?? "").trim().toLowerCase() === "yes";
  out[HOMELIGHT_PORTAL_CONFIRMED_VAR] = portalConfirmed || already ? "yes" : "no";
}

/**
 * Did HomeLight's claim call reach this run? A lookup failure returns false
 * so a claim click still happens. A call linked to a different run does not
 * count. An unlinked call counts only after this run's own claim click.
 */
async function homeLightClaimCallDuringRun(
  supabase: Supabase,
  run: RunRow,
  clickedAt: string
): Promise<boolean> {
  try {
    const { data: self, error: selfErr } = await supabase
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", run.id)
      .maybeSingle();
    const started = (self as { created_at?: string } | null)?.created_at;
    if (selfErr || !started) return false;
    const { data, error } = await supabase
      .from("voice_handoff_sessions")
      .select("created_at, from_e164, context")
      .eq("business_id", run.business_id)
      .eq("from_e164", HOMELIGHT_CLAIM_FROM_E164)
      .gte("created_at", started)
      .order("created_at", { ascending: false })
      .limit(5);
    if (error || !data) return false;
    return (
      data as Array<{
        created_at?: string;
        from_e164?: string;
        context?: { flow_run?: { run_id?: unknown } } | null;
      }>
    ).some((row) => {
      const linked = row.context?.flow_run?.run_id;
      return inboundClaimCallCounts({
        fromE164: row.from_e164,
        createdAt: row.created_at,
        runStartedAt: started,
        linkedRunId: typeof linked === "string" ? linked : null,
        runId: run.id,
        clickedAt
      });
    });
  } catch (e) {
    console.error("homeLightClaimCallDuringRun", e);
    return false;
  }
}

/**
 * Marker var PREFIX for the event_end thread-activity gate: stamped per
 * RECIPIENT (`__event_end_thread_check:<e164>`), not per run, a flow that
 * texts a teammate before the invitee must still gate the invitee's send
 * (Bugbot Medium on PR #795, round 6). Re-claims and repeat sends to the
 * same number never re-pay the lookup.
 */
const EVENT_END_THREAD_VAR = "__event_end_thread_check";

/**
 * Run-level cache of runFiredByEventEnd ("1"/"0") so multi-recipient flows
 * pay the dedupe-key lookup once.
 */
const EVENT_END_RUN_VAR = "__event_end_run";

/** Skip reason recorded on steps suppressed by the thread-activity gate. */
const EVENT_END_THREAD_SKIP = "event_end_thread_active";

/**
 * Anchor fallback when the trigger carries no starts_at: assume the
 * appointment ran at most this long before its end, so mid-appointment
 * texts ("running late", "have to rebook", the incident's exact shape)
 * still count as thread activity. Erring early only widens suppression to
 * a conversation active shortly BEFORE the appointment, which is equally a
 * live thread the canned follow-up must not talk over.
 */
const EVENT_END_ANCHOR_FALLBACK_MS = 2 * 60 * 60_000;

/**
 * The thread-activity anchor for an event_end run: the event's start when
 * known, else its end minus the fallback margin. Empty string when the
 * trigger carries no usable timestamp (gate skipped).
 */
function eventEndActivityAnchorIso(trigger: Record<string, unknown>): string {
  const startsAt = typeof trigger.starts_at === "string" ? trigger.starts_at : "";
  if (startsAt) return startsAt;
  const endsAt = typeof trigger.ends_at === "string" ? trigger.ends_at : "";
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(endMs)) return "";
  return new Date(endMs - EVENT_END_ANCHOR_FALLBACK_MS).toISOString();
}

/** Whether any of the flow's triggers is a calendar event_end trigger. */
function flowHasEventEndTrigger(def: AiFlowDefinition): boolean {
  return flowTriggers(def).some(
    (t) => t.channel === "calendar" && (t as { on?: string }).on === "event_end"
  );
}

/** Whether EVERY calendar trigger on the flow is event_end (no ambiguity). */
function flowCalendarTriggersAllEventEnd(def: AiFlowDefinition): boolean {
  const calendar = flowTriggers(def).filter((t) => t.channel === "calendar");
  return (
    calendar.length > 0 && calendar.every((t) => (t as { on?: string }).on === "event_end")
  );
}

/**
 * Whether THIS run was enqueued by an event_end firing. The run context does
 * not record which trigger fired, but the calendar poller's dedupe key does
 * (`cal:<eventId>:end:<endIso>`, see calendarDedupeKey in
 * src/lib/ai-flows/calendar-poll.ts), so that is authoritative. A run with
 * no dedupe key (manual replays, older rows) falls back to the definition:
 * unambiguous only when EVERY calendar trigger is event_end, a flow also
 * watching event_start/event_created must never have those runs' reminders
 * or cancel texts stood down by this gate (Bugbot Medium on PR #795).
 * Fails CLOSED (not an event_end run) on lookup trouble.
 */
async function runFiredByEventEnd(
  supabase: Supabase,
  run: RunRow,
  def: AiFlowDefinition
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("id", run.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const key = (data as { dedupe_key?: string | null } | null)?.dedupe_key ?? "";
    if (key) return key.startsWith("cal:") && key.includes(":end:");
    return flowCalendarTriggersAllEventEnd(def);
  } catch (e) {
    console.error("event_end gate dedupe-key lookup failed (gate skipped)", e);
    return false;
  }
}

/**
 * Whether the contact's SMS thread has activity SINCE `sinceIso`, an inbound
 * text from them (sms_inbound_jobs), an AI auto-reply delivered to them (the
 * reply lives on the inbound job row, NOT in sms_outbound_log, a text from
 * before the anchor whose reply landed after it still counts), or any other
 * outbound to them (sms_outbound_log: owner/dashboard/MCP/flow sends). Fails
 * OPEN (false) on lookup trouble: a DB hiccup must never mute a follow-up
 * that should send.
 */
async function threadActiveSince(
  supabase: Supabase,
  businessId: string,
  contactE164: string,
  sinceIso: string
): Promise<boolean> {
  try {
    const { data: inbound, error: inErr } = await supabase
      .from("sms_inbound_jobs")
      .select("id")
      .eq("business_id", businessId)
      .eq("customer_e164", contactE164)
      // Inbound after the anchor, OR a job whose delivered AI reply
      // (assistant_reply_text is stamped at delivery, moving updated_at)
      // landed after it. updated_at moves on other transitions too, which
      // only errs toward suppressing a canned text over a live-ish thread.
      .or(
        `created_at.gt.${sinceIso},and(updated_at.gt.${sinceIso},assistant_reply_text.not.is.null)`
      )
      .limit(1);
    if (inErr) throw new Error(`inbound lookup: ${inErr.message}`);
    if (((inbound ?? []) as unknown[]).length > 0) return true;
    const { data: outbound, error: outErr } = await supabase
      .from("sms_outbound_log")
      .select("id")
      .eq("business_id", businessId)
      .eq("to_e164", contactE164)
      .gt("created_at", sinceIso)
      .limit(1);
    if (outErr) throw new Error(`outbound lookup: ${outErr.message}`);
    return ((outbound ?? []) as unknown[]).length > 0;
  } catch (e) {
    console.error("event_end thread-activity lookup failed (sending as normal)", e);
    return false;
  }
}


/**
 * Run-level cache of reminderGuardRunIsEventStart ("1"/"0") so
 * multi-recipient flows pay the dedupe-key lookup once.
 */
const REMINDER_GUARD_RUN_VAR = "__reminder_reschedule_run";
/** Marker value for a recipient whose reminder may send. */
const REMINDER_GUARD_SEND = "send";
/** Bounded message read per channel; newest first, the guard re-sorts. */
const REMINDER_GUARD_MESSAGE_LIMIT = 200;

/** Whether any of the flow's triggers is a calendar event_start trigger. */
function flowHasEventStartTrigger(def: AiFlowDefinition): boolean {
  return flowTriggers(def).some(
    (t) => t.channel === "calendar" && (t as { on?: string }).on === "event_start"
  );
}

/** Whether EVERY calendar trigger on the flow is event_start. */
function flowCalendarTriggersAllEventStart(def: AiFlowDefinition): boolean {
  const calendar = flowTriggers(def).filter((t) => t.channel === "calendar");
  return (
    calendar.length > 0 && calendar.every((t) => (t as { on?: string }).on === "event_start")
  );
}

function triggerString(scope: Scope, key: string): string | null {
  const value = scope.trigger[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Whether THIS run was enqueued by an event_start firing. The calendar
 * poller's dedupe key (`cal:<eventId>:<startIso>`, plus the per-guest
 * suffix) is authoritative, the same posture as runFiredByEventEnd: an
 * event_end, event_created, or event_canceled run of a mixed-trigger
 * flow is never gated. A run with no dedupe key (manual replays, older
 * rows) falls back to the definition, unambiguous only when EVERY
 * calendar trigger is event_start. Lookup trouble throws; the caller
 * fails open.
 */
async function reminderGuardRunIsEventStart(
  supabase: Supabase,
  run: RunRow,
  def: AiFlowDefinition,
  scope: Scope
): Promise<boolean> {
  const cached = scope.vars[REMINDER_GUARD_RUN_VAR];
  if (cached === "1" || cached === "0") return cached === "1";
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("dedupe_key")
    .eq("id", run.id)
    .maybeSingle();
  if (error) throw new Error(`reminder guard dedupe-key lookup: ${error.message}`);
  const key = (data as { dedupe_key?: string | null } | null)?.dedupe_key ?? "";
  const result = key
    ? isEventStartDedupeKey(key, triggerString(scope, "event_id"), triggerString(scope, "starts_at"))
    : flowCalendarTriggersAllEventStart(def);
  scope.vars[REMINDER_GUARD_RUN_VAR] = result ? "1" : "0";
  return result;
}

type ReminderGuardRecipient = { phone: string | null; email: string | null; key: string };

/**
 * The concrete recipients of a send step, empty when the step is not
 * addressed to a concrete customer: a named teammate, an employee
 * ref, a group reply, or an unresolvable address (the planner skips
 * those sends anyway). An email step lists to, cc, and bcc, so an
 * invitee copied on an owner-addressed reminder is still gated.
 * Internal recipients are never gated.
 */
async function reminderGuardRecipients(
  supabase: Supabase,
  run: RunRow,
  step: FlowStep,
  scope: Scope
): Promise<ReminderGuardRecipient[]> {
  if (step.type === "send_email") {
    const addresses = [step.to ?? "", ...(step.cc ?? []), ...(step.bcc ?? [])]
      .map((raw) => renderTemplate(raw, scope).trim().toLowerCase())
      .filter((address) => address.includes("@"));
    return [...new Set(addresses)].map((email) => ({ phone: null, email, key: email }));
  }
  if (step.type !== "send_sms" && step.type !== "send_whatsapp") return [];
  if (step.type === "send_sms" && step.replyToGroup) return [];
  if (step.toAgentName || step.toAgentNameVar) return [];
  if (step.toRef?.source === "employee") return [];
  let to = "";
  if (step.toRef) {
    const resolved = await resolveContactRef(supabase, run.business_id, step.toRef);
    to = resolved?.phone ?? "";
  } else {
    to = renderTemplate(step.to ?? "", scope).trim();
    // Reminder phone fallback (NCPO-134): the event carried no phone
    // but a saved contact / lead record did. Gate that recipient
    // exactly like an extracted one.
    if (
      (!to || EMPTYISH_RECIPIENTS.includes(to.toLowerCase())) &&
      reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) === (step.to ?? "")
    ) {
      to = reminderPhoneVar(scope, REMINDER_PHONE_PHONE_VAR) ?? to;
    }
  }
  const phone = normalizeE164(to);
  if (phone === null) {
    // No-phone reminder (NCPO-134): the fallback resolution found no
    // unambiguous number, but the reschedule guard must still decide
    // before the owner is alerted, or a cancelled/moved booking
    // pages the owner about a reminder that should never send. Gate
    // on the invitee email identity instead of a phone.
    const fallbackStatus = reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR);
    if (
      (fallbackStatus === "not_found" || fallbackStatus === "ambiguous") &&
      reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) === (step.to ?? "")
    ) {
      const fallbackEmail = reminderPhoneVar(scope, REMINDER_PHONE_EMAIL_VAR);
      return [{ phone: null, email: fallbackEmail, key: fallbackEmail ?? "reminder-no-phone" }];
    }
    return [];
  }
  return [{ phone, email: null, key: phone }];
}

type ReminderGuardInvitee = {
  phone: string | null;
  email: string | null;
  who: string;
  isInvitee: boolean;
  phoneKnownInvitee: boolean;
};

/**
 * Invitee identity for this run and whether the recipient is that
 * invitee. A per-guest run gates only its own guest: guest vars win
 * over the trigger text's attendee list. Otherwise the trigger text
 * plus lead/invitee vars name the invitee. A recipient mismatching a
 * known same-channel identity is internal or another guest; a
 * recipient on a channel with no known identity is treated as the
 * invitee (the staff check in the caller still excludes teammates).
 */
function reminderGuardInvitee(scope: Scope, recipient: ReminderGuardRecipient): ReminderGuardInvitee {
  const windowText = triggerString(scope, "windowText") ?? "";
  const fromText = inviteeIdentityFromWindowText(windowText);
  const phones = new Set<string>();
  const emails = new Set<string>();
  const addPhone = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const phone = normalizeE164(raw);
    if (phone !== null) phones.add(phone);
  };
  const addEmail = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const email = raw.trim().toLowerCase();
    if (email.includes("@")) emails.add(email);
  };
  const guestEmail = scope.vars.guest_email ?? scope.trigger.guest_email;
  const guestPhone = scope.vars.guest_phone ?? scope.trigger.guest_phone;
  const perGuest =
    (typeof guestEmail === "string" && guestEmail.includes("@")) ||
    (typeof guestPhone === "string" && normalizeE164(guestPhone) !== null);
  const pairs: InviteeContactPair[] = [];
  const addPair = (phone: unknown, email: unknown): void => {
    pairs.push({
      phone: typeof phone === "string" ? phone : null,
      email: typeof email === "string" ? email : null
    });
  };
  if (perGuest) {
    addEmail(guestEmail);
    addPhone(guestPhone);
    addPair(guestPhone, guestEmail);
  } else {
    for (const phone of fromText.phones) phones.add(phone);
    for (const email of fromText.emails) emails.add(email);
    for (const pair of fromText.pairs) pairs.push(pair);
    for (const key of ["lead_phone", "invitee_phone"]) addPhone(scope.vars[key]);
    for (const key of ["lead_email", "invitee_email"]) addEmail(scope.vars[key]);
    addPair(scope.vars.lead_phone, scope.vars.lead_email);
    addPair(scope.vars.invitee_phone, scope.vars.invitee_email);
  }
  if (fromText.organizerEmail !== null) emails.delete(fromText.organizerEmail);
  const coworkerEmail = scope.coworker?.email?.trim().toLowerCase() ?? "";
  if (coworkerEmail.length > 0) emails.delete(coworkerEmail);

  // Reminder phone fallback (NCPO-134): the resolved number is the
  // invitee by construction, paired with the invitee email, even
  // though no event/var phone named it. phoneKnownInvitee stays
  // based on the event-known phones so the caller's staff check
  // still runs on a fallback number.
  const fallbackPhone = reminderPhoneVar(scope, REMINDER_PHONE_PHONE_VAR);
  const fallbackEmail = reminderPhoneVar(scope, REMINDER_PHONE_EMAIL_VAR);
  const recipientIsFallback =
    fallbackPhone !== null && recipient.phone === fallbackPhone;
  if (recipientIsFallback) {
    pairs.push({ phone: fallbackPhone, email: fallbackEmail });
    if (fallbackEmail !== null) emails.add(fallbackEmail);
  }
  const phoneKnownInvitee = recipient.phone !== null && phones.has(recipient.phone);
  const emailKnownInvitee = recipient.email !== null && emails.has(recipient.email);
  let isInvitee = true;
  if (recipient.email !== null && recipient.email === fromText.organizerEmail) isInvitee = false;
  if (recipient.email !== null && recipient.email === coworkerEmail) isInvitee = false;
  if (
    recipient.phone !== null &&
    phones.size > 0 &&
    !phoneKnownInvitee &&
    !recipientIsFallback
  ) {
    isInvitee = false;
  }
  if (recipient.email !== null && emails.size > 0 && !emailKnownInvitee) isInvitee = false;

  const nameRaw =
    scope.vars.guest_name ?? scope.vars.invitee_name ?? scope.vars.lead_name ??
    scope.vars.client_first_name;
  const who =
    typeof nameRaw === "string" && nameRaw.trim().length > 0 ? nameRaw.trim() : recipient.key;
  // The other channel only when paired with this recipient: an SMS
  // recipient in a multi-guest run never inherits the first collected
  // email (another guest's), and vice versa. Unpaired stays unset.
  const contact = resolveInviteeContact({
    recipientPhone: recipient.phone,
    recipientEmail: recipient.email,
    pairs,
    knownPhones:
      recipientIsFallback && fallbackPhone !== null ? [...phones, fallbackPhone] : [...phones],
    knownEmails: [...emails]
  });
  return {
    phone: contact.phone,
    email: contact.email,
    who,
    isInvitee,
    phoneKnownInvitee
  };
}

/**
 * DB lookups for the guard, injected into the pure decision. Anchor and
 * cancellation come from the event_created / event_canceled runs and
 * the booking ledger; outbound messages are residency-routed (the read
 * only suppresses a reminder, so a vps tenant reads their box and a
 * failed box read throws into the caller's fail-open path rather than
 * reading as "no signal"). No calendar provider API calls.
 */
function reminderGuardLookups(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  invitee: ReminderGuardInvitee
): ReminderGuardLookups {
  const eventId = triggerString(scope, "event_id");
  const startsAt = triggerString(scope, "starts_at");
  const attendeeKeys: string[] = [];
  if (invitee.phone !== null) attendeeKeys.push(`phone:${invitee.phone}`);
  if (invitee.email !== null) attendeeKeys.push(`email:${invitee.email}`);

  const loadAnchor: ReminderGuardLookups["loadAnchor"] = async () => {
    let anchorIso: string | null = null;
    let cancelledAt: string | null = null;
    let cancelledId: string | null = null;
    let manageToken: string | null = null;
    const considerAnchor = (iso: unknown): void => {
      if (typeof iso !== "string" || iso.length === 0) return;
      if (anchorIso === null || iso < anchorIso) anchorIso = iso;
    };
    const considerCancelled = (iso: unknown, id: unknown): void => {
      if (typeof iso !== "string" || iso.length === 0) return;
      if (cancelledAt === null || iso < cancelledAt) {
        cancelledAt = iso;
        cancelledId = typeof id === "string" ? id : null;
      }
    };
    if (eventId !== null) {
      const emails = invitee.email !== null ? [invitee.email] : [];
      const keys = [
        `cal:${eventId}`,
        ...emails.flatMap((email) => [`cal:${eventId}:guest:${email}`, `cal:${eventId}:${email}`]),
        `cal:${eventId}:cancelled`,
        ...emails.map((email) => `cal:${eventId}:cancelled:guest:${email}`)
      ];
      const { data, error } = await supabase
        .from("ai_flow_runs")
        .select("id,dedupe_key,created_at")
        .eq("business_id", run.business_id)
        .in("dedupe_key", keys)
        .limit(100);
      if (error) throw new Error(`reminder guard anchor run lookup: ${error.message}`);
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const dedupe = typeof row.dedupe_key === "string" ? row.dedupe_key : "";
        if (dedupe.includes(":cancelled")) considerCancelled(row.created_at, row.id);
        else considerAnchor(row.created_at);
      }
    }
    const bookingRows = new Map<string, Record<string, unknown>>();
    const collectBookings = async (
      query: PromiseLike<{ data: unknown; error: { message: string } | null }>
    ): Promise<void> => {
      const { data, error } = await query;
      if (error) throw new Error(`reminder guard booking lookup: ${error.message}`);
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        if (typeof row.id === "string") bookingRows.set(row.id, row);
      }
    };
    const bookingColumns =
      "id,created_at,cancelled_at,manage_token,event_id,start_at,attendee_key,attendee_email";
    if (eventId !== null) {
      await collectBookings(
        supabase
          .from("calendar_booking_dedupe")
          .select(bookingColumns)
          .eq("business_id", run.business_id)
          .eq("event_id", eventId)
          .limit(20)
      );
    }
    if (attendeeKeys.length > 0 && startsAt !== null) {
      await collectBookings(
        supabase
          .from("calendar_booking_dedupe")
          .select(bookingColumns)
          .eq("business_id", run.business_id)
          .in("attendee_key", attendeeKeys)
          .eq("start_at", startsAt)
          .limit(20)
      );
    }
    for (const row of bookingRows.values()) {
      considerAnchor(row.created_at);
      // cancelled_at counts only on this recipient's own row: a
      // multi-guest event carries one ledger row per guest, and
      // another guest's cancellation must not hold this reminder.
      // invitee.phone/email already carry the paired other channel
      // when one is known (resolveInviteeContact); a row carrying
      // only the unpaired missing channel cannot be tied to this
      // recipient safely, so it deliberately does not match.
      if (
        bookingRowMatchesRecipient(
          {
            attendeeKey: typeof row.attendee_key === "string" ? row.attendee_key : null,
            attendeeEmail: typeof row.attendee_email === "string" ? row.attendee_email : null
          },
          invitee.phone,
          invitee.email
        )
      ) {
        considerCancelled(row.cancelled_at, row.id);
      }
      if (manageToken === null && typeof row.manage_token === "string" && row.manage_token) {
        manageToken = row.manage_token;
      }
    }
    return { anchorIso, cancelledAt, cancelledId, manageToken };
  };

  const loadMessages: ReminderGuardLookups["loadMessages"] = async (windowStartIso) => {
    const messages: ReminderGuardMessage[] = [];
    const vps = await edgeIsVpsReadMode(supabase, run.business_id);
    if (invitee.phone !== null) {
      type SmsRow = {
        id?: string;
        body?: string | null;
        source?: string | null;
        created_at?: string | null;
        to_e164?: string | null;
      };
      let rows: SmsRow[] | null;
      if (vps) {
        rows = await edgeReadMovedRowsOrNull<SmsRow>(supabase, run.business_id, {
          table: "sms_outbound_log",
          columns: ["id", "body", "source", "created_at", "to_e164"],
          filters: [
            { column: "business_id", op: "eq", value: run.business_id },
            { column: "to_e164", op: "eq", value: invitee.phone },
            { column: "deleted_at", op: "is", value: null },
            { column: "created_at", op: "gte", value: windowStartIso }
          ],
          order: [{ column: "created_at", ascending: false }],
          limit: REMINDER_GUARD_MESSAGE_LIMIT
        });
        if (rows === null) throw new Error("reminder guard sms box read failed");
      } else {
        const { data, error } = await supabase
          .from("sms_outbound_log")
          .select("id,body,source,created_at,to_e164")
          .eq("business_id", run.business_id)
          .eq("to_e164", invitee.phone)
          .is("deleted_at", null)
          .gte("created_at", windowStartIso)
          .order("created_at", { ascending: false })
          .limit(REMINDER_GUARD_MESSAGE_LIMIT);
        if (error) throw new Error(`reminder guard sms lookup: ${error.message}`);
        rows = (data ?? []) as SmsRow[];
      }
      const codes = [...new Set(rows.flatMap((row) => smsShortLinkCodes(row.body ?? "")))];
      const resolved = new Map<string, string>();
      if (codes.length > 0) {
        const { data, error } = await supabase
          .from("sms_links")
          .select("short_code,original_url")
          .eq("business_id", run.business_id)
          .in("short_code", codes)
          .limit(codes.length);
        if (error) throw new Error(`reminder guard short link lookup: ${error.message}`);
        for (const row of (data ?? []) as Array<Record<string, unknown>>) {
          if (typeof row.short_code === "string" && typeof row.original_url === "string") {
            resolved.set(row.short_code, row.original_url);
          }
        }
      }
      for (const row of rows) {
        messages.push({
          id: row.id ?? "",
          channel: "sms",
          source: row.source ?? "",
          body: row.body ?? "",
          createdAt: row.created_at ?? "",
          toPhone: row.to_e164 ?? invitee.phone,
          resolvedUrls: smsShortLinkCodes(row.body ?? "")
            .map((code) => resolved.get(code))
            .filter((url): url is string => url !== undefined)
        });
      }
    }
    if (invitee.email !== null) {
      type EmailRow = {
        id?: string;
        subject?: string | null;
        body_preview?: string | null;
        body_full?: string | null;
        source?: string | null;
        created_at?: string | null;
        to_email?: string | null;
      };
      let rows: EmailRow[] | null;
      if (vps) {
        rows = await edgeReadMovedRowsOrNull<EmailRow>(supabase, run.business_id, {
          table: "email_log",
          columns: ["id", "subject", "body_preview", "body_full", "source", "created_at", "to_email"],
          filters: [
            { column: "business_id", op: "eq", value: run.business_id },
            { column: "direction", op: "eq", value: "outbound" },
            { column: "to_email", op: "ilike", value: emailIlikePattern(invitee.email) },
            { column: "deleted_at", op: "is", value: null },
            { column: "created_at", op: "gte", value: windowStartIso }
          ],
          order: [{ column: "created_at", ascending: false }],
          limit: REMINDER_GUARD_MESSAGE_LIMIT
        });
        if (rows === null) throw new Error("reminder guard email box read failed");
      } else {
        const { data, error } = await supabase
          .from("email_log")
          .select("id,subject,body_preview,body_full,source,created_at,to_email")
          .eq("business_id", run.business_id)
          .eq("direction", "outbound")
          .ilike("to_email", emailIlikePattern(invitee.email))
          .is("deleted_at", null)
          .gte("created_at", windowStartIso)
          .order("created_at", { ascending: false })
          .limit(REMINDER_GUARD_MESSAGE_LIMIT);
        if (error) throw new Error(`reminder guard email lookup: ${error.message}`);
        rows = (data ?? []) as EmailRow[];
      }
      for (const row of rows) {
        messages.push({
          id: row.id ?? "",
          channel: "email",
          source: row.source ?? "",
          body: [row.subject ?? "", row.body_full ?? row.body_preview ?? ""]
            .filter((part) => part.length > 0)
            .join("\n"),
          createdAt: row.created_at ?? "",
          toEmail: row.to_email ?? invitee.email
        });
      }
    }
    return messages;
  };

  const loadLaterBookings: ReminderGuardLookups["loadLaterBookings"] = async (windowStartIso) => {
    const rows = new Map<string, Record<string, unknown>>();
    const collect = async (
      query: PromiseLike<{ data: unknown; error: { message: string } | null }>
    ): Promise<void> => {
      const { data, error } = await query;
      if (error) throw new Error(`reminder guard later booking lookup: ${error.message}`);
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        if (typeof row.id === "string") rows.set(row.id, row);
      }
    };
    const columns = "id,event_id,created_at,start_at";
    if (attendeeKeys.length > 0) {
      await collect(
        supabase
          .from("calendar_booking_dedupe")
          .select(columns)
          .eq("business_id", run.business_id)
          .in("attendee_key", attendeeKeys)
          .gt("created_at", windowStartIso)
          .is("cancelled_at", null)
          .order("created_at", { ascending: true })
          .limit(50)
      );
    }
    if (invitee.email !== null) {
      await collect(
        supabase
          .from("calendar_booking_dedupe")
          .select(columns)
          .eq("business_id", run.business_id)
          .ilike("attendee_email", emailIlikePattern(invitee.email))
          .gt("created_at", windowStartIso)
          .is("cancelled_at", null)
          .order("created_at", { ascending: true })
          .limit(50)
      );
    }
    return [...rows.values()].map((row) => ({
      id: row.id as string,
      eventId: typeof row.event_id === "string" ? row.event_id : null,
      createdAt: typeof row.created_at === "string" ? row.created_at : "",
      startAt: typeof row.start_at === "string" ? row.start_at : null
    }));
  };

  return { loadAnchor, loadMessages, loadLaterBookings };
}

/**
 * Decide once per recipient whether this customer step is a reminder
 * superseded by a reschedule or cancel signal. Returns the skip reason
 * when the step must not send, null when it may. The decision is
 * stamped in a per-recipient marker var, so repeat sends to the same
 * recipient never re-pay the lookup and the owner is notified once.
 * Any lookup trouble fails OPEN (send) with a warning log: a DB hiccup
 * must never mute a reminder that should send.
 */
async function reminderGuardStepSkip(
  supabase: Supabase,
  run: RunRow,
  def: AiFlowDefinition,
  index: number,
  step: FlowStep,
  scope: Scope
): Promise<string | null> {
  const candidates = await reminderGuardRecipients(supabase, run, step, scope);
  let recipient: ReminderGuardRecipient | null = null;
  let invitee: ReminderGuardInvitee | null = null;
  for (const candidate of candidates) {
    const candidateInvitee = reminderGuardInvitee(scope, candidate);
    if (candidateInvitee.isInvitee) {
      recipient = candidate;
      invitee = candidateInvitee;
      break;
    }
  }
  if (recipient === null || invitee === null) return null;
  const markerVar = reminderGuardMarkerVar(recipient.key);
  const stamped = scope.vars[markerVar];
  if (stamped === REMINDER_GUARD_SEND) return null;
  if (typeof stamped === "string" && stamped.length > 0) return stamped;
  // The fail-open catch covers the LOOKUP only. Once the decision is
  // skip, post-decision persistence and telemetry run outside it,
  // guarded separately, so a logging or write error can never
  // overwrite the skip marker with send and release a held reminder.
  let decision: Awaited<ReturnType<typeof evaluateReminderRescheduleGuard>>;
  try {
    if (recipient.phone !== null && !invitee.phoneKnownInvitee) {
      const staff = await staffNumberCheck(supabase, run.business_id, [recipient.phone], null);
      if (staff.readFailed) throw new Error("reminder guard staff lookup failed");
      if (staff.staff) return null;
    }
    if (!(await reminderGuardRunIsEventStart(supabase, run, def, scope))) {
      scope.vars[markerVar] = REMINDER_GUARD_SEND;
      return null;
    }
    decision = await evaluateReminderRescheduleGuard(
      {
        windowText: triggerString(scope, "windowText") ?? "",
        eventId: triggerString(scope, "event_id"),
        startsAt: triggerString(scope, "starts_at") ?? "",
        nowIso: new Date().toISOString(),
        inviteePhone: invitee.phone,
        inviteeEmail: invitee.email
      },
      reminderGuardLookups(supabase, run, scope, invitee)
    );
  } catch (e) {
    scope.vars[markerVar] = REMINDER_GUARD_SEND;
    const detail = e instanceof Error ? e.message : String(e);
    console.error("reminder reschedule guard lookup failed (sending as normal)", e);
    try {
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_reminder_guard_lookup_failed",
        message: "Reminder reschedule guard lookup failed, so the reminder was sent as normal",
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: index,
          recipient: recipient.key,
          detail
        }
      });
    } catch (logError) {
      console.error("reminder guard lookup-failure log failed", logError);
    }
    return null;
  }
  if (decision.action === "send") {
    scope.vars[markerVar] = REMINDER_GUARD_SEND;
    return null;
  }
  scope.vars[markerVar] = decision.skipReason;
  try {
    appendActionTaken(
      scope,
      decision.kind === "cancelled"
        ? "skipped the appointment reminder, the booking was cancelled (owner notified)"
        : "skipped the appointment reminder, a reschedule was already requested for this booking (owner notified)"
    );
  } catch (e) {
    console.error("reminder guard action-taken note failed (reminder stays held)", e);
  }
  try {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: REMINDER_HELD_LOG_EVENT,
      message:
        decision.kind === "cancelled"
          ? "Appointment reminder held: the booking was cancelled, so the reminder was not sent"
          : "Appointment reminder held: a reschedule was already requested for this booking, so the reminder was not sent",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        signal: decision.signal,
        kind: decision.kind,
        matched_id: decision.matchedId,
        matched_at: decision.matchedAt,
        recipient: recipient.key,
        event_id: triggerString(scope, "event_id"),
        starts_at: triggerString(scope, "starts_at")
      }
    });
    await telemetryRecord(supabase, REMINDER_HELD_LOG_EVENT, {
      run_id: run.id,
      business_id: run.business_id,
      flow_id: run.flow_id,
      signal: decision.signal
    });
  } catch (e) {
    console.error("reminder guard held log/telemetry failed (reminder stays held)", e);
  }
  try {
    await notifyOwnerStep(supabase, run, index, {
      kind: "notify_owner",
      message: reminderHeldOwnerMessage({
        who: invitee.who,
        kind: decision.kind,
        startsAtLabel: triggerString(scope, "event_title")
      })
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("reminder guard owner notify failed", detail);
    try {
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_reminder_held_owner_notify_failed",
        message: `Owner notice for a held appointment reminder failed: ${detail}`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, detail }
      });
    } catch (logError) {
      console.error("reminder guard owner-notify failure log failed", logError);
    }
  }
  return decision.skipReason;
}

/**
 * Reminder phone fallback (NCPO-134). A calendar event_start reminder
 * whose templated recipient rendered empty/"none" plans
 * no_recipient_phone and used to skip silently, even when the saved
 * contact or a lead record held the invitee's number (KYP Ads
 * pre-call reminders, Dec 23 2026). Before the reschedule guard runs,
 * resolve the number from the matched contact, a same-email duplicate
 * contact, or a lead record tied by email / website answer (pure
 * decision in reminder_phone_fallback.ts; never by name). The result
 * is stamped in run vars so the guard gates the resolved recipient
 * as the invitee, runStep rewrites the planned skip into a send, and
 * repeat steps / quiet-hours resumes never re-query or re-alert.
 * No unambiguous number: stamp a pending alert; the caller fires it
 * (once per run, with its log) only after the reschedule guard
 * clears, then the step skips with its usual actions_taken note.
 */
const REMINDER_PHONE_STATUS_VAR = "__reminder_phone_fallback_status";
const REMINDER_PHONE_PHONE_VAR = "__reminder_phone_fallback_phone";
const REMINDER_PHONE_SOURCE_VAR = "__reminder_phone_fallback_source";
const REMINDER_PHONE_EMAIL_VAR = "__reminder_phone_fallback_email";
const REMINDER_PHONE_ALERTED_VAR = "__reminder_phone_fallback_owner_alerted";
const REMINDER_PHONE_TEMPLATE_VAR = "__reminder_phone_fallback_template";
const REMINDER_PHONE_LEAD_EMAILS_VAR = "__reminder_phone_fallback_lead_emails";
const REMINDER_PHONE_PENDING_ALERT_VAR = "__reminder_phone_fallback_pending_alert";
const REMINDER_PHONE_LOOKUP_DETAIL_VAR = "__reminder_phone_fallback_lookup_detail";
const REMINDER_PHONE_CONTACT_LIMIT = 50;
const REMINDER_PHONE_LEAD_LIMIT = 200;

function reminderPhoneVar(scope: Scope, key: string): string | null {
  const value = scope.vars[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Only a customer-facing templated send_sms / send_whatsapp whose
 * recipient rendered emptyish (the planner's no_recipient_phone
 * skip) is eligible. Teammate, toRef, group, and owner-facing sends
 * keep their existing semantics untouched.
 */
function reminderPhoneFallbackApplicable(
  step: FlowStep,
  scope: Scope
): step is Extract<FlowStep, { type: "send_sms" } | { type: "send_whatsapp" }> {
  if (step.type !== "send_sms" && step.type !== "send_whatsapp") return false;
  if (step.toAgentName || step.toAgentNameVar || step.toRef) return false;
  if (step.type === "send_sms" && (step.replyToGroup || step.ownerFacing)) return false;
  if (!(step.to ?? "").includes("{{")) return false;
  // A plain templated recipient is customer-facing by platform
  // semantics, except the known internal forms (a claimed-agent /
  // owner / staff phone var). Those keep the plain skip.
  if (/\{\{\s*vars\.[^}]*?(?:agent|teammate|owner|staff|employee|claimer|claimed)/i.test(step.to ?? "")) {
    return false;
  }
  const rendered = renderTemplate(step.to ?? "", scope).trim().toLowerCase();
  return !rendered || EMPTYISH_RECIPIENTS.includes(rendered);
}

function reminderInviteeIdentity(scope: Scope): { email: string | null; name: string | null } {
  const windowText = triggerString(scope, "windowText") ?? "";
  const fromText = inviteeIdentityFromWindowText(windowText);
  let email: string | null = null;
  for (const key of ["guest_email", "invitee_email", "lead_email"]) {
    const value = scope.vars[key];
    if (typeof value === "string" && value.trim().includes("@")) {
      email = value.trim().toLowerCase();
      break;
    }
  }
  if (email === null) email = fromText.emails[0] ?? null;
  const usableName = (value: unknown): value is string =>
    typeof value === "string" &&
    value.trim().length > 0 &&
    !EMPTYISH_RECIPIENTS.includes(value.trim().toLowerCase());
  let name: string | null = null;
  for (const key of ["guest_name", "invitee_name", "lead_name"]) {
    const value = scope.vars[key];
    if (usableName(value)) {
      name = value.trim();
      break;
    }
  }
  if (name === null) {
    const first = scope.vars.invitee_first_name;
    const last = scope.vars.invitee_last_name;
    const parts = [first, last].filter(usableName);
    if (parts.length > 0) name = parts.map((part) => part.trim()).join(" ");
  }
  if (name === null) name = inviteeNameFromWindowText(windowText);
  return { email, name };
}

async function maybeResolveReminderPhoneFallback(
  supabase: Supabase,
  run: RunRow,
  def: AiFlowDefinition,
  index: number,
  step: FlowStep,
  scope: Scope
): Promise<void> {
  if (!reminderPhoneFallbackApplicable(step, scope)) return;
  if (reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR) !== null) return;
  // Bind the resolution to this recipient template: a later step
  // addressed through a different var must never inherit the
  // invitee's number (mutually exclusive reminder variants share
  // the template, so they still resolve once).
  scope.vars[REMINDER_PHONE_TEMPLATE_VAR] = step.to ?? "";
  // A mixed-trigger flow's event_created / event_canceled run is not
  // a reminder: the dedupe-key check the guard uses decides.
  let isEventStart = false;
  try {
    isEventStart = await reminderGuardRunIsEventStart(supabase, run, def, scope);
  } catch (e) {
    console.error("reminder phone fallback event_start check failed", e);
  }
  if (!isEventStart) {
    scope.vars[REMINDER_PHONE_STATUS_VAR] = "not_event_start";
    return;
  }
  const windowText = triggerString(scope, "windowText") ?? "";
  const identity = reminderInviteeIdentity(scope);
  const websiteHosts = websiteHostsFromWindowText(windowText);
  let resolution: ReminderPhoneResolution = { kind: "not_found" };
  let lookupDetail: string | null = null;
  try {
    let matchedContact: ReminderFallbackContactRow | null = null;
    const matchedId = reminderPhoneVar(scope, "__lead_contact_id");
    if (matchedId !== null) {
      const { data, error } = await supabase
        .from("contacts")
        .select("id,customer_e164,alias_e164s,email")
        .eq("business_id", run.business_id)
        .eq("id", matchedId)
        .maybeSingle();
      if (error) throw new Error(`matched contact lookup: ${error.message}`);
      matchedContact = (data as ReminderFallbackContactRow | null) ?? null;
    }
    let sameEmailContacts: ReminderFallbackContactRow[] = [];
    let truncated = false;
    if (identity.email !== null) {
      const key = emailContactKey(identity.email);
      const orFilter = key
        ? `email.ilike.${emailIlikePattern(identity.email)},customer_e164.eq.${key}`
        : `email.ilike.${emailIlikePattern(identity.email)}`;
      const { data, error } = await supabase
        .from("contacts")
        .select("id,customer_e164,alias_e164s,email")
        .eq("business_id", run.business_id)
        .or(orFilter)
        .limit(REMINDER_PHONE_CONTACT_LIMIT + 1);
      if (error) throw new Error(`same-email contact lookup: ${error.message}`);
      sameEmailContacts = (data ?? []) as ReminderFallbackContactRow[];
      if (sameEmailContacts.length > REMINDER_PHONE_CONTACT_LIMIT) truncated = true;
    }
    // No matched id: a single contact carrying the invitee email IS
    // the contact found by invitee email (tier 1). Several stay tier
    // 2, where exactly one distinct phone must result.
    if (matchedContact === null && sameEmailContacts.length === 1) {
      matchedContact = sameEmailContacts[0];
    }
    const leadById = new Map<string, ReminderFallbackLeadRow>();
    const collectLeads = async (
      query: PromiseLike<{ data: unknown; error: { message: string } | null }>
    ): Promise<void> => {
      const { data, error } = await query;
      if (error) throw new Error(`lead record lookup: ${error.message}`);
      const rows = (data ?? []) as Array<ReminderFallbackLeadRow & { id?: string }>;
      if (rows.length > REMINDER_PHONE_LEAD_LIMIT) truncated = true;
      for (const row of rows) {
        if (typeof row.id === "string") leadById.set(row.id, row);
      }
    };
    if (identity.email !== null) {
      await collectLeads(
        supabase
          .from("lead_submissions")
          .select("id,email,phone_e164,fields")
          .eq("business_id", run.business_id)
          .ilike("email", emailIlikePattern(identity.email))
          .limit(REMINDER_PHONE_LEAD_LIMIT + 1)
      );
    }
    for (const host of websiteHosts) {
      // Contains match is a superset (www/scheme/path variants); the
      // pure resolver re-normalizes and compares hosts exactly.
      await collectLeads(
        supabase
          .from("lead_submissions")
          .select("id,email,phone_e164,fields")
          .eq("business_id", run.business_id)
          .filter("fields->>website", "ilike", `%${host}%`)
          .limit(REMINDER_PHONE_LEAD_LIMIT + 1)
      );
    }
    resolution = resolveReminderPhoneFallback({
      matchedContact,
      sameEmailContacts,
      leadRows: [...leadById.values()],
      inviteeEmail: identity.email,
      websiteHosts,
      truncated
    });
  } catch (e) {
    // A lookup failure must not silently eat the reminder: fall into
    // the not-found path so the owner is alerted and can text the
    // invitee directly, with the failure logged for operators.
    lookupDetail = e instanceof Error ? e.message : String(e);
    console.error("reminder phone fallback lookup failed", e);
    resolution = { kind: "not_found" };
  }
  scope.vars[REMINDER_PHONE_STATUS_VAR] = resolution.kind;
  if (identity.email !== null) scope.vars[REMINDER_PHONE_EMAIL_VAR] = identity.email;
  if (resolution.kind === "resolved") {
    scope.vars[REMINDER_PHONE_PHONE_VAR] = resolution.phone;
    scope.vars[REMINDER_PHONE_SOURCE_VAR] = resolution.source;
    if (resolution.leadEmails && resolution.leadEmails.length > 0) {
      scope.vars[REMINDER_PHONE_LEAD_EMAILS_VAR] = JSON.stringify(resolution.leadEmails);
    }
    return;
  }
  // Defer the owner alert until the reschedule guard clears (the
  // caller fires maybeAlertReminderNoPhone then). Stamp everything
  // the alert needs so a crash/resume between the guard and the
  // alert still alerts exactly once, and a held booking never does.
  const ambiguous = resolution.kind === "ambiguous";
  const timeZone =
    reminderPhoneVar(scope, "invitee_timezone") ??
    triggerString(scope, "timezone") ??
    triggerString(scope, "event_timezone");
  scope.vars[REMINDER_PHONE_PENDING_ALERT_VAR] = reminderNoPhoneOwnerMessage({
    inviteeName: identity.name,
    inviteeEmail: identity.email,
    eventTitle:
      triggerString(scope, "event_title") ??
      triggerString(scope, "title") ??
      eventTitleFromWindowText(windowText),
    eventTimeLabel: formatReminderEventTime(triggerString(scope, "starts_at"), timeZone),
    ambiguous
  });
  if (lookupDetail !== null) {
    scope.vars[REMINDER_PHONE_LOOKUP_DETAIL_VAR] = lookupDetail;
  }
}

/**
 * Fire the deferred no-phone owner alert, once per run. Called only
 * after the reschedule guard returned null for this step, so a
 * rescheduled/cancelled booking produces no no-phone alert, log, or
 * alerted stamp. The pending message rides run vars, so a resume
 * after a crash between the guard and the alert still fires it; the
 * alerted stamp plus the notify idempotency key keep it once-only.
 */
async function maybeAlertReminderNoPhone(
  supabase: Supabase,
  run: RunRow,
  index: number,
  step: FlowStep,
  scope: Scope
): Promise<void> {
  const status = reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR);
  if (status !== "not_found" && status !== "ambiguous") return;
  if (reminderPhoneVar(scope, REMINDER_PHONE_ALERTED_VAR) !== null) return;
  const message = reminderPhoneVar(scope, REMINDER_PHONE_PENDING_ALERT_VAR);
  if (message === null) return;
  // Only the step the resolution was bound to may fire it, and only
  // while its recipient still renders empty: a later teammate/email
  // step, or a var that filled in meanwhile, must not page the owner
  // about a reminder that is sending (or was held) another way.
  if (!reminderPhoneFallbackApplicable(step, scope)) return;
  if (reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) !== (step.to ?? "")) return;
  const ambiguous = status === "ambiguous";
  const lookupDetail = reminderPhoneVar(scope, REMINDER_PHONE_LOOKUP_DETAIL_VAR);
  let alerted = false;
  try {
    // The notify_owner ladder (SMS, alpha, email fallback) with a
    // run-scoped idempotency key, so a retry after a crash between
    // the alert and the context persist cannot text the owner twice.
    const outcome = await notifyOwnerStep(
      supabase,
      run,
      index,
      { kind: "notify_owner", message },
      undefined,
      { skipRender: true, idempotencyKey: `aiflow-reminder-nophone:${run.id}` }
    );
    alerted =
      outcome.kind === "ok" &&
      typeof (outcome.result as { notified?: unknown } | undefined)?.notified === "string";
  } catch (e) {
    console.error("reminder no-phone owner alert failed", e);
  }
  scope.vars[REMINDER_PHONE_ALERTED_VAR] = alerted ? "1" : "failed";
  try {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: lookupDetail !== null ? "warn" : "info",
      event: "ai_flow_reminder_skipped_no_phone",
      message: ambiguous
        ? "Appointment reminder skipped: more than one possible phone number matched the invitee, so none was texted and the owner was alerted"
        : "Appointment reminder skipped: no phone number could be found for the invitee, so the owner was alerted",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        invitee_email: reminderPhoneVar(scope, REMINDER_PHONE_EMAIL_VAR),
        reason: status,
        owner_alerted: alerted,
        event_id: triggerString(scope, "event_id"),
        starts_at: triggerString(scope, "starts_at"),
        ...(lookupDetail !== null ? { lookup_detail: lookupDetail } : {})
      }
    });
  } catch (e) {
    console.error("reminder no-phone system log failed", e);
  }
  if (alerted) {
    appendActionTaken(
      scope,
      ambiguous
        ? "alerted the owner that more than one possible phone number matched the invitee"
        : "alerted the owner that no phone number could be found for the invitee"
    );
  }
}

/**
 * Every lead-send protection on a fallback-resolved number, checked
 * before the roster classification could re-read a staff number as
 * an intentional teammate text. A blocked number is skipped, never
 * replaced by another candidate, and never owner-alerted (the block
 * is deliberate). Returns the skip reason, or null when clear.
 * Lookup trouble throws into the step's normal retry path rather
 * than texting past an unread protection.
 */
async function reminderPhoneFallbackBlockReason(
  supabase: Supabase,
  run: RunRow,
  phone: string,
  inviteeEmail: string | undefined,
  leadEmails?: string[]
): Promise<string | null> {
  const staff = await staffNumberCheck(supabase, run.business_id, [phone], null);
  if (staff.readFailed) throw new Error("reminder phone fallback staff lookup failed");
  if (staff.staff) return "staff_number";
  if (isSelfPhone(phone, await businessSelfNumbers(supabase, run.business_id))) {
    return "business_own_number";
  }
  if (await isContactDoNotContact(supabase, run.business_id, phone)) {
    return DO_NOT_CONTACT_SKIP_REASON;
  }
  // The email-only duplicate may carry the flag even when the phone
  // contact does not (and vice versa): check the invitee email too.
  // A website-tied lead record can belong to a different email than
  // the invitee, so every matching lead row's email is checked as
  // well; a do-not-contact on any of them blocks the send.
  const emailsToCheck = new Set<string>();
  if (inviteeEmail) emailsToCheck.add(inviteeEmail.trim().toLowerCase());
  for (const leadEmail of leadEmails ?? []) {
    const normalized = leadEmail.trim().toLowerCase();
    if (normalized.includes("@")) emailsToCheck.add(normalized);
  }
  for (const email of emailsToCheck) {
    if (await isContactEmailDoNotContact(supabase, run.business_id, email)) {
      return DO_NOT_CONTACT_SKIP_REASON;
    }
  }
  if (await isContactPhoneUnreachable(supabase, run.business_id, phone)) {
    return PHONE_UNREACHABLE_SKIP_REASON;
  }
  if (await isRecipientOptedOut(supabase, run.business_id, phone)) {
    return "recipient_opted_out";
  }
  return null;
}

/** The pre-send gate must answer well inside a tick. Past this, the read is unread and the send waits. */
const BOOKING_PRECHECK_TIMEOUT_MS = 8_000;

/**
 * First TRUNK goal step at or after `fromIndex` watching appointment_booked
 * (branch-nested goals are skipped for the same reason jumpRunToGoal skips
 * them: jumping onto an unevaluated branch path is unsafe). Null when the
 * rest of the flow carries none, then there is nothing to precheck for.
 */
function findBookingGoalAhead(
  flat: ReturnType<typeof flattenSteps>,
  fromIndex: number
): number | null {
  for (let i = fromIndex; i < flat.length; i += 1) {
    const entry = flat[i];
    if (entry.step.type !== "goal" || entry.branchPath.length > 0) continue;
    if (
      goalStepMatches(entry.step as Extract<FlowStep, { type: "goal" }>, {
        kind: "appointment_booked"
      })
    ) {
      return i;
    }
  }
  return null;
}

/**
 * Ask the platform whether this run's lead already holds an active
 * future-start booking, via POST /api/internal/aiflow-booking-precheck.
 * A timeout, a thrown request, HTTP 429 or 5xx, a body that will not parse,
 * or calendarUnread holds the message. Missing config and any other 4xx
 * stay clear so the send proceeds. On Calendly the young-run sweep remains
 * the safety net for a provider that answered and found nothing.
 */
/**
 * Bulk and drip runs share one wait while the calendar breaker is open.
 * Live runs (lead, referral, inbound) return null and keep the existing
 * precheck, including its handoff when the calendar cannot be read.
 * A missing row or a read error is closed: do the normal check.
 */
async function bulkCalendarBackoff(
  supabase: Supabase,
  run: RunRow,
  trigger: Record<string, unknown>,
  nowMs: number
): Promise<number | "probe" | null> {
  const channel = typeof trigger.channel === "string" ? trigger.channel : null;
  const dripSlot = run.context.drip_slot_at;
  const drip = typeof dripSlot === "string" && dripSlot.length > 0;
  if (calendarRunClass({ channel, drip }) !== "bulk") return null;
  const { data, error } = await supabase
    .from("calendar_circuit_breakers")
    .select("state, failure_count, window_started_at, open_until, probe_id, probe_until, failing_key")
    .eq("business_id", run.business_id)
    .maybeSingle();
  if (error) return null;
  const decision = bulkCircuitDecision(circuitViewFromRow(data), run.id, nowMs);
  if (decision.action === "backoff") return decision.resumeAtMs;
  if (decision.action !== "probe") return null;
  const claimed = await supabase.rpc("claim_calendar_circuit_probe", {
    p_business_id: run.business_id,
    p_probe_id: run.id
  });
  if (claimed.error || claimed.data !== true) return nowMs + 15_000;
  return "probe";
}

async function readBookingPrecheck(supabase: Supabase, run: RunRow, probe = false) {
  const started = Date.now();
  const read = await requestBookingPrecheck(run, probe);
  console.log(
    JSON.stringify({
      event: "ai_flow_booking_precheck",
      business_id: run.business_id,
      run_id: run.id,
      latency_ms: Date.now() - started,
      outcome: read.kind,
      cause: read.kind === "unread" ? read.cause : null,
      probe
    })
  );
  await afterBookingPrecheckFetch({
    read,
    recordTimeout: () => recordWorkerPrecheckTimeout(supabase, run.business_id, Date.now()),
    onOpened: (recorded) =>
      systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "error",
        event: "calendar_circuit_opened",
        message:
          "Calendar checks for this business are failing, so bulk and drip runs are waiting together.",
        payload: {
          open_until: recorded.openUntil,
          failure_count: recorded.failureCount,
          cause: "worker_timeout"
        }
      })
  });
  return read;
}

async function requestBookingPrecheck(run: RunRow, probe = false) {
  const base = (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) {
    return bookingPrecheckReadFromFetch({
      configured: false,
      error: null,
      httpStatus: null,
      booked: false,
      calendarUnread: false,
      bodyUnreadable: false
    });
  }
  try {
    const res = await fetch(`${base}/api/internal/aiflow-booking-precheck`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify({
        businessId: run.business_id,
        runId: run.id,
        ...(probe ? { probe: true } : {})
      }),
      signal: AbortSignal.timeout(BOOKING_PRECHECK_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.error("booking precheck answered", res.status);
      await res.body?.cancel();
      return bookingPrecheckReadFromFetch({
        configured: true,
        error: null,
        httpStatus: res.status,
        booked: false,
        calendarUnread: false,
        bodyUnreadable: false
      });
    }
    const payload = (await res.json().catch(() => undefined)) as
      | { data?: { booked?: boolean; calendarUnread?: boolean } }
      | undefined;
    if (!payload || typeof payload !== "object") {
      return bookingPrecheckReadFromFetch({
        configured: true,
        error: null,
        httpStatus: res.status,
        booked: false,
        calendarUnread: false,
        bodyUnreadable: true
      });
    }
    return bookingPrecheckReadFromFetch({
      configured: true,
      error: null,
      httpStatus: res.status,
      booked: payload.data?.booked === true,
      calendarUnread: payload.data?.calendarUnread === true,
      bodyUnreadable: false
    });
  } catch (e) {
    console.error("booking precheck unreachable", e);
    return bookingPrecheckReadFromFetch({
      configured: true,
      error: e,
      httpStatus: null,
      booked: false,
      calendarUnread: false,
      bodyUnreadable: false
    });
  }
}

/**
 * check_calendar step. Asks the platform whether the rendered person is
 * already on a calendar this business reads. Fails open ("no") so a
 * calendar outage does not block outreach. A "yes" stamps the booking
 * gate vars, and later lead-facing steps are skipped.
 */
async function checkCalendarStep(
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "check_calendar" }>
): Promise<StepOutcome> {
  const base = (
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  let scheduled = false;
  let reason = "search_failed";
  if (base && secret) {
    try {
      const res = await fetch(`${base}/api/internal/aiflow-calendar-check`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`
        },
        body: JSON.stringify({
          businessId: run.business_id,
          email: action.email,
          phone: action.phone,
          name: action.name,
          days: action.days
        }),
        signal: AbortSignal.timeout(BOOKING_PRECHECK_TIMEOUT_MS)
      });
      if (!res.ok) {
        console.error("calendar check answered", res.status);
        await res.body?.cancel();
      } else {
        const payload = (await res.json().catch(() => null)) as {
          data?: { scheduled?: boolean; reason?: string };
        } | null;
        scheduled = payload?.data?.scheduled === true;
        reason = payload?.data?.reason ?? (scheduled ? "scheduled" : "clear");
      }
    } catch (e) {
      console.error("calendar check unreachable", e);
    }
  }
  applyCalendarCheckResult(scope.vars, {
    saveAs: action.saveAs,
    scheduled,
    email: action.email,
    phone: action.phone,
    name: action.name,
    nowIso: new Date().toISOString()
  });
  appendActionTaken(
    scope,
    scheduled
      ? "calendar check: already scheduled, later outreach skipped"
      : "calendar check: not scheduled"
  );
  return {
    kind: "ok",
    result: { scheduled: scheduled ? "yes" : "no", reason, days: action.days }
  };
}

/**
 * Trace an owner "Stop this run" observed mid-execution (at a step boundary,
 * or via a park write that matched nothing). The run row already says
 * `canceled`; this is the audit line explaining where execution quit.
 */
async function stoppedMidExecutionLog(
  supabase: Supabase,
  run: RunRow,
  index: number
): Promise<void> {
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "info",
    event: "ai_flow_run_stopped_mid_execution",
    message: `Run stopped by the owner; execution quit at step ${index + 1}`,
    payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
  });
}

/**
 * Step types gated by the flow-level time window (definition.timeWindow):
 * everything that CONTACTS someone. Reads/waits/branches run any time, only
 * the outward touch waits for business hours.
 */
const COMM_STEP_TYPES = new Set<string>([
  "send_sms",
  "send_whatsapp",
  "send_email",
  // A comment reply is public (or lands in someone's inbox) the moment it
  // posts, so it waits for business hours like every other outward touch.
  "reply_to_comment",
  "notify_owner",
  "notify_lead_owner",
  "route_to_team",
  "share_document",
  // An outbound AI phone call is the most intrusive contact of all, it must
  // never place outside the flow's business-hours window.
  "place_ai_call",
  // The series itself chooses quiet hours per touch. The flow window still
  // holds the whole run when the business is closed.
  "follow_up_cadence"
]);

type StepOutcome =
  // skipNextStep: how many steps an approval gate decided "skip" covers (the
  // steps directly after it). A gate guarding two sends must skip both, or the
  // second goes out unapproved.
  // Legacy note: set by an approval gate decided "skip", the step directly
  // after the gate (the action it guards) is recorded as skipped and never
  // runs, while the rest of the flow continues.
  // endRun: finalize the run immediately after this step WITHOUT running any
  // remaining steps. Used by a route_to_team LATE claim (a "1" on a lapsed
  // offer) and the "86" unclaim, so those paths notify the owner but later
  // steps (email/browse/notify) don't replay.
  | {
      kind: "ok";
      result?: Record<string, unknown>;
      skipped?: boolean;
      /** Number of following steps to skip; true means one. */
      skipNextStep?: boolean | number;
      endRun?: boolean;
    }
  // `result` lets a failing step attach diagnostics (e.g. a screenshot_path of
  // the stuck page) onto the recorded failed step so the dashboard can show it.
  | { kind: "fail"; error: string; result?: Record<string, unknown> }
  | { kind: "pause" }
  | {
      kind: "pause_agent";
      e164: string;
      respondByMs: number;
      // The offer SMS is sent by executeRun AFTER the awaiting_agent state is
      // durably persisted, so an inbound 1/2 reply can always match the run.
      offerText: string;
      idempotencyKey: string;
      // Signed screenshot URL(s) to ride along as MMS media, when configured.
      mediaUrls?: string[];
      // Owner-direct nudge park: the recipient is the OWNER, so the send goes
      // through the operational owner-SMS path (metered, never refused)
      // instead of the customer-facing offer path.
      operational?: boolean;
    }
  // BROADCAST offer (route_to_team.agentNames): every recipient is texted the
  // offer at once and shares ONE deadline, first "1" wins. Parked exactly
  // like pause_agent (state before side effect) but with awaiting_agent_e164
  // NULL: the inbound webhook matches replies via routing.offered_all instead.
  // An empty recipients list re-parks WITHOUT re-texting anyone (used after a
  // "2" retired one offeree while others are still live).
  | {
      kind: "pause_agent_broadcast";
      recipients: {
        e164: string;
        offerText: string;
        idempotencyKey: string;
        mediaUrls?: string[];
      }[];
      respondByMs: number;
    }
  // Quiet hours, sleeps, and chained forEachLink passes: this step (and the
  // rest of the run) must wait until resumeAtMs. executeRun re-queues the run
  // with earliest_claim_at so the claim RPC skips it until then, no attempt
  // burned, nothing sent. `event` overrides the telemetry/system-log event
  // name for defers that are not a quiet-hours wait, so ops queries on the
  // quiet-hours event stop matching sweep continuations.
  | {
      kind: "defer";
      resumeAtMs: number;
      reason: string;
      event?: string;
      /** Extra fields stored on the pending step row (placed reason, error code). */
      detail?: Record<string, unknown>;
      // `result` lets a deferring step attach diagnostics (e.g. the
      // forEachLink list-page screenshot/source and finalUrl) onto the
      // recorded pending step, mirroring the fail variant. executeRun
      // spreads it into the pending step row.
      result?: Record<string, unknown>;
    }
  // wait_for_reply: park until `e164` texts back (the inbound webhook writes
  // the reply into context.vars[saveAs] and re-queues) or respond_by_at lapses
  // (resume_overdue_reply_waits writes the no_reply sentinel and re-queues).
  // Both paths also stamp vars[marker] so the step completes on re-entry,
  // per step, so a later wait sharing the same saveAs still parks.
  | { kind: "pause_reply"; e164: string; respondByMs: number; saveAs: string; marker: string }
  // place_ai_call: the call was dialed, park until the voice path resumes the
  // run with the outcome (bridge transfer tool / call-end hangup handler) or
  // respond_by_at lapses (resume_overdue_call_waits writes the no_answer
  // sentinel). Same marker semantics as pause_reply.
  | {
      kind: "pause_call";
      e164: string;
      respondByMs: number;
      saveAs: string;
      marker: string;
      /** The dialed leg, when known ("" when re-parking after a crash). */
      callControlId: string;
    };

/** The step types whose message the planner annotates with the untextable note. */
function isOwnerAlertStep(step: FlowStep): boolean {
  return step.type === "notify_owner" || step.type === "notify_lead_owner";
}

/**
 * Is this step about to contact the LEAD? The customer-called gate stands
 * in front of these and only these:
 *
 *   - place_ai_call / warm_call: dial the lead.
 *   - wait_for_reply: parks on the lead's reply (re-parking a
 *     customer-called run would wait on someone who already called).
 *   - follow_up_cadence: the series texts/emails the lead.
 *   - reply_to_comment: a public reply on the lead's own comment thread.
 *   - send_sms / send_whatsapp / send_email: only when the resolved
 *     recipient IS the lead. A declared teammate recipient (named,
 *     var-named, or saved employee ref) is internal; a group reply
 *     includes the lead; a saved contact ref is resolved live and
 *     compared; a plain `to` is rendered and compared to the lead's
 *     phone/email. An empty or unresolvable recipient is NOT lead-facing:
 *     the planner skips that send anyway (no_recipient_phone), so there
 *     is nothing for the gate to stand down, and diverting on it would
 *     complete a run over a no-op.
 *   - share_document: the same rule on its own `to` (a phone for via
 *     "sms", an email for via "email"): the minted link reaches the lead
 *     by SMS or email, so a stamped run must not share it with them.
 *
 * "Positively the lead" is the rule, mirroring the footer scope: when
 * the lead's number/email is unknown the gate cannot prove a send is
 * to them, and the planner's own skip is the backstop. The lead's number
 * is read from the extracted lead_phone var and the
 * __customer_called_from stamp (the caller who phoned in, the only
 * lead identity an SMS-triggered flow texting {{trigger.from}} ever
 * has). The trigger sender counts only when the flow does not deal in
 * lead phones: a partner-fed flow's trigger.from is the partner's line
 * (the Danfar/HomeLight lesson, same rule as ownershipLeadPhone), and
 * a send to it is not a send to the lead. The number the run is
 * waiting on counts only when it is already a known lead number, so
 * it is deliberately not added here: a wait parked on a partner's
 * line must not make a send to that line lead-facing. A send matching
 * ANY of the resulting numbers is lead-facing.
 */
/**
 * True when this email address belongs to the lead of this run: it matches
 * a lead email var, or the trigger's contact_email / from. Extracted from
 * isLeadFacingStep so send steps can gate lead-facing mail on the
 * do-not-contact flag or tag without re-deriving the rule. trigger.from is
 * the lead only when the flow does not deal in lead phones: a partner-fed
 * flow's trigger.from is the partner's address, and a send to it is not a
 * send to the lead. trigger.contact_email always counts.
 */
function isLeadEmailAddress(scope: Scope, email: string): boolean {
  const lower = email.trim().toLowerCase();
  const vars = scope.vars ?? {};
  for (const key of LEAD_EMAIL_KEYS) {
    const value = vars[key];
    if (typeof value === "string" && value.trim().toLowerCase() === lower) return true;
  }
  // The wait-sequence pause stamp names the lead who replied, even when
  // the run never extracted a lead email var.
  const stampedLead = vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR];
  if (typeof stampedLead === "string" && stampedLead.trim().toLowerCase() === lower) return true;
  const trigger = scope.trigger;
  if (trigger) {
    const keys =
      scope.dealsInLeadPhone === true
        ? (["contact_email"] as const)
        : (["contact_email", "from"] as const);
    for (const key of keys) {
      const value = trigger[key];
      if (typeof value === "string" && value.trim().toLowerCase() === lower) return true;
    }
  }
  return false;
}

async function isLeadFacingStep(
  supabase: Supabase,
  run: RunRow,
  step: FlowStep,
  scope: Scope
): Promise<boolean> {
  const leadPhones = new Set<string>();
  const addLeadPhone = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const e164 = normalizeE164(raw);
    if (e164 !== null) leadPhones.add(e164);
  };
  addLeadPhone(leadPhoneFromVars(scope.vars));
  addLeadPhone(scope.vars[CUSTOMER_CALLED_FROM_VAR]);
  // The wait-sequence pause stamp names the lead who replied, even when
  // the run never extracted lead_phone (a nudge addressed straight to the
  // replier must still read as lead-facing for the reply hold). An email
  // stamp normalizes to no phone and adds nothing here.
  addLeadPhone(scope.vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR]);
  // trigger.from is the lead only when the flow does not deal in lead
  // phones: a partner-fed flow's trigger.from is the partner's line,
  // and a send to it is not a send to the lead.
  if (scope.dealsInLeadPhone !== true) addLeadPhone(scope.trigger.from);
  // The number the run is waiting on is deliberately not added: it
  // counts only when it is already a known lead number (the extracted
  // lead phone or the stamp), in which case it is already in the set.
  // A wait parked on a partner's line must not make a send to that
  // line lead-facing.
  const isLeadPhone = (to: string): boolean => {
    const toE164 = normalizeE164(to);
    return toE164 !== null && leadPhones.has(toE164);
  };
  const isLeadEmail = (to: string): boolean => isLeadEmailAddress(scope, to);
  switch (step.type) {
    case "place_ai_call":
    case "wait_for_reply":
    case "warm_call":
    case "follow_up_cadence":
    case "reply_to_comment":
      return true;
    case "send_sms":
    case "send_whatsapp": {
      if (step.type === "send_sms" && step.replyToGroup) return true;
      if (step.toAgentName || step.toAgentNameVar) return false;
      if (step.toRef?.source === "employee") return false;
      let to = "";
      if (step.toRef) {
        const resolved = await resolveContactRef(supabase, run.business_id, step.toRef);
        to = resolved?.phone ?? "";
      } else {
        to = renderTemplate(step.to ?? "", scope).trim();
      }
      if (!to) return false;
      return isLeadPhone(to);
    }
    case "share_document": {
      const to = renderTemplate(step.to ?? "", scope).trim();
      if (!to) return false;
      return step.via === "email" ? isLeadEmail(to) : isLeadPhone(to);
    }
    case "send_email": {
      const to = renderTemplate(step.to ?? "", scope).trim().toLowerCase();
      if (to.includes("@") && isLeadEmail(to)) return true;
      // A cc / bcc to the lead reaches the lead too, whichever address
      // the To line names.
      for (const copy of [...(step.cc ?? []), ...(step.bcc ?? [])]) {
        const rendered = renderTemplate(copy, scope).trim().toLowerCase();
        if (rendered.includes("@") && isLeadEmail(rendered)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * The lead identity the wait-sequence backstop re-reads replies for: the
 * extracted lead phone / email vars first, then the identity a landed
 * stamp recorded, then the trigger sender when the flow does not deal
 * in lead phones (a partner-fed flow's trigger.from is the partner's
 * line, never the lead). Mirrors the identity set isLeadFacingStep
 * counts as the lead, so the backstop watches exactly the person whose
 * nudge would be held.
 */
function waitSequenceLeadIdentity(scope: Scope): { phone: string | null; email: string } {
  const stampedLead = scope.vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR];
  const stamped = typeof stampedLead === "string" ? stampedLead.trim() : "";
  const triggerFrom =
    scope.dealsInLeadPhone !== true && typeof scope.trigger.from === "string"
      ? scope.trigger.from
      : "";
  const phone =
    normalizeE164(leadPhoneFromVars(scope.vars)) ??
    normalizeE164(stamped) ??
    normalizeE164(triggerFrom);
  let email = "";
  for (const key of LEAD_EMAIL_KEYS) {
    const value = scope.vars[key];
    if (typeof value === "string" && usableEmail(value)) {
      email = value.trim().toLowerCase();
      break;
    }
  }
  if (!email && usableEmail(stamped)) email = stamped.toLowerCase();
  if (!email) {
    const contactEmail = scope.trigger.contact_email;
    if (typeof contactEmail === "string" && usableEmail(contactEmail)) {
      email = contactEmail.trim().toLowerCase();
    } else if (usableEmail(triggerFrom)) {
      email = triggerFrom.trim().toLowerCase();
    }
  }
  return { phone, email };
}

/**
 * Customer-called diversion (shared core): a lead who phoned in stops
 * getting automated follow-ups, even when the flow never authored a
 * customer_called arm.
 *
 * The sentinel IS recorded (pauseLeadAutomationOnCall resolves the parked
 * wait with it, classify pre-resolves it), but the platform used to rely
 * on every flow branching on it. Gail Schuler (Nov 17 2026) called in
 * mid-run; her r1 gate only branches on intent == "declined", so the
 * sentinel fell to else, the owner alert was skipped, and the "your intro
 * call is still open" sales text went out two hours after her call.
 *
 * Two triggers share this core:
 *
 *   1. maybeDivertCustomerCalledRun: a branch step chose "else" while a
 *      var it reads holds the sentinel.
 *   2. the run-level gate in executeRun: a stamped __customer_called_at
 *      var and a lead-facing step ahead (the notEquals / contains / `when`
 *      shapes the branch hook cannot see).
 *
 * When either fires, the run stands down right here:
 *
 *   1. the owner is alerted once per run through the notify_owner ladder,
 *      with a message carrying the `customer_called` token so
 *      prepareOwnerAlertMessage substitutes the call summary (or the
 *      caller's own words) and never the raw token;
 *   2. the run completes: every remaining step is recorded skipped, so no
 *      further lead-facing text can fire.
 *
 * When the summary is still being written, the alert defers instead
 * (renderOwnerAlert's call_summary_pending wait): the run parks at this
 * step, and a later tick retries the alert, then completes. The alert
 * marker is only stamped after a sent alert, so a parked retry never
 * loses the notification.
 *
 * A branch that DOES author a customer_called arm never reaches this: its
 * arm matches first, so the choice is not "else" (trigger 1), and a flow
 * with any explicit customer_called condition is excluded from the gate
 * up front (trigger 2, flowHandlesCustomerCalled). Test runs never
 * divert. An alert delivery failure still completes the run: stopping
 * the sales texts wins, and the owner already got the call-time alert
 * from telnyx-voice-inbound when the lead phoned in. The failure is not
 * only logged: the notify ladder already tried SMS, the alpha sender,
 * and email, so a throw means even the email post failed, and the
 * content falls back to a system_logs row (the dashboard leg) with the
 * lead and the failure detail. An ok outcome that notified nobody
 * (no forwarding number and the email fallback post failed, or no
 * messaging profile resolved) counts the same as a throw: without the
 * row the diversion would stamp the run alerted with no record the
 * owner was never reached. A cooldown skip is not a failure, an alert
 * already went out inside the window.
 *
 * `recordCurrentAsSkipped` is true for the gate (the step never ran, so
 * it is recorded stood down like the rest) and false for the branch hook
 * (the branch step already recorded done above).
 */
async function divertCustomerCalledRun(
  supabase: Supabase,
  run: RunRow,
  flat: FlatStepEntry[],
  index: number,
  step: FlowStep,
  scope: Scope,
  approval: Record<string, unknown>,
  routing: Record<string, unknown>,
  opts: { recordCurrentAsSkipped: boolean; sentinelVars: string[] }
): Promise<boolean> {
  if (scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] !== "1") {
    const name = leadLabelFromVars(scope.vars);
    const phone = leadPhoneFromVars(scope.vars);
    const who = name && phone ? `${name} (${phone})` : name || phone || "The lead";
    const message =
      `${who} called in: customer_called. ` +
      "Automated follow-up texts are stopped for this run.";
    let outcome: StepOutcome | null = null;
    // The dashboard-leg record of a lost owner alert, shared by the
    // throw path and the silent-null path below: the notify_owner ladder
    // already tried SMS, the alpha sender, and email, so by the time
    // this runs the content has nowhere else to go.
    const recordOwnerAlertFailed = async (detail: string): Promise<void> => {
      console.error("customer_called diversion: owner alert failed, completing run anyway", detail);
      // The content still has to reach the owner, so it falls back to a
      // system_logs row: the dashboard leg, visible where the owner
      // looks, instead of only the edge-function logs. The run still
      // completes below: stopping the texts wins over retrying the alert.
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_customer_called_owner_alert_failed",
        message:
          `Owner alert failed after ${who} called in, the follow-up texts were still stopped. ` +
          `Alert failure: ${detail}`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, lead: who, detail }
      });
      await telemetryRecord(supabase, "ai_flow_customer_called_owner_alert_failed", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index
      });
    };
    try {
      outcome = await notifyOwnerStep(supabase, run, index, {
        kind: "notify_owner",
        message
      });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      await recordOwnerAlertFailed(detail);
    }
    if (
      outcome?.kind === "ok" &&
      (outcome.result?.notified as unknown) == null &&
      outcome.result?.skipped !== "cooldown"
    ) {
      // notify_owner returned ok but nobody was notified: no forwarding
      // number and the email fallback post failed, or no messaging
      // profile resolved. The diversion would otherwise stamp the run
      // alerted and write no system_logs row, counting an owner who was
      // never reached as alerted. Treat it like the throw path above.
      // A cooldown skip is not a failure: an alert already went out
      // inside the window, so the owner was reached.
      await recordOwnerAlertFailed(
        "notify_owner returned notified:null (no forwarding number and the email fallback post failed, or no messaging profile resolved)"
      );
    }
    if (outcome?.kind === "defer") {
      // The call summary is still being written. Park at this step (it
      // re-records as pending over the done above, or records pending
      // fresh when the gate fired before the step ran) so a later tick
      // retries the alert; the marker stays unset until an alert lands.
      const resumeIso = new Date(outcome.resumeAtMs).toISOString();
      await recordStep(supabase, run, index, step, "pending", {
        deferred_until: resumeIso,
        reason: outcome.reason
      });
      scope.vars[RESUME_STEP_ID_VAR] = resumeMarkerFor(flat, index);
      await updateRun(supabase, run.id, {
        status: "queued",
        current_step: index,
        context: buildContext(scope, approval, routing),
        earliest_claim_at: resumeIso,
        claimed_at: null,
        attempt_count: Math.max(0, run.attempt_count - 1)
      });
      await telemetryRecord(supabase, outcome.event ?? "ai_flow_owner_alert_awaiting_call_summary", {
        run_id: run.id,
        business_id: run.business_id,
        step_index: index,
        resume_at: resumeIso
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: outcome.event ?? "ai_flow_owner_alert_awaiting_call_summary",
        message: `Run deferred until ${resumeIso} (${outcome.reason})`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, resume_at: resumeIso }
      });
      return true;
    }
    scope.vars[CUSTOMER_CALLED_OWNER_ALERTED_VAR] = "1";
  }
  // Only now is the owner alerted (a deferred alert parks above without
  // reaching this note, so the run log never claims an alert that has not
  // gone out yet).
  appendActionTaken(
    scope,
    "stopped the follow-up texts, the lead called in (owner alerted with the call summary)"
  );
  // Record this and every remaining step as skipped so the run view shows
  // exactly what the call saved the lead from, then complete the run.
  // The gate's current step never ran, so it is recorded skipped too;
  // the branch hook's step already recorded done and stays that way.
  const firstSkipped = opts.recordCurrentAsSkipped ? index : index + 1;
  for (let i = firstSkipped; i < flat.length; i += 1) {
    await recordStep(supabase, run, i, flat[i].step, "skipped", {
      skipped: CUSTOMER_CALLED_RUN_SKIP
    });
  }
  scope.vars[RESUME_STEP_ID_VAR] = resumeMarkerFor(flat, flat.length);
  await updateRun(supabase, run.id, {
    status: "done",
    current_step: flat.length,
    context: buildContext(scope, approval, routing),
    claimed_at: null
  });
  await telemetryRecord(supabase, "ai_flow_run_customer_called_diverted", {
    run_id: run.id,
    business_id: run.business_id,
    flow_id: run.flow_id,
    step_index: index,
    sentinel_vars: opts.sentinelVars
  });
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "info",
    event: "ai_flow_run_customer_called_diverted",
    message:
      "Run completed: the lead called in, so the remaining follow-up texts were stopped and the owner was alerted with the call summary",
    payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, sentinel_vars: opts.sentinelVars }
  });
  return true;
}

/**
 * Branch-else trigger for the customer-called diversion (see
 * divertCustomerCalledRun): a branch step chose "else" while a var it
 * reads holds the customer_called sentinel. Kept alongside the run-level
 * gate: it diverts at the gate itself, before the run walks on to the
 * next lead-facing step, and it is the trigger the Gail shape exercises.
 */
async function maybeDivertCustomerCalledRun(
  supabase: Supabase,
  run: RunRow,
  flat: FlatStepEntry[],
  index: number,
  step: Extract<FlowStep, { type: "branch" }>,
  scope: Scope,
  approval: Record<string, unknown>,
  routing: Record<string, unknown>
): Promise<boolean> {
  if (scope.vars[branchChoiceVar(step.id)] !== BRANCH_ELSE_ARM) return false;
  // P1 scope: only lead follow-up automations divert. A sentinel parked
  // in an owner alert, reminder, or billing run (stamped before this
  // deploy, or by a path that did not scope) must not end that run here.
  // scope.definition is always set on the executeRun path; an absent
  // definition fails open toward diverting.
  if (scope.definition && !flowIsLeadFollowUp(scope.definition)) return false;
  // A flow that authors its own customer_called handling owns the call:
  // the run-level gate already stays out of such flows (flowHandlesCalled),
  // and this branch-else hook must too. Otherwise a declined-only gate
  // ahead of a later customer_called arm ends the run at the first gate
  // and the author's handler never runs.
  if (scope.definition && flowHandlesCustomerCalled(scope.definition)) return false;
  const sentinelVars = customerCalledBranchVars(step, scope.vars);
  if (sentinelVars.length === 0) return false;
  return divertCustomerCalledRun(supabase, run, flat, index, step, scope, approval, routing, {
    recordCurrentAsSkipped: false,
    sentinelVars
  });
}

/**
 * Keep the owner honestly informed about a lead this run could not text.
 *
 * Two jobs, both keyed on the record send_sms leaves in scope.vars when it
 * skips a lead text as unreachable (non-US/CA, no international gateway):
 *
 *   1. An owner alert step that just ran carried the note (the planner
 *      appended it), so mark the run "told": no standalone alert on top.
 *   2. The skip itself, when the owner has not been told yet: if a later
 *      owner-alert step is going to fire on the current state (its `when`
 *      passes now, its branch is chosen), the note rides that one, and the
 *      owner reads one alert with the lead's details AND the truth about the
 *      text. Otherwise nothing downstream would say it, so the platform says
 *      it now, once, through the same notify_owner delivery ladder (owner
 *      SMS, alpha sender, email + dashboard). A reachability guess about a
 *      later step is deliberately conservative: an unset gate var or an
 *      undecided branch counts as "will not fire".
 *
 * Best-effort like the self-phone owner notice: the alert is a bonus on top
 * of a skip that exists to keep the run alive, so a delivery failure is
 * logged, never thrown into the retry budget.
 */
async function untextableSmsOwnerFollowUp(
  supabase: Supabase,
  run: RunRow,
  flat: FlatStepEntry[],
  index: number,
  step: FlowStep,
  scope: Scope,
  outcome: Extract<StepOutcome, { kind: "ok" }>
): Promise<void> {
  const state = readUntextableSms(scope.vars);
  if (!state) return;
  if (isOwnerAlertStep(step) && !outcome.skipped) {
    markUntextableSmsTold(scope.vars);
    return;
  }
  if (
    state.told ||
    step.type !== "send_sms" ||
    !outcome.skipped ||
    outcome.result?.skipped !== INTERNATIONAL_SMS_NO_GATEWAY_SKIP_REASON ||
    outcome.result?.lead_facing !== true
  ) {
    return;
  }
  const laterAlertWillFire = flat.slice(index + 1).some(
    (entry) =>
      isOwnerAlertStep(entry.step) &&
      isOnActivePath(entry.branchPath, scope.vars) &&
      (!entry.step.when || evaluateStepCondition(entry.step.when, scope))
  );
  if (laterAlertWillFire) return;
  const message = untextableSmsOwnerAlert(state);
  try {
    const sent = await notifyOwnerStep(supabase, run, index, { kind: "notify_owner", message });
    markUntextableSmsTold(scope.vars);
    appendActionTaken(scope, "told the owner the lead's number cannot be texted");
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_sms_international_owner_alerted",
      message: "Owner alerted that this run's lead cannot be texted (standalone alert, no flow alert step ahead)",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        to: state.to,
        country: state.country,
        notified: sent.kind === "ok" ? (sent.result?.notified ?? null) : null
      }
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("untextable lead owner alert failed", detail);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_sms_international_owner_alert_failed",
      message: `Could not alert the owner that ${state.to} cannot be texted: ${detail}`,
      payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, to: state.to, detail }
    });
  }
}

/**
 * One touch of a follow-up series, then park until the next one. A human
 * reply or an opt-out ends the series. The saved schedule is read on every
 * wake, so an owner edit applies to the next touch.
 */
async function followUpCadenceStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "follow_up_cadence" }>
): Promise<StepOutcome> {
  const dial = usablePhone(action.phone)
    ? coerceDialableE164(action.phone, { defaultCountry: scope.phoneCountry })
    : null;
  const email = usableEmail(action.email) ? action.email.trim() : "";
  const cadence = await loadFollowUpCadence(supabase, run, scope, action);
  const prior = readCadenceState(scope.vars, action.stepId);
  const nurture = isNurtureCadence(cadence);
  const nowMs = Date.now();
  let optedOut = false;
  if (dial) {
    if (
      (await isRecipientOptedOut(supabase, run.business_id, dial)) ||
      (await isContactDoNotContact(supabase, run.business_id, dial))
    ) {
      optedOut = true;
    }
  }
  // An email-only lead has no phone to check: the email channel ends the
  // series the same way a flagged phone does.
  if (!optedOut && email) {
    if (await isContactEmailDoNotContact(supabase, run.business_id, email)) {
      optedOut = true;
    }
  }
  // The pause recorded by an earlier reply, and the inbound row that
  // caused it. The reply cutoff is the start of the pause window, not its
  // end: a reply that arrived during the pause is a new reply the inbound
  // extension may have missed, so it must count when the run wakes. The
  // reply that opened the pause stays excluded by its recorded trigger id:
  // its row may have been inserted after the pause stamp, so a created_at
  // cutoff alone cannot tell it from a genuinely new reply. Without a
  // recorded trigger the time cutoff is the only guard, and a late insert
  // still counts (pauses recorded before triggers were kept).
  // Round 3: a wait-sequence hold counts as a recorded pause here too
  // (cadenceRecordedPause). The worker gate holds this step until the
  // hold ends, and on the wake the cadence must resume the series, never
  // end it as human_replied on the reply that opened the hold.
  const pauseTrigger = readResponsePauseTrigger(scope.vars);
  // Nurture pauses on every reply by default (5 days); a flow
  // pauseOnResponse wins when one is set, then the cadence's own
  // pauseDays. The effective pause length is what the recorded-pause
  // cutoff subtracts, or the reply that opened the pause counts again
  // when the run wakes.
  const pauseDays = nurture
    ? nurturePauseDays(cadence, pauseOnResponseDays(scope.definition?.options))
    : pauseOnResponseDays(scope.definition?.options);
  const recordedPause = cadenceRecordedPause(scope.vars, pauseDays);
  const recordedPauseUntilMs = recordedPause.pausedUntilMs;
  let replyTrigger: FoundHumanReply | null = null;
  if (!optedOut && prior.anchorMs > 0) {
    replyTrigger = await followUpHumanReplied(
      supabase,
      run.business_id,
      dial,
      email,
      Math.max(prior.anchorMs, recordedPause.replyCutoffMs),
      pauseTrigger
    );
  }
  const humanReplied = replyTrigger !== null;
  // A reply the inbound pause write missed (the run was executing when it
  // arrived, so the parked-run lookup could not see it) still pauses
  // instead of ending the series: stamp the pause here and the decision
  // below defers on it. The inbound write is the timely path (it also
  // pushes the claim out); this is the backstop. Nurture measures the
  // pause from the reply itself, not from this wake, so a late wake does
  // not stretch the pause; a finite pauseOnResponse flow stamps from
  // this wake, so a late wake still defers for the full pause instead
  // of ending the series at once. A row with no usable created_at falls
  // back to this wake either way. The reply that stamps the pause
  // becomes the new trigger, so the next wake does not count it again.
  let pausedUntilMs = recordedPauseUntilMs;
  if (replyTrigger && pauseDays !== null) {
    pausedUntilMs = Math.max(
      recordedPauseUntilMs,
      responsePauseUntilMs(
        responsePauseStampFromMs(nurture, replyTrigger.createdAtMs, nowMs),
        pauseDays
      )
    );
    writeResponsePauseMs(scope.vars, pausedUntilMs);
    writeResponsePauseTrigger(scope.vars, replyTrigger.channel, replyTrigger.id);
  }
  // Nurture stop facts. The booking precheck already ran before this step
  // (follow_up_cadence is a COMM step), the contact row carries the tags,
  // the owner, and never_auto_follow_up, and the latest reply since the
  // anchor is classified for an explicit not-interested. A read failure
  // throws so the run retries instead of texting past a stop it could not
  // see; a missing contact row reads as unknown, never as a stop.
  let booked = false;
  let contactTags: string[] | null = null;
  let contactOwner: string | null = null;
  let contactOwners: string[] | null = null;
  let neverAutoFollowUp = false;
  let notInterested = false;
  let marketingUnsubscribed = false;
  if (nurture) {
    booked = scope.vars[BOOKING_PRECHECK_BOOKED_VAR] === "1";
    const contact = await readNurtureContact(supabase, run.business_id, dial, email);
    if (contact) {
      contactTags = contact.tags;
      contactOwner = contact.owner;
      contactOwners = contact.owners;
      neverAutoFollowUp = contact.neverAutoFollowUp;
      marketingUnsubscribed = contact.marketingUnsubscribed;
    }
    if (prior.anchorMs > 0) {
      notInterested = await followUpLatestReplyNotInterested(
        supabase,
        run.business_id,
        dial,
        email,
        prior.anchorMs
      );
    }
  }
  const facts = {
    nowMs,
    hasPhone: Boolean(dial),
    hasEmail: Boolean(email),
    connected: false,
    humanReplied,
    // The reply behind humanReplied, so the decision measures the pause
    // from the reply itself: a late wake (nurture interval longer than
    // the pause) goes ahead and sends instead of deferring again.
    humanReplyAtMs: replyTrigger ? replyTrigger.createdAtMs : 0,
    optedOut,
    pausedUntilMs,
    booked,
    contactTags,
    contactOwner,
    contactOwners,
    neverAutoFollowUp,
    notInterested,
    marketingUnsubscribed,
    pauseDays,
    leadName: cadenceGreetingName(
      action.name,
      typeof scope.vars.lead_name === "string" ? scope.vars.lead_name : ""
    )
  };
  // Portal write-back facts, shared by every transition below. A lead
  // counts as reached when they replied, booked, or answered a call, and
  // the flag is sticky on the run: once any wake sees reach evidence it
  // is stamped into scope.vars (which persist with the run), so a later
  // wake cannot lose it when the anchor moves, a reply pauses, or a later
  // call overwrites call_outcome.
  const portalReached =
    readPortalReachedFlag(scope.vars) ||
    portalReachedEvidence({
      humanReplied,
      booked,
      callOutcome:
        typeof scope.vars.call_outcome === "string" ? scope.vars.call_outcome : null,
      vars: scope.vars,
      replyVarNames: portalReplyVarNames(
        flattenSteps(Array.isArray(scope.definition?.steps) ? scope.definition.steps : [])
      )
    });
  if (portalReached) stampPortalReachedFlag(scope.vars);
  const portalConversionKind: PortalConversionKind | undefined = booked
    ? "booked"
    : contactTagsContain(contactTags, "Listed")
      ? "listed"
      : contactTagsContain(contactTags, "Booked")
        ? "booked"
        : undefined;
  // A custom stop tag converts the run without a booking or a listing:
  // the portal note names the tag instead of claiming a team claim.
  const portalStopTag: string | undefined =
    portalConversionKind === undefined
      ? (matchedNurtureStopTag(cadence, contactTags) ?? undefined)
      : undefined;
  /**
   * One nurture transition for the portal write-back: the same payload
   * goes into the transition telemetry and the portal_updates enqueue, so
   * the event is self-contained. Best-effort: the enqueue never throws.
   * `nextTouchAt` is the next scheduled touch for paused and entered,
   * null once the series is done.
   */
  const portalFor = (
    transition: NurtureTransition,
    reason: string,
    nextTouchAt: string | null
  ) => {
    const conversionKind: PortalConversionKind | undefined =
      transition === "converted" ? (portalConversionKind ?? "claimed") : undefined;
    return {
      transition,
      reason,
      reached: portalReached,
      firstName: facts.leadName,
      nextTouchAt,
      leadPhone: dial ?? "",
      leadEmail: email,
      conversionKind,
      stopTag:
        transition === "converted" && conversionKind === "claimed"
          ? portalStopTag
          : undefined
    };
  };
  const enqueuePortal = async (
    transition: NurtureTransition,
    reason: string,
    nextTouchAt: string | null
  ): Promise<void> => {
    await enqueuePortalUpdateForTransition(supabase, {
      businessId: run.business_id,
      runId: run.id,
      flowId: run.flow_id,
      ...portalFor(transition, reason, nextTouchAt)
    });
  };
  const decision = decideFollowUp({ cadence, state: prior, facts });
  const persist = (state: CadenceRuntimeState) => {
    writeCadenceState(scope.vars as Record<string, string>, action.stepId, state);
  };
  if (decision.action === "done" || decision.action === "defer") {
    persist(decision.state);
    if (decision.action === "done") {
      // Nurture transitions, for the portal write-back: a conversion ends
      // the series as converted, every other done reason as ended.
      const transition: NurtureTransition | null = nurture
        ? decision.reason === "converted"
          ? "converted"
          : "ended"
        : null;
      if (transition) {
        await emitNurtureTransition(
          supabase,
          run,
          index,
          transition,
          portalFor(transition, decision.reason, null)
        );
        await enqueuePortal(transition, decision.reason, null);
      }
      return {
        kind: "ok",
        result: {
          cadence: decision.reason,
          ...(transition ? { nurture_transition: transition } : {})
        }
      };
    }
    if (nurture && decision.reason === "paused") {
      await emitNurtureTransition(
        supabase,
        run,
        index,
        "paused",
        portalFor("paused", "paused", new Date(decision.resumeAtMs).toISOString())
      );
      await enqueuePortal(
        "paused",
        "paused",
        new Date(decision.resumeAtMs).toISOString()
      );
    }
    return {
      kind: "defer",
      resumeAtMs: applyResumeJitter(decision.resumeAtMs, WINDOW_RESUME_JITTER_MS),
      reason: decision.reason,
      event: "ai_flow_run_deferred_follow_up",
      ...(nurture && decision.reason === "paused"
        ? { result: { nurture_transition: "paused" } }
        : {})
    };
  }
  persist({ ...prior, anchorMs: decision.state.anchorMs });
  const touchKey = cadenceIdempotencySuffix(prior, decision);
  const sent =
    decision.action === "send_sms"
      ? await sendSmsStep(supabase, run, index, scope, {
          kind: "send_sms",
          to: dial ?? action.phone,
          body: decision.body,
          idempotencySuffix: touchKey
        })
      : await sendEmailStep(supabase, run, index, scope, {
          kind: "send_email",
          to: email,
          subject: decision.subject,
          body: decision.body,
          attachScreenshot: false,
          idempotencySuffix: touchKey
        });
  if (sent.kind === "defer") return sent;
  // A permanent rejection of this one payload (kind "fail") must not fail the
  // run. That would end every later touch, including the other channel.
  // Skip this touch and keep the schedule. A throw from the sender is
  // transient and still retries this same touch with the same idempotency key.
  if (sent.kind === "fail") {
    appendActionTaken(scope, `follow-up touch was not sent (${sent.error})`);
  } else if (sent.kind !== "ok") {
    return sent;
  }
  const skipped =
    sent.kind === "ok" && sent.skipped
      ? String((sent.result as { skipped?: unknown } | undefined)?.skipped ?? "")
      : "";
  const status =
    sent.kind === "fail"
      ? "skipped"
      : !sent.skipped
        ? "sent"
        : skipped === "recipient_opted_out" ||
            skipped === DO_NOT_CONTACT_SKIP_REASON ||
            skipped === PHONE_UNREACHABLE_SKIP_REASON
          ? "opted_out"
          : "skipped";
  const settled = continueAfterCadenceSend({
    cadence,
    sentState: decision.state,
    facts,
    status
  });
  if (settled.kind === "retry") {
    throw new Error("follow_up_cadence: the send did not land");
  }
  persist(settled.state);
  if (settled.kind === "finish") {
    const transition: NurtureTransition | null = nurture
      ? settled.reason === "converted"
        ? "converted"
        : "ended"
      : null;
    if (transition) {
      await emitNurtureTransition(
        supabase,
        run,
        index,
        transition,
        portalFor(transition, settled.reason, null)
      );
      await enqueuePortal(transition, settled.reason, null);
    }
    return {
      kind: "ok",
      result: {
        cadence: settled.reason,
        skipped: status === "opted_out",
        ...(transition ? { nurture_transition: transition } : {})
      }
    };
  }
  // The first pool message landing enters nurture. Only the first one:
  // the opening email leaves it alone because it does not advance
  // rotation, and later pool messages are already inside nurture.
  const entered = nurture && nurtureEnteredOnSend(prior, settled.state);
  if (entered) {
    await emitNurtureTransition(
      supabase,
      run,
      index,
      "entered",
      portalFor("entered", "entered", new Date(settled.resumeAtMs).toISOString())
    );
    await enqueuePortal(
      "entered",
      "entered",
      new Date(settled.resumeAtMs).toISOString()
    );
  }
  return {
    kind: "defer",
    resumeAtMs: applyResumeJitter(settled.resumeAtMs, WINDOW_RESUME_JITTER_MS),
    reason: settled.reason,
    event: "ai_flow_run_deferred_follow_up",
    ...(entered ? { result: { nurture_transition: "entered" } } : {})
  };
}

async function loadFollowUpCadence(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "follow_up_cadence" }>
): Promise<LeadFollowUpCadence> {
  if (action.source === "inline") {
    const parsed = parseLeadFollowUpCadence(action.cadence);
    if (!parsed) throw new Error("follow_up_cadence: inline schedule is not usable");
    return parsed;
  }
  const { data, error } = await supabase
    .from("business_configs")
    .select("lead_follow_up_cadence")
    .eq("business_id", run.business_id)
    .maybeSingle();
  if (error) throw new Error(`follow_up_cadence config: ${error.message}`);
  const raw = (data as { lead_follow_up_cadence?: unknown } | null)?.lead_follow_up_cadence;
  if (raw == null) {
    const { data: biz, error: bizErr } = await supabase
      .from("businesses")
      .select("name")
      .eq("id", run.business_id)
      .maybeSingle();
    if (bizErr) throw new Error(`follow_up_cadence business: ${bizErr.message}`);
    return defaultFirstWeekCadence({
      timezone: scope.businessTimezone ?? "",
      brand: ((biz as { name?: string | null } | null)?.name ?? "").trim()
    });
  }
  const parsed = parseLeadFollowUpCadence(raw);
  if (!parsed) throw new Error("follow_up_cadence: saved schedule is not usable");
  return parsed;
}


/** Case-insensitive tag membership, the same match tagsContain uses. */
function contactTagsContain(tags: readonly string[] | null, tag: string): boolean {
  const want = tag.trim().toLowerCase();
  return (tags ?? []).some(
    (t) => typeof t === "string" && t.trim().toLowerCase() === want
  );
}

/** Nurture state transitions, emitted for the portal write-back. */
type NurtureTransition = "entered" | "paused" | "ended" | "converted";

/**
 * One nurture transition as a telemetry event and a system log, both under
 * `ai_flow_run_nurture_<transition>`, with the run and step on the payload
 * so the portal write-back can consume them without reading run vars.
 * Best-effort: telemetryRecord and systemLog already swallow their own
 * failures, so a transition can never fail the step.
 */
async function emitNurtureTransition(
  supabase: Supabase,
  run: RunRow,
  index: number,
  transition: NurtureTransition,
  detail: Record<string, unknown>
): Promise<void> {
  const event = `ai_flow_run_nurture_${transition}`;
  const payload = {
    run_id: run.id,
    business_id: run.business_id,
    flow_id: run.flow_id,
    step_index: index,
    ...detail
  };
  await telemetryRecord(supabase, event, payload);
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "info",
    event,
    message: `Nurture ${transition} for run ${run.id}`,
    payload
  });
}

type NurtureContact = {
  /** Tags across every contact row this lead matches (merged duplicates). */
  tags: string[];
  /** First non-empty owner_employee_id, "" when the lead has no owner. */
  owner: string;
  /** Every non-empty owner_employee_id, in row-preference order. */
  owners: string[];
  /** True when any matched row sets never_auto_follow_up. */
  neverAutoFollowUp: boolean;
  /** True when any matched row sets marketing_unsubscribed_at. */
  marketingUnsubscribed: boolean;
};

/**
 * The contact row(s) for a nurture lead, merged across duplicate rows the
 * way isContactDoNotContact does: a phone can be the primary number on one
 * row and an alias on another, and a stop tag on either row counts. Null
 * when no row matches (the checks are skipped that wake). Throws when the
 * read fails so the run retries instead of texting past a stop it could
 * not see. A non-dialable phone and a missing email match nothing. The
 * rows come back with the exact-e164 row first, then by id, so the
 * owner the checks read is the primary row's owner.
 */
async function readNurtureContact(
  supabase: Supabase,
  businessId: string,
  dial: string | null,
  email: string
): Promise<NurtureContact | null> {
  const query = supabase
    .from("contacts")
    .select("id, customer_e164, tags, owner_employee_id, never_auto_follow_up, marketing_unsubscribed_at")
    .eq("business_id", businessId)
    .order("id", { ascending: true })
    .limit(8);
  if (dial) {
    query.or(`customer_e164.eq.${dial},alias_e164s.cs.{${dial}}`);
  } else if (email) {
    query.ilike("email", emailIlikePattern(email));
  } else {
    return null;
  }
  const { data, error } = await query;
  if (error) throw new Error(`nurture contact lookup: ${error.message}`);
  const rows = (data ?? []) as Array<{
    id: string | number;
    customer_e164?: string | null;
    tags?: unknown;
    owner_employee_id?: unknown;
    never_auto_follow_up?: unknown;
    marketing_unsubscribed_at?: unknown;
  }>;
  if (rows.length === 0) return null;
  const ordered = orderNurtureContactRows(rows, dial);
  const tags: string[] = [];
  const owners: string[] = [];
  let neverAutoFollowUp = false;
  let marketingUnsubscribed = false;
  for (const row of ordered) {
    for (const tag of Array.isArray(row.tags) ? row.tags : []) {
      if (typeof tag === "string" && tag.trim() && !tags.includes(tag)) tags.push(tag);
    }
    if (
      typeof row.owner_employee_id === "string" &&
      row.owner_employee_id &&
      !owners.includes(row.owner_employee_id)
    ) {
      owners.push(row.owner_employee_id);
    }
    if (row.never_auto_follow_up === true) neverAutoFollowUp = true;
    if (row.marketing_unsubscribed_at !== null && row.marketing_unsubscribed_at !== undefined) {
      marketingUnsubscribed = true;
    }
  }
  return { tags, owner: owners[0] ?? "", owners, neverAutoFollowUp, marketingUnsubscribed };
}

/** Execute one step's side effect. Throws on transient IO errors (→ retry). */
async function runStep(
  supabase: Supabase,
  run: RunRow,
  step: FlowStep,
  index: number,
  scope: Scope,
  approval: Record<string, unknown>,
  routing: Record<string, unknown>
): Promise<StepOutcome> {
  // Per-step `when` guard: skip (don't run) when the condition is unmet. This is
  // how a flow branches, e.g. a buyer vs. seller send_sms, only one of which
  // fires. Evaluated before recording "running" so a skipped step is never shown
  // as having started. EXCEPTION: a goal step the run JUMPED to (its
  // `__goal_<id>` var is stamped) ignores its guard, the milestone already
  // fired, and letting a stale condition skip the checkpoint would resume the
  // very follow-ups the jump exists to stop.
  const jumpedToGoal =
    step.type === "goal" && typeof scope.vars[goalReachedVar(step.id)] === "string" &&
    scope.vars[goalReachedVar(step.id)] !== "";
  if (step.when && !jumpedToGoal && !evaluateStepCondition(step.when, scope)) {
    return { kind: "ok", skipped: true, result: { skipped: "when_unmet", when: step.when } };
  }
  // The step's own location clock, loaded (and memoized per claim) before any
  // window below reads it. A step without a location uses the run location
  // (trigger clinic). A step that names a location keeps that row's zone,
  // and a missing, blank, or unreadable row stays unset so the business
  // zone decides: the clinic must not stand in for a location the step
  // asked for. Recomputed every step, so one step's clock never leaks.
  scope.locationTimezone = locationSlotForStep(
    stepNamesLocation(step),
    await stepLocationTimezone(supabase, run, scope, step),
    scope.runLocationTimezone
  );
  // Flow-level time window (definition.timeWindow): a communication step
  // outside the window defers the whole run to the next open slot, the same
  // earliest_claim_at mechanics as send_sms quiet hours, which still apply on
  // top per step. Checked AFTER the `when` guard so a step that would skip
  // anyway never parks the run, and before recording "running".
  //
  // A place_ai_call carrying its OWN callWindow is exempt (see
  // stepOverridesFlowTimeWindow): letting the flow window run first would
  // defer the whole run before the step's `outside: "skip"` could drop just
  // the dial, which is the entire point of that setting. The step's own
  // window is then enforced inside placeAiCallStep.
  if (
    scope.timeWindow &&
    !stepOverridesFlowTimeWindow(step) &&
    COMM_STEP_TYPES.has(step.type)
  ) {
    // The window's own zone is a literal or the "recipient" sentinel: resolve
    // it against the run contact / step location / business, so a flow
    // authored in the business zone still defers on the lead's clock.
    // With ambiguous candidate zones the window decides across all of them
    // and never falls through to the step literal, the location, or the
    // business: a known-but-ambiguous contact must not call on the clinic
    // clock. Allow only when every candidate zone is inside the window,
    // and resume at the latest candidate's resume time.
    //
    // No weak-stored-zone fallback is kept for this check: when inference
    // is ambiguous the helper clears scope.contactTimezone by design, and
    // keeping the weak stored zone would let this single-zone resolution
    // clock the run on a zone inference already found ambiguous. The
    // gates that can send (quiet hours, calendar reminders, this flow
    // window, the approval-gate bypass) are all candidate-aware; the only
    // single-zone paths left are the callWindow step literal (held for a
    // Product Owner decision, do not change) and the calendar-reminder
    // zone (whose caller already checks candidates first).
    const candidates = (scope.contactTimezoneCandidates ?? []).filter(
      (zone) => typeof zone === "string" && zone.trim()
    );
    // A known unique contact zone beats ambiguous candidates; the worker
    // sets one or the other, never both, so this is only a guard.
    const ambiguous = candidates.length >= 2 && !scope.contactTimezone;
    const windowZone = ambiguous
      ? ""
      : resolveRecipientZone(scope, scope.timeWindow.timezone);
    const decision = ambiguous
      ? timeWindowDecisionMultiZone(Date.now(), {
          timezones: candidates,
          start: scope.timeWindow.start,
          end: scope.timeWindow.end,
          daysOfWeek: scope.timeWindow.daysOfWeek
        })
      : timeWindowDecision(Date.now(), { ...scope.timeWindow, timezone: windowZone });
    if (!decision.allowed) {
      const nowMs = Date.now();
      const held = calendarReminderHoldDecision({
        nowMs,
        heldSendMs: decision.resumeAtMs,
        eventStartMs: calendarEventStartMs(scope.trigger),
        timeZone: decision.resumeTimeZone ?? windowZone
      });
      // A held 9 AM that is already at or after the event goes out now,
      // while the event is still ahead, instead of after it has started.
      if (held.action === "skip") {
        return { kind: "ok", skipped: true, result: { skipped: held.reason } };
      }
      if (held.action === "hold") {
        return {
          kind: "defer",
          resumeAtMs: applyResumeJitter(decision.resumeAtMs, WINDOW_RESUME_JITTER_MS),
          reason: "flow_time_window"
        };
      }
    }
  }
  // Platform default first-touch window (9 AM to 8 PM lead local), scoped to
  // cold outreach: only a run whose trigger is a new-lead intake (webhook /
  // contact_created) holds its first outbound text / first outbound AI call
  // to 9 AM when the lead's local time is before 9 AM or after 8 PM, unless
  // the step carries a window of its own (a step window fully inside 9-8
  // governs on its own, a step window with no 9-8 overlap governs on its
  // own, and an overlapping one is narrowed to the intersection for the
  // first touch only). Inbound-triggered replies and booking/reminder-triggered flows
  // (calendar) are exempt: those sends are transactional (a BA Fitness
  // appointment reminder, a KYP pre-call reminder, a VFM booking follow-up
  // confirmation, a reply to an inbound text/call), and the gate must never
  // delay them. A run whose trigger type cannot classify (no channel, e.g.
  // the sms-inbound hook stores none) fails open the same way. Owner and
  // staff alerts are exempt by construction (they are not send_sms or
  // place_ai_call steps), and internal teammate texts are exempt (they are
  // staff notifications, not a first touch on the lead). The zone is the
  // lead's resolved clock (contact, then location, then business). The
  // dynamic roster-phone internal case is not detectable from the step
  // (the planner resolves it to a plain phone), so it gates like a lead
  // text; that only delays it, it never sends early, and the flow window
  // has the same limitation.
  if (
    firstTouchGateApplies(scope.trigger) &&
    (step.type === "send_sms" || step.type === "place_ai_call")
  ) {
    const internalSend =
      step.type === "send_sms" &&
      (Boolean(step.toAgentName) ||
        Boolean(step.toAgentNameVar) ||
        step.toRef?.source === "employee" ||
        step.ownerFacing === true);
    if (!internalSend) {
      const stepWindow =
        step.type === "send_sms"
          ? step.quietHours
            ? { start: step.quietHours.resumeAt, end: step.quietHours.noSendAfter }
            : null
          : step.callWindow
            ? {
                start: step.callWindow.start,
                end: step.callWindow.end,
                // The first-touch decision reads the same effective window
                // set the step's own gate enforces: the `windows` list
                // when present, else the legacy pair.
                windows: step.callWindow.windows
              }
            : null;
      // The step window's own zone: the zone its own gate reads it in.
      // send_sms quietHours resolve like the planner (a typed zone wins);
      // place_ai_call callWindows resolve with the contact's own zone
      // winning (resolveCallWindowZone, the Nov 23 rule), the same
      // resolution the call's own enforcement uses. The first-touch
      // decision reads the step window in this zone and the 9-8 default
      // in the lead zone; without it a window like 20:30-22:00
      // America/Phoenix with a lead in Eastern ping-pongs between the
      // two gates.
      const stepWindowZone =
        step.type === "send_sms"
          ? step.quietHours
            ? resolveRecipientZone(scope, step.quietHours.timezone)
            : undefined
          : step.callWindow
            ? resolveCallWindowZone(scope, step.callWindow.timezone)
            : undefined;
      // The step's own window runs first when it would defer right now: the
      // tenant-authored window keeps its own reason and resume, and the
      // first-touch decision agrees with it (a disjoint step window governs
      // on its own, an overlapping one resumes at the later open), so the
      // two gates never ping-pong the run between 9 AM and the step's open.
      // Without this the first-touch reason shadows the step's own reason
      // whenever the run happens outside 9-8, which flips existing
      // quiet-hours and call-window tests by time of day.
      const stepDefersNow =
        step.type === "send_sms"
          ? step.quietHours
            ? !smsQuietDecision(Date.now(), {
                // The multi-zone intersection decides together, the same
                // way the approval-gate offer does: a split area code
                // (701 is Chicago and Denver) defers when ANY candidate
                // zone is inside the window. Without the candidates the
                // resolution falls through to the business clock, so a
                // Chicago-centered window already reads as closed in New
                // York and the first-touch gate parks the run instead.
                // A locked literal decides alone, as in the approval gate.
                timezone: resolveRecipientZone(
                  scope,
                  step.quietHours.timezone,
                  step.quietHours.lockTimezone === true
                ),
                noSendAfter: step.quietHours.noSendAfter,
                resumeAt: step.quietHours.resumeAt,
                candidateTimezones:
                  step.quietHours.lockTimezone === true
                    ? undefined
                    : scope.contactTimezoneCandidates
              }).allowed
            : false
          : step.callWindow
            ? !timeWindowDecision(Date.now(), {
                ...step.callWindow,
                // The call's own window enforcement resolves the same way
                // (resolveCallWindowZone, Nov 23 rule: the contact's own
                // zone wins over a zone typed into the step). The
                // stand-aside check must agree with it, or a typed zone
                // and a contact zone would defer at different times for
                // the same window.
                timezone: resolveCallWindowZone(scope, step.callWindow.timezone)
              }).allowed
            : false;
      if (!stepDefersNow && !(await runHasFirstTouch(supabase, run.id, step.type, scope.leadFacingSmsStepIndexes))) {
        const zone = resolveRecipientZone(scope);
        const decision = firstTouchWindowDecision(Date.now(), zone, stepWindow, stepWindowZone);
        if (!decision.allowed) {
          return {
            kind: "defer",
            resumeAtMs: applyResumeJitter(decision.resumeAtMs, WINDOW_RESUME_JITTER_MS),
            reason: FIRST_TOUCH_DEFER_REASON,
            event: "ai_flow_run_deferred_first_touch"
          };
        }
      }
    }
  }
  // A post-route communication step is about to run. Quiet-hours defer and
  // an unmet `when` already returned above, so this is the step actually
  // starting, which closes the late-claim grace window. The route step
  // itself is not past its own index, so the offer countdown is untouched.
  const routeStepIndex = routing.step_index;
  const routeAt =
    typeof routeStepIndex === "number"
      ? routeStepIndex
      : typeof routing.route_step_index === "number"
        ? routing.route_step_index
        : -1;
  if (routeAt >= 0 && index > routeAt && COMM_STEP_TYPES.has(step.type)) {
    stampPostRouteAi(routing, Date.now());
  }
  await recordStep(supabase, run, index, step, "running");
  // A lead-facing send that would use contact details taken from a HomeLight
  // email re-checks that email's subject before the planner renders the
  // recipient. A mismatch restores the previous values and the send does
  // not use them.
  await maybeRejectEmailContactForLeadSend(supabase, run, step, index, scope);
  // A HomeLight run always carries lead_full_name so an alert template can
  // print the lead's whole name without a blank before the contact email lands.
  seedHomeLightLeadFullName(scope.vars);
  // planStep's switch is compile-time exhaustive, but at RUNTIME a stored
  // definition can carry a step type this deploy predates (two agents
  // deploying in parallel raced exactly this way once, the old worker died
  // with a bare TypeError). Fail readably instead so the run history says
  // what to do.
  const plan = planStep(step, scope) as ReturnType<typeof planStep> | undefined;
  if (!plan) {
    return {
      kind: "fail",
      error:
        `unknown step type "${step.type}", this ai-flow-worker deploy is older than the flow definition; redeploy the worker from main`
    };
  }
  // Test run: side-effecting actions are simulated (their rendered output IS
  // the step result) and waits resolve instantly; read-only/pure actions run
  // for real so extraction, branching, and goals behave exactly like a live
  // run. Checked before the plan-error path so a test run surfaces the same
  // "missing input" failures a live run would.
  if (scope.testMode && plan.ok) {
    const simulated = simulateTestAction(plan.action, scope);
    if (simulated) {
      // A simulated SKIP (planner skipReason, e.g. no usable recipient) is
      // recorded as skipped, exactly like the live path, so a test run never
      // claims it sent something the live run would not.
      if (typeof simulated.skipped === "string") {
        appendActionTaken(
          scope,
          `TEST run: skipped ${plan.action.kind} (${simulated.skipped})`
        );
        return { kind: "ok", skipped: true, result: simulated };
      }
      appendActionTaken(scope, `TEST run: simulated ${plan.action.kind}`);
      return { kind: "ok", result: simulated };
    }
  }
  if (!plan.ok) {
    // A browser step that opted into continueOnFailure skips even when the
    // failure is at plan time (e.g. its urlVar never filled because an
    // earlier portal read came up empty): the offer behind it still goes.
    if (
      (step.type === "browse_extract" || step.type === "browse_action") &&
      step.continueOnFailure === true
    ) {
      if (step.screenshotName) clearNamedScreenshot(scope, step.screenshotName);
      return browserStepFailureOutcome(true, plan.error);
    }
    return { kind: "fail", error: plan.error };
  }
  const action = plan.action;
  scope.compiledStep = { id: step.id, type: step.type };
  // Reminder phone fallback (NCPO-134): the planner skipped for lack
  // of an extracted phone, but the pre-guard resolution found one on
  // a saved contact / lead record. Rewrite the skip into a send to
  // that number; the send step runs every lead-send protection on
  // it and records the source. Test runs never reach here with a
  // stamped phone (resolution is live-only), so simulation is
  // unchanged.
  if (
    (action.kind === "send_sms" || action.kind === "send_whatsapp") &&
    action.skipReason === "no_recipient_phone" &&
    !scope.testMode
  ) {
    const fallbackPhone = reminderPhoneVar(scope, REMINDER_PHONE_PHONE_VAR);
    const fallbackSource = reminderPhoneVar(scope, REMINDER_PHONE_SOURCE_VAR);
    const templateMatches =
      (step.type === "send_sms" || step.type === "send_whatsapp") &&
      reminderPhoneVar(scope, REMINDER_PHONE_TEMPLATE_VAR) === (step.to ?? "");
    if (fallbackPhone !== null && fallbackSource !== null && templateMatches) {
      action.to = fallbackPhone;
      delete action.skipReason;
      action.reminderPhoneSource = fallbackSource as ReminderPhoneSource;
      const fallbackEmail = reminderPhoneVar(scope, REMINDER_PHONE_EMAIL_VAR);
      if (fallbackEmail !== null) action.reminderPhoneEmail = fallbackEmail;
      const leadEmailsRaw = reminderPhoneVar(scope, REMINDER_PHONE_LEAD_EMAILS_VAR);
      if (leadEmailsRaw !== null) {
        try {
          const parsed: unknown = JSON.parse(leadEmailsRaw);
          if (Array.isArray(parsed)) {
            const leadEmails = parsed.filter(
              (value): value is string => typeof value === "string" && value.includes("@")
            );
            if (leadEmails.length > 0) action.reminderPhoneLeadEmails = leadEmails;
          }
        } catch {
          // A malformed stamp must not lose the send protections that
          // do not depend on it; the invitee-email check still runs.
          console.error("reminder phone fallback lead emails stamp unparseable");
        }
      }
    }
  }

  switch (action.kind) {
    case "set_vars":
      Object.assign(scope.vars, action.vars);
      return { kind: "ok", result: { vars: action.vars } };
    case "browse":
      return withBrowserContinueOnFailure(
        action.continueOnFailure === true,
        scope,
        action.screenshotName,
        () => browseStep(supabase, run, index, scope, action)
      );
    case "extract_text":
      return extractTextStep(supabase, run, scope, action);
    case "email_extract":
      return emailExtractStep(supabase, run, scope, action);
    case "doc_extract":
      return docExtractStep(supabase, run, scope, action);
    case "send_sms":
      return sendSmsStep(supabase, run, index, scope, action);
    case "send_whatsapp":
      return sendWhatsAppStep(supabase, run, scope, action);
    case "reply_to_comment":
      return replyToCommentStep(run, scope, action);
    case "send_email":
      return sendEmailStep(supabase, run, index, scope, action);
    case "email_organize":
      return emailOrganizeStep(run, action);
    case "share_document":
      return shareDocumentStep(supabase, run, index, scope, action);
    case "run_agent":
      return runAgentStep(scope, run, action);
    case "notify_owner": {
      if (skipHomeLightDetailsNotify(scope, step)) {
        return {
          kind: "ok",
          skipped: true,
          result: { skipped: "contact_details_missing" }
        };
      }
      const alertAction = await applyBookingLinkClickToOwnerAlert(
        supabase,
        run,
        scope,
        action,
        { reroute: true }
      );
      if (!alertAction) {
        // Already rerouted for this run (update_contact sent the calendar
        // alert): the owner already has the click info, so the cold text
        // is skipped with a recorded reason instead of sent again.
        return {
          kind: "ok",
          skipped: true,
          result: { skipped: "booking_link_click_rerouted" }
        };
      }
      // A HomeLight owner alert that prints a contact field HomeLight has not
      // sent yet says "pending from HomeLight", never "none".
      return notifyOwnerStep(supabase, run, index, {
        ...alertAction,
        message: reconcileHomeLightPendingContact(alertAction.message, scope.vars)
      });
    }
    case "notify_lead_owner": {
      if (skipHomeLightDetailsNotify(scope, step)) {
        return {
          kind: "ok",
          skipped: true,
          result: { skipped: "contact_details_missing" }
        };
      }
      const alertAction = await applyBookingLinkClickToOwnerAlert(
        supabase,
        run,
        scope,
        action,
        { reroute: false }
      );
      if (!alertAction) {
        // Unreachable today (the lead-owner path never reroutes), but the
        // shared helper returns null when a run was already rerouted, so
        // the skip is recorded the same way rather than assumed away.
        return {
          kind: "ok",
          skipped: true,
          result: { skipped: "booking_link_click_rerouted" }
        };
      }
      return notifyLeadOwnerStep(supabase, run, index, scope, alertAction);
    }
    case "arm_voice_transfer":
      return armVoiceTransferStep(supabase, run, scope, action);
    case "voice_brief":
      return voiceBriefStep(supabase, run, scope, action);
    case "wait_for_call":
      return waitForCallStep(supabase, run, index, scope, action);
    case "http_call":
      return httpCallStep(run, scope, action);
    case "check_calendar":
      return checkCalendarStep(run, scope, action);
    case "await_approval":
      return approvalStep(approval, scope, index, action);
    case "warm_call":
      return warmCallStep(supabase, run, index, scope, action, routing as OfferRouting);
    case "route_to_team":
      // The routing grab-bag is owned by this worker; the typed contract
      // (OfferRouting) makes every field read/write key-checked while the
      // in-place mutation semantics (persisted via context) are preserved.
      // `index` is the rewind target auto-assignment stamps as
      // route_step_index (offer mode stamps it later, at park time).
      // The step ID is the edit-proof companion: webhook rewinds restore it
      // as the resume marker so a rewound run relocates even after a flow
      // edit shifted every index.
      (routing as OfferRouting).route_step_id = step.id;
      return routeToTeamStep(supabase, run, scope, action, routing as OfferRouting, index);
    case "browse_action":
      // step.id keys the chained-sweep progress var and the published
      // `<id>_updated`/`<id>_left` vars, edit-proof the way route_step_id is.
      return withBrowserContinueOnFailure(
        action.continueOnFailure === true,
        scope,
        action.screenshotName,
        () =>
          isHomeLightContactDetailsStep(step)
            ? runHomeLightContactDetails(supabase, run, index, scope, action, step.id)
            : browseActionStep(supabase, run, index, scope, action, step.id)
      );
    case "recall_url":
      return recallUrlStep(supabase, run, scope, action);
    case "upsert_customer":
      // When the self-number scrub emptied THIS step's phone var earlier in
      // the run, the skip below is the scrub's doing, text the owner a
      // plain-words explanation (the exact confusion from Truly's office-line
      // test). This notice used to ride the step's plan FAILURE; the step now
      // SKIPS on a missing phone, so it is surfaced here instead. Gated on
      // the step's own phoneVar being among the scrubbed vars (a different
      // scrubbed field with an already-empty phoneVar is a plain no-phone
      // lead, not the business's number). Best-effort + idempotent per run;
      // never sent for test runs (they return from the simulation path
      // before reaching this dispatch).
      if (
        action.skipReason &&
        step.type === "upsert_customer" &&
        selfScrubbedVars(scope).includes(step.phoneVar)
      ) {
        try {
          await sendOwnerSms(
            supabase,
            run,
            "A lead just came in, but their phone number matched your own business number, so I can't text them (this happens when a test form uses the office line, or a lead source page shows your number). Check the lead's real number and reach out directly.",
            `aiflow-selfphone:${run.id}`
          );
        } catch (e) {
          console.error("self-phone scrub owner notice failed", e);
        }
      }
      // When the self-name block touched THIS step's name var earlier in
      // the run, the contact is about to be filed without a real name, text
      // the owner a plain-words explanation so they can fill in the real one
      // (the Nov 30 2026 ReferralExchange case, where the assigned agent's
      // name was saved as the lead's). Gated on the step's own nameVar
      // being among the blocked vars, and on the field's real final state:
      // blank means the block left it empty, "self" means the name on file
      // is still our own name, and a later step that backfilled a real name
      // stays silent. Best-effort + idempotent per run; never sent for test
      // runs (they return from the simulation path before reaching this
      // dispatch).
      if (step.type === "upsert_customer" && step.nameVar) {
        const alertState = await selfNameBlockAlertState(supabase, run, scope, step.nameVar);
        if (alertState) {
          try {
            await sendOwnerSms(
              supabase,
              run,
              alertState === "blank"
                ? "A lead just came in, but the name on their page matched your own name, so I left the name blank instead of saving it as the lead's name (this happens when a lead page shows your name as the agent). Check the lead and fill in their real name."
                : "A lead just came in, but the name on file for them matched your own name, so it may not be the lead's real name (this happens when a lead page shows your name as the agent). Check the lead and fill in their real name.",
              `aiflow-selfname:${run.id}`
            );
          } catch (e) {
            console.error("self-name block owner notice failed", e);
          }
        }
      }
      return upsertCustomerStep(supabase, run, scope, action);
    case "add_table_row":
      return addTableRowStep(supabase, run, scope, action);
    case "update_contact": {
      const rerouted = await maybeRerouteInactiveForBookingClick(
        supabase,
        run,
        index,
        scope,
        action
      );
      if (rerouted) return rerouted;
      return updateContactStep(supabase, run, scope, action);
    }
    case "classify":
      return classifyStep(supabase, run, scope, action);
    case "generate_image":
      return generateImageStep(supabase, run, scope, action);
    case "goal":
      // A jump records the milestone. Walking into the step is not a
      // conversion: the run continues, and the checkpoint is skipped.
      if (!goalViaIsRealEvent(action.reachedVia)) {
        return {
          kind: "ok",
          skipped: true,
          result: { skipped: GOAL_NOT_MET_SKIP, goal: action.label }
        };
      }
      appendActionTaken(scope, `jumped to goal "${action.label}" (${action.reachedVia})`);
      return { kind: "ok", result: { goal: action.label, reached_via: action.reachedVia } };
    case "sleep":
      return sleepStep(scope, action);
    case "follow_up_cadence":
      return followUpCadenceStep(supabase, run, index, scope, action);
    case "wait_for_reply":
      return {
        kind: "pause_reply",
        e164: action.from,
        respondByMs: action.timeoutMinutes * 60_000,
        saveAs: action.saveAs,
        marker: action.marker
      };
    case "place_ai_call":
      return placeAiCallStep(supabase, run, index, scope, action);
  }
}

/**
 * Zone a "today" reminder is dated in: the step's clock, else the flow
 * window, else the business zone. Undefined when none of those is set, so
 * the day check does not invent UTC. An empty step clock (quiet hours that
 * resolved to "") falls through to the flow window instead of stopping the
 * chain: ?? would keep the empty string and skip the window entirely.
 */
function calendarReminderZone(scope: Scope, explicit?: string): string | undefined {
  const zone = resolveRecipientZone(scope, explicit || scope.timeWindow?.timezone || null);
  return zone || undefined;
}

/**
 * The current step's business_locations zone, when the step names a location.
 * One read per location id per claim (memoized on the scope); a missing row,
 * a blank zone, or a read failure all answer undefined so resolution falls
 * through to the business zone instead of failing the step. Callers must
 * not replace that undefined with the run location: the clinic is only for
 * a step that named no location at all.
 */
async function stepLocationTimezone(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  step: FlowStep
): Promise<string | undefined> {
  if (!stepNamesLocation(step)) return undefined;
  const locationId = (step as { locationId: string }).locationId.trim();
  const cache = (scope.locationTimezoneCache ??= new Map<string, string | null>());
  if (!cache.has(locationId)) {
    try {
      const { data, error } = await supabase
        .from("business_locations")
        .select("timezone")
        .eq("business_id", run.business_id)
        .eq("id", locationId)
        .maybeSingle();
      if (error) console.error("runStep location timezone", error);
      const zone = (data as { timezone?: string | null } | null)?.timezone?.trim();
      cache.set(locationId, zone || null);
    } catch (e) {
      console.error("runStep location timezone", e);
      cache.set(locationId, null);
    }
  }
  return cache.get(locationId) ?? undefined;
}

/**
 * Skip a customer-facing send that would call an event "today" on the wrong
 * day, or would still pitch it as upcoming after it has started.
 *
 * `locked` is the send step's author lock (a locked quiet-hours plan): a
 * locked step keeps its typed zone for everything, so the candidate zones
 * never decide the day and the contact zone never wins the re-resolution.
 * The day is decided in the locked zone alone.
 */
function skipStaleCalendarReminder(
  scope: Scope,
  body: string,
  zone: string | undefined,
  nowMs = Date.now(),
  locked = false
): StepOutcome | null {
  const eventStartMs = calendarEventStartMs(scope.trigger);
  if (locked) {
    const decision = calendarReminderSendDecision({
      nowMs,
      eventStartMs,
      timeZone: resolveRecipientZone(scope, zone, true) || undefined,
      body
    });
    if (decision.send) return null;
    appendActionTaken(
      scope,
      decision.reason === "today_on_another_day"
        ? "skipped a reminder that says today on a different day than the event"
        : "skipped a reminder that would arrive at or after the event start"
    );
    return { kind: "ok", skipped: true, result: { skipped: decision.reason } };
  }
  // With ambiguous candidate zones the "today" day check runs per zone:
  // skip when any candidate zone would land the line on the wrong day or
  // after the event. A single zone keeps the old one-zone check.
  const candidates = (scope.contactTimezoneCandidates ?? []).filter(
    (candidate) => typeof candidate === "string" && candidate.trim()
  );
  if (candidates.length > 0) {
    for (const candidate of candidates) {
      const decision = calendarReminderSendDecision({
        nowMs,
        eventStartMs,
        timeZone: candidate,
        body
      });
      if (!decision.send) {
        appendActionTaken(
          scope,
          decision.reason === "today_on_another_day"
            ? "skipped a reminder that says today on a different day than the event"
            : "skipped a reminder that would arrive at or after the event start"
        );
        return { kind: "ok", skipped: true, result: { skipped: decision.reason } };
      }
    }
    return null;
  }
  const decision = calendarReminderSendDecision({
    nowMs,
    eventStartMs,
    timeZone: calendarReminderZone(scope, zone),
    body
  });
  if (decision.send) return null;
  appendActionTaken(
    scope,
    decision.reason === "today_on_another_day"
      ? "skipped a reminder that says today on a different day than the event"
      : "skipped a reminder that would arrive at or after the event start"
  );
  return { kind: "ok", skipped: true, result: { skipped: decision.reason } };
}

/**
 * Pause-then-continue: compute the resume instant, stamp the re-entry marker
 * (persisted with the deferred context so the step is a no-op after the
 * wait), and defer the run via earliest_claim_at. Fails OPEN on a bad
 * timezone (skip the wait, note why), a config typo must not brick the run.
 */
function sleepStep(
  scope: Scope,
  action: Extract<StepAction, { kind: "sleep" }>
): StepOutcome {
  const nowMs = Date.now();
  let resumeAtMs: number | null = null;
  if (action.minutes !== undefined) {
    resumeAtMs = nowMs + action.minutes * 60_000;
  } else if (action.untilTime && action.timezone) {
    const target = parseHHMM(action.untilTime);
    const next = target === null ? null : nextTimeOfDayMs(nowMs, action.timezone, target);
    if (next !== null) {
      const held = calendarReminderHoldDecision({
        nowMs,
        heldSendMs: next,
        eventStartMs: calendarEventStartMs(scope.trigger),
        timeZone: action.timezone
      });
      // Waiting until 9 AM would land at or after the event. Continue now
      // so the reminder still goes out before the call, or skip a "today"
      // line that would name the wrong day.
      if (held.action === "send_now") {
        scope.vars[action.marker] = "1";
        return { kind: "ok", result: { slept: "before_event", until: new Date(nowMs).toISOString() } };
      }
      if (held.action === "skip") {
        scope.vars[action.marker] = "1";
        return { kind: "ok", skipped: true, result: { skipped: held.reason } };
      }
    }
    // Wall-clock waits ("sleep until 08:30") phase-lock every sleeping run
    // onto the same second; spread them (see WINDOW_RESUME_JITTER_MS).
    // minutes/untilIso waits below stay exact.
    resumeAtMs = next === null ? null : applyResumeJitter(next, WINDOW_RESUME_JITTER_MS);
  } else if (action.untilIso !== undefined) {
    // Date-anchored wait (untilDateTemplate / relativeToTemplate): the
    // planner already rendered + offset the instant. null = unparseable
    // render → fail open below. A PAST instant means there is nothing to
    // wait for, continue immediately rather than deferring a whole tick.
    const targetMs = action.untilIso === null ? NaN : Date.parse(action.untilIso);
    if (Number.isFinite(targetMs) && targetMs <= nowMs) {
      scope.vars[action.marker] = "1";
      return {
        kind: "ok",
        result: { slept: "target_in_past", until: action.untilIso }
      };
    }
    resumeAtMs = Number.isFinite(targetMs) ? targetMs : null;
  }
  if (resumeAtMs === null) {
    return {
      kind: "ok",
      skipped: true,
      result: {
        skipped: "sleep_invalid_config",
        untilTime: action.untilTime,
        timezone: action.timezone,
        ...(action.untilIso !== undefined ? { untilIso: action.untilIso } : {})
      }
    };
  }
  // Bound the wait (the planner caps minutes; untilTime is < 24h by nature).
  resumeAtMs = Math.min(resumeAtMs, nowMs + MAX_WAIT_MINUTES * 60_000);
  scope.vars[action.marker] = "1";
  return { kind: "defer", resumeAtMs, reason: "sleep" };
}

/**
 * Telnyx message id from a raw send response body (best-effort). Threaded
 * into sms_outbound_log on EVERY send path: the agent_offer/owner_notify
 * sends logged no id for months, which blinded debug/trace-sms.ts carrier
 * verdicts for exactly the "did the agent really get the offer?" questions
 * that tool exists to answer.
 */
function telnyxMessageIdFromBody(body: string): string | null {
  try {
    return (JSON.parse(body) as { data?: { id?: string } })?.data?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Durably log a worker-sent SMS so it shows up in the dashboard Text history
 * (which otherwise only sees inbound conversations). Best-effort: a logging
 * failure must never fail a send that already happened.
 */
async function logOutboundSms(
  supabase: Supabase,
  run: RunRow,
  args: {
    to: string;
    from: string | null;
    body: string;
    source: "ai_flow" | "agent_offer" | "owner_notify";
    telnyxMessageId?: string | null;
    /** Delivery channel ('sms' default keeps owner/offer sends untagged-as-sms). */
    channel?: "sms" | "rcs";
  }
): Promise<string | null> {
  const { data, error } = await supabase
    .from("sms_outbound_log")
    .insert({
      business_id: run.business_id,
      to_e164: args.to,
      from_e164: args.from,
      body: args.body,
      source: args.source,
      run_id: run.id,
      flow_id: run.flow_id,
      telnyx_message_id: args.telnyxMessageId ?? null,
      channel: args.channel ?? "sms"
    })
    .select("id")
    .single();
  if (error) {
    console.error("sms_outbound_log insert", error);
    return null;
  }
  return (data as { id: string }).id;
}

/**
 * Durably log a flow-sent email for the dashboard Emails page. Best-effort:
 * a logging failure must never fail a send that already happened.
 */
async function logFlowEmail(
  supabase: Supabase,
  run: RunRow,
  args: {
    to: string;
    cc?: string[];
    bcc?: string[];
    from: string | null;
    subject: string;
    body: string;
    source: "ai_flow" | "owner_mailbox" | "tenant_mailbox_outbound";
    providerMessageId?: string | null;
    /**
     * Conversation this went out on. Without it the row is invisible to
     * threadsWeHaveRepliedOn, which is what feeds
     * {{trigger.thread_has_our_reply}}; every outbound row in production
     * carried NULL until Aug 10 2026, so that signal could never fire.
     */
    threadId?: string | null;
    attachments?: {
      filename: string;
      mime_type: string;
      size_bytes: number;
      storage_path: string;
      bucket: string;
    }[];
  }
): Promise<void> {
  const { error } = await supabase.from("email_log").insert({
    business_id: run.business_id,
    direction: "outbound",
    to_email: args.to,
    cc_email: args.cc && args.cc.length > 0 ? args.cc.join(", ") : null,
    bcc_email: args.bcc && args.bcc.length > 0 ? args.bcc.join(", ") : null,
    from_email: args.from,
    subject: args.subject,
    body_preview: args.body.slice(0, 500),
    body_full: args.body,
    source: args.source,
    run_id: run.id,
    flow_id: run.flow_id,
    provider_message_id: args.providerMessageId ?? null,
    thread_id: args.threadId ?? null,
    attachments: args.attachments ?? []
  });
  if (error) console.error("email_log insert", error);
}

/**
 * Which flow run filed a lead. Supplied by the two filing call sites so the
 * contact can record where it came from (`lead_source`) and advance onto the
 * pipeline board. Absent for callers that are not filing a fresh lead.
 */
type LeadFilingOrigin = {
  runId: string;
  flowId: string;
  flowName?: string;
};

/**
 * True when this number is not a lead and must never be filed (or renamed) as
 * a customer. Two independent reasons:
 *
 *   1. It is saved as a manual (non-customer) contact on the unified
 *      `contacts` table: a known vendor/integration sender (Clever's
 *      numbers, a title company), the owner, or a tester. A row with
 *      type='customer' is a real customer profile, so it does NOT count.
 *   2. It is OUR SIDE: a roster member's phone or one of the business's own
 *      derived numbers, whether or not a contact row exists yet
 *      (staffNumberCheck, shared with update_contact's tag protection).
 *
 * Reason 2 was the Dave Lane defect (Amy Laidlaw, Jul 25 2026): the HomeLight
 * flow's post-claim hand-off texted the claiming teammate through
 * `to: "{{vars.claimed_agent_phone}}"`, a raw templated recipient the send
 * step did not recognize as internal, and the stored-type check alone passed
 * because the teammate had no contact row at all. He was filed as a NEW
 * CUSTOMER, and since the portal extraction had produced no lead phone, the
 * LEAD's name was stamped on his row. Deliberately NOT gated on
 * businesses.aiflow_protect_staff_contacts: that toggle exists so a business
 * can maintain lead-state TAGS over its own team, whereas filing a teammate
 * as a customer under a stranger's name is never wanted. A business that
 * genuinely wants team contact rows creates them as type='employee', which
 * reason 1 already skips.
 *
 * The two reasons fail in OPPOSITE directions, deliberately. A `contacts` read
 * error only costs us reason 1, so it degrades to "not a saved business
 * contact" (false) rather than dropping a real lead profile over a DB blip.
 * Reason 2 still runs on that path: the roster/self check is the guard that
 * protects our own team, and skipping it because a DIFFERENT table hiccupped
 * would reopen exactly the defect above. Inside staffNumberCheck a read error
 * fails the other way (staff, so nothing is filed) because filing a teammate
 * under a stranger's name is worse than a missing lead row, which the lead's
 * next interaction re-creates anyway.
 */
async function isNonLeadNumber(
  supabase: Supabase,
  businessId: string,
  e164: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from("contacts")
    .select("type")
    .eq("business_id", businessId)
    .eq("customer_e164", e164)
    .maybeSingle();
  if (error) console.error("isNonLeadNumber contacts read (aiflow lead)", error);
  const storedType = error ? null : ((data as { type?: string } | null)?.type ?? null);
  if (!error && data != null && storedType !== "customer") return true;
  const check = await staffNumberCheck(supabase, businessId, [e164], storedType);
  return check.staff;
}

/**
 * Create/enrich a customer profile keyed by an E.164 number, filling display
 * name + email best-effort. Shared by the lead-contact side effect
 * (recordLeadCustomerProfile) and the explicit `upsert_customer` step. Non-lead
 * numbers (Clever's own numbers, the owner, vendors saved as "other contacts",
 * and every roster/self number) are never filed. This keeps the Customers page
 * clean and prevents stamping a lead's name onto a co-recipient business number
 * or a teammate. Fill-only on email so a later run / owner edit is never
 * clobbered. Best-effort: a profile failure only logs (the contact/extraction
 * already succeeded).
 */
async function enrichCustomerProfile(
  supabase: Supabase,
  businessId: string,
  customerE164: string,
  name: string,
  email: string,
  origin?: LeadFilingOrigin,
  // Which surface just touched the lead. Only the email filing path passes
  // anything else, and it must: stamping "sms" on a contact we have only ever
  // emailed makes last_channel a lie, and the dashboard reads it.
  channel: "sms" | "email" = "sms"
): Promise<void> {
  if (await isNonLeadNumber(supabase, businessId, customerE164)) return;

  const { data: interaction, error } = await supabase.rpc("record_customer_interaction", {
    p_business_id: businessId,
    p_customer_e164: customerE164,
    p_channel: channel,
    p_display_name: name ? name : null
  });
  if (error) {
    console.error("record_customer_interaction (aiflow lead)", error);
    return;
  }

  // The RPC returns the row it actually bumped, which is the SURVIVING profile
  // when customerE164 was a merged-away alias. Target the email update at that
  // row's primary key so the link lands even after a merge (the merged-away
  // number no longer exists as a customer_e164).
  const profile = Array.isArray(interaction) ? interaction[0] : interaction;
  const targetE164 =
    profile && typeof profile.customer_e164 === "string" ? profile.customer_e164 : null;
  if (email && isPlausibleEmail(email) && targetE164) {
    const { error: emailErr } = await supabase
      .from("contacts")
      .update({ email, updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("customer_e164", targetE164)
      .is("email", null);
    if (emailErr) console.error("record lead email (aiflow lead)", emailErr);
  }

  // Referral networks file "First L." and later release the full name. The
  // RPC above keeps the first name it ever saw (coalesce), which is right for
  // an owner edit and wrong for an abbreviation. Replace only that shape.
  const storedName =
    profile && typeof profile.display_name === "string" ? profile.display_name : "";
  const upgradedName = referralDisplayNameUpgrade(storedName, name);
  if (upgradedName && targetE164) {
    const { error: nameErr } = await supabase
      .from("contacts")
      .update({ display_name: upgradedName, updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("customer_e164", targetE164);
    if (nameErr) console.error("referral name upgrade (aiflow lead)", nameErr);
  }

  if (!origin) return;

  // Where the lead came from. Fill-only, like the email above and for the
  // same reason: the FIRST flow to file this lead names its origin, so a
  // later touch by a different flow ("Clever Cue Text") cannot relabel a
  // Clever lead. Targets the surviving row after a merge.
  const source = leadSourceLabel({ flowName: origin.flowName ?? "" });
  if (source && targetE164) {
    const { error: sourceErr } = await supabase
      .from("contacts")
      .update({ lead_source: source, updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("customer_e164", targetE164)
      .is("lead_source", null);
    if (sourceErr) console.error("record lead source (aiflow lead)", sourceErr);
  }

  // The lead now exists as a contact, which is the "New Lead" moment on the
  // pipeline board. Gated on the stage existing for this business, so a
  // tenant without a board pays one indexed select.
  await applyLifecycleStage(
    supabase,
    businessId,
    targetE164 ?? customerE164,
    "lead_filed",
    { sourceFlowId: origin.flowId, dedupeSuffix: origin.runId }
  );
}

/**
 * The email twin of {@link recordLeadCustomerProfile}: file the lead we just
 * EMAILED, so a lead reached only by email shows up on the Customers page like
 * every texted one.
 *
 * This is the asymmetry that left email-only leads invisible. Filing hung off
 * the send_sms path alone, so a lead with an address and no number was emailed,
 * claimed by a teammate, and followed up for three days without ever becoming a
 * contact: nothing to tag, nothing to own, nothing for a tag-triggered cadence
 * to start from.
 *
 * Keyed by the lead's PHONE when the flow captured one, so an emailed lead we
 * also text stays one contact rather than two, and by `email:<addr>` when it
 * did not.
 *
 * The recipient guard is deliberately stricter than the SMS one. A flow's
 * send_email steps go to the lead AND to the owner and teammates, and unlike a
 * phone, an owner's address is not reliably on the roster for the non-lead
 * check to catch. So this files ONLY on an exact match with the address the
 * extraction captured, and files nothing at all when the flow captured no lead
 * address. Filing the owner as a customer under a lead's name is the Dave Lane
 * defect (Jul 25 2026), and it is worse than a missing row.
 */
async function recordEmailedLeadCustomerProfile(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  toEmail: string
): Promise<void> {
  // Every judgement call (is this recipient the lead, which key files them)
  // lives in emailedLeadContactKey so it is unit-tested rather than only
  // exercised through a live send.
  const target = emailedLeadContactKey(scope.vars, toEmail, leadPhoneE164(scope));
  if (!target) return;
  await enrichCustomerProfile(
    supabase,
    run.business_id,
    target.key,
    target.name,
    target.email,
    { runId: run.id, flowId: run.flow_id, flowName: scope.flowName },
    "email"
  );
}

/**
 * Upsert a customer profile for a lead the flow just contacted, so every
 * AiFlow lead shows up on the dashboard Customers page like SMS/voice
 * customers do. Best-effort: the contact already succeeded, so a profile
 * failure only logs.
 */
async function recordLeadCustomerProfile(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  customerE164: string
): Promise<void> {
  // Enrich from whatever the flow captured: scan conventional name/email keys
  // (lead_name, seller_first_name, full_name, …) so any extracting flow fills
  // the customer in, not just ones using the exact `lead_name` key.
  const identity = extractLeadIdentity(scope.vars);
  // This helper also runs for every group-reply recipient (a teammate, the
  // owner), only the LEAD should get the extracted name/email, never a
  // co-recipient. The lead is the recipient matching vars.lead_phone when the
  // flow captured it; when it didn't (e.g. the Clever group reply, which only
  // has seller_first_name), non-lead numbers (roster, self, saved business
  // contacts) are skipped inside enrichCustomerProfile. That guard is what
  // keeps a nameless lead_phone from stamping the lead's name onto a
  // teammate, the Dave Lane defect (Jul 25 2026). Compare
  // normalized E.164 so a format mismatch between vars.lead_phone and the send
  // target doesn't skip it.
  const leadPhone = leadPhoneE164(scope);
  const isLeadNumber = !leadPhone || leadPhone === customerE164;
  await enrichCustomerProfile(
    supabase,
    run.business_id,
    customerE164,
    isLeadNumber ? (identity.name ?? "") : "",
    isLeadNumber ? (identity.email ?? "") : "",
    // Only the LEAD carries the flow's origin: a co-recipient (a teammate,
    // the owner) must not be labelled or staged as if they came from it.
    isLeadNumber
      ? { runId: run.id, flowId: run.flow_id, flowName: scope.flowName }
      : undefined
  );
}

/**
 * `upsert_customer` step: file/fill the customer keyed by the resolved phone,
 * using the name/email the planner read from earlier-step vars. Unlike
 * recordLeadCustomerProfile (a side effect of a send), this is an explicit
 * step, so the phone IS the lead, no co-recipient gating needed.
 */
/**
 * How long a prior run of the same flow for the same lead phone suppresses a
 * new introduction. Mirrors the 72h conversation-context lookback
 * (FLOW_CONTEXT_LOOKBACK_HOURS): while the earlier thread still counts as
 * live context for the reply path, a re-submission is a repeat, not a new
 * lead.
 */
const DUPLICATE_LEAD_WINDOW_HOURS = 72;

/**
 * Prior non-test, non-failed run of the SAME flow that already handled this
 * lead phone within the window → its id; null otherwise. Only lead-intake
 * triggers (tenant_email / webhook) are guarded. Strictly-earlier created_at
 * ordering (vs this run) keeps two same-batch duplicates from suppressing
 * each other into silence, exactly one of them wins.
 *
 * Lead identity uses the SAME keys as the reply path's flow-context lookup
 * (run_context.ts / goal_events): the triggering sender, the extracted
 * lead_phone var, or the number a wait is parked on, trigger.from and
 * waiting_reply.from are always E.164, so a prior run whose extraction
 * stored a formatted lead_phone still matches on those (Bugbot Mediums on
 * PR #575). A flow filing leads under a fully custom var name degrades to
 * pre-guard behavior (a duplicate intro), never a lost lead.
 *
 * An EMAIL-keyed lead (no phone at all) is matched on the address stored in
 * the flow's own email var, named by the planner, since none of the three
 * number keys can hold an address.
 *
 * A CANCELED prior run counts only when it actually texted the lead before
 * being stopped, an owner canceling a run pre-outreach must not make the
 * lead's next submission fall silent (Bugbot Medium on PR #575).
 *
 * Best-effort throughout: any read failure returns null (fail open).
 */
async function findDuplicateLeadRun(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  leadE164: string,
  emailVar?: string
): Promise<string | null> {
  const channel = typeof scope.trigger?.channel === "string" ? scope.trigger.channel : "";
  if (channel !== "tenant_email" && channel !== "webhook") return null;
  // An email-keyed lead has no phone for the three number keys below to match,
  // so the guard would silently never fire for exactly the leads that arrive by
  // email, which is the channel it exists to protect. Match the ADDRESS on the
  // var the flow actually filled instead. Both parts of that filter are safe to
  // interpolate: the var name passed the schema's varName pattern, and the
  // address passed emailContactKey's metacharacter refusals. With no email var
  // to match on, degrade to pre-guard behavior (a duplicate intro), the same
  // way a fully custom phone var name already does.
  const leadEmail = contactKeyEmail(leadE164);
  if (leadEmail && !emailVar) return null;
  // Case-insensitive on purpose. contactKeyEmail lowercases the key, but the
  // prior run stored whatever casing ITS extraction produced ("VALM0417@
  // Gmail.com"), so an equality would never match and every email re-submission
  // would sail through the guard. ilike with the LIKE wildcards escaped is
  // exact-modulo-case: an underscore in a local part stays an underscore.
  try {
    const { data: selfRow, error: selfErr } = await supabase
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", run.id)
      .maybeSingle();
    const myCreatedAt = (selfRow as { created_at?: string } | null)?.created_at;
    if (selfErr || !myCreatedAt) return null;
    const sinceIso = new Date(
      Date.now() - DUPLICATE_LEAD_WINDOW_HOURS * 3_600_000
    ).toISOString();
    // Shared filter shape for both passes below. updated_at (not created_at):
    // a long-running/parked run enqueued more than 72h ago is still a live
    // conversation for the reply path (which looks back on updated_at too),
    // a repeat submission during it must still be suppressed. The second
    // .or() excludes simulated test runs (they never texted the lead).
    // (Bugbot Mediums on PR #575.)
    const priorRunsQuery = () =>
      supabase
        .from("ai_flow_runs")
        .select("id, status")
        .eq("business_id", run.business_id)
        .eq("flow_id", run.flow_id)
        .neq("id", run.id)
        .or(
          leadEmail
            ? `context->vars->>${emailVar}.ilike.${emailIlikePattern(leadEmail)}`
            : `context->trigger->>from.eq.${leadE164},context->vars->>lead_phone.eq.${leadE164},context->waiting_reply->>from.eq.${leadE164}`
        )
        .gte("updated_at", sinceIso)
        .lt("created_at", myCreatedAt)
        .or("context->trigger->>test_mode.is.null,context->trigger->>test_mode.neq.true")
        .order("created_at", { ascending: false });

    // Pass 1: any live/finished prior run qualifies outright. Queried
    // separately from the canceled pass so a stack of silent cancels can
    // never push a real qualifying run past a row limit (Bugbot Medium on
    // PR #575, second round).
    const { data: activePrior, error: activeErr } = await priorRunsQuery()
      .not("status", "in", "(failed,canceled)")
      .limit(1)
      .maybeSingle();
    if (activeErr) {
      console.error("duplicate-lead guard lookup", activeErr);
      return null;
    }
    const activeId = (activePrior as { id?: string } | null)?.id;
    if (activeId) return activeId;

    // Pass 2: canceled runs qualify only if they reached the lead before
    // being stopped (an owner cancel pre-outreach must not silence the
    // lead's next submission).
    const { data: canceledRows, error: canceledErr } = await priorRunsQuery()
      .eq("status", "canceled")
      .limit(5);
    if (canceledErr) {
      console.error("duplicate-lead guard canceled lookup", canceledErr);
      return null;
    }
    for (const prior of (canceledRows ?? []) as Array<{ id: string }>) {
      const { data: sent, error: sentErr } = await supabase
        .from("sms_outbound_log")
        .select("id")
        .eq("business_id", run.business_id)
        .eq("run_id", prior.id)
        .eq("to_e164", leadE164)
        .limit(1)
        .maybeSingle();
      if (sentErr) {
        console.error("duplicate-lead guard outbound check", sentErr);
        continue;
      }
      if (sent) return prior.id;
    }
    return null;
  } catch (e) {
    console.error("duplicate-lead guard", e);
    return null;
  }
}

/**
 * The contact's effective language ("en"/"es"), or "" when nothing is stored.
 * Used to seed and refresh {{vars.contact_language}}; any read trouble answers
 * "" so a blip degrades to the flow's default copy instead of failing a run.
 */
async function readContactLanguageValue(
  supabase: Supabase,
  businessId: string,
  customerE164: string
): Promise<string> {
  const state = await readContactLanguageState(supabase, businessId, customerE164);
  return state.preferred ?? "";
}

async function addTableRowStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "add_table_row" }>
): Promise<StepOutcome> {
  const result = await executeAddTableRow(supabase, run.business_id, {
    tableId: action.tableId,
    values: action.values,
    ...(action.upsertKeyField ? { upsertKeyField: action.upsertKeyField } : {}),
    ...(action.contactE164 ? { contactE164: action.contactE164 } : {})
  });
  if (!result.ok) {
    return { kind: "fail", error: result.error };
  }
  if (action.saveAs) scope.vars[action.saveAs] = result.rowId;
  appendActionTaken(
    scope,
    result.updated
      ? `updated the ${action.tableName ?? "custom table"} row ${result.rowId}`
      : `added a row to ${action.tableName ?? "the custom table"} (${result.rowId})`
  );
  return {
    kind: "ok",
    result: {
      rowId: result.rowId,
      tableId: action.tableId,
      ...(action.tableName ? { tableName: action.tableName } : {}),
      updated: result.updated
    }
  };
}

async function upsertCustomerStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "upsert_customer" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    // Mirror the update_contact skip path: filing is bookkeeping, and a
    // phoneless lead must not fail a run whose sends skip for the same value.
    appendActionTaken(scope, "skipped saving the contact (no usable phone or email)");
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  // Existence pre-check (alias-aware) so the contact_created trigger below
  // fires only for genuinely NEW contacts, never enrichments. Best-effort: a
  // read failure just means no trigger fires this pass, except on backfill
  // runs, where it fails SAFE (treated as existing, run ends) below.
  let existedBefore = true;
  let precheckFailed = false;
  try {
    const existBase = supabase
      .from("contacts")
      .select("id")
      .eq("business_id", run.business_id);
    const existFilter = contactAliasOrFilter(action.e164);
    const { data: existing, error: existErr } = await (existFilter
      ? existBase.or(existFilter)
      : existBase.eq("customer_e164", action.e164)
    ).maybeSingle();
    if (existErr) precheckFailed = true;
    else existedBefore = existing != null;
  } catch (e) {
    console.error("upsert_customer existence pre-check", e);
    precheckFailed = true;
  }
  // Email-replay backfill: the lead already has a contact row, so the
  // original run (or the owner) already reached out, finalize as done here
  // rather than continuing to send_sms/wait_for_reply and double-texting.
  // A failed pre-check counts as existing (fail safe: skipping one lead
  // beats spamming one). New leads fall through and run the full flow.
  if (isBackfillSkipExistingTrigger(scope.trigger) && (existedBefore || precheckFailed)) {
    appendActionTaken(
      scope,
      `backfill: ${action.e164} already exists as a contact, no outreach sent`
    );
    return {
      kind: "ok",
      skipped: true,
      endRun: true,
      result: {
        skipped: "backfill_contact_exists",
        customer_e164: action.e164,
        ...(precheckFailed
          ? { note: "existence check failed; treated as existing (fail safe)" }
          : {})
      }
    };
  }
  // Duplicate lead submission guard (Truly Insurance, 2026-07-13): the same
  // lead source re-submitting the same phone number within the window must
  // UPDATE the contact and flag the owner, never re-run the introduction.
  // Production showed five intro texts to one number in four minutes (one
  // per Privyr submission) and a second intro to an in-progress lead 1.75h
  // into their conversation. Scoped to lead-intake triggers (tenant_email /
  // webhook): contact-event and manual runs legitimately re-run for the
  // same phone. Detection is best-effort and FAILS OPEN, a duplicate intro
  // beats a lost lead.
  const duplicateOfRunId = isTestModeTrigger(scope.trigger)
    ? null
    : await findDuplicateLeadRun(supabase, run, scope, action.e164, action.emailVar);
  // An explicit upsert_customer step IS the lead, so the flow's origin always
  // applies (no co-recipient gating, unlike recordLeadCustomerProfile).
  //
  // The channel follows the KEY, not the default. An email-keyed lead has no
  // phone by definition, so stamping last_channel "sms" on them would be a
  // plain untruth, and it would overwrite the "email" an earlier send already
  // recorded on the same row. The dashboard and the model's contact context
  // both read that field.
  await enrichCustomerProfile(
    supabase,
    run.business_id,
    action.e164,
    action.name,
    action.email,
    { runId: run.id, flowId: run.flow_id, flowName: scope.flowName },
    isEmailContactKey(action.e164) ? "email" : "sms"
  );
  // A follow-up a teammate asked for BEFORE we had this lead's details.
  // Referral networks withhold the phone and email until the claim is
  // confirmed on their side, so "F, Rhonda" can legitimately arrive while the
  // lead exists only as this run. The SMS webhook parked the request here;
  // this is the moment it becomes possible to honor, because the line above
  // is what files the contact.
  //
  // Placed BEFORE the duplicate-lead return, not after it. That return exits
  // with endRun once the contact has already been enriched, so a re-referred
  // withheld lead would file the contact and then end the run with the parked
  // request never applied and the teammate never told, having been promised
  // in writing that it would be (Bugbot, PR #1702). Best-effort by contract:
  // filing must not fail because a courtesy tag could not be written.
  await applyPendingFollowUp(supabase, run, scope, action.e164);
  if (duplicateOfRunId) {
    const label = action.name ? `${action.name} (${action.e164})` : action.e164;
    appendActionTaken(
      scope,
      `duplicate lead submission for ${action.e164}, contact updated, no new outreach (prior run ${duplicateOfRunId})`
    );
    // Tell the owner once so the repeat isn't silent, someone may have
    // re-submitted the form on purpose and expects a human to look.
    await sendOwnerSms(
      supabase,
      run,
      `Heads up: ${label} submitted the lead form again. I updated their contact details but did NOT send another intro, their existing conversation continues. Review them on your dashboard if follow-up is needed.`,
      `aiflow-duplicate-lead:${run.id}`
    );
    await telemetryRecord(supabase, "ai_flow_duplicate_lead_suppressed", {
      run_id: run.id,
      flow_id: run.flow_id,
      business_id: run.business_id,
      duplicate_of: duplicateOfRunId
    });
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_duplicate_lead_suppressed",
      message: `Repeat lead submission for ${action.e164}: contact updated, intro suppressed, owner notified`,
      payload: { run_id: run.id, flow_id: run.flow_id, duplicate_of: duplicateOfRunId }
    });
    return {
      kind: "ok",
      skipped: true,
      endRun: true,
      result: {
        skipped: "duplicate_lead_submission",
        duplicate_of: duplicateOfRunId,
        customer_e164: action.e164,
        display_name: action.name || null,
        email: action.email || null
      }
    };
  }
  if (!existedBefore) {
    // contact_created triggers: a flow that files a brand-new lead may start
    // OTHER flows (loop-guarded against this one). Fired only when the row
    // verifiably EXISTS now, enrichCustomerProfile is best-effort and can
    // exit without creating anything (staff-contact guard, RPC failure), and
    // a "new contact" event for a lead that was never filed would start
    // automations on a phantom. A verify-read failure just skips the event.
    try {
      const verifyBase = supabase
        .from("contacts")
        .select("id")
        .eq("business_id", run.business_id);
      const verifyFilter = contactAliasOrFilter(action.e164);
      const { data: createdRow, error: verifyErr } = await (verifyFilter
        ? verifyBase.or(verifyFilter)
        : verifyBase.eq("customer_e164", action.e164)
      ).maybeSingle();
      if (!verifyErr && createdRow != null) {
        await enqueueContactEventRuns(supabase, run.business_id, {
          kind: "contact_created",
          contact: {
            e164: action.e164,
            ...(action.name ? { name: action.name } : {}),
            ...(action.email ? { email: action.email } : {})
          },
          sourceFlowId: run.flow_id,
          // Keyed to THIS run (idempotent across step retries) rather than
          // the phone forever, a deleted-then-refiled contact is a new
          // creation.
          dedupeKey: `ce:created:${action.e164}:${run.id}`
        });
      }
    } catch (e) {
      console.error("upsert_customer contact_created verify", e);
    }
  }
  // Language: persist what the flow was told (as a DETECTION, so the lead's
  // own replies can still correct it), then refresh
  // {{vars.contact_language}} for this contact so LATER steps can branch on
  // the language without the owner having named it. This is the point an
  // intake flow first knows the lead's number, which is why the refresh lives
  // here rather than only at run start. Best-effort by contract.
  try {
    const state = await readContactLanguageState(supabase, run.business_id, action.e164);
    if (action.language === "en" || action.language === "es") {
      await persistDetectedContactLanguage(
        supabase,
        run.business_id,
        action.e164,
        action.language,
        state
      );
      scope.vars.contact_language =
        state.source === "owner_set" ? (state.preferred ?? "") : action.language;
    } else {
      scope.vars.contact_language = state.preferred ?? "";
    }
  } catch (e) {
    console.error("upsert_customer contact language", e);
  }
  return {
    kind: "ok",
    result: {
      customer_e164: action.e164,
      display_name: action.name || null,
      email: action.email || null,
      ...(scope.vars.contact_language
        ? { contact_language: scope.vars.contact_language }
        : {})
    }
  };
}


/**
 * Is this contact protected staff for update_contact purposes? Staff (per
 * staffNumberCheck) AND the business hasn't switched the protection off in
 * Settings (businesses.aiflow_protect_staff_contacts, default true). Read
 * errors fail SAFE (protected): an unverifiable roster short-circuits ahead
 * of the toggle, because a tag landing on a broker's row is the outcome the
 * guard exists to prevent.
 */
async function isProtectedStaffContact(
  supabase: Supabase,
  businessId: string,
  contactNumbers: string[],
  storedType: string | null | undefined
): Promise<boolean> {
  const check = await staffNumberCheck(supabase, businessId, contactNumbers, storedType);
  if (check.readFailed) return true;
  if (!check.staff) return false;
  const { data: biz, error: bizErr } = await supabase
    .from("businesses")
    .select("aiflow_protect_staff_contacts")
    .eq("id", businessId)
    .maybeSingle();
  if (bizErr) {
    console.error("update_contact protection setting read", bizErr);
    return true; // fail safe: protect
  }
  return (biz as { aiflow_protect_staff_contacts?: boolean } | null)
    ?.aiflow_protect_staff_contacts !== false;
}

/**
 * `update_contact` step: maintain the contact's lead-state tags. Removals
 * apply before additions (one step = one status transition), matching is
 * alias-aware like getCustomerMemory, and tags are normalized the way the
 * dashboard write path does (trim, case-insensitive de-dup, 25-tag cap).
 * A missing phone (planner skipReason) or missing contact row SKIPS with a
 * note, tag bookkeeping must never fail an otherwise-healthy run.
 */
/**
 * Apply a follow-up request that was parked on this run before we had the
 * lead's contact details.
 *
 * The gap this closes: a referral network withholds the lead's phone and email
 * until the claim is confirmed on ITS side, so a teammate who texts "F,
 * <name>" during that window is asking about a lead with no contact row. The
 * SMS webhook parks the request on the run (see follow_up_reply.ts); this runs
 * at the one moment it can be honored, immediately after upsert_customer files
 * the contact.
 *
 * Deliberately mirrors what the webhook's own tagging path does, tag, fire
 * tag_changed, tell the teammate, so a lead enrolled this way is
 * indistinguishable from one enrolled directly. The tag is the whole
 * mechanism; the cadence flow starts from the event, not from here.
 *
 * Never fails the run: filing a lead must not break because a courtesy tag
 * could not be written. But "best effort" is NOT "silently give up". The ack
 * that parked this request told the teammate, on a claimed lead, that there
 * was nothing else for them to do, so they will not send "F" again. Every
 * outcome here therefore reaches them:
 *
 *   applied      - confirmed, the cadence is running.
 *   staff        - refused permanently, and why. The marker is burned.
 *   could-not    - a read or write failed. The marker is deliberately NOT
 *                  burned, so a later attempt can still honor the request,
 *                  and the text tells them to re-send "F" now that the
 *                  contact exists (Bugbot, PR #1702).
 *
 * Burning the marker on an unverifiable staff check was the sharpest edge of
 * that bug: a transient roster blip would refuse the tag (correct, fail safe)
 * AND make the refusal permanent (not correct at all).
 */
async function applyPendingFollowUp(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  e164: string
): Promise<void> {
  const pending = pendingFollowUpFrom(scope.vars);
  if (!pending) return;
  const leadLabel = String(pending.leadName || scope.vars.lead_name || e164);
  /**
   * Could not apply it, may still be applicable: tell them, and leave the
   * request parked. The idempotency key is stable per run+reason, so a
   * retrying step re-sends nothing.
   */
  const couldNotApply = async (reason: string, note: string): Promise<void> => {
    appendActionTaken(scope, `could not apply the requested follow-up: ${note}`);
    await sendTeammateSms(
      supabase,
      run,
      pending.requestedBy,
      followUpNotAppliedText(leadLabel, reason),
      `aiflow-fu-pending-fail:${run.id}:${reason.replace(/\W+/g, "-")}`
    );
  };
  try {
    const lookupBase = supabase
      .from("contacts")
      .select("id, tags, type, customer_e164, alias_e164s")
      .eq("business_id", run.business_id);
    const lookupFilter = contactAliasOrFilter(e164);
    const { data, error } = await (lookupFilter
      ? lookupBase.or(lookupFilter)
      : lookupBase.eq("customer_e164", e164)
    ).maybeSingle();
    if (error || data == null) {
      console.error("pending follow-up: contact lookup", error);
      await couldNotApply(
        "I couldn't read their contact just now",
        `could not read the contact for ${e164}`
      );
      return;
    }
    const contact = data as {
      id: string;
      tags?: string[] | null;
      type?: string | null;
      customer_e164?: string | null;
      alias_e164s?: string[] | null;
    };
    // A teammate is never a lead. The webhook applied this rule to the
    // contacts it could see; the lead it parked on did not exist yet, so the
    // check has to happen again HERE, on the row that actually got filed.
    // Fails SAFE: an unverifiable answer leaves the lead untagged rather than
    // starting a calling cadence at one of our own people.
    const contactNumbers = [
      ...new Set(
        [e164, contact.customer_e164 ?? "", ...(contact.alias_e164s ?? [])].filter(Boolean)
      )
    ];
    const staff = await staffNumberCheck(
      supabase,
      run.business_id,
      contactNumbers,
      contact.type
    );
    // "Could not check" and "is staff" are different answers and get different
    // treatment. Both refuse the tag (fail SAFE: never start a calling cadence
    // at our own people on an answer we could not verify), but only a VERIFIED
    // staff contact is permanent. A roster read blip must not burn the
    // request, which is what it used to do.
    if (staff.readFailed) {
      await couldNotApply(
        "I couldn't verify our team's numbers just now",
        "the roster could not be read, so the contact was left untagged"
      );
      return;
    }
    if (staff.staff) {
      appendActionTaken(
        scope,
        "did not apply the requested follow-up: the filed contact is one of our own numbers"
      );
      scope.vars[FOLLOW_UP_PENDING_DONE_VAR] = true;
      await sendTeammateSms(
        supabase,
        run,
        pending.requestedBy,
        followUpStaffBlockedText(leadLabel),
        `aiflow-fu-pending-staff:${run.id}`
      );
      return;
    }
    const existing = Array.isArray(contact.tags) ? contact.tags : [];
    const already = existing.some(
      (t) => t.trim().toLowerCase() === PENDING_FOLLOW_UP_TAG.toLowerCase()
    );
    const nextTags = already ? existing : [...existing, PENDING_FOLLOW_UP_TAG];
    if (!already) {
      const { error: updErr } = await supabase
        .from("contacts")
        .update({ tags: nextTags, updated_at: new Date().toISOString() })
        .eq("id", contact.id);
      if (updErr) {
        console.error("pending follow-up: tag write", updErr);
        await couldNotApply(
          "the tag didn't save",
          `the follow-up tag could not be written to ${e164}`
        );
        return;
      }
    }
    // Mark applied BEFORE the notify: the marker is what stops a retried or
    // re-claimed step from emitting a second tag_changed, and a second event
    // means a second cadence calling one person. A missed confirmation text
    // is the cheaper failure.
    scope.vars[FOLLOW_UP_PENDING_DONE_VAR] = true;
    if (!already) {
      // The same chokepoint the dashboard tag editor, update_contact, and the
      // webhook's own "F" use, so the cadence starts identically however the
      // tag was applied. NOT loop-guarded to this flow: the cadence is a
      // different flow and must be allowed to start.
      await enqueueContactEventRuns(supabase, run.business_id, {
        kind: "tag_changed",
        contact: { e164, name: leadLabel, tags: nextTags },
        tag: PENDING_FOLLOW_UP_TAG,
        change: "added",
        dedupeKey: `ce:fu-pending:${run.id}:${contact.id}`,
        ...(pending.startAt ? { notBeforeIso: pending.startAt } : {})
      });
    } else if (pending.startAt) {
      // The tag is already on the contact, so a second event would start a
      // second cadence. The start date still has to hold the one that is
      // already queued, or the ack names a date the calls do not wait for.
      await holdQueuedContactRunsUntil(
        supabase,
        run.business_id,
        e164,
        pending.startAt,
        PENDING_FOLLOW_UP_TAG
      );
    }
    appendActionTaken(
      scope,
      `marked ${leadLabel} for follow-up as ${pending.requestedBy} asked earlier`
    );
    await sendTeammateSms(
      supabase,
      run,
      pending.requestedBy,
      followUpAppliedText(leadLabel, pending.startOn ?? ""),
      `aiflow-fu-pending:${run.id}:${contact.id}`
    );
  } catch (e) {
    // An unexpected throw is an outcome too, and the contract above says every
    // outcome reaches the asker. Leaving this one to the log was the last
    // silent hole on the path: upsert_customer still succeeds, so the worker
    // never retries the step, and the teammate was already told there was
    // nothing else for them to do (Bugbot, PR #1702).
    //
    // Guarded on the applied marker, because past that point the tag HAS
    // landed and "the AI is NOT calling them yet" would be the opposite
    // untruth. Today the catch is only reachable before it (everything after
    // swallows its own errors), and this guard is what keeps that from being
    // a requirement.
    console.error("pending follow-up apply", e);
    if (scope.vars[FOLLOW_UP_PENDING_DONE_VAR] !== true) {
      await couldNotApply(
        "something went wrong on our side",
        "an unexpected error stopped the tag from being applied"
      );
    }
  }
}

/**
 * The tag that IS the follow-up mechanism. Lockstep with FOLLOW_UP_TAG in
 * telnyx-sms-inbound: both write the tag Amy's "Needs Follow Up (AI cadence)"
 * flow triggers on, and Deno cannot share a constant across function bundles.
 */
const PENDING_FOLLOW_UP_TAG = "Needs Follow Up";

/**
 * Text one teammate directly (not the owner forward).
 *
 * sendOwnerSms always addresses `forward_to_e164`, which is the wrong
 * recipient for a confirmation owed to whoever asked. Metered operational
 * traffic, same as the owner path.
 */
async function sendTeammateSms(
  supabase: Supabase,
  run: RunRow,
  toE164: string,
  text: string,
  idempotencyKey: string
): Promise<void> {
  try {
    const cfg = await messagingConfig(supabase, run.business_id);
    if (!cfg || !toE164) return;
    const body = prepareSmsBody(
      applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${text}`, { idempotencyKey })
    );
    const send = await sendQuotaReservedSms(supabase, run.business_id, {
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164,
      text: body,
      idempotencyKey
    }, { surface: "teammate_sms" });
    if (!send.ok) {
      // A cap refusal lands here exactly like a carrier rejection: the
      // outcome is already recorded in scope, and the once-per-window cap
      // alert (fired inside the helper) tells the owner texting is paused.
      console.error(
        "teammate sms",
        send.capped ? "monthly_sms_limit" : send.status,
        send.body.slice(0, 200)
      );
      return;
    }
    await logOutboundSms(supabase, run, {
      to: toE164,
      from: cfg.from || null,
      body,
      source: "owner_notify",
      telnyxMessageId: telnyxMessageIdFromBody(send.body)
    });
  } catch (e) {
    console.error("teammate sms", e);
  }
}

async function updateContactStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "update_contact" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    // Mirror the send_sms skip path: the note keeps {{vars.actions_taken}}
    // honest for downstream steps ("tagging never ran, and here's why").
    appendActionTaken(scope, "skipped a contact-tag update (no usable phone or email)");
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  const lookupBase = supabase
    .from("contacts")
    .select("id, tags, type, customer_e164, alias_e164s")
    .eq("business_id", run.business_id);
  const lookupFilter = contactAliasOrFilter(action.e164);
  const { data, error } = await (lookupFilter
    ? lookupBase.or(lookupFilter)
    : lookupBase.eq("customer_e164", action.e164)
  ).maybeSingle();
  if (error) throw new Error(`update_contact lookup: ${error.message}`);
  const contact = data as {
    id: string;
    tags?: string[] | null;
    type?: string | null;
    customer_e164?: string | null;
    alias_e164s?: string[] | null;
  } | null;
  if (!contact) {
    appendActionTaken(
      scope,
      `skipped a contact-tag update (no contact on file for ${contactKeyEmail(action.e164) ?? action.e164})`
    );
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: "contact_not_found", customer_e164: action.e164 }
    };
  }
  // Staff-contact protection (default ON, toggled from Settings): lead-state
  // tags never land on the owner or a roster member, the classic trap is an
  // employee testing a flow with their own number (customer filing shares the
  // same detection via staffNumberCheck). Staff = a stored
  // owner/employee type, OR any of the row's numbers (primary, merged
  // aliases, the targeted number) on the ai_flow_team_members roster, the
  // roster is authoritative even when the stored row is typed "customer".
  const contactNumbers = [
    ...new Set(
      [action.e164, contact.customer_e164 ?? "", ...(contact.alias_e164s ?? [])].filter(Boolean)
    )
  ];
  if (
    await isProtectedStaffContact(supabase, run.business_id, contactNumbers, contact.type)
  ) {
    appendActionTaken(
      scope,
      `skipped a contact-tag update (${contactKeyEmail(action.e164) ?? action.e164} is a staff contact; protection is on in Settings)`
    );
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: "staff_contact_protected", customer_e164: action.e164 }
    };
  }
  const removeSet = new Set(action.removeTags.map((t) => t.trim().toLowerCase()));
  const seen = new Set<string>();
  const next: string[] = [];
  // Tags actually stripped from the row (vs. merely CONFIGURED removals that
  // were never present), the actions_taken note must not over-claim.
  const removed: string[] = [];
  // Existing tags (minus removals) survive unconditionally, the DB cap
  // guarantees there are at most 25 of them, so no truncation is possible.
  for (const t of Array.isArray(contact.tags) ? contact.tags : []) {
    const tag = t.trim().slice(0, 40);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    if (removeSet.has(key)) {
      removed.push(tag);
      continue;
    }
    seen.add(key);
    next.push(tag);
  }
  // Additions are tracked individually so the actions_taken note (and the
  // recorded result) only claim tags that actually landed, a full contact
  // drops the overflow explicitly instead of silently.
  const added: string[] = [];
  const droppedAtCap: string[] = [];
  for (const t of action.addTags) {
    const tag = t.trim().slice(0, 40);
    const key = tag.toLowerCase();
    if (!tag || removeSet.has(key)) continue;
    if (seen.has(key)) continue; // already on the contact, nothing to write
    if (next.length >= 25) {
      droppedAtCap.push(tag);
      continue;
    }
    seen.add(key);
    next.push(tag);
    added.push(tag);
  }
  const { error: updErr } = await supabase
    .from("contacts")
    .update({ tags: next, updated_at: new Date().toISOString() })
    .eq("id", contact.id);
  if (updErr) throw new Error(`update_contact write: ${updErr.message}`);
  // Goal Events: each tag that actually landed may jump OTHER parked/queued
  // runs for this lead to a matching tag_added goal (this running run is
  // untouched, its own goals are passed inline). Runs match by the EXACT
  // number they were triggered with, which after a profile merge may be any
  // of the row's numbers, fan out over all of them (contactNumbers already
  // unions the targeted number, the primary, and the merge aliases).
  // Best-effort by design.
  for (const tag of added) {
    for (const number of contactNumbers) {
      await applyGoalEvent(supabase, run.business_id, number, { kind: "tag_added", tag });
    }
  }
  // tag_changed triggers: added AND removed tags may start OTHER flows (the
  // state-machine chain the channel exists for). sourceFlowId loop-guards
  // this flow from retriggering itself; the dedupe key is idempotent across
  // step retries. Skipped entirely on test runs (this path is unreachable
  // then, update_contact is simulated), so no extra guard needed.
  for (const [changed, change] of [
    ...added.map((t) => [t, "added"] as const),
    ...removed.map((t) => [t, "removed"] as const)
  ]) {
    await enqueueContactEventRuns(supabase, run.business_id, {
      kind: "tag_changed",
      contact: { e164: action.e164, tags: next },
      tag: changed,
      change,
      // The step's rendered noteTemplate: how this tagger explains itself to
      // the flow the tag starts (e.g. "auto_first_contact" so a cadence knows
      // the lead was already called and texted moments ago).
      ...(action.note ? { note: action.note } : {}),
      sourceFlowId: run.flow_id,
      dedupeKey: `ce:tag:${run.id}:${changed.toLowerCase()}:${change}`
    });
  }
  appendActionTaken(
    scope,
    `updated contact tags for ${action.e164}` +
      (added.length > 0 ? ` (+${added.join(", +")})` : "") +
      (removed.length > 0 ? ` (-${removed.join(", -")})` : "") +
      (droppedAtCap.length > 0
        ? `, ${droppedAtCap.length} tag(s) not added (25-tag limit): ${droppedAtCap.join(", ")}`
        : "")
  );
  return {
    kind: "ok",
    result: {
      customer_e164: action.e164,
      tags: next,
      ...(droppedAtCap.length > 0 ? { dropped_at_cap: droppedAtCap } : {})
    }
  };
}

/**
 * Append a human description of an outbound contact to the engine-maintained
 * `vars.actions_taken`, so a later step (the ReferralExchange timeline note)
 * can template "what did this flow actually do" via {{vars.actions_taken}}.
 */
function appendActionTaken(scope: Scope, description: string): void {
  const prev = typeof scope.vars.actions_taken === "string" ? scope.vars.actions_taken : "";
  scope.vars.actions_taken = prev ? `${prev}; ${description}` : description;
}

/**
 * The business's OWN phone numbers (tenant DID, owner forward cell, owner
 * profile phone), the numbers an extracted "lead phone" can never
 * legitimately be. Used to scrub extraction output (see
 * _shared/ai_flows/extracted_contact.ts). Best-effort: a lookup error returns
 * what was found so extraction never fails on this.
 */

/**
 * Repair a logo-read garble filed as web_source at extract time. The browse
 * extractor reads the referral portal's "Web Source" row, which is often a
 * site logo, and files "RealRealEstateAgents.com". Filed raw, that garble
 * reaches every surface that reads vars.web_source directly (emails,
 * summaries, speech). Other fields pass through untouched. With no display
 * name override the garble still collapses to the built-in spelling.
 */
function canonicalizeExtractedWebSource(out: Record<string, string>, scope: Scope): void {
  if (typeof out.web_source !== "string" || !out.web_source.trim()) return;
  out.web_source = canonicalizeExtractedSourceField(
    "web_source",
    out.web_source,
    overridesFromVars(scope.vars)
  );
}

/**
 * Run extraction output through the self-number scrub and record what was
 * discarded. A cleared field goes back to "" so email_extract's
 * fillOnlyEmpty backfill gets its chance, and the owner's outcome line says
 * why a lead step may have been skipped.
 */
async function scrubExtractedSelfPhones(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  out: Record<string, string>,
  stepLabel: string
): Promise<Record<string, string>> {
  const scrub = scrubSelfPhones(out, await businessSelfNumbers(supabase, run.business_id));
  if (scrub.cleared.length > 0) {
    appendActionTaken(
      scope,
      `discarded extracted ${scrub.cleared.join(", ")} from ${stepLabel}, it matched the business's own number, not the lead's`
    );
    await telemetryRecord(supabase, "ai_flow_extraction_scrubbed", {
      business_id: run.business_id,
      run_id: run.id,
      step: stepLabel,
      cleared: scrub.cleared
    });
    // Record WHICH vars were scrubbed (in persisted vars, like the
    // wait_for_reply `__waited_*` markers) so a DOWNSTREAM unusable-phone
    // failure can tell the owner why in plain words, but only when the var
    // that failed is one the scrub actually cleared. Deliberately not
    // notifying here: a later extraction step (e.g. email_extract with
    // fillOnlyEmpty) may still backfill a real lead phone, in which case
    // nothing is wrong. Merged across scrub calls (browse + email extracts).
    scope.vars[SELF_PHONE_SCRUBBED_VAR] = [
      ...new Set([...selfScrubbedVars(scope), ...scrub.cleared])
    ].join(",");
  }
  return scrub.values;
}

/**
 * The business's OWN people names (owner + active roster), the names an
 * extracted "the seller's/lead's name" answer is SUSPECT of confusing with
 * the actual subject (the Jul 22 2026 "Hi Amy" Clever greeting). Best-effort
 * like businessSelfNumbers: a lookup error returns what was found.
 */
async function businessSelfNames(supabase: Supabase, businessId: string): Promise<string[]> {
  const out: string[] = [];
  const { data: biz } = await supabase
    .from("businesses")
    .select("owner_name")
    .eq("id", businessId)
    .maybeSingle();
  const ownerName = (biz as { owner_name?: string | null } | null)?.owner_name;
  if (ownerName?.trim()) out.push(ownerName.trim());
  const { data: roster } = await supabase
    .from("ai_flow_team_members")
    .select("name")
    .eq("business_id", businessId)
    .eq("active", true);
  for (const row of (roster ?? []) as Array<{ name?: string | null }>) {
    if (row.name?.trim()) out.push(row.name.trim());
  }
  return [...new Set(out)];
}

/**
 * Self-NAME guard for extract_text (Jul 22 2026 "Hi Amy" regression): when a
 * person-name field's answer matches the owner's or a roster member's name,
 * re-run the extraction ONCE with an explicit "that is our own agent" hint
 * appended to the suspect fields. The retry's answer wins only when it names
 * someone else and is non-empty, a model that INSISTS on the same name is
 * trusted (a lead can genuinely share the owner's name), and an empty retry
 * keeps the first answer rather than degrading "Hi Amy" into "Hi .". Fails
 * open on any retry error: the primary extraction already succeeded, so the
 * guard never turns a working run into a dead-lettered one.
 */
async function retrySelfNameSuspects(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  fields: ExtractField[],
  text: string,
  extracted: Record<string, string>
): Promise<Record<string, string>> {
  const nameFields = fields.filter((f) => isPersonNameField(f.name));
  if (nameFields.length === 0) return extracted;
  const selfNames = await businessSelfNames(supabase, run.business_id);
  if (selfNames.length === 0) return extracted;
  const suspects = nameFields.filter((f) =>
    isSelfNameValue(extracted[f.name] ?? "", selfNames)
  );
  if (suspects.length === 0) return extracted;

  const suspectNames = suspects.map((f) => f.name);
  let retry: Record<string, string>;
  try {
    retry = await extractFields(
      supabase,
      run,
      withSelfNameRetryHint(fields, suspectNames, selfNames),
      text
    );
  } catch (e) {
    console.error("self-name retry extraction failed", e);
    await telemetryRecord(supabase, "ai_flow_self_name_retry", {
      business_id: run.business_id,
      run_id: run.id,
      fields: suspectNames,
      outcome: "retry_error"
    });
    return extracted;
  }

  const out = { ...extracted };
  const corrected: string[] = [];
  const confirmed: string[] = [];
  for (const f of suspects) {
    const first = (extracted[f.name] ?? "").trim();
    const second = (retry[f.name] ?? "").trim();
    // Accept the retry only when it names someone ELSE: a retry that answers
    // another of our own names ("Amy" → "Amy Laidlaw", or a different roster
    // member) is still the wrong party, so the first answer is kept.
    if (acceptSelfNameRetryValue(first, second, selfNames)) {
      out[f.name] = second;
      corrected.push(`${f.name} ("${first}" → "${second}")`);
    } else {
      confirmed.push(f.name);
    }
  }
  if (corrected.length > 0) {
    appendActionTaken(
      scope,
      `re-checked extracted ${corrected.join(", ")}, the first answer matched the business's own name, not the lead's`
    );
  }
  await telemetryRecord(supabase, "ai_flow_self_name_retry", {
    business_id: run.business_id,
    run_id: run.id,
    fields: suspectNames,
    outcome: corrected.length > 0 ? "corrected" : "confirmed",
    corrected,
    confirmed
  });
  return out;
}

/**
 * Self-NAME guard for browse_extract (Nov 30 2026 ReferralExchange
 * regression): the same one-hint retry as extract_text, but with the
 * page-anchored hint and a different terminal rule. A retry that names
 * someone else replaces the first answer; a retry that still returns our
 * own name (or nothing) BLOCKS the field, the name is left empty and the
 * owner is alerted at upsert time instead of saving our own name as the
 * lead's. Unlike extract_text, a browse retry that "confirms" the self
 * name is NOT trusted: a portal page names the agent prominently, so a
 * model that insists twice is grabbing the agent mention. A retry error
 * fails closed the same way (the name is cleared, the run continues):
 * the first answer was our own name, so keeping it would save the bug.
 */
async function retryBrowseSelfNameSuspects(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  fields: ExtractField[],
  text: string,
  extracted: Record<string, string>
): Promise<Record<string, string>> {
  const nameFields = fields.filter((f) => isPersonNameField(f.name));
  if (nameFields.length === 0) return extracted;
  const selfNames = await businessSelfNames(supabase, run.business_id);
  if (selfNames.length === 0) return extracted;
  const suspects = nameFields.filter((f) =>
    isSelfNameValue(extracted[f.name] ?? "", selfNames)
  );
  if (suspects.length === 0) return extracted;

  const suspectNames = suspects.map((f) => f.name);
  let retry: Record<string, string>;
  try {
    retry = await extractFields(
      supabase,
      run,
      withBrowseSelfNameRetryHint(fields, suspectNames, selfNames),
      text
    );
  } catch (e) {
    console.error("browse self-name retry extraction failed", e);
    const outcome = resolveBrowseSelfNameRetries(extracted, {}, suspectNames, selfNames);
    appendActionTaken(
      scope,
      `left ${outcome.blocked.join(", ")} empty: the page answered with the business's own name and the re-check failed, so the name was not saved`
    );
    scope.vars[SELF_NAME_BLOCKED_VAR] = [
      ...new Set([...selfNameBlockedVars(scope), ...outcome.blocked])
    ].join(",");
    // The block also applies to the existing var: a previous value that is
    // itself our own name is cleared, so the merge below cannot keep it on
    // a fillOnlyEmpty browse (Dec 4 2026 Bugbot thread 65_C).
    const priorCleared = clearBlockedPriorSelfNames(scope.vars, outcome.blocked, selfNames);
    if (priorCleared.length > 0) {
      appendActionTaken(
        scope,
        `also cleared the previous value for ${priorCleared.join(", ")}: it was our own name, not the lead's`
      );
    }
    await telemetryRecord(supabase, "ai_flow_self_name_retry", {
      business_id: run.business_id,
      run_id: run.id,
      fields: suspectNames,
      outcome: "retry_error",
      corrected: [],
      blocked: outcome.blocked
    });
    return outcome.values;
  }

  const outcome = resolveBrowseSelfNameRetries(extracted, retry, suspectNames, selfNames);
  if (outcome.corrected.length > 0) {
    appendActionTaken(
      scope,
      `re-checked extracted ${outcome.corrected.join(", ")}, the first answer matched the business's own name, not the lead's`
    );
  }
  if (outcome.blocked.length > 0) {
    appendActionTaken(
      scope,
      `left ${outcome.blocked.join(", ")} empty: the page still answered with the business's own name, not the lead's`
    );
    // Record WHICH vars were blocked (in persisted vars, like the
    // wait_for_reply `__waited_*` markers) so a DOWNSTREAM upsert can tell
    // the owner why in plain words. Merged across browse extracts.
    scope.vars[SELF_NAME_BLOCKED_VAR] = [
      ...new Set([...selfNameBlockedVars(scope), ...outcome.blocked])
    ].join(",");
    // The block also applies to the existing var: a previous value that is
    // itself our own name is cleared, so the merge below cannot keep it on
    // a fillOnlyEmpty browse (Dec 4 2026 Bugbot thread 65_C).
    const priorCleared = clearBlockedPriorSelfNames(scope.vars, outcome.blocked, selfNames);
    if (priorCleared.length > 0) {
      appendActionTaken(
        scope,
        `also cleared the previous value for ${priorCleared.join(", ")}: it was our own name, not the lead's`
      );
    }
  }
  await telemetryRecord(supabase, "ai_flow_self_name_retry", {
    business_id: run.business_id,
    run_id: run.id,
    fields: suspectNames,
    outcome:
      outcome.blocked.length > 0
        ? outcome.corrected.length > 0
          ? "corrected_blocked"
          : "blocked"
        : "corrected",
    corrected: outcome.corrected,
    blocked: outcome.blocked
  });
  return outcome.values;
}

/** Persisted-vars marker: comma-joined var names the self-scrub cleared. */
const SELF_PHONE_SCRUBBED_VAR = "__self_phone_scrubbed";

/** Var names this run's self-number scrub cleared so far (possibly empty). */
function selfScrubbedVars(scope: Scope): string[] {
  const raw = scope.vars[SELF_PHONE_SCRUBBED_VAR];
  return typeof raw === "string" && raw.length > 0 ? raw.split(",") : [];
}

/** Persisted-vars marker: comma-joined var names the self-name block cleared. */
const SELF_NAME_BLOCKED_VAR = "__self_name_blocked";

/** Var names this run's self-name block cleared so far (possibly empty). */
function selfNameBlockedVars(scope: Scope): string[] {
  const raw = scope.vars[SELF_NAME_BLOCKED_VAR];
  return typeof raw === "string" && raw.length > 0 ? raw.split(",") : [];
}

/**
 * True when this run's self-name block cleared the given var AND it is
 * still empty now, so a later step that backfilled a real name stays
 * silent. (A local binding is what narrows scope.vars, whose values are
 * unknown, so the empty check cannot inline the index expression twice.)
 */
function selfNameBlockedAndEmpty(scope: Scope, nameVar: string): boolean {
  if (!selfNameBlockedVars(scope).includes(nameVar)) return false;
  const value = scope.vars[nameVar];
  return !(typeof value === "string" && value.trim());
}

/**
 * The owner-alert state for a blocked name var at upsert time: "blank"
 * when the block left the var empty, "self" when the var still holds one of
 * our own names, null when the var was never blocked or now holds a real
 * name. The check must reflect the field's real final state (Dec 4 2026
 * Bugbot thread 65_C): a blocked var that is non-empty because a real name
 * was backfilled stays silent, but a blocked var that still holds our own
 * name must alert, because the contact is about to be filed under our name.
 * The self-name lookup only runs when the var was blocked, so most upserts
 * pay nothing for it.
 */
async function selfNameBlockAlertState(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  nameVar: string
): Promise<"blank" | "self" | null> {
  if (!selfNameBlockedVars(scope).includes(nameVar)) return null;
  if (selfNameBlockedAndEmpty(scope, nameVar)) return "blank";
  const value = scope.vars[nameVar];
  if (typeof value !== "string") return null;
  const selfNames = await businessSelfNames(supabase, run.business_id);
  return isSelfNameValue(value, selfNames) ? "self" : null;
}

async function browseStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "browse" }>
): Promise<StepOutcome> {
  const safe = normalizeBrowseUrl(action.url);
  if (!safe) return { kind: "fail", error: `browse: unsafe or invalid URL ${action.url}` };

  // The render service is resolved per-tenant from the run's business_id
  // (this tenant's own VPS sidecar). A login-gated browse can only be
  // performed by that headless service, a static fetch can't drive a login
  // form, so missing config is a permanent setup error, not a transient one;
  // fail without burning retries.
  const renderUrl = resolveRenderUrl(run.business_id);
  if (action.auth && !renderUrl) {
    return {
      kind: "fail",
      error: "browse: authenticated browse requires the AIFLOW_RENDER_URL_TEMPLATE render service"
    };
  }

  let page: {
    finalUrl: string;
    text: string;
    html: string;
    screenshotBase64?: string;
    debugActions?: DebugActionCapture[];
  };
  try {
    page = await fetchPage(
      safe,
      renderUrl,
      action.auth ? { businessId: run.business_id, auth: action.auth } : undefined,
      // Capture when the step attaches a screenshot downstream OR the flow opted
      // into run-timeline visibility. The attach var below stays gated on the
      // step's own `screenshot` flag.
      action.screenshot === true || scope.captureScreenshots === true,
      debugMaxActive(scope) ? debugMaxBudgetBytes(scope) : 0
    );
  } catch (e) {
    // A render login failure is permanent (bad creds / MFA), not transient IO,
    // fail the run instead of letting it throw into the retry path.
    if (e instanceof BrowseLoginError) {
      const which = action.auth ? ` for integration "${action.auth.integrationLabel}"` : "";
      return { kind: "fail", error: `browse: ${e.message}${which}` };
    }
    // A render_failed (timeout/interstitial) is transient and normally retries.
    // But when the flow opted into step screenshots (or debug max) and the
    // render captured the stuck page, store it and fail the step so the
    // investigate view shows the failure instead of dropping the image into
    // the silent retry path.
    if (e instanceof RenderFailedError && debugMaxActive(scope) && e.debugActions) {
      rememberDebugFrames(scope, e.debugActions);
    }
    if (
      e instanceof RenderFailedError &&
      (scope.captureScreenshots || debugMaxActive(scope)) &&
      e.screenshotBase64
    ) {
      const shotPath = await storeScreenshotBestEffort(supabase, run, index, e.screenshotBase64);
      const srcPath = await storeSourceBestEffort(supabase, run, index, e.pageSource);
      const diag: Record<string, unknown> = {};
      if (shotPath) diag.screenshot_path = shotPath;
      if (srcPath) diag.source_path = srcPath;
      return {
        kind: "fail",
        error: `browse: ${e.message}`,
        ...(Object.keys(diag).length > 0 ? { result: diag } : {})
      };
    }
    throw e;
  }
  if (debugMaxActive(scope)) {
    const fromRender = page.debugActions ?? [];
    // The normal screenshot is unmasked (an email attachment must stay sharp).
    // Debug-max images come only from the renderer's masked frames. Page
    // source is redacted at upload, so it is safe to keep here.
    if (fromRender.length > 0) {
      rememberDebugFrames(scope, fromRender);
    } else if (page.html) {
      rememberDebugFrames(scope, [
        {
          action: "navigate",
          target: safe,
          result: "ok",
          after: { pageSource: page.html }
        }
      ]);
    }
    if (page.html) {
      const source = { pageSource: page.html };
      rememberDebugFrames(scope, [
        {
          action: "extract",
          target: "page",
          result: "ok",
          before: source,
          after: source
        }
      ]);
    }
  }
  const pageText = page.text || htmlToText(page.html);

  // Page-marker guards, BEFORE the (AI-budgeted) extraction, so a page that can
  // only yield empty fields never costs a Gemini call and never feeds a
  // downstream upsert_customer nothing. Both markers are matched against the
  // visible text AND the raw HTML; skipWhenText wins when both fire. See
  // classifyPageMarkers for the two meanings and why the precedence runs that
  // way.
  const browseVerdict = classifyPageMarkers([pageText, page.html], action);
  if (browseVerdict !== "none") {
    const ending = browseVerdict === "end_run";
    const marker =
      firstMatchingMarker(
        [pageText, page.html],
        ending ? action.skipWhenText : action.continueWhenText
      ) ?? "";
    // Persist the page we already fetched so the investigate view shows WHY the
    // read was skipped (best-effort; a storage failure must not fail the skip).
    const shotPath = await storeScreenshotBestEffort(supabase, run, index, page.screenshotBase64);
    const srcPath = await storeSourceBestEffort(supabase, run, index, page.html);
    const diag: Record<string, unknown> = {};
    if (shotPath) diag.screenshot_path = shotPath;
    if (srcPath) diag.source_path = srcPath;
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: ending ? "ai_flow_browse_skipped_terminal" : "ai_flow_browse_already_satisfied",
      message: ending
        ? `browse skipped: page already in terminal state ("${marker}")`
        : `browse read skipped: nothing to read ("${marker}"), continuing the run`,
      payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
    });
    return {
      kind: "ok",
      skipped: true,
      ...(ending ? { endRun: true } : {}),
      result: { skipped: ending ? "already_done" : "already_satisfied", marker, ...diag }
    };
  }

  let extracted: Record<string, string> = {};
  // Only run the (AI-budgeted) field extraction when the step actually asks for
  // fields, a links-only browse_extract skips Gemini entirely.
  if (action.fields && action.fields.length > 0) {
    try {
      extracted = await extractFieldsOrRecover(supabase, run, scope, action.fields, pageText);
    } catch (e) {
      // Persist the page we ALREADY fetched (screenshot when captured + source,
      // which is always available) onto the failed step for ANY extraction
      // failure, not just the budget cap. Previously a transient Gemini error
      // (e.g. 503) re-threw and discarded the in-hand page, leaving the
      // dead-lettered step with no screenshot/source for the investigate view.
      const shotPath = await storeScreenshotBestEffort(supabase, run, index, page.screenshotBase64);
      const srcPath = await storeSourceBestEffort(supabase, run, index, page.html);
      const diag: Record<string, unknown> = {};
      if (shotPath) diag.screenshot_path = shotPath;
      if (srcPath) diag.source_path = srcPath;
      // The shared AI budget being exhausted is a permanent, owner-actionable
      // state for this period, fail the run now instead of retrying into the cap.
      if (e instanceof SpendCapError) {
        return {
          kind: "fail",
          error: `browse: ${e.message}`,
          ...(Object.keys(diag).length > 0 ? { result: diag } : {})
        };
      }
      // Other errors are transient (retry). Carry the diagnostics on the thrown
      // error so the eventual dead-lettered step row still shows the page state
      // (the run loop records them when finalizing the failed step).
      throw new StepDiagnosticError(e instanceof Error ? e.message : String(e), diag);
    }
  }

  // Self-name guard: a person-name answer matching the owner/roster gets one
  // hinted re-extraction over the page text (the Nov 30 2026 ReferralExchange
  // regression, where the assigned agent's name was saved as the lead's). A
  // retry that still returns our own name leaves the field empty and the
  // owner is alerted at upsert time instead of saving it.
  if (action.fields && action.fields.length > 0) {
    extracted = await retryBrowseSelfNameSuspects(
      supabase,
      run,
      scope,
      action.fields,
      pageText,
      extracted
    );
  }

  const raw: Record<string, string> = {};
  for (const f of action.fields ?? []) {
    // Backfill (a RE-READ of a page that releases its details late): keep the
    // value an earlier pass, or the call itself, already established rather than
    // letting a still-blank card overwrite it with nothing.
    const incoming = postProcessExtractedField(f.name, extracted[f.name] ?? "", pageText, {
      defaultCountry: scope.phoneCountry
    });
    // A city and ZIP must not wipe a street the notification email already
    // read, and "none" must not wipe a real phone. A street still replaces
    // a city and ZIP, and a status of found replaces missing.
    raw[f.name] = mergeExtractedValue(
      f.name,
      scope.vars[f.name],
      incoming,
      action.fillOnlyEmpty === true
    );
  }
  // Scrub BEFORE the link/screenshot passthroughs join the map, so the
  // actions_taken note only ever names real extraction fields.
  const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "browse_extract");
  canonicalizeExtractedWebSource(out, scope);
  // The page wins over the model. A phrase still on the page overwrites the
  // extracted value (a swallowed click that left the original button up).
  const forced = applyForceWhenText([pageText, page.html], action.forceWhenText, out);
  if (forced.applied.length > 0) {
    for (const [key, value] of Object.entries(forced.values)) out[key] = value;
    appendActionTaken(
      scope,
      `page text overrode the extraction because the page still showed ${forced.applied.join("; ")}`
    );
  }
  const readsClaim = (action.fields ?? []).some((field) => field.name === "claim_state");
  if (readsClaim) {
    const decided = confirmClaimState({
      claimState: out.claim_state ?? "",
      pageText: `${pageText}\n${page.html}`,
      ownerName: await businessOwnerName(supabase, run.business_id),
      inboundClaimCall: await homeLightClaimCallDuringRun(
        supabase,
        run,
        homeLightClaimClickedAt(scope)
      )
    });
    if (decided.reason) {
      out.claim_state = decided.state;
      appendActionTaken(
        scope,
        decided.reason === "inbound_call"
          ? "HomeLight's claim call reached us, but only the portal can confirm the claim"
          : "the page shows this referral already claimed by the owner, so the claim is confirmed"
      );
    }
    stampPortalConfirmed(out, scope.vars, decided.portalConfirmed);
  }
  // Capture link hrefs by their visible button text from the page HTML (parsed
  // here in the worker; the render service already returns html). Empty string
  // when no anchor's visible text contains the matchText.
  for (const link of action.extractLinks ?? []) {
    out[link.name] = extractLinkByText(page.html, link.matchText, page.finalUrl);
  }

  // Screenshot is captured on every browse for run-timeline visibility.
  // Best-effort: a storage failure must not fail a browse that already extracted
  // its fields. The downstream attach var (`screenshot_path` in scope) is only
  // set when the flow asked to attach one, cleared FIRST so a failed
  // capture/upload can never leave a stale path from an earlier browse.
  const shotPath = await storeScreenshotBestEffort(supabase, run, index, page.screenshotBase64);
  if (action.screenshot) out.screenshot_path = shotPath;
  if (action.screenshotName) {
    // Directly on scope (not via `out`): publish state, not extraction, so
    // a blank-parse failure converted to a continueOnFailure skip still
    // clears a stale same-name shot instead of attaching it later.
    if (shotPath) {
      scope.vars[SCREENSHOT_REGISTRY_VAR] = publishNamedScreenshot(
        scope.vars[SCREENSHOT_REGISTRY_VAR],
        action.screenshotName,
        shotPath
      );
    } else {
      clearNamedScreenshot(scope, action.screenshotName);
    }
    markNamedScreenshotPublished(scope, action.screenshotName);
  }
  // Store the page source alongside the screenshot (diagnostic only, never an
  // attach var) so the run timeline can link "View page source" for the shot.
  const srcPath = shotPath ? await storeSourceBestEffort(supabase, run, index, page.html) : "";

  // Blank-parse guard: an all-blank read must not feed the rest of the flow.
  // Judged on the vars as they will stand after this step (an earlier read's
  // values still count), and BEFORE they are written.
  const blankRead = blankDetailsFailure(
    action.failWhenBlank,
    { ...scope.vars, ...out },
    "browse_extract"
  );
  if (blankRead) {
    // The named registry above already published/cleared on scope, but the
    // latest-shot var only rides `out`, which this early return skips.
    // Align it now (fresh path, or "" on a failed capture) so a
    // continueOnFailure skip cannot attach an earlier step's stale shot
    // via a later latest-shot or "all" selection.
    if (action.screenshot) scope.vars.screenshot_path = shotPath;
    return {
      kind: "fail",
      error: blankRead,
      result: {
        ...(shotPath ? { screenshot_path: shotPath } : {}),
        ...(srcPath ? { source_path: srcPath } : {})
      }
    };
  }

  Object.assign(scope.vars, out);
  await maybeSendStreetAddressFollowUp(supabase, run, scope);
  const seenId = rememberReferralId(scope.vars, [page.finalUrl, pageText, page.html]);
  if (seenId) out.referral_id = seenId;
  return {
    kind: "ok",
    result: {
      vars: out,
      finalUrl: page.finalUrl,
      ...(shotPath ? { screenshot_path: shotPath } : {}),
      ...(srcPath ? { source_path: srcPath } : {})
    }
  };
}

/**
 * extract_text: the browser-free sibling of browse_extract. Runs the SAME
 * Gemini structured extraction over the inbound message text (resolved by the
 * planner from {{trigger.windowText}}) instead of a fetched page, then applies
 * the same phone-regex fallback for phone-like fields. Used when the triggering
 * message already contains the lead details, so no link needs to be opened.
 */
async function extractTextStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "extract_text" }>
): Promise<StepOutcome> {
  let extracted: Record<string, string>;
  try {
    extracted = await extractFieldsOrRecover(supabase, run, scope, action.fields, action.text);
  } catch (e) {
    // An exhausted shared AI budget is a permanent, owner-actionable state for
    // this period, fail the run instead of retrying into the cap.
    if (e instanceof SpendCapError) return { kind: "fail", error: `extract_text: ${e.message}` };
    throw e;
  }
  // Self-name guard: a person-name answer matching the owner/roster gets one
  // hinted re-extraction (the Jul 22 2026 "Hi Amy" Clever greeting).
  extracted = await retrySelfNameSuspects(
    supabase,
    run,
    scope,
    action.fields,
    action.text,
    extracted
  );

  const raw: Record<string, string> = {};
  for (const f of action.fields) {
    raw[f.name] = postProcessExtractedField(f.name, extracted[f.name] ?? "", action.text, {
      defaultCountry: scope.phoneCountry
    });
  }
  const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "extract_text");
  canonicalizeExtractedWebSource(out, scope);

  Object.assign(scope.vars, out);
  rememberReferralId(scope.vars, [action.text]);
  return { kind: "ok", result: { vars: out } };
}

/**
 * Treat an absent/blank/"none"-class value as empty, so the email_extract
 * backfill (fillOnlyEmpty) only overwrites vars a prior step couldn't fill.
 * Mirrors how the lead-email branches read "none" from extraction as "no value".
 * The set is the shared EMPTY_PHONE_VALUES: one spelling list for every
 * "no value" read in the worker and the engine.
 */
function isEmptyVarValue(v: unknown): boolean {
  return isEmptyPhoneValue(v);
}

/**
 * email_extract: read the best-matching recent inbound message from a connected
 * mailbox (via the gateway-guarded /api/internal/aiflow-email-fetch, the worker
 * holds no mailbox tokens) and run the SAME Gemini extraction over it as extract_text.
 * Used as a FALLBACK source for lead details (e.g. HomeLight's "Client Details"
 * email) when a portal browse_extract was delayed/empty: with `fillOnlyEmpty`,
 * it only writes a field whose var is still empty/"none", so the browse wins.
 * A clean miss (the alert hasn't arrived) backfills nothing and continues.
 */
async function emailExtractStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "email_extract" }>
): Promise<StepOutcome> {
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  // continueOnFailure turns a mailbox or extraction failure into a skip so a
  // read that sits before the team offer cannot dead-letter the lead. A clean
  // no-match already continues. Retryable faults still throw when the flag
  // is off, so an ordinary mailbox read keeps its retry.
  const blocked = (error: string, retry: boolean): StepOutcome => {
    if (action.continueOnFailure === true) {
      console.warn(`${error} (continuing so a later offer is not blocked)`);
      return emailExtractTransportOutcome(true, error);
    }
    if (retry) throw new Error(error);
    return emailExtractTransportOutcome(false, error);
  };
  if (!base || !token) {
    return blocked("email_extract: platform proxy not configured for mailbox read", false);
  }
  let res: Response;
  try {
    res = await fetch(`${base}/api/internal/aiflow-email-fetch`, {
      method: "POST",
      headers: platformCallHeaders(base, token),
      body: JSON.stringify({
        businessId: run.business_id,
        connectionId: action.connectionId,
        ...(action.fromContains ? { fromContains: action.fromContains } : {}),
        ...(action.bodyContains.length ? { bodyContains: action.bodyContains } : {}),
        lookbackMinutes: action.lookbackMinutes,
        ...(action.subjectFirstName ? { subjectFirstName: action.subjectFirstName } : {}),
        ...(action.requireHomeLightSubject ? { requireHomeLightSubject: true } : {}) // pragma: allowlist secret
      })
    });
  } catch (e) {
    return blocked(
      `email_extract: mailbox read request failed: ${e instanceof Error ? e.message : String(e)}`,
      true
    );
  }
  // 5xx = provider/transport fault → throw so the run retries, unless this
  // read is allowed to continue.
  if (res.status >= 500) {
    const t = await res.text().catch(() => "");
    return blocked(`email_extract: mailbox read ${res.status}: ${t.slice(0, 200)}`, true);
  }
  const payload = (await res.json().catch(() => null)) as
    | {
        ok?: boolean;
        detail?: string;
        data?: {
          found?: boolean;
          bodyText?: string;
          subject?: string;
          receivedAt?: string;
          unknown?: boolean;
        };
      }
    | null;
  // ok:false on a 2xx is a permanent setup error (connection missing / wrong type
  // / bad args) → fail without retrying.
  if (!payload || payload.ok !== true) {
    return blocked(`email_extract: ${payload?.detail ?? "mailbox read rejected"}`, false);
  }
  const data = payload.data;
  // No matching email yet (the alert may still be in flight): this is a fallback,
  // not a hard dependency, backfill nothing and let the run continue. The step's
  // noMatchVars ARE written (into still-empty vars only), because "looked and
  // found nothing" must be visible to downstream gates: an unset var matches no
  // equals/contains condition, which is how the HomeLight reveal ladder sat
  // inert on every first-read-too-early run (2026-08-16).
  if (!data?.found || typeof data.bodyText !== "string" || !data.bodyText.trim()) {
    // A full page is not proof the contact email is absent. Stamping
    // noMatchVars would leave a value such as "missing" in place, and a
    // later fillOnlyEmpty read would not replace it.
    if (data?.unknown) {
      return { kind: "ok", result: { found: false, unknown: data.unknown } };
    }
    const noMatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(action.noMatchVars ?? {})) {
      if (isEmptyVarValue(scope.vars[k])) noMatch[k] = v;
    }
    if (Object.keys(noMatch).length > 0) {
      Object.assign(scope.vars, noMatch);
      return { kind: "ok", result: { found: false, vars: noMatch } };
    }
    return { kind: "ok", result: { found: false } };
  }

  // The fetch matcher is substring: a bare-first-name query can return
  // another lead's contact email (Josephine for Joseph). When the caller
  // pins a first name, never extract from, merge, or follow up on a message
  // that does not name this lead as a whole word anywhere in its subject;
  // report it as a miss instead, before any Gemini spend. The general
  // guard is subjectNamesFirstName; the HomeLight contact retry
  // additionally requires the "Contact information for" prefix
  // (requireHomeLightSubject), so a non-prefixed message that happens to
  // contain the name cannot overwrite the lead's contact.
  if (action.subjectFirstName) {
    const subject = typeof data.subject === "string" ? data.subject : "";
    const guardOk =
      action.requireHomeLightSubject === true
        ? isHomeLightContactEmailSubject(subject, action.subjectFirstName)
        : subjectNamesFirstName(subject, action.subjectFirstName);
    if (!guardOk) {
      return { kind: "ok", result: { found: false, skipped_subject: subject } };
    }
  }

  let extracted: Record<string, string>;
  try {
    extracted = await extractFieldsOrRecover(supabase, run, scope, action.fields, data.bodyText);
  } catch (e) {
    if (e instanceof SpendCapError) return blocked(`email_extract: ${e.message}`, false);
    return blocked(`email_extract: ${e instanceof Error ? e.message : String(e)}`, true);
  }

  const raw: Record<string, string> = {};
  for (const f of action.fields) {
    const incoming = postProcessExtractedField(f.name, extracted[f.name] ?? "", data.bodyText, {
      defaultCountry: scope.phoneCountry
    });
    // Same merge as browse_extract. The email is allowed to replace a
    // city and ZIP with the street, and a portal "none" is not allowed
    // to erase a phone this email already found.
    raw[f.name] = mergeExtractedValue(
      f.name,
      scope.vars[f.name],
      incoming,
      action.fillOnlyEmpty === true
    );
  }
  const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "email_extract");
  canonicalizeExtractedWebSource(out, scope);
  const previousContact: Record<string, unknown> = {};
  for (const field of action.fields) previousContact[field.name] = scope.vars[field.name];
  Object.assign(scope.vars, out);
  // Contact-detail reads only. A New Referral alert parse also writes a
  // phone or street from the notification email, whose subject does not
  // name the lead. Those values stay. A contact-detail read already
  // required "Contact information for" plus the lead's first name; this
  // records that source so a later send can refuse it if the subject no
  // longer matches.
  rememberHomeLightEmailContact(scope.vars, {
    fromContains: action.fromContains,
    subject: typeof data.subject === "string" ? data.subject : "",
    written: out,
    previous: previousContact,
    contactDetailRead: Boolean(action.requireHomeLightSubject)
  });
  const dropped = dropMismatchedEmailContact(scope.vars);
  if (dropped) {
    for (const name of dropped.cleared) {
      const restored = scope.vars[name];
      out[name] = typeof restored === "string" ? restored : "";
    }
    await logRejectedEmailContact(supabase, run, scope, dropped);
  }
  // HomeLight's contact email spells the lead's whole name in its subject
  // (the portal and the alert only show "First L."). Keep it for the
  // unclaimed alerts, which print first and last name. Only a subject that
  // names this lead counts, and only after the mismatch check above kept the
  // message's details.
  if (!dropped && isHomeLightSender(action.fromContains)) {
    const fullName = homeLightContactEmailFullName(
      typeof data.subject === "string" ? data.subject : "",
      typeof scope.vars.lead_first_name === "string" ? scope.vars.lead_first_name : ""
    );
    if (fullName) {
      scope.vars[HOMELIGHT_LEAD_FULL_NAME_VAR] = fullName;
      scope.vars[HOMELIGHT_LEAD_FULL_NAME_FROM_EMAIL_VAR] = "yes";
    }
  }
  await maybeSendStreetAddressFollowUp(supabase, run, scope);
  // Surface the message identity so a caller that reads by query (the
  // HomeLight contact retry) can log which message it actually read.
  return {
    kind: "ok",
    result: {
      found: true,
      vars: out,
      ...(typeof data.subject === "string" && data.subject ? { subject: data.subject } : {}),
      ...(typeof data.receivedAt === "string" && data.receivedAt
        ? { receivedAt: data.receivedAt }
        : {})
    }
  };
}

/**
 * doc_extract: read typed fields out of a document (the triggering email's
 * PDF/text attachment) and optionally file it into Business Documents. The
 * worker can't run Gemini's document pipeline or touch the documents store,
 * so the whole read+extract+file round-trips through the gateway-guarded
 * platform adapter (/api/internal/aiflow-doc-extract), same proxy pattern
 * as email_extract's mailbox read. A planner skip (no document on the
 * trigger) records a skipped step; ok:false on 2xx is a permanent input
 * error (unsupported type, oversized, unreadable) → fail without retrying;
 * 5xx / transport throws so the run retries.
 */
async function docExtractStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "doc_extract" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    // Stamp every field empty so later when-guards/templates read cleanly.
    for (const f of action.fields) scope.vars[f.name] = "";
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  if (!base || !token) {
    return { kind: "fail", error: "doc_extract: platform proxy not configured" };
  }
  let res: Response;
  try {
    res = await fetch(`${base}/api/internal/aiflow-doc-extract`, {
      method: "POST",
      headers: platformCallHeaders(base, token),
      body: JSON.stringify({
        businessId: run.business_id,
        sourceRef: action.sourceRef,
        fields: action.fields,
        ...(action.fileTitle
          ? {
              fileAs: {
                title: action.fileTitle,
                audience: action.fileAudience ?? "staff",
                // Record sinks: contact link (resolved phone or this-step
                // field name), extracted-field stamping, renewal date.
                ...(action.fileContactPhone !== undefined
                  ? { contactPhone: action.fileContactPhone }
                  : {}),
                ...(action.fileContactField
                  ? { contactPhoneField: action.fileContactField }
                  : {}),
                ...(action.fileRecordFields ? { recordFieldsFromExtraction: true } : {}),
                ...(action.fileRenewalField ? { renewalDateField: action.fileRenewalField } : {})
              }
            }
          : {})
      })
    });
  } catch (e) {
    throw new Error(
      `doc_extract: platform request failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  if (res.status >= 500) {
    const t = await res.text().catch(() => "");
    throw new Error(`doc_extract: platform ${res.status}: ${t.slice(0, 200)}`);
  }
  const payload = (await res.json().catch(() => null)) as
    | {
        ok?: boolean;
        detail?: string;
        data?: {
          vars?: Record<string, string>;
          filed?: { documentId: string; title: string } | null;
          fileError?: string;
          fileNotes?: string[];
        };
      }
    | null;
  if (!payload || payload.ok !== true) {
    return { kind: "fail", error: `doc_extract: ${payload?.detail ?? "document read rejected"}` };
  }
  const raw: Record<string, string> = {};
  for (const f of action.fields) raw[f.name] = payload.data?.vars?.[f.name] ?? "";
  const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "doc_extract");
  canonicalizeExtractedWebSource(out, scope);
  Object.assign(scope.vars, out);
  return {
    kind: "ok",
    result: {
      vars: out,
      ...(payload.data?.filed ? { filed: payload.data.filed } : {}),
      ...(payload.data?.fileError ? { file_error: payload.data.fileError } : {}),
      ...(payload.data?.fileNotes && payload.data.fileNotes.length > 0
        ? { file_notes: payload.data.fileNotes }
        : {})
    }
  };
}

function clearHomeLightContactRetry(scope: Scope): void {
  delete scope.vars[HOMELIGHT_CONTACT_RETRY_STARTED_VAR];
  delete scope.vars[HOMELIGHT_CONTACT_RETRY_ATTEMPT_VAR];
  delete scope.vars[HOMELIGHT_CONTACT_MISSING_VAR];
}

function skipHomeLightDetailsNotify(scope: Scope, step: FlowStep): boolean {
  return scope.vars[HOMELIGHT_CONTACT_MISSING_VAR] === "yes" && isHomeLightDetailsNotify(step);
}

/**
 * The HomeLight contact retry reads the referral email itself, through the
 * tenant mailbox connection, instead of reusing the flow's notification
 * email step. The notification email (4:32 PM in run 6a736349) carries no
 * contact in it and is usually the newest match, so reusing it meant the
 * retry never saw the contact email that arrived at 4:36 PM. Two reads,
 * newest first: the "Contact information for <first name>" subject first,
 * then any homelight.com message mentioning the first name. The first read
 * that completes the contact wins; a repeated message re-merges the same
 * values and changes nothing. Every read is logged (message count, chosen
 * subject, receivedAt, which fields are now filled, never the values), so
 * the email side of a retry is visible for the first time. A miss or a
 * throw that is not a spend cap leaves the vars as they are so the window
 * can keep waiting. A spend cap stops the loop: another pass would spend
 * again.
 */
async function tryHomeLightContactEmail(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  opts?: {
    /**
     * Look back this many minutes instead of the retry window's own span.
     * The unclaimed-alert refresh runs long after the retry window ended and
     * cleared its start stamp, so its default 10 minutes would miss a contact
     * email that landed shortly after the lead.
     */
    lookbackMinutes?: number;
  }
): Promise<void> {
  const connectionId = findHomeLightMailboxConnectionId(scope.definition);
  if (!connectionId) return;
  const firstName = String(scope.vars.lead_first_name ?? "").trim();
  if (!firstName) return;
  const retryState = readContactRetryState(scope.vars, Date.now());
  const lookbackMinutes =
    opts?.lookbackMinutes ??
    homeLightContactEmailLookbackMinutes(Date.now(), retryState.startedAtMs);
  const queries = [homeLightContactEmailSubject(firstName), firstName];
  for (const query of queries) {
    const action: Extract<StepAction, { kind: "email_extract" }> = {
      kind: "email_extract",
      connectionId,
      fromContains: "homelight.com",
      bodyContains: [query],
      lookbackMinutes,
      fields: [...HOMELIGHT_CONTACT_EMAIL_FIELDS],
      fillOnlyEmpty: false,
      // The fetch matcher is substring, so a bare-first-name query can
      // return another lead's contact email (Josephine for Joseph). The
      // guard rejects such a message before any extraction, merge, or
      // follow-up, so the wrong lead's contact never reaches scope.vars.
      // requireHomeLightSubject keeps the "Contact information for" prefix
      // on this path: a non-prefixed message that happens to contain the
      // name must not overwrite the lead's contact.
      subjectFirstName: firstName,
      requireHomeLightSubject: true
    };
    let messageCount = 0;
    let chosenSubject = "";
    let chosenReceivedAt = "";
    let skippedSubject = "";
    try {
      const outcome = await emailExtractStep(supabase, run, scope, action);
      if (outcome.kind === "ok") {
        const result =
          outcome.result && typeof outcome.result === "object"
            ? (outcome.result as {
                vars?: Record<string, unknown>;
                found?: boolean;
                subject?: string;
                receivedAt?: string;
                skipped_subject?: string;
              })
            : undefined;
        if (result?.found === true) {
          const subject = typeof result.subject === "string" ? result.subject : "";
          // The fetch matcher is substring: a bare-first-name query can
          // return another lead's contact email (Josephine for Joseph).
          // Never absorb from a message that does not name this lead as a
          // whole word; skip it and log it as a miss instead. Belt and
          // braces now that the step's subject guard rejects such a message
          // before any extraction, but kept so a later guard change cannot
          // silently re-open the absorb.
          if (isHomeLightContactEmailSubject(subject, firstName)) {
            messageCount = 1;
            chosenSubject = subject;
            chosenReceivedAt = typeof result.receivedAt === "string" ? result.receivedAt : "";
            absorbHomeLightContactFacts(scope.vars, result?.vars);
          } else {
            skippedSubject = subject;
          }
        } else if (typeof result?.skipped_subject === "string" && result.skipped_subject) {
          // The step's subject guard rejected the message before any
          // extraction or merge; log it as the skipped subject.
          skippedSubject = result.skipped_subject;
        }
      }
      if (outcome.kind === "fail" && contactBrowseFailureIsTerminal(outcome.error)) {
        throw new Error(outcome.error);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (contactBrowseFailureIsTerminal(message)) throw e;
    }
    const facts = contactDetailsComplete(scope.vars);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_homelight_contact_email_read",
      message: "HomeLight contact email read for the contact retry.",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        query,
        message_count: messageCount,
        chosen_subject: chosenSubject,
        ...(skippedSubject ? { skipped_subject: skippedSubject } : {}),
        received_at: chosenReceivedAt,
        fields_filled: {
          phone: facts.phone.length > 0,
          email: facts.email.length > 0,
          address: facts.address.length > 0
        }
      }
    });
    if (facts.complete) return;
  }
}

/**
 * The teammate the late HomeLight details text goes to: the owning
 * employee of the lead's contact (matched by phone, else by a unique
 * display name), falling back to the solo owner on a one-person roster.
 * The same ladder notify_lead_owner uses, without its claimer copy and
 * cap fallbacks: the late text is a single direct text, not a broadcast.
 */
async function resolveHomeLightLateDetailsTeamPhone(
  supabase: Supabase,
  run: RunRow,
  scope: Scope
): Promise<string> {
  let contactId: string | null = null;
  let ownerEmployeeId: string | null = null;
  const phoneE164 = realSellerPhone(scope.vars);
  const leadName = String(scope.vars.lead_name ?? "").trim();
  try {
    if (phoneE164) {
      const { data } = await supabase
        .from("contacts")
        .select("id, owner_employee_id")
        .eq("business_id", run.business_id)
        .or(`customer_e164.eq.${phoneE164},alias_e164s.cs.{${phoneE164}}`)
        .limit(1)
        .maybeSingle();
      const row = data as { id?: string; owner_employee_id?: string | null } | null;
      if (row?.id) {
        contactId = row.id;
        ownerEmployeeId = row.owner_employee_id ?? null;
      }
    }
    if (!contactId && leadName) {
      const { data } = await supabase
        .from("contacts")
        .select("id, owner_employee_id")
        .eq("business_id", run.business_id)
        .ilike("display_name", leadName.replace(/[%_\\]/g, "\\$&"))
        .limit(2);
      const rows = (data ?? []) as Array<{ id: string; owner_employee_id?: string | null }>;
      if (rows.length === 1) {
        contactId = rows[0].id;
        ownerEmployeeId = rows[0].owner_employee_id ?? null;
      }
    }
  } catch (e) {
    console.error("late HomeLight details contact lookup", e);
  }
  if (ownerEmployeeId) {
    try {
      const { data } = await supabase
        .from("ai_flow_team_members")
        .select("id, phone_e164, active")
        .eq("business_id", run.business_id)
        .eq("id", ownerEmployeeId)
        .maybeSingle();
      const m = data as { id?: string; phone_e164?: string | null; active?: boolean } | null;
      if (m?.id && m.active && m.phone_e164?.trim()) return m.phone_e164.trim();
    } catch (e) {
      console.error("late HomeLight details member lookup", e);
    }
  }
  if (contactId) {
    const solo = await resolveSoloOwner(supabase, run.business_id);
    if (solo) return solo.phone;
  }
  return "";
}

/**
 * Late HomeLight delivery: a run that already told the team the contact
 * details were missing, and now has a complete contact from a later step
 * in the same run, sends the details to the owner and the team exactly
 * once. The owner text follows the notify_owner path (sendOwnerSms) and
 * the team text follows the notify_lead_owner path (the lead's owning
 * teammate via sendTeammateSms). When the flow time window is closed, the
 * hook does not send and does not drop the delivery: it reports the park
 * so the caller defers the run until the next open slot, the same
 * timeWindowDecision resumeAtMs path notify_owner and notify_lead_owner
 * use. The sent stamp stays unset while parked, so the send happens once
 * the run resumes inside the window. The sent stamp is what makes it fire
 * once per run; the idempotency keys are the backstop. Stamps only when
 * both sends return without throwing. Best-effort: the caller catches, so
 * a hook failure never breaks the run.
 */
const EMAIL_CONTACT_LEAD_SEND_TYPES = new Set([
  "send_sms",
  "send_whatsapp",
  "send_email",
  "place_ai_call",
  "warm_call",
  "follow_up_cadence",
  "share_document",
  "reply_to_comment"
]);

async function logRejectedEmailContact(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  dropped: DroppedEmailContact,
  stepIndex?: number
): Promise<void> {
  const first =
    typeof scope.vars.lead_first_name === "string" ? scope.vars.lead_first_name.trim() : "";
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "warn",
    event: "ai_flow_email_contact_subject_rejected",
    message: first
      ? `HomeLight email subject does not name ${first}, so those contact details were not used.`
      : "HomeLight email subject does not name this lead, so those contact details were not used.",
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
      subjects: dropped.subjects,
      cleared: dropped.cleared
    }
  });
}

/**
 * Before a lead-facing send that uses contact vars taken from a HomeLight
 * email, re-check that the source subject names this lead. If it does not,
 * those details are restored to their previous values and are not sent.
 */
async function maybeRejectEmailContactForLeadSend(
  supabase: Supabase,
  run: RunRow,
  step: FlowStep,
  index: number,
  scope: Scope
): Promise<void> {
  if (!EMAIL_CONTACT_LEAD_SEND_TYPES.has(step.type)) return;
  if (!hasEmailContactSource(scope.vars)) return;
  if (!stepReferencesEmailContact(step, scope.vars)) return;
  if (!(await isLeadFacingStep(supabase, run, step, scope))) return;
  const dropped = dropMismatchedEmailContact(scope.vars);
  if (!dropped) return;
  await logRejectedEmailContact(supabase, run, scope, dropped, index);
}

/** True when a mailbox sender filter names homelight.com. */
function isHomeLightSender(fromContains: string | null | undefined): boolean {
  return /(^|[@.])homelight\.com\b/i.test(String(fromContains ?? ""));
}

/**
 * Mailbox lookback for the unclaimed-alert refresh. The reminders run about
 * 20 minutes apart and the owner handover comes after the last one, so the
 * window has to reach back to the lead itself. Two hours is the cap the
 * contact retry already uses, which keeps an older lead with the same first
 * name out of range.
 */
const HOMELIGHT_ALERT_REFRESH_LOOKBACK_MINUTES = 120;

/**
 * One best-effort read of HomeLight's contact email just before an unclaimed
 * alert is composed (a reminder round or the owner handover). Only runs for a
 * HomeLight referral that still lacks phone, email, or a street. The flow's
 * own retry already spent its 30 minutes on the portal and the mailbox, and
 * the reveal ladder that keeps looking sits after the route step, so without
 * this the reminders go out on the original alert's facts only (Amy
 * Laidlaw, Dec 8 2026). A failure never blocks the alert. The late-details
 * hook still sends its one-time "details are in" text once the route ends.
 */
async function refreshHomeLightContactBeforeAlert(
  supabase: Supabase,
  run: RunRow,
  scope: Scope
): Promise<void> {
  if (!shouldRefreshHomeLightContact(scope.vars)) return;
  try {
    await tryHomeLightContactEmail(supabase, run, scope, {
      lookbackMinutes: HOMELIGHT_ALERT_REFRESH_LOOKBACK_MINUTES
    });
  } catch (e) {
    console.error("HomeLight contact refresh before alert failed", e);
  }
  if (contactDetailsComplete(scope.vars).complete) {
    appendActionTaken(scope, "HomeLight contact details came from the referral email");
  }
}

async function maybeSendLateHomeLightDetails(
  supabase: Supabase,
  run: RunRow,
  scope: Scope
): Promise<{ parked: boolean; resumeAtMs?: number }> {
  // The late text is built from the contact vars. Refuse details whose
  // source email subject does not name this lead before deciding to send.
  const dropped = dropMismatchedEmailContact(scope.vars);
  if (dropped) await logRejectedEmailContact(supabase, run, scope, dropped);
  const windowZone = scope.timeWindow
    ? resolveRecipientZone(scope, scope.timeWindow.timezone)
    : undefined;
  const decision = decideHomeLightLateDetailsSend(
    Date.now(),
    scope.vars,
    scope.timeWindow && windowZone ? { ...scope.timeWindow, timezone: windowZone } : null
  );
  if (decision.kind === "not_ready") return { parked: false };
  if (decision.kind === "park") return { parked: true, resumeAtMs: decision.resumeAtMs };
  const text = lateHomeLightDetailsText(scope.vars);
  await sendOwnerSms(supabase, run, text, `aiflow-homelight-late-details-owner:${run.id}`);
  const teamPhone = await resolveHomeLightLateDetailsTeamPhone(supabase, run, scope);
  if (teamPhone) {
    await sendTeammateSms(
      supabase,
      run,
      teamPhone,
      text,
      `aiflow-homelight-late-details-team:${run.id}`
    );
  } else {
    console.error("late HomeLight details: no team phone resolved, team text skipped");
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_homelight_late_details_no_team",
      message: "HomeLight late details sent to the owner only: no team phone resolved.",
      payload: { run_id: run.id, flow_id: run.flow_id }
    });
  }
  scope.vars[HOMELIGHT_LATE_DETAILS_SENT_VAR] = "late_details_sent";
  delete scope.vars[HOMELIGHT_CONTACT_MISSING_VAR];
  return { parked: false };
}

/**
 * HomeLight Contact Details. The website and the referral email are both
 * retried, with backoff, for HOMELIGHT_CONTACT_RETRY_WINDOW_MS. No owner or
 * team text goes out while that is in progress. The flow's own details
 * texts run only after phone, email, and a street are in hand. An empty
 * window is a system error and those texts are skipped.
 */
async function runHomeLightContactDetails(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "browse_action" }>,
  stepId: string
): Promise<StepOutcome> {
  const retryState = readContactRetryState(scope.vars, Date.now());
  const referralId = referralIdFromVars(scope.vars);
  const firstName = String(scope.vars.lead_first_name ?? "");
  const request = contactBrowseRequest({
    url: action.url,
    actions: action.actions,
    attempt: retryState.attempt,
    referralId,
    firstName
  });
  let website: StepOutcome;
  try {
    website = await browseActionStep(
      supabase,
      run,
      index,
      scope,
      { ...action, url: request.url, actions: request.actions },
      stepId,
      {
        // Attempts after the first keep their own capture so a miss stays
        // visible instead of overwriting attempt 0. Attempt 0 keeps the
        // default capture name the timeline and attach steps consume.
        captureVariant: retryState.attempt > 0 ? `attempt-${retryState.attempt}` : undefined,
        homeLightFirstName: firstName,
        // This miss may still be retried, or filled from the referral email.
        // The error-level handoff is promoted below only if the attempt dies.
        deferHealHandoff: true // pragma: allowlist secret
      }
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (contactBrowseFailureIsTerminal(message)) throw e;
    website = { kind: "fail", error: message };
  }
  if (
    website.kind === "fail" &&
    homeLightContactBrowseHandoffLogsAsError({
      websiteKind: website.kind,
      websiteError: website.error
    })
  ) {
    await pageDeferredBrowseHealHandoff(supabase, {
      businessId: run.business_id,
      flowId: run.flow_id,
      runId: run.id,
      stepId,
      heals: browseHealsFromStepResult(website.result),
      testMode: scope.testMode === true // pragma: allowlist secret
    });
    return website;
  }
  if (website.kind !== "ok" && website.kind !== "fail") return website;

  if (website.kind === "ok" && contactDetailsComplete(scope.vars).complete) {
    clearHomeLightContactRetry(scope);
    return website;
  }

  try {
    await tryHomeLightContactEmail(supabase, run, scope);
  } catch (e) {
    // The website miss was stored quietly because this step might still
    // recover. A spend-cap refusal from the referral email ends the step,
    // so that handoff has to page before the error leaves.
    const message = e instanceof Error ? e.message : String(e);
    if (
      homeLightContactBrowseHandoffLogsAsError({
        websiteKind: "fail",
        websiteError: message
      })
    ) {
      await pageDeferredBrowseHealHandoff(supabase, {
        businessId: run.business_id,
        flowId: run.flow_id,
        runId: run.id,
        stepId,
        heals: browseHealsFromStepResult(website.result),
        testMode: scope.testMode === true // pragma: allowlist secret
      });
    }
    throw e;
  }
  if (contactDetailsComplete(scope.vars).complete) {
    clearHomeLightContactRetry(scope);
    appendActionTaken(scope, "HomeLight contact details came from the referral email");
    const facts = contactDetailsComplete(scope.vars);
    return {
      kind: "ok",
      result: { source: "email", phone: facts.phone, email: facts.email, address: facts.address }
    };
  }

  const decision = decideHomeLightContactRetry({
    nowMs: Date.now(),
    startedAtMs: retryState.startedAtMs,
    attempt: retryState.attempt,
    websiteComplete: false,
    emailComplete: false
  });
  if (decision.kind === "retry") {
    scope.vars[HOMELIGHT_CONTACT_RETRY_STARTED_VAR] = new Date(decision.startedAtMs).toISOString();
    scope.vars[HOMELIGHT_CONTACT_RETRY_ATTEMPT_VAR] = String(decision.attempt);
    const websiteError = website.kind === "fail" ? website.error : "";
    if (websiteError) {
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "info",
        event: "ai_flow_homelight_contact_retry_detail",
        message: "HomeLight contact retry is waiting. The website error is in the payload.",
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          step_index: index,
          attempt: decision.attempt,
          website_error: websiteError
        }
      });
    }
    return {
      kind: "defer",
      resumeAtMs: decision.resumeAtMs,
      reason: "HomeLight contact details are not in yet. Retrying the website and the referral email.",
      event: "ai_flow_homelight_contact_retry",
      detail: {
        attempt: decision.attempt,
        delay_ms: decision.delayMs
      }
    };
  }
  if (contactRetrySendsOwnerAlert(decision)) {
    clearHomeLightContactRetry(scope);
    return website.kind === "ok" ? website : { kind: "ok", result: { source: "email" } };
  }

  scope.vars[HOMELIGHT_CONTACT_MISSING_VAR] = "yes";
  const websiteError = website.kind === "fail" ? website.error : "";
  const logMessage = homeLightContactExhaustedLog({
    vars: scope.vars,
    websiteError,
    attempt: retryState.attempt
  });
  if (contactExhaustedDespitePresentFacts(scope.vars)) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "error",
      event: "ai_flow_homelight_contact_check_wrong",
      message:
        "HomeLight contact details were logged as a phone, an email, and a street, but the completeness check still failed. The check is wrong.",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index
      }
    });
  }
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "error",
    event: "ai_flow_homelight_contact_exhausted",
    message: logMessage,
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      step_index: index,
      attempt: retryState.attempt,
      ...(websiteError ? { website_error: websiteError } : {})
    }
  });
  appendActionTaken(scope, "HomeLight contact details were not available after 30 minutes");
  return { kind: "ok", result: { contact_details_missing: true } };
}

/**
 * browse_action: drive an ordered click/fill sequence on a page via the
 * per-tenant render service (e.g. posting a "still trying to contact" update
 * on the ReferralExchange lead timeline). Unlike browse_extract there is no
 * static-fetch fallback, actions need a real browser, so missing render
 * config is a permanent setup error. The render service reports how many
 * actions completed; a selector that no longer matches fails the run (the
 * page changed; retrying won't fix it) with the failing action in the error.
 *
 * A forEachLink step whose list outruns the per-response cap CHAINS: this
 * wrapper's inner attempt defers the run between capped passes (see
 * MAX_FOREACH_PASSES). The wrapper itself handles one hazard of that design:
 * a PERMANENT failure on pass 2+ (an expired portal magic link, a login that
 * rotted mid-sweep) must not dead-letter a run whose earlier passes already
 * posted updates, because failing here also buries the honest-shortfall
 * alert steps sitting behind the browse step. Those late failures end the
 * loop gracefully instead: publish the measured totals, log the reason, and
 * let the rest of the flow report what is still owed. First-pass failures
 * keep their loud, run-failing semantics unchanged.
 */
async function browseActionStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "browse_action" }>,
  stepId: string,
  opts?: {
    captureVariant?: string;
    homeLightFirstName?: string;
    /**
     * Record a handoff heal without paging. HomeLight contact details still
     * retries the portal and reads the referral email. Only a terminal
     * failure of that step should page.
     */
    deferHealHandoff?: boolean;
  }
): Promise<StepOutcome> {
  const outcome = await browseActionStepAttempt(supabase, run, index, scope, action, stepId, opts);
  if (outcome.kind !== "fail" || !action.forEachLink) return outcome;
  const progressVar = forEachProgressVar(stepId);
  const prior = parseForEachProgress(scope.vars[progressVar]);
  if (!prior) return outcome;
  delete scope.vars[progressVar];
  const vars = forEachResultVars(stepId, { updated: prior.updated, left: prior.lastLeft });
  Object.assign(scope.vars, vars);
  appendActionTaken(
    scope,
    `updated ${prior.updated} list item(s), then pass ${prior.passes + 1} failed permanently`
  );
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "warn",
    event: "ai_flow_for_each_partial",
    message:
      `forEachLink stopped after ${prior.passes} completed pass(es): ${outcome.error}; ` +
      `about ${prior.lastLeft} list item(s) still waiting`,
    payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, error: outcome.error }
  });
  return {
    kind: "ok",
    result: {
      // Keep whatever page evidence the failing pass attached (screenshots,
      // page source) so the investigate view can still show WHY it stopped.
      ...(outcome.result ?? {}),
      passes: prior.passes,
      updated: prior.updated,
      left: prior.lastLeft,
      terminal: "pass_error",
      error: outcome.error,
      vars
    }
  };
}

async function browseActionStepAttempt(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "browse_action" }>,
  stepId: string,
  opts?: {
    captureVariant?: string;
    homeLightFirstName?: string;
    /**
     * Record a handoff heal without paging. HomeLight contact details still
     * retries the portal and reads the referral email. Only a terminal
     * failure of that step should page.
     */
    deferHealHandoff?: boolean;
  }
): Promise<StepOutcome> {
  const safe = normalizeBrowseUrl(action.url);
  if (!safe) return { kind: "fail", error: `browse_action: unsafe or invalid URL ${action.url}` };

  // A HomeLight claim click only. Clever's Accept is a different step, and
  // the session lookup does not run for every browse. An unlinked call counts
  // only after this run's own claim click, so another lead's ring cannot skip
  // the first Claim. claim_again_click = call_arrived makes wait_hl_call2's
  // blank guard skip the second wait. It is not "missing", so the missing-button
  // notice stays quiet.
  const claimClick = isHomeLightClaimClick({
    id: stepId,
    type: "browse_action",
    integrationLabel: action.auth?.integrationLabel
  });
  if (claimClick) {
    const arrived = await homeLightClaimCallDuringRun(
      supabase,
      run,
      homeLightClaimClickedAt(scope)
    );
    if (
      skipClaimClickAfterInboundCall(
        {
          id: stepId,
          type: "browse_action",
          integrationLabel: action.auth?.integrationLabel
        },
        arrived
      )
    ) {
      scope.vars.claim_state = HOMELIGHT_CLAIM_CONFIRMED;
      scope.vars.claim_again_click = "call_arrived";
      appendActionTaken(
        scope,
        "skipped another claim click because HomeLight's claim call already reached us"
      );
      return { kind: "ok", result: { skipped: "claim_call_arrived" } };
    }
    // Do not stamp here. Login has not run, and the click has not either.
    // The stamp is the renderer's click time, taken from the response.
  }

  // Standard+ gate before the missing-sidecar message so Starter gets a
  // clear upgrade refuse instead of an opaque render-template error.
  {
    const { data: bizRow, error: bizErr } = await supabase
      .from("businesses")
      .select("tier, vps_size")
      .eq("id", run.business_id)
      .maybeSingle();
    if (bizErr) {
      return { kind: "fail", error: `browse_action: tier lookup failed (${bizErr.message})` };
    }
    const browseRow = bizRow as { tier?: string | null; vps_size?: string | null } | null;
    const browseRefusal = browseActionRefusal(browseRow?.tier, browseRow?.vps_size);
    if (browseRefusal) {
      return { kind: "fail", error: `browse_action: ${browseRefusal}` };
    }
  }

  const renderUrl = resolveRenderUrl(run.business_id);
  if (!renderUrl) {
    return {
      kind: "fail",
      error: "browse_action: requires the AIFLOW_RENDER_URL_TEMPLATE render service"
    };
  }

  const ctrl = new AbortController();
  const fetchTimeoutMs = action.forEachLink
    ? RENDER_FOREACH_FETCH_TIMEOUT_MS
    : RENDER_FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => ctrl.abort(), fetchTimeoutMs);
  let body: unknown;
  // Only a HomeLight claim click. An older renderer omits actionStartedAt,
  // and this send time is the fallback anchor. It still includes login.
  const claimRenderSentAt =
    claimClick && !homeLightClaimClickedAt(scope) ? new Date().toISOString() : "";
  const referralId = referralIdFromVars(scope.vars);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const renderToken = Deno.env.get("AIFLOW_RENDER_TOKEN");
    if (renderToken) headers.Authorization = `Bearer ${renderToken}`;
    const res = await fetch(renderUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: safe,
        businessId: run.business_id,
        ...(action.auth ? { auth: action.auth } : {}),
        actions: action.actions,
        // `screenshot` = capture the after-page shot for downstream attach
        // (email/MMS). `debugScreenshots` = the per-flow visibility opt-in that
        // also captures a before-actions shot and an at-failure shot for the
        // dashboard "investigate" view. Default off so other flows pay nothing.
        ...(action.screenshot ? { screenshot: true } : {}),
        ...(scope.captureScreenshots ? { debugScreenshots: true } : {}),
        ...debugMaxRequest(scope),
        ...(action.forEachLink ? { forEachLink: action.forEachLink } : {}),
        // Forward the name filter even when it's an EMPTY array: a requested
        // filter that resolved to no names must update NOTHING, not every row.
        ...(Array.isArray(action.forEachMatch) ? { forEachMatch: action.forEachMatch } : {}),
        // Marker filter (rows whose container text carries one of these
        // phrases), same empty-means-nothing contract. An older render
        // service ignores the unknown field and sweeps unfiltered, which is
        // why the sidecar redeploy note matters for marker-filtered flows.
        ...(Array.isArray(action.forEachMatchText)
          ? { forEachMatchText: action.forEachMatchText }
          : {}),
        // Rows earlier passes of this run already processed, by identity
        // hash, so a list that keeps updated rows listed (Clever "This
        // week") does not get the same head re-posted every pass. Read from
        // the cross-pass progress var the continue branch wrote; absent on
        // the first pass. An older render service ignores it.
        ...(() => {
          if (!action.forEachLink) return {};
          const prior = parseForEachProgress(scope.vars[forEachProgressVar(stepId)]);
          return prior?.processed?.length ? { forEachSkip: prior.processed } : {};
        })(),
        // Pre-loop setup runs once on the landing page before the list is
        // collected (e.g. open the tab holding the rows). The planner only
        // attaches it alongside forEachLink; an older render service ignores
        // the unknown field and sweeps the landing page as before.
        ...(action.forEachSetupActions ? { forEachSetupActions: action.forEachSetupActions } : {}),
        // Postcondition: the render service holds the page to this marker after
        // the actions and reports action_failed when it never appears, so the
        // marker classification below applies to expectation misses unchanged.
        ...(action.expectText ? { expectText: action.expectText } : {}),
        ...(action.expectTimeoutMs ? { expectTimeoutMs: action.expectTimeoutMs } : {}),
        // Old renderers ignore this. A new one uses it only after a referrals
        // row click has already failed.
        ...(referralId ? { referralId } : {})
      }),
      signal: ctrl.signal
    });
    // The render service reports application outcomes in a 200 JSON body (NOT a
    // 5xx) so the Cloudflare Tunnel can't strip the structured error off a
    // gateway-error status. Read the body once and classify on its `error` code;
    // a real non-2xx here means a transport/edge failure (origin down, body
    // replaced by Cloudflare's "error code: 502" page) → retry.
    const raw = await res.text();
    let parsedBody: unknown = null;
    try {
      parsedBody = raw ? JSON.parse(raw) : null;
    } catch {
      parsedBody = null;
    }
    const { error: errCode, detail } = renderErrorFields(parsedBody);
    if (debugMaxActive(scope)) {
      const frames = readDebugActionCaptures(parsedBody);
      rememberDebugFrames(
        scope,
        frames.length > 0
          ? frames
          : [
              {
                action: "browse_action",
                target: safe,
                result: errCode ? "error" : "ok",
                ...(detail ? { error: detail } : {})
              }
            ]
      );
    }
    if (errCode) {
      const kind = renderErrorKind(errCode);
      // Permanent setup/page errors: bad creds, missing platform config, or a
      // selector that no longer matches. Retrying cannot fix any of these.
      if (kind === "login") {
        const which = action.auth ? ` for integration "${action.auth.integrationLabel}"` : "";
        // Carry the render service's `detail` into the run's error. Without it
        // a login failure reads as a bare code, which is what made the Clever
        // 2026-08-17 failure (a `type="button"` submit shipping `disabled`)
        // take a day of reading portal markup by hand to explain.
        const why = detail ? `: ${detail}` : "";
        // Persist the page evidence too, not just the sentence. The render
        // service returns a screenshot and page text on login_failed for the
        // same reason the action arm below gets one: a login that fails on a
        // captcha, an MFA prompt or a reworded form is only diagnosable by
        // LOOKING at the page. Storing the detail string alone would have been
        // a half-delivered fix.
        const loginShot = await storeScreenshotBestEffort(
          supabase,
          run,
          index,
          readScreenshotBase64(parsedBody)
        );
        const loginSrc = await storeSourceBestEffort(
          supabase,
          run,
          index,
          readPageSource(parsedBody)
        );
        const loginDiag: Record<string, unknown> = {};
        if (loginShot) loginDiag.screenshot_path = loginShot;
        if (loginSrc) loginDiag.source_path = loginSrc;
        return {
          kind: "fail",
          error: `browse_action: ${errCode}${which}${why}`,
          ...(Object.keys(loginDiag).length > 0 ? { result: loginDiag } : {})
        };
      }
      if (kind === "action") {
        // Do not stamp here. A prefix click can land while the claim control
        // misses, and that earlier time would let another lead's ring count.
        // The stamp is written only after every planned action completes.
        // On an action failure the render service returns BOTH a "before" shot
        // (the page as it loaded, going into the step) and a "failure" shot (the
        // stuck page). Persist both onto the failed step so the owner can see the
        // page state before AND where it broke (e.g. a wizard "Next" loop).
        const failShot = await storeScreenshotBestEffort(
          supabase,
          run,
          index,
          readScreenshotBase64(parsedBody)
        );
        const beforeShot = await storeScreenshotBestEffort(
          supabase,
          run,
          index,
          readScreenshotBeforeBase64(parsedBody),
          "before"
        );
        // Page source paired with each shot so the investigate view can link the
        // exact markup before the actions AND at the point it broke.
        const failSrc = await storeSourceBestEffort(supabase, run, index, readPageSource(parsedBody));
        const beforeSrc = await storeSourceBestEffort(
          supabase,
          run,
          index,
          readPageSourceBefore(parsedBody),
          "before"
        );
        const diag: Record<string, unknown> = {};
        if (failShot) diag.screenshot_path = failShot;
        if (beforeShot) diag.screenshot_before_path = beforeShot;
        if (failSrc) diag.source_path = failSrc;
        if (beforeSrc) diag.source_before_path = beforeSrc;
        // Page-marker guards. Both are matched ONLY against the FAILURE-page
        // source (the stuck page captured after the action failed), never the
        // debug-only "before actions" page: a marker present on the pre-action
        // page must not excuse a step that then failed for an unrelated reason.
        //
        //   skipWhenText     the page is in the desired END state and there is
        //                    nothing left to do anywhere (a lead another agent
        //                    claimed, so there is no "Accept" button) -> end the
        //                    run gracefully instead of dead-lettering it.
        //   continueWhenText the actions failed but THIS STEP's goal is met, and
        //                    later steps still matter -> carry on. The case that
        //                    motivated it: an accept wizard that finished,
        //                    leaving the lead accepted, while its last click
        //                    timed out on a button that had gone inert. Ending
        //                    there loses the filing, the owner email and the
        //                    teammate hand-off for a lead we now own.
        //
        // skipWhenText wins when both fire; see classifyBrowseActionFailure.
        // continueWhenMissingControl is the leftover: the click waited for the
        // control and the page still has no matching button. That is a gone
        // control, not a late one. Skip this step, keep the rest of the run,
        // and (when missingControlSaveAs is set) write "missing" so a later
        // when can skip the wait or text the owner. Warn, not error: the run
        // is not dying, and error-level is reserved for terminal failures.
        const actionError = detail || "a page action failed";
        const heals = healsFromRenderBody(parsedBody);
        const actionVerdict = classifyBrowseActionFailure(
          [readPageSource(parsedBody)],
          actionError,
          action
        );
        if (heals.length > 0) diag.heals = heals;
        // The sidecar reports "handoff" whenever it will not click. That is
        // not the same as "a person has to take this page". A marker the flow
        // already handles (lead gone, goal already met, a missing control the
        // step is allowed to skip) is telemetry. HomeLight contact details
        // passes deferHealHandoff because this miss may still be retried or
        // filled from the referral email. The renderer does not see those
        // flow rules: skipWhenText lives on the step, and the email fallback
        // runs after this response. The level is decided here.
        const handoffTone = browseHealHandoffTone({
          actionVerdict,
          deferHandoff: opts?.deferHealHandoff === true // pragma: allowlist secret
        });
        await persistBrowseHeals(supabase, {
          businessId: run.business_id,
          flowId: run.flow_id,
          runId: run.id,
          stepId,
          heals,
          testMode: scope.testMode === true, // pragma: allowlist secret
          handoffTone,
          notifyHandoff:
            handoffTone === "page" &&
            !isPartnerLeadClaimStep({
              id: stepId,
              type: "browse_action",
              actions: action.actions
            })
        });
        if (actionVerdict !== "none") {
          const ending = actionVerdict === "end_run";
          const missing = actionVerdict === "missing_control_continue";
          const marker = ending
            ? (firstMatchingMarker([readPageSource(parsedBody)], action.skipWhenText) ?? "")
            : missing
              ? ""
              : (firstMatchingMarker([readPageSource(parsedBody)], action.continueWhenText) ??
                "");
          if (missing && action.missingControlSaveAs) {
            scope.vars[action.missingControlSaveAs] = MISSING_CONTROL_VAR_VALUE;
          }
          // The claim button was not on the page. Say so, unless a verify
          // step already recorded a real claim. The team offer for an
          // unconfirmed claim keys on this phrase.
          if (
            missing &&
            isPartnerLeadClaimStep({
              id: stepId,
              type: "browse_action",
              actions: action.actions
            })
          ) {
            const current =
              typeof scope.vars.claim_state === "string" ? scope.vars.claim_state.trim() : "";
            if (!current || /NOT CONFIRMED/i.test(current)) {
              scope.vars.claim_state = "NOT CONFIRMED, claim by hand now";
            }
          }
          // already_satisfied: the failure page is the post-action screen, so
          // read action.fields off the HTML we already hold. already_done and
          // missing_control_continue are not that screen; extracting there
          // would invent a lead from the wrong page. The following
          // fillOnlyEmpty browse_extract can then keep these values when the
          // invitation URL no longer shows the contact card.
          let extractedVars: Record<string, string> | undefined;
          const heldHtml = readPageSource(parsedBody) ?? "";
          let heldText = "";
          // action_failed historically omitted finalUrl. Fall back to the URL
          // this step asked the renderer to open so rememberReferralId can
          // still read a HomeLight referralId from the query string.
          let heldFinalUrl = safe;
          if (parsedBody && typeof parsedBody === "object") {
            const rec = parsedBody as Record<string, unknown>;
            if (typeof rec.text === "string") heldText = rec.text;
            if (typeof rec.finalUrl === "string" && rec.finalUrl) heldFinalUrl = rec.finalUrl;
          }
          const heldPageText = heldText || (heldHtml ? htmlToText(heldHtml) : "");
          const skipFields = action.fields ?? [];
          if (browseActionSkipShouldExtractFields(actionVerdict, skipFields, heldPageText)) {
            let extracted: Record<string, string> | undefined;
            let extractError: unknown;
            // Retry the extract on the page we already hold. Throwing would
            // re-queue the browse, and a Clever retry opens the already-claimed
            // card, matches skipWhenText, and ends the run before read_details.
            for (let extractAttempt = 0; extractAttempt < 2; extractAttempt++) {
              try {
                extracted = await extractFieldsOrRecover(
                  supabase,
                  run,
                  scope,
                  skipFields,
                  heldPageText
                );
                extractError = undefined;
                break;
              } catch (e) {
                if (e instanceof SpendCapError) {
                  return {
                    kind: "fail",
                    error: `browse_action: ${e.message}`,
                    ...(Object.keys(diag).length > 0 ? { result: diag } : {})
                  };
                }
                extractError = e;
              }
            }
            if (!extracted) {
              const message =
                extractError instanceof Error ? extractError.message : String(extractError ?? "extract failed");
              return {
                kind: "fail",
                error: `browse_action: ${message}`,
                ...(Object.keys(diag).length > 0 ? { result: diag } : {})
              };
            }
            const raw = mergeBrowseActionExtractedFields(
              skipFields,
              extracted,
              heldPageText,
              scope.vars,
              { defaultCountry: scope.phoneCountry }
            );
            const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "browse_action");
            canonicalizeExtractedWebSource(out, scope);
            const readsClaim = skipFields.some((field) => field.name === "claim_state");
            if (readsClaim) {
              const decided = confirmClaimState({
                claimState: out.claim_state ?? "",
                pageText: `${heldPageText}\n${heldHtml}`,
                ownerName: await businessOwnerName(supabase, run.business_id),
                inboundClaimCall: await homeLightClaimCallDuringRun(
                  supabase,
                  run,
                  homeLightClaimClickedAt(scope)
                )
              });
              if (decided.reason) {
                out.claim_state = decided.state;
                appendActionTaken(
                  scope,
                  decided.reason === "inbound_call"
                    ? "HomeLight's claim call reached us, but only the portal can confirm the claim"
                    : "the page shows this referral already claimed by the owner, so the claim is confirmed"
                );
              }
              stampPortalConfirmed(out, scope.vars, decided.portalConfirmed);
            }
            Object.assign(scope.vars, out);
            const seenId = rememberReferralId(scope.vars, [heldFinalUrl, heldPageText, heldHtml]);
            if (seenId) out.referral_id = seenId;
            if (opts?.homeLightFirstName) {
              const rowStreet = homeLightListRowStreet(heldPageText, opts.homeLightFirstName);
              if (rowStreet) {
                scope.vars.lead_address = applyHomeLightListRowStreet(
                  scope.vars.lead_address,
                  rowStreet
                );
              }
            }
            extractedVars = out;
            const blankAfterSatisfied = blankDetailsFailure(
              action.failWhenBlank,
              scope.vars,
              "browse_action"
            );
            if (blankAfterSatisfied) {
              return {
                kind: "fail",
                error: blankAfterSatisfied,
                ...(Object.keys(diag).length > 0 ? { result: diag } : {})
              };
            }
          }
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: missing ? "warn" : "info",
            event: ending
              ? "ai_flow_browse_action_skipped_terminal"
              : missing
                ? "ai_flow_browse_action_missing_control"
                : "ai_flow_browse_action_already_satisfied",
            message: ending
              ? `browse_action skipped: page already in terminal state ("${marker}")`
              : missing
                ? `browse_action skipped: ${actionError}, continuing the run`
                : `browse_action skipped: page already in the desired state ("${marker}"), continuing the run`,
            payload: {
              run_id: run.id,
              flow_id: run.flow_id,
              step_index: index,
              step_id: stepId,
              ...(missing && action.missingControlSaveAs
                ? { missing_control_var: action.missingControlSaveAs }
                : {})
            }
          });
          return {
            kind: "ok",
            skipped: true,
            ...(ending ? { endRun: true } : {}),
            result: {
              skipped: ending ? "already_done" : missing ? "missing_control" : "already_satisfied",
              ...(marker ? { marker } : {}),
              ...(missing ? { detail: actionError } : {}),
              ...(extractedVars
                ? { vars: extractedVars }
                : missing && action.missingControlSaveAs
                  ? {
                      vars: { [action.missingControlSaveAs]: MISSING_CONTROL_VAR_VALUE }
                    }
                  : {}),
              ...diag
            }
          };
        }
        // A control that "does not exist" very often does exist and simply
        // never rendered, because the page's own request for it failed. Say so.
        const actionDiag = readRenderDiagnostics(parsedBody);
        return {
          kind: "fail",
          error:
            `browse_action: ${detail || "a page action failed"}` +
            (actionDiag ? ` | ${actionDiag}` : ""),
          ...(Object.keys(diag).length > 0 ? { result: diag } : {})
        };
      }
      // render_failed / unknown → transient; carry the detail so the run log
      // shows WHY (e.g. a Playwright navigation timeout). When the flow opted into
      // step screenshots (or debug max) and the render captured the stuck page,
      // store it and fail the step so the investigate view shows the failure
      // instead of dropping the image into the silent retry path.
      const why = [
        [errCode, detail].filter(Boolean).join(": "),
        readRenderDiagnostics(parsedBody)
      ]
        .filter(Boolean)
        .join(" | ");
      const failBase64 = readScreenshotBase64(parsedBody);
      if ((scope.captureScreenshots || debugMaxActive(scope)) && failBase64) {
        const failShot = await storeScreenshotBestEffort(supabase, run, index, failBase64);
        const failSrc = await storeSourceBestEffort(supabase, run, index, readPageSource(parsedBody));
        const diag: Record<string, unknown> = {};
        if (failShot) diag.screenshot_path = failShot;
        if (failSrc) diag.source_path = failSrc;
        return {
          kind: "fail",
          error: `browse_action: render service error${why ? ` (${why})` : ""}`,
          ...(Object.keys(diag).length > 0 ? { result: diag } : {})
        };
      }
      throw new Error(`browse_action: render service error${why ? ` (${why})` : ""}`);
    }
    if (!res.ok) {
      // No app error code on a non-2xx → the body was stripped/replaced by the
      // tunnel edge (origin unreachable). Surface a snippet and retry.
      const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 120);
      throw new Error(`browse_action: render service ${res.status}${snippet ? ` (${snippet})` : ""}`);
    }
    body = parsedBody;
  } finally {
    clearTimeout(timer);
  }

  const parsed = parseActionResponse(body, safe);
  if (!parsed) throw new Error("browse_action: render service returned an invalid body");
  if (debugMaxActive(scope) && action.fields && action.fields.length > 0 && parsed.html) {
    // Same rule as browse extract: do not copy the unmasked action screenshot
    // into the debug-max objects. Masked images arrive on debugActions.
    const frame = { pageSource: parsed.html };
    rememberDebugFrames(scope, [
      { action: "extract", target: "fields", result: "ok", before: frame, after: frame }
    ]);
  }

  // Loop-over-list: the response summarizes per-item outcomes instead of a
  // single page's action count. Handle it on its own terms and return early.
  if (action.forEachLink) {
    if (!parsed.forEach) {
      // A render service that doesn't loop would silently run the actions once
      // on the LIST page. Fail loudly rather than half-apply the update.
      return {
        kind: "fail",
        error: "browse_action: render service did not loop (forEachLink unsupported)"
      };
    }
    const fe = parsed.forEach;
    const progressVar = forEachProgressVar(stepId);
    const prior = parseForEachProgress(scope.vars[progressVar]);
    const decision = decideForEach(fe, prior, MAX_FOREACH_PASSES);
    // List-page debug capture: the render service returns the list page's
    // screenshot + source (taken before performForEach navigated away) when
    // the loop found nothing or any item failed. Persist it as the step's
    // own shot (step-<idx>.jpg/.html, no variant: there is no single
    // after-page for a loop) so the dashboard investigate view shows the
    // list the loop actually saw, matching the non-forEachLink path that
    // stores the after-action page. Best-effort: a storage hiccup must not
    // change the loop outcome. Gated on captureStepScreenshots, the same
    // opt-in that asks the render service for the debug capture.
    const listDebug: Record<string, unknown> = {};
    if (scope.captureScreenshots) {
      const beforeShot = await storeScreenshotBestEffort(
        supabase,
        run,
        index,
        parsed.screenshotBeforeBase64
      );
      const beforeSrc = await storeSourceBestEffort(
        supabase,
        run,
        index,
        parsed.pageSourceBefore ?? parsed.html
      );
      if (beforeShot) listDebug.screenshot_path = beforeShot;
      if (beforeSrc) listDebug.source_path = beforeSrc;
    }
    switch (decision.kind) {
      case "fail_collect":
        // Zero items WITH errors means link collection itself failed (e.g. a
        // bad CSS selector throws in querySelectorAll), fail loudly instead of
        // treating a broken weekly-update selector as a clean "nothing to do".
        // (On a continuation pass the wrapper converts this to a graceful stop.)
        return {
          kind: "fail",
          error: `browse_action: forEachLink matched no items (${decision.error})`,
          result: { finalUrl: parsed.finalUrl, ...listDebug }
        };
      case "fail_first_pass":
        // Every attempted item failed and nothing has been applied in the
        // whole sweep (a plain first pass, or the bounded unstamped retry
        // also applying nothing) -> the selectors are wrong (or every page
        // changed). Fail so we notice; nothing was applied, so a retry
        // won't double-update.
        return {
          kind: "fail",
          error: `browse_action: all ${decision.attempted} attempted list item(s) failed${
            decision.error ? `: ${decision.error}` : ""
          }`,
          result: { finalUrl: parsed.finalUrl, ...listDebug }
        };
      case "continue": {
        // The cap truncated the list and this pass made progress. Updated
        // cards have left the list, so defer and re-enter this same step for
        // the next slice until nothing is owed (or a terminal condition ends
        // the loop). The progress var survives the park via buildContext.
        scope.vars[progressVar] = encodeForEachProgress(decision.progress);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "info",
          event: "ai_flow_foreach_pass",
          message:
            `forEachLink pass ${decision.progress.passes}: updated ${fe.succeeded} of ` +
            `${fe.items} still owed` +
            `${fe.skipped ? ` (${fe.skipped} already processed, skipped)` : ""}; ` +
            `${fe.remaining} beyond the cap, continuing`,
          payload: {
            run_id: run.id,
            flow_id: run.flow_id,
            step_index: index,
            pass: decision.progress.passes,
            updated_total: decision.progress.updated,
            remaining: fe.remaining,
            errors: fe.errors,
            ...(fe.notes ? { notes: fe.notes } : {}),
            ...(fe.listWait ? { listWait: fe.listWait } : {}),
            finalUrl: parsed.finalUrl,
            ...listDebug
          }
        });
        return {
          kind: "defer",
          resumeAtMs: Date.now() + FOREACH_CONTINUATION_DELAY_MS,
          reason:
            `foreach pass ${decision.progress.passes} done; ` +
            `${fe.remaining} list item(s) still waiting`,
          event: "ai_flow_foreach_continuation",
          result: { finalUrl: parsed.finalUrl, ...listDebug }
        };
      }
      case "done": {
        delete scope.vars[progressVar];
        const vars = forEachResultVars(stepId, decision);
        Object.assign(scope.vars, vars);
        if (decision.updated === 0 && decision.left === 0) {
          appendActionTaken(scope, "found no matching list items to update");
          return {
            kind: "ok",
            result: {
              finalUrl: parsed.finalUrl,
              forEach: fe,
              passes: decision.passes,
              vars,
              ...listDebug
            }
          };
        }
        // Anything still listed (real per-card failures, a stuck head, or the
        // pass-cap valve): don't fail the run (a retry would re-update the
        // ones that already succeeded), but log the misses so they can be
        // checked, and name WHY the loop ended.
        if (decision.left > 0 || decision.terminal !== "list_drained") {
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "warn",
            event: "ai_flow_for_each_partial",
            message:
              `forEachLink updated ${decision.updated} across ${decision.passes} pass(es); ` +
              `${decision.left} still listed (${decision.terminal})`,
            payload: {
              run_id: run.id,
              flow_id: run.flow_id,
              step_index: index,
              passes: decision.passes,
              terminal: decision.terminal,
              errors: fe.errors,
              ...(fe.notes ? { notes: fe.notes } : {}),
              ...(fe.listWait ? { listWait: fe.listWait } : {})
            }
          });
        }
        appendActionTaken(
          scope,
          `updated ${decision.updated} of ${decision.updated + decision.left} list item(s)` +
            (decision.passes > 1 ? ` across ${decision.passes} passes` : "")
        );
        return {
          kind: "ok",
          result: {
            finalUrl: parsed.finalUrl,
            forEach: fe,
            passes: decision.passes,
            updated: decision.updated,
            left: decision.left,
            terminal: decision.terminal,
            vars,
            ...listDebug
          }
        };
      }
    }
  }

  // The render service fails fast on the first broken action, so a 200 with a
  // short count means the contract was violated somewhere, never mark the
  // step done unless every planned action actually ran.
  if (parsed.actionsCompleted < action.actions.length) {
    return {
      kind: "fail",
      error: `browse_action: only ${parsed.actionsCompleted} of ${action.actions.length} actions completed`
    };
  }

  // The click time is the last click the renderer dispatched, which is before
  // this response. A stamp of "now" would be after the claim call and would
  // drop it. An older container omits the field, so a completed click falls
  // back to when we sent the render. That fallback still includes login.
  if (claimClick && !homeLightClaimClickedAt(scope)) {
    const anchor = claimClickStamp({
      actionsCompleted: parsed.actionsCompleted,
      actionsPlanned: action.actions.length,
      actionStartedAt: parsed.actionStartedAt,
      renderSentAt: claimRenderSentAt
    });
    if (anchor) scope.vars.homelight_claim_clicked_at = anchor;
  }

  // Audit screenshot of the page AFTER the actions, captured on every browse so
  // the dashboard run timeline can show it. Best-effort: a storage failure must
  // not fail an update that already posted. A capture variant (the HomeLight
  // contact retry attempt) keeps each attempt's capture under its own name so
  // a later attempt never overwrites an earlier miss.
  const screenshotPath = await storeScreenshotBestEffort(
    supabase,
    run,
    index,
    parsed.screenshotBase64,
    opts?.captureVariant
  );
  // Page source paired with the after-action screenshot (diagnostic only) so the
  // run timeline can link "View page source" for the shot.
  const sourcePath = screenshotPath
    ? await storeSourceBestEffort(supabase, run, index, parsed.html, opts?.captureVariant)
    : "";
  // Only PUBLISH the screenshot as the downstream attach var when the flow asked
  // to attach one (email/MMS). Writing it unconditionally would change which
  // screenshot a later attachScreenshot step picks up; visibility-only captures
  // ride along in the step result instead.
  // Assign even when empty: a failed capture clears the latest-shot var
  // instead of leaving an earlier step's stale path for a later attach
  // (including after a blank-read failure converted to a skip below).
  if (action.screenshot) scope.vars.screenshot_path = screenshotPath;
  if (action.screenshotName) {
    // Publish under the name (an empty path clears a stale earlier shot of
    // the same name, mirroring the latest-shot clear on failed capture).
    if (screenshotPath) {
      scope.vars[SCREENSHOT_REGISTRY_VAR] = publishNamedScreenshot(
        scope.vars[SCREENSHOT_REGISTRY_VAR],
        action.screenshotName,
        screenshotPath
      );
    } else {
      clearNamedScreenshot(scope, action.screenshotName);
    }
    markNamedScreenshotPublished(scope, action.screenshotName);
  }

  // Same-pass extraction: when the step asked for `fields`, read them out of the
  // page text the render service returned AFTER the actions (e.g. the accepted
  // lead's name/phone/email), reusing the browse_extract extraction + phone
  // fallback so no second navigation is needed.
  let extractedVars: Record<string, string> | undefined;
  if (action.fields && action.fields.length > 0) {
    const pageText = parsed.text || htmlToText(parsed.html);
    let extracted: Record<string, string>;
    try {
      extracted = await extractFieldsOrRecover(supabase, run, scope, action.fields, pageText);
    } catch (e) {
      // Carry the after-action screenshot captured above onto the failed step so
      // a cap hit mid-extraction still shows the page in the investigate view.
      if (e instanceof SpendCapError) {
        // The actions already finished, so a heal on this body has not been
        // stored yet (that write sits below the extraction). Keep it on the
        // failed step. A deferred caller (HomeLight contact details) still
        // promotes a handoff to an error only because this failure is terminal.
        const capHeals = healsFromRenderBody(body);
        const capTone = browseHealHandoffTone({
          actionVerdict: "none",
          deferHandoff: opts?.deferHealHandoff === true // pragma: allowlist secret
        });
        await persistBrowseHeals(supabase, {
          businessId: run.business_id,
          flowId: run.flow_id,
          runId: run.id,
          stepId,
          heals: capHeals,
          testMode: scope.testMode === true, // pragma: allowlist secret
          handoffTone: capTone,
          notifyHandoff:
            capTone === "page" &&
            !isPartnerLeadClaimStep({
              id: stepId,
              type: "browse_action",
              actions: action.actions
            })
        });
        const diag: Record<string, unknown> = {};
        if (screenshotPath) diag.screenshot_path = screenshotPath;
        if (sourcePath) diag.source_path = sourcePath;
        if (capHeals.length > 0) diag.heals = capHeals;
        return {
          kind: "fail",
          error: `browse_action: ${e.message}`,
          ...(Object.keys(diag).length > 0 ? { result: diag } : {})
        };
      }
      throw e;
    }
    const raw = mergeBrowseActionExtractedFields(
      action.fields,
      extracted,
      pageText,
      scope.vars,
      { defaultCountry: scope.phoneCountry }
    );
    const out = await scrubExtractedSelfPhones(supabase, run, scope, raw, "browse_action");
    canonicalizeExtractedWebSource(out, scope);
    const readsClaim = action.fields.some((field) => field.name === "claim_state");
    if (readsClaim) {
      const decided = confirmClaimState({
        claimState: out.claim_state ?? "",
        pageText: `${pageText}\n${parsed.html}`,
        ownerName: await businessOwnerName(supabase, run.business_id),
        inboundClaimCall: await homeLightClaimCallDuringRun(
          supabase,
          run,
          homeLightClaimClickedAt(scope)
        )
      });
      if (decided.reason) {
        out.claim_state = decided.state;
        appendActionTaken(
          scope,
          decided.reason === "inbound_call"
            ? "HomeLight's claim call reached us, but only the portal can confirm the claim"
            : "the page shows this referral already claimed by the owner, so the claim is confirmed"
        );
      }
      stampPortalConfirmed(out, scope.vars, decided.portalConfirmed);
    }
    Object.assign(scope.vars, out);
    const seenId = rememberReferralId(scope.vars, [parsed.finalUrl, pageText, parsed.html]);
    if (seenId) out.referral_id = seenId;
    extractedVars = out;
    // HomeLight contact retry: when the referrals list row is still on the
    // page (the detail panel never opened), a full street on the row is the
    // lead address even when the field extraction missed it. A real street
    // replaces a city and ZIP; a coarse row value does not wipe anything.
    // The row only wins over a stored address when it improves it: a fuller
    // stored address is never replaced by a shorter row street.
    if (opts?.homeLightFirstName) {
      const rowStreet = homeLightListRowStreet(pageText, opts.homeLightFirstName);
      if (rowStreet) {
        scope.vars.lead_address = applyHomeLightListRowStreet(
          scope.vars.lead_address,
          rowStreet
        );
      }
    }
  }

  // Blank-parse guard (same rule as browse_extract): the actions ran, so the
  // lead may well be accepted, but a page that gave back no name, phone, email
  // or address must stop the run and page a person, not feed the flow nothing.
  const blankAfterActions = blankDetailsFailure(
    action.failWhenBlank,
    scope.vars,
    "browse_action"
  );
  if (blankAfterActions) {
    return {
      kind: "fail",
      error: blankAfterActions,
      result: {
        ...(screenshotPath ? { screenshot_path: screenshotPath } : {}),
        ...(sourcePath ? { source_path: sourcePath } : {}),
        finalUrl: parsed.finalUrl
      }
    };
  }

  // Persist the final URL keyed by a phone so a LATER run for the same person
  // can recall it (recall_url). Resolved from scope.vars AFTER same-pass
  // extraction above, so a phone THIS step just extracted can be the key.
  // Best-effort: a memory write must never fail a browse that already posted.
  const rememberRaw = action.rememberKeyVar ? scope.vars[action.rememberKeyVar] : undefined;
  // Same country-aware normalization recall_url's key gathering applies
  // (steps.ts), so store and recall agree on the key: loose digits follow
  // the tenant's phone country, +52 leads keep their +52 key.
  const rememberKey =
    typeof rememberRaw === "string"
      ? coerceDialableE164(rememberRaw, { defaultCountry: scope.phoneCountry })
      : null;
  if (rememberKey && parsed.finalUrl) {
    const { error: memErr } = await supabase.from("aiflow_url_memory").upsert(
      {
        business_id: run.business_id,
        memory_key: rememberKey,
        url: parsed.finalUrl,
        flow_id: run.flow_id,
        run_id: run.id
      },
      { onConflict: "business_id,memory_key" }
    );
    if (memErr) {
      console.error("aiflow_url_memory upsert", memErr);
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_url_memory_write_failed",
        message: `URL memory write failed: ${memErr.message}`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
      });
    }
  }

  // Record the partner lead page this browse just opened, so the portal
  // write-back can find it when the cadence later ends. Best-effort: a
  // failed write is logged inside recordPartnerLink, never thrown, so
  // intake can never fail on bookkeeping. The phone is the remember key
  // when this step stored one, else the lead_phone var.
  if (parsed.finalUrl) {
    await recordPartnerLink(supabase, {
      businessId: run.business_id,
      partner: partnerFromIntegrationLabel(action.auth?.integrationLabel ?? null),
      leadUrl: parsed.finalUrl,
      externalId: referralIdFromVars(scope.vars) ?? "",
      phone:
        rememberKey ??
        (typeof scope.vars.lead_phone === "string" ? scope.vars.lead_phone : null),
      email: typeof scope.vars.lead_email === "string" ? scope.vars.lead_email : null
    });
  }

  const heals = healsFromRenderBody(body);
  await persistBrowseHeals(supabase, {
    businessId: run.business_id,
    flowId: run.flow_id,
    runId: run.id,
    stepId,
    heals,
    testMode: scope.testMode === true, // pragma: allowlist secret
    notifyHandoff: false,
    // A 200 means the actions finished. A handoff report on that body is
    // not a dying step.
    handoffTone: "handled"
  });

  return {
    kind: "ok",
    result: {
      finalUrl: parsed.finalUrl,
      actionsCompleted: parsed.actionsCompleted,
      ...(extractedVars ? { vars: extractedVars } : {}),
      ...(screenshotPath ? { screenshot_path: screenshotPath } : {}),
      ...(sourcePath ? { source_path: sourcePath } : {}),
      ...(heals.length > 0 ? { heals } : {})
    }
  };
}

/**
 * recall_url: look up a URL a prior browse_action persisted for the same person
 * (by normalized phone) and save it into {{vars.<saveAs>}}. Saves "" on a miss,
 * so a consuming step guarded by a `when` skips cleanly instead of failing.
 */
async function recallUrlStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "recall_url" }>
): Promise<StepOutcome> {
  let url = "";
  if (action.keys.length > 0) {
    const { data, error } = await supabase
      .from("aiflow_url_memory")
      .select("memory_key, url, updated_at")
      .eq("business_id", run.business_id)
      .in("memory_key", action.keys)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error("aiflow_url_memory read", error);
    } else if (data && typeof (data as { url?: unknown }).url === "string") {
      url = (data as { url: string }).url;
    }
  }
  scope.vars[action.saveAs] = url;
  return { kind: "ok", result: { vars: { [action.saveAs]: url }, matched: url.length > 0 } };
}

/** True only while debug max is still inside its 3 day window. */
function debugMaxActive(scope: Scope, nowMs = Date.now()): boolean {
  return resolveDebugLevel(scope.definition?.options, nowMs) === "max";
}

function rememberDebugFrames(scope: Scope, frames: DebugActionCapture[]): void {
  if (!debugMaxActive(scope) || frames.length === 0) return;
  scope.debugFrames = [...(scope.debugFrames ?? []), ...frames];
}

function debugMaxBudgetBytes(scope: Scope): number {
  const used = scope.debugCaptureBytes ?? 0;
  return Math.max(0, DEBUG_MAX_RUN_BYTE_CAP - used);
}

function debugMaxRequest(scope: Scope): { debugMax: true; debugMaxBudget: number } | Record<string, never> {
  if (!debugMaxActive(scope)) return {};
  const debugMaxBudget = debugMaxBudgetBytes(scope);
  if (debugMaxBudget <= 0) return {};
  return { debugMax: true, debugMaxBudget };
}

/**
 * Merge only the debug counters onto the row's current context, in one
 * UPDATE. A read followed by a write would drop vars another writer stored
 * between the two calls. The RPC keeps every other key.
 */
async function persistDebugCounters(supabase: Supabase, run: RunRow, scope: Scope): Promise<void> {
  const bytes =
    typeof scope.debugCaptureBytes === "number" && scope.debugCaptureBytes > 0
      ? scope.debugCaptureBytes
      : null;
  const seq = typeof scope.debugAttemptSeq === "number" ? scope.debugAttemptSeq : null;
  if (bytes === null && seq === null) return;
  try {
    const { error } = await supabase.rpc("merge_ai_flow_debug_counters", {
      p_run_id: run.id,
      p_debug_capture_bytes: bytes,
      p_debug_attempt_seq: seq
    });
    if (error) console.error("debug counter write", error);
  } catch (e) {
    console.error("debug counter", e);
  }
}

/**
 * Upload this step's debug-max frames. A storage failure is logged and does
 * not change the step outcome. Only bytes that actually landed count.
 */
async function flushDebugMax(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  index: number
): Promise<void> {
  const frames = scope.debugFrames ?? [];
  scope.debugFrames = [];
  if (!debugMaxActive(scope) || frames.length === 0) return;
  const plan = planDebugMaxUploads({
    businessId: run.business_id,
    runId: run.id,
    stepIndex: index,
    attempt: scope.debugAttemptSeq ?? 1,
    actions: frames,
    usedBytes: scope.debugCaptureBytes ?? 0
  });
  const delivered = await deliverDebugMaxUploads({
    uploads: plan.uploads,
    actions: plan.actions,
    manifestPath: plan.manifestPath,
    priorBytes: scope.debugCaptureBytes ?? 0,
    upload: async (file) => {
      const copy = new Uint8Array(file.bytes.byteLength);
      copy.set(file.bytes);
      const { error: upErr } = await supabase.storage
        .from(SCREENSHOT_BUCKET)
        .upload(file.path, new Blob([copy]), {
          contentType: file.contentType === "image/jpeg" ? "image/jpeg" : "text/plain; charset=utf-8",
          upsert: false
        });
      if (upErr) {
        console.error("debug max upload", upErr);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_debug_capture_store_failed",
          message: `debug max capture store failed: ${upErr.message}`,
          payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, path: file.path }
        });
        return false;
      }
      return true;
    }
  });
  scope.debugCaptureBytes = delivered.usedBytes;
  run.context.debugCaptureBytes = delivered.usedBytes;
  if (typeof scope.debugAttemptSeq === "number") {
    run.context.debugAttemptSeq = scope.debugAttemptSeq;
  }
  if (delivered.capped) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_debug_capture_capped",
      message: "Debug max capture stopped: this run reached the 50 MB storage cap.",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        used_bytes: delivered.usedBytes,
        skipped: delivered.skipped
      }
    });
  }
  const listed = delivered.actions.filter((action) =>
    Boolean(action.beforePath || action.afterPath || action.beforeSourcePath || action.afterSourcePath)
  );
  if (listed.length > 0 || delivered.manifestPath) {
    scope.pendingDebugMax = {
      ...(delivered.manifestPath ? { manifest_path: delivered.manifestPath } : {}),
      capped: delivered.capped,
      skipped: delivered.skipped,
      actions: listed
    };
  }
  await persistDebugCounters(supabase, run, scope);
}

async function mergeDebugMax(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  index: number,
  result?: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  try {
    await flushDebugMax(supabase, run, scope, index);
    const extra = scope.pendingDebugMax;
    scope.pendingDebugMax = undefined;
    if (!extra) return result;
    return { ...(result ?? {}), debug_max: extra };
  } catch (e) {
    console.error("debug max merge", e);
    scope.pendingDebugMax = undefined;
    return result;
  }
}

/**
 * Upload a captured screenshot to the private screenshots bucket and return its
 * storage path. Later steps consume it by path: send_email downloads it to
 * attach, route_to_team signs a short-lived URL for Telnyx MMS media.
 */
async function storeScreenshot(
  supabase: Supabase,
  run: RunRow,
  index: number,
  base64: string,
  // Optional filename variant (e.g. "before") so a single step can store more
  // than one screenshot, the default (no variant) stays `step-N.jpg`, which is
  // the path attachScreenshot steps consume, so their behavior is unchanged.
  variant?: string
): Promise<string> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const suffix = variant ? `-${variant}` : "";
  const path = `${run.business_id}/${run.id}/step-${index}${suffix}.jpg`;
  const { error: upErr } = await supabase.storage
    .from(SCREENSHOT_BUCKET)
    .upload(path, new Blob([bytes], { type: "image/jpeg" }), {
      contentType: "image/jpeg",
      upsert: true
    });
  if (upErr) throw new Error(`screenshot upload: ${upErr.message}`);
  return path;
}

/**
 * Store a screenshot for the run timeline without ever failing the step: a
 * storage hiccup must not turn a browse that otherwise succeeded (or already
 * failed for a real reason) into a different outcome. Returns the stored path,
 * or "" when there was nothing to store or the upload failed.
 */
async function storeScreenshotBestEffort(
  supabase: Supabase,
  run: RunRow,
  index: number,
  base64: string | null | undefined,
  variant?: string
): Promise<string> {
  if (!base64) return "";
  try {
    return await storeScreenshot(supabase, run, index, base64, variant);
  } catch (e) {
    console.error("browse screenshot store failed", e);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_screenshot_store_failed",
      message: `browse screenshot store failed: ${e instanceof Error ? e.message : String(e)}`,
      payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
    });
    return "";
  }
}

/**
 * Upload captured page source (HTML) next to its screenshot in the same private
 * bucket, returning its storage path. Stored as text/plain so the owner sees the
 * raw markup (and the browser never executes it) when opening the signed URL.
 * The filename mirrors the paired screenshot (`step-N[-variant].html`) so the
 * run-detail reader can sign both together.
 */
async function storeSource(
  supabase: Supabase,
  run: RunRow,
  index: number,
  html: string,
  variant?: string
): Promise<string> {
  const suffix = variant ? `-${variant}` : "";
  const path = `${run.business_id}/${run.id}/step-${index}${suffix}.html`;
  const { error: upErr } = await supabase.storage
    .from(SCREENSHOT_BUCKET)
    .upload(path, new Blob([html], { type: "text/plain" }), {
      contentType: "text/plain; charset=utf-8",
      upsert: true
    });
  if (upErr) throw new Error(`source upload: ${upErr.message}`);
  return path;
}

/**
 * Store captured page source for the run timeline without ever failing the step
 * (a storage hiccup must not change a browse's outcome). Returns the stored path,
 * or "" when there was nothing to store or the upload failed.
 */
async function storeSourceBestEffort(
  supabase: Supabase,
  run: RunRow,
  index: number,
  html: string | null | undefined,
  variant?: string
): Promise<string> {
  if (!html) return "";
  try {
    return await storeSource(supabase, run, index, html, variant);
  } catch (e) {
    console.error("browse source store failed", e);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_source_store_failed",
      message: `browse source store failed: ${e instanceof Error ? e.message : String(e)}`,
      payload: { run_id: run.id, flow_id: run.flow_id, step_index: index }
    });
    return "";
  }
}

/** Read a base64 screenshot off a render-service body, or null when absent. */
function readScreenshotBase64(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as Record<string, unknown>).screenshotBase64;
  return typeof v === "string" && v ? v : null;
}

/** Read the pre-action ("before") base64 screenshot off a render body, or null. */
function readScreenshotBeforeBase64(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as Record<string, unknown>).screenshotBeforeBase64;
  return typeof v === "string" && v ? v : null;
}

/** Read the captured page source (HTML) paired with the failure shot, or null. */
function readPageSource(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as Record<string, unknown>).pageSource;
  return typeof v === "string" && v ? v : null;
}

/**
 * Read the render service's page diagnostics off a response body, flattened to
 * one bounded line.
 *
 * The render service now listens for console errors, uncaught page errors and
 * failed/4xx-5xx requests on every page it opens, and returns them whenever
 * there are any. That matters beyond a single failure message: a portal whose
 * data requests fail returns REAL html with MISSING controls, which is
 * indistinguishable from a portal that simply does not have them. Amy's
 * HomeLight referral panel is the case that forced this open, and it cost
 * several rounds of guessing precisely because nothing was listening.
 *
 * `blockedbyclient` in the output is OUR ssrf guard refusing the request, and
 * naming it is the difference between "the portal is broken" and "we broke it".
 */
function readRenderDiagnostics(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const d = (body as Record<string, unknown>).diagnostics;
  if (!d || typeof d !== "object") return null;
  const parts: string[] = [];
  for (const [kind, items] of Object.entries(d as Record<string, unknown>)) {
    if (!Array.isArray(items) || items.length === 0) continue;
    // Two examples per kind: enough to see the pattern, short enough to store
    // in `ai_flow_runs.last_error` alongside everything else.
    parts.push(`${kind}(${items.length}): ${items.slice(0, 2).map(String).join(" | ")}`);
  }
  return parts.length > 0 ? parts.join("; ").slice(0, 600) : null;
}

/** Read the page source paired with the "before" shot off a render body, or null. */
function readPageSourceBefore(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as Record<string, unknown>).pageSourceBefore;
  return typeof v === "string" && v ? v : null;
}

/**
 * Whether this send carried a picture. Logged when a step asked for a
 * screenshot, so a missing one is visible instead of a silent text-only
 * send (Richard R Arvizu, Oct 15 2026).
 */
async function logFlowTextMedia(
  supabase: Supabase,
  run: RunRow,
  args: { to: string; mediaSent: boolean; step: string }
): Promise<void> {
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "info",
    event: "ai_flow_sms_media",
    message: args.mediaSent
      ? `flow text to ${args.to} included the screenshot`
      : `flow text to ${args.to} was sent without media`,
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      to: args.to,
      media_sent: args.mediaSent,
      step: args.step
    }
  });
}

/** Whoever claimed this run, as a text recipient, or null. */
function runClaimer(run: RunRow, scope: Scope): BroadcastMember | null {
  const routing = (run.context as { routing?: { claimed_by?: unknown } } | null)?.routing;
  const phone = resolveClaimerPhone(routing?.claimed_by, scope.vars.claimed_agent_phone);
  const name = typeof scope.vars.claimed_agent === "string" ? scope.vars.claimed_agent : "";
  return claimerBroadcastMember(phone, name);
}

/**
 * Run one browser step under its continueOnFailure opt-in: a fail outcome
 * or a thrown transient fault becomes a recorded skip so the run carries
 * on to the lead text / team offer. Without the opt-in both propagate
 * exactly as today (fail outcome, or throw into the retry path). Park /
 * defer / end-run outcomes are never converted.
 */
function markNamedScreenshotPublished(scope: Scope, name: string): void {
  (scope.namedScreenshotPublished ??= new Set()).add(name);
}

/**
 * Remove a named screenshot and, when the latest-shot var still points at
 * that same path, clear it too so an "all" attach cannot resurrect the
 * cleared shot as the unnamed latest. A different latest shot is kept.
 */
function clearNamedScreenshot(scope: Scope, name: string): void {
  const previous = parseScreenshotRegistry(scope.vars[SCREENSHOT_REGISTRY_VAR]).find(
    (entry) => entry.name === name
  );
  scope.vars[SCREENSHOT_REGISTRY_VAR] = publishNamedScreenshot(
    scope.vars[SCREENSHOT_REGISTRY_VAR],
    name,
    ""
  );
  if (previous && scope.vars.screenshot_path === previous.path) {
    scope.vars.screenshot_path = "";
  }
}

async function withBrowserContinueOnFailure(
  continueOnFailure: boolean,
  scope: Scope,
  screenshotName: string | undefined,
  runStep: () => Promise<StepOutcome>
): Promise<StepOutcome> {
  if (screenshotName) scope.namedScreenshotPublished?.delete(screenshotName);
  if (!continueOnFailure) return runStep();
  // A converted failure must not leave a stale same-name shot from an
  // earlier step attached later. A shot this step itself published (even
  // if a later extraction in the same step then failed) is fresh and
  // stays; publish sites mark it via markNamedScreenshotPublished.
  const clearStale = () => {
    if (screenshotName && !scope.namedScreenshotPublished?.has(screenshotName)) {
      clearNamedScreenshot(scope, screenshotName);
    }
  };
  try {
    const outcome = await runStep();
    if (outcome.kind !== "fail") return outcome;
    clearStale();
    console.warn(`${outcome.error} (continuing: browser step opted into continueOnFailure)`);
    return browserStepFailureOutcome(true, outcome.error, outcome.result);
  } catch (e) {
    clearStale();
    const error = e instanceof Error ? e.message : String(e);
    console.warn(`${error} (continuing: browser step opted into continueOnFailure)`);
    const diag = e instanceof StepDiagnosticError ? e.result : undefined;
    return browserStepFailureOutcome(true, error, diag);
  }
}

/** True when a send/offer step asked for any screenshot attachment. */
function wantsScreenshots(action: {
  attachScreenshot?: boolean;
  attachScreenshots?: AttachScreenshots;
}): boolean {
  return action.attachScreenshot === true || action.attachScreenshots !== undefined;
}

/**
 * Sign short-lived URLs for the screenshots a step attaches, in order.
 *
 * Without `attach` this is the legacy single latest shot
 * (`scope.vars.screenshot_path`, overwritten by each publishing step).
 * With a name list / "all" it is the named registry selection (max 3, see
 * selectScreenshotPaths). Failure pages, login-failure shots, and debug
 * captures are stored for the timeline and are not published, so they can
 * never be selected. Every path passes the tenant guard before signing:
 * the vars share scope.vars with extraction outputs, whose values inbound
 * text controls (see screenshot_guard.ts). A shot that fails to sign is
 * dropped; the text still goes out with the rest.
 */
async function screenshotMmsUrls(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  attach?: AttachScreenshots
): Promise<string[]> {
  const paths = selectScreenshotPaths(
    run.business_id,
    scope.vars[SCREENSHOT_REGISTRY_VAR],
    attach,
    scope.vars.screenshot_path
  );
  const urls: string[] = [];
  for (const path of paths) {
    const { data: signed, error } = await supabase.storage
      .from(SCREENSHOT_BUCKET)
      .createSignedUrl(path, SCREENSHOT_MMS_URL_TTL_S);
    if (error || !signed?.signedUrl) {
      console.error("screenshot MMS sign failed", error?.message ?? "no signed url");
      continue;
    }
    urls.push(signed.signedUrl);
  }
  return urls;
}

/**
 * Picture URLs that can ride to a domestic recipient. International numbers
 * are text-only (the P2P gateway cannot carry MMS), so the caller sends the
 * text with no media. An empty list means "plain text".
 */
function domesticMmsUrls(
  e164: string,
  urls: Array<string | null | undefined>
): string[] | undefined {
  if (isInternationalSmsDestination(smsDestinationCountry(e164))) return undefined;
  const media = urls.filter((u): u is string => typeof u === "string" && u.length > 0);
  return media.length > 0 ? media : undefined;
}

/**
 * Fetch a page via the render service.
 *
 * When `authCtx` is supplied the render service logs in with the named custom
 * integration's stored credentials before reading the page (credentialed
 * browse). The render service is network-reachable, so calls carry a bearer
 * token (AIFLOW_RENDER_TOKEN) when configured.
 */
async function fetchViaRender(
  url: string,
  renderUrl: string,
  authCtx?: { businessId: string; auth: BrowseAuth },
  screenshot = false,
  debugBudget = 0
): Promise<{
  finalUrl: string;
  text: string;
  html: string;
  screenshotBase64?: string;
  debugActions?: DebugActionCapture[];
}> {
  const ctrl = new AbortController();
  // Render calls (multi-nav + login) get a much larger budget than a static GET.
  const timer = setTimeout(() => ctrl.abort(), RENDER_FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const renderToken = Deno.env.get("AIFLOW_RENDER_TOKEN");
    if (renderToken) headers.Authorization = `Bearer ${renderToken}`;
    const res = await fetch(renderUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        url,
        ...(authCtx ? { businessId: authCtx.businessId, auth: authCtx.auth } : {}),
        ...(screenshot ? { screenshot: true } : {}),
        ...(debugBudget > 0 ? { debugMax: true, debugMaxBudget: debugBudget } : {})
      }),
      signal: ctrl.signal
    });
    // Render outcomes arrive in a 200 JSON body (see browse_action above for
    // why a 5xx would be body-stripped by the Cloudflare Tunnel). Classify on
    // the `error` code; a true non-2xx is a transport failure to retry.
    const raw = await res.text();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const { error: errCode, detail } = renderErrorFields(body);
    // What the PAGE reported about itself, independent of what the render
    // service concluded. A step can fail because a control is missing, and the
    // control can be missing because the page's own data request failed; only
    // this tells the two apart.
    const pageDiag = readRenderDiagnostics(body);
    if (errCode) {
      // login_failed (bad creds/MFA) and auth_config_error (missing platform
      // config, integration not found, wrong selectors) are permanent setup
      // failures, fail the run rather than retrying transiently.
      if (renderErrorKind(errCode) === "login") {
        // Same reasoning as the browse_action login arm: keep the render
        // service's `detail` (which submit selector it found, whether the
        // control was enabled, the click error) or the run records only a bare
        // code and the next person debugs it by reading portal markup.
        const loginWhy = [detail, pageDiag].filter(Boolean).join(" | ");
        throw new BrowseLoginError(loginWhy ? `${errCode}: ${loginWhy}` : errCode);
      }
      // render_failed / unknown → transient; surface the root cause. Carry any
      // failure screenshot so a debug-enabled caller can store it before the run
      // retries (otherwise the stuck page is lost on a timeout/interstitial).
      // pageDiag belongs here too, not only on the login arm: a transient
      // render failure is precisely when the page's own console and failed
      // requests explain what went wrong, and without it the run stores a bare
      // "render service error (render_failed)".
      const why = [[errCode, detail].filter(Boolean).join(": "), pageDiag]
        .filter(Boolean)
        .join(" | ");
      throw new RenderFailedError(
        `render service error${why ? ` (${why})` : ""}`,
        readScreenshotBase64(body) ?? undefined,
        readPageSource(body) ?? undefined,
        readDebugActionCaptures(body)
      );
    }
    if (!res.ok) {
      const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 120);
      throw new Error(`render service ${res.status}${snippet ? ` (${snippet})` : ""}`);
    }
    const parsed = parseRenderResponse(body, url);
    if (!parsed) throw new Error("render service returned an invalid body");
    const debugActions = readDebugActionCaptures(body);
    return debugActions.length > 0 ? { ...parsed, debugActions } : parsed;
  } finally {
    clearTimeout(timer);
  }
}

/** Static GET with manual, SSRF-revalidated redirect following. */
async function fetchStatic(
  url: string
): Promise<{ finalUrl: string; text: string; html: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    // Follow redirects manually so each hop's host is re-validated against the
    // SSRF guard, a public URL must not be able to redirect to a private /
    // loopback / cloud-metadata host (CodeQL/Bugbot: unsafe redirect).
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current, {
        redirect: "manual",
        headers: { "User-Agent": "NewCoworker-AiFlow/1.0" },
        signal: ctrl.signal
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`fetch ${res.status} without location`);
        const next = normalizeBrowseUrl(new URL(location, current).toString());
        if (!next) throw new Error("fetch: redirect to unsafe or invalid URL");
        current = next;
        continue;
      }
      if (!res.ok) throw new Error(`fetch ${res.status}`);
      const html = await res.text();
      return { finalUrl: current, text: "", html };
    }
    throw new Error("fetch: too many redirects");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a page via the per-tenant render service, falling back to a static GET.
 *
 * Credentialed browse (`authCtx`) MUST use the render service, a static fetch
 * can't drive a login form, so its errors propagate. A NON-credentialed browse
 * falls back to a static fetch when the render service is unreachable: per-tenant
 * render only exists on render-capable tiers, so a starter tenant has no
 * `render-*` hostname/sidecar and must still read public/SPA pages statically
 * rather than failing against a non-existent backend.
 */
async function fetchPage(
  url: string,
  renderUrl: string | null,
  authCtx?: { businessId: string; auth: BrowseAuth },
  screenshot = false,
  debugBudget = 0
): Promise<{
  finalUrl: string;
  text: string;
  html: string;
  screenshotBase64?: string;
  debugActions?: DebugActionCapture[];
}> {
  if (renderUrl) {
    try {
      return await fetchViaRender(url, renderUrl, authCtx, screenshot, debugBudget);
    } catch (e) {
      // Credentialed browse can't fall back to a static fetch (no login),
      // so surface the error (incl. BrowseLoginError) to the caller.
      if (authCtx) throw e;
      // Non-credentialed: fall through to the static fetch below.
    }
  }
  return await fetchStatic(url);
}

/**
 * True when this tenant's shared AI spend (owner chat + SMS + AiFlows) has
 * crossed the period cap. The cap is the tier base ($5 starter / $10
 * otherwise) plus active purchased credit, the same effective cap image
 * generation and the SMS worker trip against. Fails OPEN on any read error,
 * a metering blip must never block a lead flow.
 */
async function aiFlowSpendOverCap(supabase: Supabase, businessId: string): Promise<boolean> {
  if (!AIFLOW_SPEND_METERING_ENABLED) return false;
  const spend = supabase as unknown as SpendSupabase;
  try {
    const periodStart = await resolveChatPeriodStart(spend, businessId);
    const spent = await readChatSpendMicros(spend, businessId, periodStart);
    const capMicros = await effectiveChatCapMicros(spend, businessId, CHAT_SPEND_CAP_MICROS);
    return spent >= capMicros;
  } catch {
    return false;
  }
}

/**
 * Meter one AiFlow model call (Gemini extraction or the legacy Rowboat
 * agent-pick) into the shared owner_chat_model_spend pool. Best-effort and
 * never throws, the reply/extraction already happened, so a metering failure
 * only under-counts the fuse. A retried run can re-meter the same call (there
 * is no per-step claim like the SMS worker's metered_at); the cap is a safety
 * fuse, not an invoice, so a rare over-count errs on the safe side.
 */
async function meterAiFlowSpend(
  supabase: Supabase,
  run: RunRow,
  surface: string,
  inputChars: number,
  outputChars: number,
  /** Exact billed cost from usageMetadata when available; overrides the estimate. */
  exactCostMicros: number | null = null,
  /** Ledger detail for gemini_spend_events (admin day/surface/model views). */
  ledger?: {
    promptTokens?: number;
    outputTokens?: number;
    pricingSource?: "exact" | "estimate" | "override";
  }
): Promise<void> {
  if (!AIFLOW_SPEND_METERING_ENABLED) return;
  try {
    const spend = supabase as unknown as SpendSupabase;
    const periodStart = await resolveChatPeriodStart(spend, run.business_id);
    const isExact = exactCostMicros !== null && exactCostMicros > 0;
    // No exact usageMetadata tokens, estimate from text length (~4 chars/token)
    // and price with the same per-model table as the exact path above. Pass the
    // fractional chars/4 (no per-side rounding) so geminiCostMicrosFromTokens'
    // single trailing Math.ceil rounds once, avoiding an overcount on short text.
    const costMicros = isExact
      ? exactCostMicros
      : geminiCostMicrosFromTokens(
          GEMINI_MODEL,
          Math.max(0, inputChars) / 4,
          Math.max(0, outputChars) / 4
        );
    // Same effective cap the pre-call gate uses (tier base + purchased
    // credit). The fuse trips when the running total crosses this number.
    const capMicros = await effectiveChatCapMicros(spend, run.business_id, CHAT_SPEND_CAP_MICROS);
    const { data, error } = await supabase.rpc("owner_chat_record_spend", {
      p_business_id: run.business_id,
      p_period_start: periodStart,
      p_cost_micros: costMicros,
      p_cap_micros: capMicros,
      // Ledger event params (observability only, the fuse math above is
      // untouched). Estimated turns carry their chars/4 token guesses so the
      // admin views stay comparable across pricing sources.
      p_model: GEMINI_MODEL,
      p_surface: `aiflow_${surface}`,
      p_prompt_tokens: Math.round(ledger?.promptTokens ?? Math.max(0, inputChars) / 4),
      p_output_tokens: Math.round(ledger?.outputTokens ?? Math.max(0, outputChars) / 4),
      p_pricing_source: ledger?.pricingSource ?? (isExact ? "exact" : "estimate")
    });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as
      | { fuse_newly_tripped?: boolean }
      | null
      | undefined;
    if (row?.fuse_newly_tripped) {
      await telemetryRecord(supabase, "ai_flow_spend_cap_tripped", {
        run_id: run.id,
        business_id: run.business_id,
        surface
      });
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_spend_cap_tripped",
        message: `Shared AI spend cap reached (${surface}); further extractions will fail until the period resets`,
        payload: { run_id: run.id, flow_id: run.flow_id, surface, cost_micros: costMicros }
      });
    }
  } catch (e) {
    console.error("meterAiFlowSpend", e);
  }
}

/**
 * Max attempts (1 initial + retries) for a transient Gemini response. Clamped to
 * a finite 1..5: a bad/non-finite env var (e.g. "Infinity" or unparseable) must
 * never become an unbounded loop bound that spins on a persistently-failing call
 * and blocks the worker on that run.
 */
const GEMINI_MAX_ATTEMPTS = (() => {
  const raw = Number(Deno.env.get("AIFLOW_GEMINI_MAX_ATTEMPTS") ?? 3);
  return Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : 3;
})();

/**
 * POST with bounded retry on TRANSIENT upstream failures (HTTP 429 / 5xx, and a
 * fetch that throws, a network blip). Exponential backoff with jitter
 * (~0.5s, ~1s, …). Returns the last response (even if not ok) so the caller's
 * existing `!res.ok` handling still applies; a permanent 4xx (≠429) returns
 * immediately without retrying. Best-effort: never throws on its own beyond a
 * final rethrow of the underlying fetch error.
 */
async function fetchWithTransientRetry(url: string, init: RequestInit): Promise<Response> {
  const attempts = GEMINI_MAX_ATTEMPTS;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, init);
      const transient = res.status === 429 || res.status >= 500;
      if (res.ok || !transient || attempt === attempts) return res;
      // Drain the body so the connection can be reused before we back off.
      await res.text().catch(() => {});
    } catch (e) {
      lastErr = e;
      if (attempt === attempts) throw e;
    }
    // Exponential backoff with jitter: ~500ms, ~1000ms, ~2000ms, …
    const backoffMs = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }
  // Unreachable in practice (the loop returns/throws), but satisfies the type.
  if (lastErr) throw lastErr;
  return await fetch(url, init);
}

/**
 * One spend-gated Gemini JSON call, the shared engine room for extract_text /
 * browse extraction AND classify. Returns the response text, or null when no
 * API key is configured (callers fail open with their own fallback). Throws
 * SpendCapError when the shared AI budget is exhausted.
 */
async function geminiJsonForPrompt(
  supabase: Supabase,
  run: RunRow,
  prompt: string,
  surface: string
): Promise<string | null> {
  const apiKey = Deno.env.get("GOOGLE_API_KEY") ?? "";
  if (!apiKey) return null;
  // Spend gate: AiFlow model calls bill per token into the shared pool, so an
  // exhausted budget blocks the Gemini call (throws SpendCapError → run fails).
  if (await aiFlowSpendOverCap(supabase, run.business_id)) {
    throw new SpendCapError(
      "the shared AI budget for this billing period is used up; extraction is paused until it resets"
    );
  }
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=` +
    encodeURIComponent(apiKey);
  // Inner retry/backoff for TRANSIENT upstream errors (429 / 5xx, Gemini
  // "model overloaded" returns 503). A single 503 used to bubble straight out
  // and burn a whole run-level retry, and an overloaded window could dead-letter
  // a run AFTER an irreversible earlier step (e.g. a lead already accepted on
  // Clever), orphaning it. Riding out a brief overload here avoids that. A 4xx
  // (other than 429) is permanent, so it fails fast without retrying.
  //
  // Structured extraction/classify needs no chain-of-thought, and Gemini 3
  // thinking tokens BILL as output: "minimal" keeps the spend on the answer
  // (same posture as knowledge lookups). geminiTextGenerationConfig sends
  // thinkingLevel on Gemini 3 and the mapped thinkingBudget on 2.5, and
  // omits temperature on Gemini 3 (Google's default; temperature 0 used to
  // pin these draws). Which thinkingLevel values a model accepts varies
  // within the family (live-verified 2026-08-14: gemini-3.7-flash 400s on
  // "minimal" while 3.5-flash-lite accepts it), so a thinking-level 400
  // retries once at "low" instead of failing the run. Lockstep with
  // isThinkingLevelRejection in src/lib/gemini-generate-content.ts.
  const requestInit = (thinkingLevel: "minimal" | "low" | null): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: geminiTextGenerationConfig({
        model: GEMINI_MODEL,
        temperature: 0,
        responseMimeType: "application/json",
        thinkingLevel
      })
    })
  });
  let res = await fetchWithTransientRetry(url, requestInit("minimal"));
  if (!res.ok && res.status === 400) {
    const errText = await res.text().catch(() => "");
    if (/thinking[\s_-]?(level|config)/i.test(errText)) {
      res = await fetchWithTransientRetry(url, requestInit("low"));
    }
  }
  if (!res.ok) throw new Error(`gemini ${res.status}`);
  const body = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
    };
  };
  const text = geminiAnswerText(body.candidates?.[0]?.content?.parts);
  // Prefer the EXACT billed tokens from usageMetadata: thinking tokens are
  // billed as output but invisible in the candidate text, and the configured
  // model may not be flash-lite, both made the chars/4 estimate undercount.
  const um = body.usageMetadata;
  const promptTokens = Number(um?.promptTokenCount ?? 0);
  const outputTokens =
    Number(um?.candidatesTokenCount ?? 0) + Number(um?.thoughtsTokenCount ?? 0);
  const exactCostMicros =
    Number.isFinite(promptTokens) && Number.isFinite(outputTokens) &&
    promptTokens + outputTokens > 0
      ? geminiCostMicrosFromTokens(GEMINI_MODEL, promptTokens, outputTokens)
      : null;
  await meterAiFlowSpend(
    supabase,
    run,
    surface,
    prompt.length,
    text.length,
    exactCostMicros,
    exactCostMicros !== null ? { promptTokens, outputTokens, pricingSource: "exact" } : undefined
  );
  return text;
}

/** Gemini structured extraction; empty map when no API key (regex fallback covers it). */
async function extractFields(
  supabase: Supabase,
  run: RunRow,
  fields: ExtractField[],
  pageText: string,
  promptSuffix?: string
): Promise<Record<string, string>> {
  const base = buildExtractionPrompt(fields, pageText);
  const prompt = promptSuffix ? `${base}\n\n${promptSuffix}` : base;
  const text = await geminiJsonForPrompt(supabase, run, prompt, "extract");
  if (text === null) return {};
  return parseExtractionJson(text, fields);
}

/**
 * extract_text / browse / email extraction plus the empty-answer recovery.
 * The self-name retry stays on extractFields: it already has its own hint
 * and must not map the raw lead over a name it is trying to correct.
 */
function compiledDb(supabase: Supabase): Parameters<typeof applyCompiledExtraction>[0] {
  return supabase as unknown as Parameters<typeof applyCompiledExtraction>[0];
}

function compiledPhoneCountry(scope: Scope): PhoneCountryPin {
  if (scope.phoneCountry === "MX") return "MX";
  if (scope.phoneCountry === "US") return "US";
  return "unset";
}

function compiledCacheOf(scope: Scope): CompileCache {
  if (!scope.compiledCache) scope.compiledCache = {};
  return scope.compiledCache;
}

async function extractFieldsOrRecover(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  fields: ExtractField[],
  pageText: string
): Promise<Record<string, string>> {
  const modelRan = (Deno.env.get("GOOGLE_API_KEY") ?? "").trim().length > 0;
  const step = scope.compiledStep;
  const cache = compiledCacheOf(scope);
  // A proven plan answers this step without a model call. A miss, a schema
  // change, or a database error falls through to Gemini.
  if (!scope.testMode && step && scope.definition) {
    try {
      const compiled = await applyCompiledExtraction(compiledDb(supabase), cache, {
        businessId: run.business_id,
        flowId: run.flow_id,
        definition: scope.definition,
        stepId: step.id,
        stepType: step.type,
        sourceText: pageText,
        fields,
        phoneCountry: compiledPhoneCountry(scope)
      });
      if (compiled.hit) return compiled.values;
    } catch (err) {
      console.error("compiled extract failed open", err instanceof Error ? err.message : err);
    }
  }
  const started = Date.now();
  const first = await extractFields(supabase, run, fields, pageText);
  const recovered = await recoverEmptyExtraction(
    fields,
    first,
    { modelRan, trigger: scope.trigger, sourceText: pageText },
    () => extractFields(supabase, run, fields, pageText, EMPTY_EXTRACT_RETRY_HINT)
  );
  if (modelRan && !scope.testMode && step && scope.definition) {
    const output: Record<string, string> = {};
    for (const field of fields) {
      output[field.name] = postProcessExtractedField(field.name, recovered.values[field.name] ?? "", pageText, {
        defaultCountry: scope.phoneCountry
      });
    }
    try {
      await recordCompiledSample(compiledDb(supabase), cache, {
        businessId: run.business_id,
        flowId: run.flow_id,
        runId: run.id,
        definition: scope.definition,
        stepId: step.id,
        stepType: step.type,
        sourceText: pageText,
        output,
        phoneCountry: compiledPhoneCountry(scope),
        llmMs: Date.now() - started
      });
    } catch (err) {
      console.error("compiled extract sample failed", err instanceof Error ? err.message : err);
    }
  }
  if (recovered.filled.length > 0) {
    appendActionTaken(
      scope,
      `filled ${recovered.filled.join(", ")} from the raw lead because the extract came back empty`
    );
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "info",
      event: "ai_flow_extract_raw_fallback",
      message: `Extract came back empty; filled ${recovered.filled.join(", ")} from the raw lead`,
      payload: { run_id: run.id, flow_id: run.flow_id, fields: recovered.filled }
    });
  }
  return recovered.values;
}

/**
 * Live lookups for the retired-box gate, wired to the worker's service-role
 * client. The src/lib/db helpers (getVpsInventoryByVmId,
 * listBusinessesByHostingerVpsId) are Next.js modules and cannot be imported
 * from Deno, so the queries are spelled out here against the same tables.
 */
function retiredBoxLiveLookups(supabase: Supabase): RetiredBoxLookups {
  return {
    getVpsInventoryByVmId: async (vmId) => {
      const { data, error } = await supabase
        .from("vps_inventory")
        .select("state, never_renew")
        .eq("vm_id", vmId)
        .maybeSingle();
      if (error) throw new Error(`retired_box_gate: vps_inventory lookup failed: ${error.message}`);
      return (data as { state: string; never_renew: boolean } | null) ?? null;
    },
    listBusinessesByHostingerVpsId: async (vpsId) => {
      const { data, error } = await supabase
        .from("businesses")
        .select("id")
        .eq("hostinger_vps_id", vpsId);
      if (error) throw new Error(`retired_box_gate: businesses lookup failed: ${error.message}`);
      return (data ?? []) as unknown[];
    }
  };
}

/**
 * Retired-box gate for a classify step that just decided email_kind or
 * decide_now_kind: when every Hostinger server ID named in the triggering
 * email's subject/body is a dead box, force the value to automated_notice
 * so notify_owner never fires for silenced mail and the HQ/Automated
 * organize path still runs. Returns the (possibly overwritten) choice. A
 * choice already at automated_notice, or a saveAs other than email_kind /
 * decide_now_kind, passes through untouched.
 */
async function classifyChoiceAfterRetiredBoxGate(
  supabase: Supabase,
  scope: Scope,
  action: Extract<StepAction, { kind: "classify" }>,
  choice: string
): Promise<string> {
  if (action.saveAs !== "email_kind" && action.saveAs !== "decide_now_kind") return choice;
  if (choice === "automated_notice") return choice;
  const subject = typeof scope.trigger.subject === "string" ? scope.trigger.subject : "";
  const silenced = await shouldSilenceRetiredBoxMail(
    subject,
    resolveRetiredBoxGateText(scope.trigger.newestText, action.text),
    retiredBoxLiveLookups(supabase),
    scope.trigger.from
  );
  return silenced ? "automated_notice" : choice;
}

/**
 * Platform intent for a flow classify step (NCPO brief, Brian Dec 4 audit
 * pt1418u): the flow's own choice is untouched, but the shared inbound
 * intent is exposed as the __intent var so flows can branch on it, and
 * when the platform intent is opt_out the platform opt out is written
 * even when the flow only tags the lead "passed" (Hannah Fagerstrom:
 * "Stop. " classified not_interested, never opted out). Read-only signal
 * plus the opt-out write; never fails the classify step. Returns the
 * __intent value for the step result.
 */
async function recordFlowPlatformIntent(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  text: string
): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) return "other";
  // SMS only: an email body saying "stop emailing me" is not an SMS
  // opt out. A missing channel is treated as SMS for older runs that
  // never stamped one; email and voice triggers set their own channel.
  const channel = typeof scope.trigger.channel === "string" ? scope.trigger.channel : "";
  if (channel !== "sms" && channel !== "") return "other";
  try {
    // Deterministic fast path first: a bare stop needs no model call.
    if (fastPathInboundIntent(trimmed)?.intent === "opt_out") {
      await writeFlowPlatformOptOut(supabase, run, scope, trimmed);
      return "opt_out";
    }
    const base = (
      Deno.env.get("AIFLOW_PLATFORM_URL") ??
      Deno.env.get("NEXT_PUBLIC_APP_URL") ??
      ""
    )
      .trim()
      .replace(/\/$/, "");
    const resolved = await resolveInboundIntent({
      platformBaseUrl: base,
      bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
      businessId: run.business_id,
      text: trimmed,
      sourceId: run.id
    });
    if (!resolved) return "other";
    if (resolved.intent === "opt_out") {
      await writeFlowPlatformOptOut(supabase, run, scope, trimmed);
      return "opt_out";
    }
    if (resolved.intent === "needs_review") {
      await insertFlowIntentNotice(supabase, run, scope, trimmed);
      return "other";
    }
    return resolved.intent;
  } catch (err) {
    console.error("flow platform intent failed", err);
    return "other";
  }
}

/** The sender's phone for the platform opt-out write, or "" when unknown. */
function flowTriggerPhone(scope: Scope): string {
  return typeof scope.trigger.from === "string" ? scope.trigger.from.trim() : "";
}

/**
 * Write the platform opt out for a flow-classified opt_out text: the
 * carrier opt-out row plus the do-not-contact flag and its sweeps. Only
 * for a phone sender; anything else has no number to opt out.
 */
async function writeFlowPlatformOptOut(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  text: string
): Promise<void> {
  const from = flowTriggerPhone(scope);
  if (!from.startsWith("+")) return;
  try {
    const { error: optErr } = await supabase.rpc("sms_set_opt_out", {
      p_business_id: run.business_id,
      p_sender_e164: from,
      p_kind: "stop"
    });
    if (optErr) {
      console.error("flow platform intent opt-out rpc", optErr.message);
      return;
    }
    const applied = await applyDoNotContact(supabase, {
      businessId: run.business_id,
      phoneE164: from,
      source: "sms",
      sourceId: run.id,
      quote: text,
      reason: "asked not to be contacted"
    });
    if (!applied.ok) {
      console.error("flow platform intent dnc apply failed");
      return;
    }
    // A flow-classified opt-out used to silence the contact with no owner
    // alert and no dashboard row, unlike the review and webhook stop
    // paths. Write the same dashboard notice the webhook stop path
    // writes, only when the flag was newly applied (a repeat opt-out
    // does not re-notify). The cross-channel SMS/email leg lives in the
    // Next.js review route and is not reachable from this worker.
    if (!applied.already) {
      const who = applied.displayName?.trim() || from;
      await insertDashboardNotice(supabase, {
        businessId: run.business_id,
        phoneE164: from,
        contactName: applied.displayName,
        quote: clipQuote(text),
        summary: `${who} asked not to be contacted (${clipQuote(text)})`,
        stoppedFlowNames: applied.stoppedFlowNames,
        source: "sms"
      });
    }
  } catch (err) {
    console.error("flow platform intent opt-out failed", err);
  }
}

/** Dashboard row when the platform intent could not be settled. */
async function insertFlowIntentNotice(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  text: string
): Promise<void> {
  const from = flowTriggerPhone(scope);
  if (!from.startsWith("+")) return;
  try {
    await insertInboundIntentNotice({
      client: supabase,
      businessId: run.business_id,
      phoneE164: from,
      contactName: null,
      quote: text,
      summary: needsReviewOwnerAlert({ name: from, quote: text }),
      intent: "needs_review",
      sourceId: run.id
    });
  } catch (err) {
    console.error("flow platform intent notice failed", err);
  }
}

/** The classify subject: the step's own text, else the newest inbound text. */
function flowClassifySubjectText(scope: Scope, actionText: unknown): string {
  if (typeof actionText === "string" && actionText.trim()) return actionText;
  return typeof scope.trigger.newestText === "string" ? scope.trigger.newestText : "";
}

/**
 * classify step: decide which of the author's categories the message means,
 * writing the winner into vars[saveAs] so a branch can fork on it. Sentinel
 * inputs were pre-resolved by the planner (no model call); a missing API key
 * or an unusable model response resolves to the reserved "unclear" fallback,
 * the flow's unclear arm handles it, never a crash.
 */
async function classifyStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "classify" }>
): Promise<StepOutcome> {
  if (action.resolved !== undefined) {
    const gated = await classifyChoiceAfterRetiredBoxGate(supabase, scope, action, action.resolved);
    scope.vars[action.saveAs] = gated;
    const platformIntent = await recordFlowPlatformIntent(
      supabase,
      run,
      scope,
      flowClassifySubjectText(scope, action.text)
    );
    scope.vars["__intent"] = platformIntent;
    return {
      kind: "ok",
      result: {
        [action.saveAs]: gated,
        pre_resolved: true,
        __intent: platformIntent,
        ...(gated !== action.resolved ? { retired_box_gate: true } : {})
      }
    };
  }
  // Cheap model skip: a retired-box expiry is already decided by the
  // deterministic gate, so never burn a classify call on it. The gate reads
  // the same subject/body the model would, so the skip cannot change the
  // outcome versus the post-write overwrite above.
  if (action.saveAs === "email_kind" || action.saveAs === "decide_now_kind") {
    const subject = typeof scope.trigger.subject === "string" ? scope.trigger.subject : "";
    if (
      await shouldSilenceRetiredBoxMail(
        subject,
        resolveRetiredBoxGateText(scope.trigger.newestText, action.text),
        retiredBoxLiveLookups(supabase),
        scope.trigger.from
      )
    ) {
      scope.vars[action.saveAs] = "automated_notice";
      return {
        kind: "ok",
        result: { [action.saveAs]: "automated_notice", retired_box_gate: true }
      };
    }
  }
  let parsed = CLASSIFY_UNCLEAR;
  const step = scope.compiledStep;
  const cache = compiledCacheOf(scope);
  let compiledHit = false;
  if (!scope.testMode && step && scope.definition) {
    try {
      const compiled = await applyCompiledClassify(compiledDb(supabase), cache, {
        businessId: run.business_id,
        flowId: run.flow_id,
        definition: scope.definition,
        stepId: step.id,
        stepType: step.type,
        sourceText: action.text,
        categories: action.categories,
        saveAs: action.saveAs,
        phoneCountry: compiledPhoneCountry(scope)
      });
      if (compiled.hit) {
        compiledHit = true; // pragma: allowlist secret
        parsed = compiled.category;
      }
    } catch (err) {
      console.error("compiled classify failed open", err instanceof Error ? err.message : err);
    }
  }
  if (!compiledHit) {
    let text: string | null;
    const started = Date.now();
    try {
      text = await geminiJsonForPrompt(
        supabase,
        run,
        buildClassifyPrompt(action.categories, action.text, action.question),
        "classify"
      );
    } catch (e) {
      // An exhausted shared AI budget is a permanent, owner-actionable state
      // for this period, fail the run instead of retrying into the cap.
      if (e instanceof SpendCapError) return { kind: "fail", error: `classify: ${e.message}` };
      throw e;
    }
    parsed = text === null ? CLASSIFY_UNCLEAR : parseClassifyChoice(text, action.categories);
    if (text !== null && !scope.testMode && step && scope.definition) {
      try {
        await recordCompiledSample(compiledDb(supabase), cache, {
          businessId: run.business_id,
          flowId: run.flow_id,
          runId: run.id,
          definition: scope.definition,
          stepId: step.id,
          stepType: step.type,
          sourceText: action.text,
          output: { [action.saveAs]: parsed },
          phoneCountry: compiledPhoneCountry(scope),
          llmMs: Date.now() - started
        });
      } catch (err) {
        console.error("compiled classify sample failed", err instanceof Error ? err.message : err);
      }
    }
  }
  // The inbox guard scans the current message only (trigger.newestText is
  // the newest subject plus body), never action.text: that is the classify
  // window with prior-thread context and attachment names, which could
  // trigger or veto the rescue for the newest message. No newestText, no
  // rescue.
  const choice = choiceAfterInboxClassifyGuard(
    choiceAfterOutreachReplyGuard(parsed, action.categories, action.text),
    action.categories,
    inboxClassifyGuardText(scope.trigger.newestText)
  );
  scope.vars[action.saveAs] = choice;
  const platformIntent = await recordFlowPlatformIntent(
    supabase,
    run,
    scope,
    flowClassifySubjectText(scope, action.text)
  );
  scope.vars["__intent"] = platformIntent;
  return { kind: "ok", result: { [action.saveAs]: choice, __intent: platformIntent } };
}

/** Max bytes for a generate_image edit source (matches the coworker tools). */
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;

const INPUT_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const INPUT_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp"
};

/**
 * Resolve a generate_image edit source to raw bytes. Accepted forms, ALL
 * platform-controlled (never an arbitrary URL, so no SSRF surface):
 *   - `email-attachments:<inbound/...>`, an inbound tenant-mailbox
 *     attachment (path written by the platform into the trigger context);
 *   - a generated-images path `<businessId>/<uuid>.<ext>` for THIS business
 *     (a prior generation or a stored inbound MMS photo);
 *   - an https URL on our own Supabase host (a signed URL an earlier
 *     generate_image step saved) or on Telnyx's media CDN ({{trigger.image}}
 *     from an inbound MMS).
 * Returns null (with a reason) on anything else, oversize, or a fetch miss.
 */
async function resolveFlowInputImage(
  supabase: Supabase,
  businessId: string,
  ref: string,
  /**
   * The run's own platform-written {{trigger.image}} value. An
   * `email-attachments:` ref is accepted ONLY when it matches this exactly,
   * the platform wrote it into the run context for THIS tenant's inbound
   * mail, so no DB lookup (and no enqueue-vs-log race) is needed, and a
   * crafted literal path to another tenant's attachment reads nothing.
   */
  trustedTriggerImage: string
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const finish = (bytes: Uint8Array, mimeType: string) => {
    if (bytes.length === 0 || bytes.length > MAX_INPUT_IMAGE_BYTES) return null;
    return INPUT_IMAGE_TYPES.has(mimeType) ? { bytes, mimeType } : null;
  };

  // Inbound tenant-mailbox attachment. The path carries no business prefix,
  // so tenancy comes from the run context itself: the ref must be the exact
  // value the platform wrote into THIS run's {{trigger.image}} when the
  // tenant's own mailbox received the mail. A crafted literal ref to another
  // tenant's (message-id-derived, guessable) path reads nothing, and there
  // is no dependency on the email_log write landing before the run starts.
  if (ref.startsWith("email-attachments:")) {
    if (ref !== trustedTriggerImage) return null;
    const path = ref.slice("email-attachments:".length);
    if (!path.startsWith("inbound/")) return null;
    const { data, error } = await supabase.storage.from("email-attachments").download(path);
    if (error || !data) return null;
    const bytes = new Uint8Array(await data.arrayBuffer());
    const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    return finish(bytes, data.type || INPUT_MIME_BY_EXT[ext] || "");
  }

  // Bare generated-images path for THIS business.
  const pathMatch = /^([0-9a-f-]{36})\/([0-9a-f-]{36})\.(png|jpg|jpeg|webp)$/i.exec(ref);
  if (pathMatch) {
    if (pathMatch[1].toLowerCase() !== businessId.toLowerCase()) return null;
    const { data, error } = await supabase.storage.from(GENERATED_IMAGES_BUCKET).download(ref);
    if (error || !data) return null;
    const bytes = new Uint8Array(await data.arrayBuffer());
    return finish(bytes, data.type || INPUT_MIME_BY_EXT[pathMatch[3].toLowerCase()]);
  }

  // https URL: only our own Supabase host (signed URLs we minted) or the
  // Telnyx media CDN (inbound MMS attachments from the verified webhook).
  let parsed: URL;
  try {
    parsed = new URL(ref);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const ownHost = (() => {
    try {
      return new URL(Deno.env.get("SUPABASE_URL") ?? "").hostname;
    } catch {
      return "";
    }
  })();
  const telnyxHost =
    parsed.hostname === "telnyx.com" || parsed.hostname.endsWith(".telnyx.com");
  if (!(telnyxHost || (ownHost && parsed.hostname === ownHost))) return null;
  // An own-host signed URL must additionally point at an object THIS run may
  // read: this business's generated-images prefix. (Email attachments are
  // deliberately NOT accepted in URL form, they go through the
  // `email-attachments:` ref above, which verifies tenancy via email_log.)
  // Without this, a signed URL for another tenant's object on the same
  // project host would pass the host check.
  if (!telnyxHost) {
    const objMatch = /^\/storage\/v1\/object\/(?:sign|authenticated|public)\/([^/]+)\/(.+)$/.exec(
      parsed.pathname
    );
    if (!objMatch) return null;
    const bucket = objMatch[1];
    const objectPath = decodeURIComponent(objMatch[2]);
    const allowed =
      bucket === GENERATED_IMAGES_BUCKET &&
      objectPath.toLowerCase().startsWith(`${businessId.toLowerCase()}/`);
    if (!allowed) return null;
  }
  try {
    // NEVER follow redirects: a permitted first hop must not be able to
    // bounce the fetch to an internal/metadata endpoint (SSRF). Telnyx media
    // and our own signed URLs serve bytes directly; any 3xx is a refusal.
    const res = await fetch(ref, { redirect: "manual" });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = parsed.pathname.slice(parsed.pathname.lastIndexOf(".") + 1).toLowerCase();
    return finish(bytes, contentType || INPUT_MIME_BY_EXT[ext] || "");
  } catch {
    return null;
  }
}

/** Chunked base64 for input images (btoa on a giant string blows the stack). */
function inputImageBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * generate_image step: spend-gated Gemini image generation (or editing, when
 * inputImage is set). Uploads the image to the private generated-images
 * bucket, signs a 32-day URL into vars[saveAs] (consumed by send_sms
 * mediaUrlVar / send_email bodies; the TTL outlives the 30-day max deferral),
 * and meters the flat per-image price into the shared AI budget. A missing
 * API key or an empty model response FAILS the step (unlike extraction there
 * is no fallback that can stand in for an image). AiFlow runs are exempt from
 * the conversational per-session image limit, flows are owner-authored and
 * explicitly enabled.
 */
async function generateImageStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "generate_image" }>
): Promise<StepOutcome> {
  const apiKey = Deno.env.get("GOOGLE_API_KEY") ?? Deno.env.get("GEMINI_API_KEY") ?? "";
  if (!apiKey) {
    return { kind: "fail", error: "generate_image: no AI key is configured on this deployment" };
  }
  // Hard budget gate WITH headroom for this image's flat price (parity with
  // the coworker image tools): images are the priciest single model call,
  // there is no local fallback to degrade to, and the charge must never push
  // the business past the cap. The cap is tier-aware ($5 starter / $10
  // otherwise) plus active purchased credits, the same effective cap
  // getChatSpendSnapshotForBusiness gives the dashboard/SMS tools, so the
  // surfaces can never disagree on whether a tenant may generate. Fails OPEN
  // on a read error like aiFlowSpendOverCap, a metering blip must never
  // block a lead flow.
  const flatCostMicros = IMAGE_COST_MICROS[GEMINI_IMAGE_MODEL] ?? DEFAULT_IMAGE_COST_MICROS;
  if (AIFLOW_SPEND_METERING_ENABLED) {
    let overCap = false;
    try {
      const spend = supabase as unknown as SpendSupabase;
      const periodStart = await resolveChatPeriodStart(spend, run.business_id);
      const spent = await readChatSpendMicros(spend, run.business_id, periodStart);
      const capMicros = await effectiveChatCapMicros(spend, run.business_id, CHAT_SPEND_CAP_MICROS);
      overCap = spent + flatCostMicros > capMicros;
    } catch {
      overCap = false;
    }
    if (overCap) {
      // A permanent, owner-actionable state for this period, fail the run
      // now (like classify/extraction) instead of retrying into the cap.
      return {
        kind: "fail",
        error:
          "generate_image: the shared AI budget for this billing period is used up; " +
          "image generation is paused until it resets"
      };
    }
  }

  // Editing mode: resolve the source image BEFORE the (billed) model call.
  // An unresolvable reference FAILS the step, silently generating from
  // scratch instead of editing the owner's chosen photo would be worse.
  let inputImage: { bytes: Uint8Array; mimeType: string } | null = null;
  if (action.inputImage) {
    const trustedTriggerImage =
      typeof scope.trigger?.image === "string" ? scope.trigger.image : "";
    inputImage = await resolveFlowInputImage(
      supabase,
      run.business_id,
      action.inputImage,
      trustedTriggerImage
    );
    if (!inputImage) {
      return {
        kind: "fail",
        error:
          "generate_image: the source image could not be loaded (missing, expired, " +
          "oversized, or not an accepted image type/source)"
      };
    }
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(GEMINI_IMAGE_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  // fetchWithTransientRetry already rides out 429/5xx blips INSIDE this call.
  // Anything still failing after that is treated as permanent for the run:
  // images are the priciest single model call, and a run-loop retry would
  // call (and bill) Gemini again per attempt, fail the step instead.
  let res: Response;
  try {
    res = await fetchWithTransientRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: action.prompt },
              ...(inputImage
                ? [
                    {
                      inlineData: {
                        mimeType: inputImage.mimeType,
                        data: inputImageBase64(inputImage.bytes)
                      }
                    }
                  ]
                : [])
            ]
          }
        ],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
      })
    });
  } catch (e) {
    return {
      kind: "fail",
      error: `generate_image: the image service could not be reached (${
        e instanceof Error ? e.message : String(e)
      })`
    };
  }
  if (!res.ok) return { kind: "fail", error: `generate_image: gemini ${res.status}` };
  type ImageResponse = {
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
    };
  };
  let body: ImageResponse;
  try {
    body = (await res.json()) as ImageResponse;
  } catch {
    // A 200 with an unreadable body was still billed by Google, fail the
    // step rather than let a retry bill again.
    return { kind: "fail", error: "generate_image: unreadable model response" };
  }
  const inline = (body.candidates?.[0]?.content?.parts ?? []).find(
    (p) => typeof p?.inlineData?.data === "string" && p.inlineData.data.length > 0
  )?.inlineData;
  if (!inline?.data) {
    // Google still bills an image-less response (thinking/text-only) by its
    // token usage, meter that before failing, mirroring the coworker tools.
    const um = body.usageMetadata;
    const promptTokens = Number(um?.promptTokenCount ?? 0);
    const outputTokens =
      Number(um?.candidatesTokenCount ?? 0) + Number(um?.thoughtsTokenCount ?? 0);
    if (
      Number.isFinite(promptTokens) &&
      Number.isFinite(outputTokens) &&
      promptTokens + outputTokens > 0
    ) {
      await meterAiFlowSpend(
        supabase,
        run,
        "generate_image",
        0,
        0,
        geminiCostMicrosFromTokens(GEMINI_MODEL, promptTokens, outputTokens),
        { promptTokens, outputTokens, pricingSource: "exact" }
      );
    }
    return { kind: "fail", error: "generate_image: the model returned no image" };
  }

  const mimeType = inline.mimeType && inline.mimeType.length > 0 ? inline.mimeType : "image/png";
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
  const bytes = Uint8Array.from(atob(inline.data), (c) => c.charCodeAt(0));
  // Store/sign failures also FAIL the step (not throw): a run-loop retry
  // would regenerate, and rebill, the image, and each failed attempt would
  // strand another object in the bucket.
  const path = `${run.business_id}/${crypto.randomUUID()}.${ext}`;
  const { error: upErr } = await supabase.storage
    .from(GENERATED_IMAGES_BUCKET)
    .upload(path, new Blob([bytes], { type: mimeType }), { contentType: mimeType });
  if (upErr) {
    return { kind: "fail", error: `generate_image: upload failed: ${upErr.message}` };
  }

  const { data: signed, error: signErr } = await supabase.storage
    .from(GENERATED_IMAGES_BUCKET)
    .createSignedUrl(path, GENERATED_IMAGE_URL_TTL_S);
  if (signErr || !signed?.signedUrl) {
    return {
      kind: "fail",
      error: `generate_image: sign failed: ${signErr?.message ?? "no url"}`
    };
  }

  // Meter LAST, once the step can no longer fail (store + sign both done):
  // any earlier failure yields no usable image, and a thrown error here would
  // be retried, metering before the last failure point could bill twice for
  // one intended image. Google bills per generated image, the flat list
  // price, not token math.
  await meterAiFlowSpend(supabase, run, "generate_image", 0, 0, flatCostMicros, {
    pricingSource: "override"
  });

  scope.vars[action.saveAs] = signed.signedUrl;
  appendActionTaken(scope, "generated an image");
  return { kind: "ok", result: { vars: { [action.saveAs]: signed.signedUrl }, path } };
}

/** base64url-encode raw bytes (share tokens; no padding). */
function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Share links minted by flows live this long (mirrors the app-side default). */
const SHARE_DOCUMENT_TTL_DAYS = 30;

/**
 * share_document: validate the referenced business document, mint a
 * tokenized share link, then deliver it through the SAME machinery as
 * send_sms / send_email (opt-outs, monthly SMS reservation, logging all
 * apply). The eligibility re-check here is the AiFlow-side half of the
 * document-expiration guarantee: a document that expired (or was switched
 * to staff-only, or deleted) AFTER the flow was authored fails the step
 * loudly, with an owner notice, instead of silently sending a stale link.
 */
async function shareDocumentStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "share_document" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    appendActionTaken(
      scope,
      "skipped sharing the document, no valid recipient was extracted"
    );
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }

  const { data: doc, error: docError } = await supabase
    .from("business_documents")
    .select("id, title, audience, status, expires_at, mime_type")
    .eq("business_id", run.business_id)
    .eq("id", action.documentId)
    .maybeSingle();
  if (docError) throw new Error(`share_document: document read failed: ${docError.message}`);

  // Eligibility gate. Flow recipients are customers, so only ready,
  // client-audience, non-expired documents may go out.
  const expired =
    Boolean(doc?.expires_at) && Date.parse(doc!.expires_at as string) <= Date.now();
  const failReason = !doc
    ? "document_deleted"
    : doc.status !== "ready"
      ? "document_not_ready"
      : doc.audience === "staff"
        ? "document_staff_only"
        : expired
          ? "document_expired"
          : null;
  if (failReason) {
    const title = doc?.title ?? action.documentTitle ?? "a document";
    // Owner notice (best-effort, idempotent per run): a flow quietly
    // skipping its document share is exactly the silent-staleness failure
    // the expiration feature exists to prevent.
    try {
      await sendOwnerSms(
        supabase,
        run,
        failReason === "document_expired"
          ? `Your automation tried to share "${title}", but that document has expired, so nothing was sent. Update or replace it under Dashboard → Memory → Documents.`
          : `Your automation tried to share "${title}", but that document is ${
              failReason === "document_deleted"
                ? "no longer on file"
                : failReason === "document_staff_only"
                  ? "marked internal-only"
                  : "not ready"
            }, so nothing was sent. Review the flow under Dashboard → AiFlows.`,
        `aiflow-sharedoc:${run.id}:${index}`
      );
    } catch (e) {
      console.error("share_document owner notice failed", e);
    }
    return { kind: "fail", error: `share_document: ${failReason}` };
  }

  const appBase = (Deno.env.get("AIFLOW_PLATFORM_URL") ?? "").replace(/\/+$/, "");
  if (!appBase) {
    return { kind: "fail", error: "share_document: AIFLOW_PLATFORM_URL is not configured" };
  }

  const tokenBytes = new Uint8Array(32);
  crypto.getRandomValues(tokenBytes);
  const token = base64UrlEncode(tokenBytes);
  const expiresAt = new Date(
    Date.now() + SHARE_DOCUMENT_TTL_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  const { data: shareRow, error: insertError } = await supabase
    .from("business_document_shares")
    .insert({
      business_id: run.business_id,
      document_id: action.documentId,
      token_sha256: await sha256Hex(token),
      shared_with: action.to.slice(0, 200),
      channel: "flow",
      expires_at: expiresAt
    })
    .select("id")
    .single();
  if (insertError) {
    throw new Error(`share_document: share insert failed: ${insertError.message}`);
  }
  const shareId = (shareRow as { id: string }).id;
  const url = `${appBase}/api/public/docs/${token}`;
  if (action.saveAs) scope.vars[action.saveAs] = url;

  // A link the recipient never received must not stay live: on any
  // undelivered outcome the share is revoked (best-effort, it still dies
  // at its TTL if the revoke itself fails).
  const revokeUndelivered = async (): Promise<void> => {
    const { error: revokeError } = await supabase
      .from("business_document_shares")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", shareId);
    if (revokeError) {
      console.error("share_document: undelivered-share revoke failed", revokeError.message);
    }
  };

  // Place the link: explicit {{share_url}} token wins; otherwise append.
  const title = doc!.title as string;
  let body: string;
  if (action.message.includes(SHARE_URL_TOKEN)) {
    body = action.message.split(SHARE_URL_TOKEN).join(url);
  } else if (action.message) {
    body = `${action.message} ${url}`;
  } else {
    body = `Here is "${title}": ${url}`;
  }

  // A lead-facing email share is still outbound follow-up: a flagged
  // contact or a DNC tag skips the send and the share is revoked, like any
  // other undelivered outcome. The SMS leg rides sendSmsStep, which already
  // gates on the phone.
  if (
    action.via === "email" &&
    isLeadEmailAddress(scope, action.to) &&
    (await isContactEmailDoNotContact(supabase, run.business_id, action.to))
  ) {
    await revokeUndelivered();
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: DO_NOT_CONTACT_SKIP_REASON, to: action.to }
    };
  }

  const delivered =
    action.via === "email"
      ? await deliverFlowEmail(supabase, run, index, scope, {
          to: action.to,
          subject: `Document: ${title}`,
          body,
          attachScreenshot: false
        })
      : await sendSmsStep(supabase, run, index, scope, {
          kind: "send_sms",
          to: action.to,
          body
        });
  if (delivered.kind !== "ok" || delivered.skipped) {
    await revokeUndelivered();
    return delivered;
  }
  appendActionTaken(scope, `shared the document "${title}" with ${action.to}`);
  return {
    kind: "ok",
    result: {
      document: title,
      url,
      via: action.via,
      to: action.to,
      link_expires_at: expiresAt,
      ...(delivered.result ?? {})
    }
  };
}

/**
 * send_whatsapp: resolve the recipient (same roster/contact-ref semantics
 * as send_sms), then delegate delivery to the platform's internal
 * whatsapp-send endpoint, the Cloud API client, tenant token decryption,
 * 24h-window check, and template fallback all live in the Next app.
 * Policy skips (no WhatsApp connected, template still in Meta review)
 * come back as structured ok:false results and are recorded as honest
 * step skips with an owner-facing note, never run failures.
 */
/**
 * Drop flow-alert recipients who are on time off or outside their weekly
 * schedule. The account owner still receives it when they are the only
 * person left, and a teammate who was the only recipient falls back to the
 * owner number. A lookup failure throws so the run retries instead of
 * texting someone whose time off we could not read.
 */
async function filterFlowAlertPhones(
  supabase: Supabase,
  businessId: string,
  phones: readonly string[]
): Promise<{ recipients: string[]; ownerKeptDespiteTimeOff: boolean; fellBackToOwner: boolean }> {
  let availability;
  try {
    availability = await loadRosterAvailability(supabase, businessId, new Date());
  } catch (err) {
    throw new Error(
      `availability lookup failed (${err instanceof Error ? err.message : String(err)})`
    );
  }
  return flowAlertRecipients({
    roster: availability.roster,
    offIds: availability.offIds,
    clock: availability.clock,
    ownerE164: availability.ownerE164,
    recipients: phones
  });
}

/** True when the dashboard row landed or a text was accepted. */
async function alertClaimFailure(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  reason?: string
): Promise<boolean> {
  try {
    const result = await sendClaimByHandAlert(supabase, {
      businessId: run.business_id,
      runId: run.id,
      flowId: run.flow_id,
      trigger: scope.trigger,
      vars: scope.vars,
      ...(reason ? { reason } : {}),
      sendSms: (to, text) => deliverClaimAlertSms(supabase, run, to, text)
    });
    return result === "alerted";
  } catch (err) {
    console.error("claim by hand alert", err);
    return false;
  }
}

async function deliverClaimAlertSms(
  supabase: Supabase,
  run: RunRow,
  to: string,
  text: string
): Promise<{ ok: boolean }> {
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) return { ok: false };
  const body = prepareSmsBody(applyLeadAlertCategoryHeader(run.business_id, text));
  const send = await sendQuotaReservedSms(supabase, run.business_id, {
    apiKey: cfg.apiKey,
    messagingProfileId: cfg.profile,
    fromE164: cfg.from,
    toE164: to,
    text: body,
    idempotencyKey: `aiflow-claim-by-hand:${run.id}:${to}`
  }, { surface: "claim_alert" });
  if (!send.ok) return { ok: false };
  await logOutboundSms(supabase, run, {
    to,
    from: cfg.from || null,
    body,
    source: "owner_notify",
    telnyxMessageId: telnyxMessageIdFromBody(send.body)
  });
  return { ok: true };
}

async function sendWhatsAppStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "send_whatsapp" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    appendActionTaken(
      scope,
      action.skipReason === "no_teammate_named"
        ? "skipped the teammate WhatsApp message, no teammate was named at this point in the flow"
        : "skipped the WhatsApp message, no valid phone number was extracted"
    );
    const fallbackStatus = reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR);
    return {
      kind: "ok",
      skipped: true,
      result: {
        skipped: action.skipReason,
        ...(action.skipReason === "no_recipient_phone" &&
        (fallbackStatus === "not_found" || fallbackStatus === "ambiguous")
          ? {
              reminder_phone_fallback: fallbackStatus,
              owner_alerted: reminderPhoneVar(scope, REMINDER_PHONE_ALERTED_VAR) === "1"
            }
          : {})
      }
    };
  }
  // Reminder phone fallback (NCPO-134): same protection gate as
  // send_sms, including the opt-out / unreachable checks the normal
  // WhatsApp path does not run on an extracted number.
  if (action.reminderPhoneSource) {
    const blocked = await reminderPhoneFallbackBlockReason(
      supabase,
      run,
      action.to,
      action.reminderPhoneEmail,
      action.reminderPhoneLeadEmails
    );
    if (blocked !== null) {
      appendActionTaken(
        scope,
        "skipped the reminder WhatsApp message, the resolved number is not textable"
      );
      return {
        kind: "ok",
        skipped: true,
        result: { skipped: blocked, to: action.to, phone_source: action.reminderPhoneSource }
      };
    }
  }

  // Named-agent / var-named / contact-ref recipients: resolve the live number
  // and render the raw body, exactly like sendSmsStep.
  let toE164 = action.to;
  let bodyText = action.body;
  let dynamicAgentName: string | null = null;
  if (action.toAgentName) {
    const agent = await resolveAgentByName(supabase, run.business_id, action.toAgentName);
    if (!agent) {
      return {
        kind: "fail",
        error: `send_whatsapp: agent "${action.toAgentName}" is not on the active roster`
      };
    }
    toE164 = agent.phone;
    bodyText = renderTemplate(action.body, agentScope(scope, agent)).trim();
    if (!bodyText) {
      return { kind: "fail", error: "send_whatsapp: body is empty after templating" };
    }
  } else if (action.toAgentNameValue) {
    const agent = await resolveAgentByNameValue(
      supabase,
      run.business_id,
      action.toAgentNameValue
    );
    if (!agent) {
      return {
        kind: "fail",
        error: `send_whatsapp: "${action.toAgentNameValue}" did not resolve to exactly one active roster member`
      };
    }
    toE164 = agent.phone;
    dynamicAgentName = agent.name;
    bodyText = renderTemplate(action.body, agentScope(scope, agent)).trim();
    if (!bodyText) {
      return { kind: "fail", error: "send_whatsapp: body is empty after templating" };
    }
  } else if (action.toRef) {
    const resolved = await resolveContactRef(supabase, run.business_id, action.toRef);
    if (!resolved) {
      return {
        kind: "fail",
        error: `send_whatsapp: ${action.toRef.source} reference could not be resolved (removed or no phone)`
      };
    }
    toE164 = resolved.phone;
    bodyText = renderTemplate(
      action.body,
      action.toRef.source === "employee" ? agentScope(scope, resolved) : scope
    ).trim();
    if (!bodyText) {
      return { kind: "fail", error: "send_whatsapp: body is empty after templating" };
    }
  }

  // Never message ourselves (same extraction-grabbed-our-own-number guard as
  // send_sms), and with the same teammate exemption: on a small team the
  // owner's personal cell IS businesses.phone / the forward cell, so an
  // intentional hand-off to the teammate who claimed reaches a "self" number
  // legitimately. Declared agent recipients are teammates by construction; a
  // templated phone var is checked against the live roster. A roster read
  // error leaves this false and the stricter guard applies.
  const declaredAgentSend =
    Boolean(action.toAgentName) ||
    Boolean(action.toAgentNameValue) ||
    action.toRef?.source === "employee";
  const internalAgentSend =
    declaredAgentSend ||
    (await activeRosterMemberByPhone(supabase, run.business_id, toE164)) != null;
  // Contact-ref bodies are rendered in this function, after the planner.
  // Teammate WhatsApp keeps the internal vendor name.
  if (!internalAgentSend) {
    bodyText = textForLead(bodyText, true, overridesFromVars(scope.vars));
  }
  let redirectedToOwner = false;
  if (internalAgentSend) {
    const filtered = await filterFlowAlertPhones(supabase, run.business_id, [toE164]);
    const next = filtered.recipients[0] ?? "";
    if (!next) {
      appendActionTaken(scope, "skipped the teammate WhatsApp message, they are not available");
      return { kind: "ok", skipped: true, result: { skipped: "unavailable", to: toE164 } };
    }
    if (next !== toE164) {
      appendActionTaken(
        scope,
        `redirected the teammate WhatsApp message from ${toE164} to ${next}, the teammate is not available`
      );
      toE164 = next;
      redirectedToOwner = true;
    }
  }
  if (
    !internalAgentSend &&
    isSelfPhone(toE164, await businessSelfNumbers(supabase, run.business_id))
  ) {
    return {
      kind: "fail",
      error:
        "send_whatsapp: the recipient is the business's own number, an earlier step " +
        "extracted the business's contact info instead of the lead's"
    };
  }

  if (!internalAgentSend) {
    const stale = skipStaleCalendarReminder(scope, bodyText, undefined);
    if (stale) return stale;
  }

  // Same gate as send_sms: a lead who asked not to be contacted (flag or
  // DNC tag) is skipped, with the teammate exception. The check stands
  // before the delivery fetch, never after it.
  if (!internalAgentSend && (await isContactDoNotContact(supabase, run.business_id, toE164))) {
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: DO_NOT_CONTACT_SKIP_REASON, to: toE164 }
    };
  }

  const appUrl = (Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "").trim().replace(/\/$/, "");
  const bearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!appUrl || !bearer) {
    return { kind: "fail", error: "send_whatsapp: platform delivery is not configured" };
  }

  // Same three-forms-are-one rule as sendSmsStep: a roster number reached
  // through a templated `to` is a teammate too, so an out-of-window send picks
  // the owner-alert template rather than the lead follow-up one.
  const declaredTeammate =
    Boolean(action.toAgentName) ||
    Boolean(action.toAgentNameValue) ||
    action.toRef?.source === "employee";
  const rosterRecipient = declaredTeammate
    ? null
    : await activeRosterMemberByPhone(supabase, run.business_id, toE164);
  const isTeammate = declaredTeammate || redirectedToOwner || rosterRecipient != null;
  let res: Response;
  try {
    res = await fetch(`${appUrl}/api/internal/whatsapp-send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        // CSRF gate: src/proxy.ts allows server-to-server bearer POSTs only
        // when Origin matches NEXT_PUBLIC_APP_URL.
        Origin: appUrl
      },
      body: JSON.stringify({
        businessId: run.business_id,
        to: toE164,
        text: bodyText,
        // Teammate sends use the owner-alert template out of window; lead
        // sends use the follow-up template.
        audience: isTeammate ? "owner" : "contact"
      })
    });
  } catch (err) {
    // Transport blip: retryable.
    return {
      kind: "fail",
      error: `send_whatsapp: delivery endpoint unreachable (${(err as Error).message})`
    };
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: {
      ok?: boolean;
      via?: string;
      reason?: string;
      detail?: string;
    };
  } | null;
  if (!res.ok) {
    return { kind: "fail", error: `send_whatsapp: delivery endpoint answered ${res.status}` };
  }
  const result = payload?.data;
  if (!result?.ok) {
    const reason = result?.reason ?? "send_failed";
    if (reason === "not_connected") {
      appendActionTaken(
        scope,
        "skipped the WhatsApp message, WhatsApp is not connected under Integrations"
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "connection_inactive") {
      // A policy skip like not_connected, NOT a retryable failure: an
      // inactive/expired connection stays inactive until the owner
      // reconnects, so retrying the step just burns the retry budget
      // (Bugbot, PR #1116).
      appendActionTaken(
        scope,
        "skipped the WhatsApp message, the WhatsApp connection is inactive; reconnect it under Integrations"
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "template_not_approved") {
      appendActionTaken(
        scope,
        `skipped the WhatsApp message to ${toE164}, the recipient hasn't messaged recently ` +
          "and the message template is still in Meta review"
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "invalid_recipient") {
      return {
        kind: "fail",
        error: `send_whatsapp: recipient "${toE164}" is not a usable phone number`
      };
    }
    // send_failed: could be transient (Cloud API 5xx), retryable.
    return {
      kind: "fail",
      error: `send_whatsapp: delivery failed (${result?.detail ?? "unknown"})`
    };
  }

  appendActionTaken(
    scope,
    `sent a WhatsApp message to ${
      action.toAgentName ||
      dynamicAgentName ||
      action.toRef?.label ||
      rosterRecipient?.name ||
      toE164
    }` + (result.via === "template" ? " (via approved template, outside the 24h window)" : "")
  );
  return {
    kind: "ok",
    result: {
      to: toE164,
      via: result.via ?? "text",
      ...(action.reminderPhoneSource ? { phone_source: action.reminderPhoneSource } : {})
    }
  };
}

/**
 * Answer the Instagram comment that triggered the run, publicly or
 * privately. Bridged through the platform's internal endpoint because the
 * Graph client and the page token's decryption both need Node.
 *
 * Failure taxonomy, which matters here more than usual: Meta allows ONE
 * private reply per comment inside a 7-day window, so most refusals can
 * never succeed on a retry. The endpoint classifies them and only
 * "send_failed" comes back retryable. Anything else is reported as a skip
 * with Meta's own words, so a burned retry budget never turns into a
 * duplicate reply on the tenant's post.
 */
async function replyToCommentStep(
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "reply_to_comment" }>
): Promise<StepOutcome> {
  // Every owner-facing line below names the network. A Facebook comment flow
  // that says "Instagram is not connected" sends the owner to the wrong page.
  const network = action.platform === "facebook" ? "Facebook" : "Instagram";
  const label = action.replyMode === "public" ? "public reply" : "private reply";
  if (action.skipReason) {
    appendActionTaken(
      scope,
      `skipped the ${network} ${label}, this run was not started by a comment`
    );
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }

  const appUrl = (Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "").trim().replace(/\/$/, "");
  const bearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!appUrl || !bearer) {
    return { kind: "fail", error: "reply_to_comment: platform delivery is not configured" };
  }

  let res: Response;
  try {
    res = await fetch(`${appUrl}/api/internal/comment-reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        // CSRF gate: src/proxy.ts allows server-to-server bearer POSTs only
        // when Origin matches NEXT_PUBLIC_APP_URL.
        Origin: appUrl
      },
      body: JSON.stringify({
        businessId: run.business_id,
        commentId: action.commentId,
        text: action.body,
        mode: action.replyMode,
        platform: action.platform,
        // The Page the comment was left on, so the endpoint routes to the
        // connection that owns it instead of the business's first one.
        ...(action.pageId ? { pageId: action.pageId } : {}),
        ...(action.instagramAccountId
          ? { instagramAccountId: action.instagramAccountId }
          : {})
      })
    });
  } catch (err) {
    // Transport blip: retryable.
    return {
      kind: "fail",
      error: `reply_to_comment: delivery endpoint unreachable (${(err as Error).message})`
    };
  }
  if (!res.ok) {
    return { kind: "fail", error: `reply_to_comment: delivery endpoint answered ${res.status}` };
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: { ok?: boolean; id?: string | null; reason?: string; detail?: string };
  } | null;
  const result = payload?.data;
  if (!result?.ok) {
    const reason = result?.reason ?? "send_failed";
    if (reason === "not_connected") {
      appendActionTaken(
        scope,
        `skipped the ${network} ${label}, ${network} is not connected under Integrations`
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "connection_inactive") {
      // Like send_whatsapp: an inactive connection stays inactive until the
      // owner reconnects, so retrying only burns the retry budget.
      appendActionTaken(
        scope,
        `skipped the ${network} ${label}, the ${network} connection is inactive; reconnect it under Integrations`
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "no_page_id") {
      appendActionTaken(
        scope,
        action.platform === "facebook"
          ? `skipped the ${network} ${label}, the connection has no Facebook Page`
          : `skipped the ${network} ${label}, no Facebook Page is linked to the Instagram account`
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "permission_not_granted") {
      // Our app has not been granted the permission this needs. Nothing the
      // owner can do about it, so the note says so plainly instead of
      // implying a broken connection or a rejected comment, and instead of
      // showing them a raw Graph error.
      appendActionTaken(
        scope,
        `couldn't post the ${network} ${label}: New Coworker isn't approved by ` +
          `${network} for that yet. Nothing is wrong with your connection, and ` +
          "you don't need to do anything."
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    if (reason === "refused") {
      // Permanent for this comment: already answered privately, past the
      // 7-day window, comment deleted, permission not granted. Retrying can
      // only produce the same refusal.
      appendActionTaken(
        scope,
        `couldn't post the ${network} ${label}: ${result?.detail ?? `${network} refused it`}`
      );
      return { kind: "ok", skipped: true, result: { skipped: reason } };
    }
    return {
      kind: "fail",
      error: `reply_to_comment: ${label} failed (${result?.detail ?? "unknown"})`
    };
  }

  appendActionTaken(
    scope,
    action.replyMode === "public"
      ? `replied publicly on the ${network} comment`
      : `sent the commenter a private ${network} message`
  );
  return { kind: "ok", result: { mode: action.replyMode, id: result.id ?? null } };
}

/**
 * scope.vars marker the quiet-hours branch sets once it has emailed a send_sms
 * step's message overnight. Per step index: the defer re-runs the SAME step
 * in the morning, and the marker is what keeps that email once-only across
 * re-claims (and tells the untextable skip the lead already has the message).
 */
function afterHoursEmailedMarker(index: number): string {
  return `_after_hours_emailed_${index}`;
}

/**
 * The email address filed on the contact record for a lead number, or null.
 * Alias-aware (a merged-away number still finds its contact). Best-effort:
 * a lookup error reads as "no address on file", the caller's fallback is a
 * bonus channel and must never fail the step it backs up.
 */
async function contactEmailOnFile(
  supabase: Supabase,
  businessId: string,
  e164: string
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from("contacts")
      .select("email")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${e164},alias_e164s.cs.{${e164}}`)
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error("contactEmailOnFile", error.message);
      return null;
    }
    const email = (data as { email?: string | null } | null)?.email?.trim() ?? "";
    return email.includes("@") ? email : null;
  } catch (e) {
    console.error("contactEmailOnFile", e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Email a lead the text they could not receive (untextable destination).
 * Rides deliverFlowEmail (tenant AI mailbox, email_log row, per run+step
 * Resend idempotency), but NEVER throws: the skip this backs up exists to
 * keep the run alive, so a Resend outage is recorded on the step and in the
 * owner's note rather than retried into a dead-lettered run.
 */
async function emailUntextableLead(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  args: { to: string; subject: string; body: string; fromConnectionId?: string }
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const sent = await deliverFlowEmail(supabase, run, index, scope, {
      to: args.to,
      subject: args.subject,
      body: args.body,
      attachScreenshot: false,
      ...(args.fromConnectionId ? { fromConnectionId: args.fromConnectionId } : {})
    });
    if (sent.kind === "ok") return { ok: true };
    return { ok: false, error: sent.kind === "fail" ? sent.error : `unexpected outcome ${sent.kind}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function sendSmsStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "send_sms" }> & { idempotencySuffix?: string }
): Promise<StepOutcome> {
  // A templated recipient that resolved to nothing usable (lead had no phone,
  // or the self-number scrub cleared a bogus extraction): skip the outreach
  // with a note in the owner's outcome line instead of failing the run.
  if (action.skipReason) {
    appendActionTaken(
      scope,
      action.skipReason === "no_teammate_named"
        ? "skipped the teammate text, no teammate was named at this point in the flow"
        : "skipped texting the lead, no valid phone number was extracted"
    );
    const fallbackStatus = reminderPhoneVar(scope, REMINDER_PHONE_STATUS_VAR);
    return {
      kind: "ok",
      skipped: true,
      result: {
        skipped: action.skipReason,
        ...(action.skipReason === "no_recipient_phone" &&
        (fallbackStatus === "not_found" || fallbackStatus === "ambiguous")
          ? {
              reminder_phone_fallback: fallbackStatus,
              owner_alerted: reminderPhoneVar(scope, REMINDER_PHONE_ALERTED_VAR) === "1"
            }
          : {})
      }
    };
  }
  // Reminder phone fallback (NCPO-134): every lead-send protection
  // on the resolved number before anything else can reclassify it
  // (a staff number would otherwise read as a teammate text). A
  // blocked number skips with no replacement and no owner alert.
  if (action.reminderPhoneSource) {
    const blocked = await reminderPhoneFallbackBlockReason(
      supabase,
      run,
      action.to,
      action.reminderPhoneEmail,
      action.reminderPhoneLeadEmails
    );
    if (blocked !== null) {
      appendActionTaken(scope, "skipped the reminder text, the resolved number is not textable");
      return {
        kind: "ok",
        skipped: true,
        result: { skipped: blocked, to: action.to, phone_source: action.reminderPhoneSource }
      };
    }
  }
  // Named-agent send: resolve the roster member's current phone and render the
  // body with {{agent.*}} in scope (the planner left both pending, only the
  // worker can read the roster). Everything below then treats it as a 1:1 send.
  let toE164 = action.to;
  let bodyText = action.body;
  // The roster name a dynamic (toAgentNameValue) recipient resolved to, so the
  // owner's outcome line names the teammate rather than echoing the var value.
  let dynamicAgentName: string | null = null;
  if (action.toAgentName) {
    const agent = await resolveAgentByName(supabase, run.business_id, action.toAgentName);
    if (!agent) {
      return {
        kind: "fail",
        error: `send_sms: agent "${action.toAgentName}" is not on the active roster`
      };
    }
    toE164 = agent.phone;
    // The planner couldn't render this (agent scope is worker-only), so its
    // empty-body guard never ran. Re-check here so an all-template body that
    // resolves to nothing doesn't send a bare compliance-suffix text to a
    // teammate.
    bodyText = renderTemplate(action.body, agentScope(scope, agent)).trim();
    if (!bodyText) return { kind: "fail", error: "send_sms: body is empty after templating" };
  } else if (action.toAgentNameValue) {
    // Dynamic teammate send: the planner rendered the var, we resolve it against
    // the live roster and then behave exactly like toAgentName.
    const agent = await resolveAgentByNameValue(
      supabase,
      run.business_id,
      action.toAgentNameValue
    );
    if (!agent) {
      return {
        kind: "fail",
        error: `send_sms: "${action.toAgentNameValue}" did not resolve to exactly one active roster member`
      };
    }
    toE164 = agent.phone;
    dynamicAgentName = agent.name;
    bodyText = renderTemplate(action.body, agentScope(scope, agent)).trim();
    if (!bodyText) return { kind: "fail", error: "send_sms: body is empty after templating" };
  } else if (action.toRef) {
    // Dynamic recipient (saved employee/contact): resolve the LIVE number, then
    // render the (raw) body. An employee ref puts {{agent.*}} in scope like
    // toAgentName; a contact ref renders against plain run vars.
    const resolved = await resolveContactRef(supabase, run.business_id, action.toRef);
    if (!resolved) {
      return {
        kind: "fail",
        error: `send_sms: ${action.toRef.source} reference could not be resolved (removed or no phone)`
      };
    }
    toE164 = resolved.phone;
    bodyText = renderTemplate(
      action.body,
      action.toRef.source === "employee" ? agentScope(scope, resolved) : scope
    ).trim();
    if (!bodyText) return { kind: "fail", error: "send_sms: body is empty after templating" };
  }
  // NANP backstop for recipients the planner never coerced (roster phones,
  // saved contact/employee refs, and any legacy contact row filed before
  // coerceDialableE164 existed): a `+1` number the strict normalizer rejects
  // is a guaranteed Telnyx 40310, so fail with the same readable permanent
  // message without the carrier round-trip.
  if (toE164.startsWith("+1") && !normalizeNanpToE164(toE164)) {
    return {
      kind: "fail",
      error:
        `send_sms: the carrier would reject the text to ${toE164} and a retry can't fix it, ` +
        `a +1 number needs exactly 10 more digits so it isn't a real dialable line.`
    };
  }
  // Same backstop for Mexican numbers: country code 52 allows exactly 10
  // national digits (legacy 521 mobile forms canonicalize down), so a
  // malformed +52 recipient fails readably here instead of at the carrier.
  if (toE164.startsWith("+52") && !normalizeMxToE164(toE164)) {
    return {
      kind: "fail",
      error:
        `send_sms: the carrier would reject the text to ${toE164} and a retry can't fix it, ` +
        `a +52 number needs exactly 10 national digits so it isn't a real dialable line.`
    };
  }
  // An employee recipient (named, var-named, or referenced) is an internal
  // teammate text: never quiet-hours-deferred and never filed as a lead. A
  // contact ref is a lead-side recipient, so it is treated like a plain `to`.
  const declaredAgentSend =
    Boolean(action.toAgentName) ||
    Boolean(action.toAgentNameValue) ||
    action.toRef?.source === "employee";
  // A teammate the step did NOT declare as one: post-claim hand-offs address the
  // claimer through a templated phone var (`to: "{{vars.claimed_agent_phone}}"`),
  // which is just as internal as toAgentName. Recognizing it by the RESOLVED
  // number keeps every teammate-recipient form behaving identically, so a
  // hand-off never rides the branded RCS agent, never parks until morning on the
  // lead's quiet hours, never gets lead-engagement link tracking, and is never
  // filed as a customer (the Dave Lane defect, Amy Laidlaw, Jul 25 2026). A
  // roster read error leaves this null: the send stays lead-side rather than
  // pushing a genuine lead's overnight text out immediately, and the filing
  // guard inside enrichCustomerProfile is the fail-closed layer.
  const rosterRecipient = declaredAgentSend
    ? null
    : await activeRosterMemberByPhone(supabase, run.business_id, toE164);
  const internalAgentSend = declaredAgentSend || rosterRecipient != null;
  let recipientLabel =
    action.toAgentName ??
    dynamicAgentName ??
    action.toRef?.label ??
    rosterRecipient?.name ??
    "the lead";
  // A teammate text about this run's lead ("you've got Ravi, I'm following
  // up by text") carries the untextable note once a lead text has been
  // skipped as unreachable, same honesty rule as notify_owner. Lead-facing
  // bodies are never annotated: the note is about the lead, for the team.
  // A group reply includes the lead, even when the first number is a
  // teammate, so it uses the public name. A 1:1 teammate text does not.
  const groupSend = Boolean(action.recipients && action.recipients.length > 0);
  if (internalAgentSend && !groupSend) bodyText = withUntextableSmsNote(bodyText, scope.vars);
  // The planner left the vendor name in place. Rewrite only once the
  // recipient is known to be a lead (or a group the lead is in).
  if (!internalAgentSend || groupSend) {
    bodyText = textForLead(bodyText, true, overridesFromVars(scope.vars));
    if (action.quiet) {
      action.quiet.emailSubject = textForLead(
        action.quiet.emailSubject,
        true,
        overridesFromVars(scope.vars)
      );
    }
  }
  // Lead-contact quiet hours: inside the configured overnight window the lead
  // is never texted. With an extracted lead email we email the same message
  // right away (email is not time-gated) AND still defer the run so the text
  // also goes out at the morning resume time; without an email the run just
  // parks until then via earliest_claim_at. The owner can lift this for the
  // rest of the run by answering an approval gate with "bypass quiet hours".
  // Quiet hours (defer overnight) and the email fallback are lead-contact
  // protections; an agent-directed text (toAgentName) is an internal
  // notification that must not be parked until morning or copied to the lead's
  // email with content meant for a roster member.
  if (action.quiet && !internalAgentSend && scope.vars[BYPASS_QUIET_HOURS_VAR] !== true) {
    const nowMs = Date.now();
    const decision = smsQuietDecision(nowMs, {
      timezone: action.quiet.timezone,
      noSendAfter: action.quiet.noSendAfter,
      resumeAt: action.quiet.resumeAt,
      daysOfWeek: action.quiet.daysOfWeek,
      candidateTimezones: action.quiet.candidateTimezones
    });
    if (!decision.allowed) {
      // With ambiguous candidate zones the reminder-day checks run per
      // zone: skip when any zone would land the line on the wrong day, and
      // send now only when every zone agrees the held clock already passed
      // the event. A single zone keeps the old one-zone check.
      const quietZones =
        action.quiet.candidateTimezones && action.quiet.candidateTimezones.length > 0
          ? action.quiet.candidateTimezones
          : [action.quiet.timezone];
      const eventStartMs = calendarEventStartMs(scope.trigger);
      let held: { action: "hold" } | { action: "send_now" } | { action: "skip"; reason: string } =
        { action: "hold" };
      let allSendNow = quietZones.length > 0;
      for (const zone of quietZones) {
        const perZone = calendarReminderHoldDecision({
          nowMs,
          heldSendMs: decision.resumeAtMs,
          eventStartMs,
          timeZone: zone,
          body: bodyText
        });
        if (perZone.action === "skip") {
          held = perZone;
          break;
        }
        if (perZone.action !== "send_now") allSendNow = false;
      }
      if (held.action !== "skip" && allSendNow) held = { action: "send_now" };
      // Waiting until the morning resume would land at or after the event,
      // or would name "today" on a different day. Drop that line. Do not
      // email it either: the fallback would deliver the same wording now.
      if (held.action === "skip") {
        appendActionTaken(
          scope,
          "skipped a reminder that says today on a different day than the event"
        );
        return { kind: "ok", skipped: true, result: { skipped: held.reason } };
      }
      // send_now: the held clock is already at or after the event, and the
      // event has not started. Text now instead of parking past the start.
      if (held.action === "hold") {
        // Defer re-runs this same step in the morning, so the email send must be
        // once-only across re-claims. The marker rides in scope.vars, which the
        // defer path persists into ai_flow_runs.context.
        // A "today" (or still-upcoming) line is not emailed on the wrong day
        // or after the event. The text itself still waits for the window.
        // The email goes out only when every candidate zone agrees it may.
        const emailedMarker = afterHoursEmailedMarker(index);
        let immediateSend = true;
        for (const zone of quietZones) {
          const immediate = calendarReminderSendDecision({
            nowMs,
            eventStartMs,
            timeZone: zone,
            body: bodyText
          });
          if (!immediate.send) {
            immediateSend = false;
            break;
          }
        }
        if (action.quiet.emailTo && !scope.vars[emailedMarker] && immediateSend) {
          // A lead-facing email is still outbound follow-up: a flagged
          // contact or a DNC tag blocks it the same way the text is blocked
          // below. Teammate mail is exempt, like the text check. When
          // blocked, the text stays deferred and the email is simply never
          // marked sent, so the defer reason stays sms_quiet_hours.
          const emailDnc =
            !internalAgentSend &&
            (await isContactEmailDoNotContact(supabase, run.business_id, action.quiet.emailTo));
          if (!emailDnc) {
            const sent = await deliverFlowEmail(supabase, run, index, scope, {
              to: action.quiet.emailTo,
              subject: action.quiet.emailSubject || "Following up on your inquiry",
              body: bodyText,
              attachScreenshot: false,
              fromConnectionId: action.quiet.emailFromConnectionId
            });
            if (sent.kind !== "ok") return sent;
            scope.vars[emailedMarker] = true;
            appendActionTaken(
              scope,
              `emailed the lead at ${action.quiet.emailTo} (after-hours; text scheduled for ` +
                `${formatInTimeZone(
                  decision.resumeAtMs,
                  decision.resumeTimeZone ?? action.quiet.timezone
                )})`
            );
          }
        }
        return {
          kind: "defer",
          resumeAtMs: decision.resumeAtMs,
          reason: scope.vars[emailedMarker] ? "sms_quiet_hours_emailed" : "sms_quiet_hours"
        };
      }
    }
  }
  // Lead-facing only. A teammate text is not a calendar reminder for the lead.
  if (!internalAgentSend) {
    const stale = skipStaleCalendarReminder(
      scope,
      bodyText,
      action.quiet?.timezone,
      Date.now(),
      action.quiet?.lockTimezone === true
    );
    if (stale) return stale;
  }
  // Group reply: one group MMS to every other participant in the inbound thread
  // (the planner already excluded our own DID). Diverges enough from the 1:1
  // path, recipient list, per-recipient opt-out, array `to`, to live on its
  // own.
  if (groupSend) {
    // sendGroupSmsStep reads action.body, not the local bodyText the quiet
    // hours email already used. Copy the public-name text across.
    action.body = bodyText;
    return await sendGroupSmsStep(supabase, run, index, scope, action);
  }
  // Group sends are lead-side and already returned. A teammate text skips
  // anyone on time off. The owner still gets it when they are the only
  // recipient, including when they themselves are on time off.
  if (internalAgentSend) {
    const filtered = await filterFlowAlertPhones(supabase, run.business_id, [toE164]);
    const next = filtered.recipients[0] ?? "";
    if (!next) {
      appendActionTaken(
        scope,
        `skipped the teammate text to ${recipientLabel}, they are not available`
      );
      return { kind: "ok", skipped: true, result: { skipped: "unavailable", to: toE164 } };
    }
    if (next !== toE164) {
      appendActionTaken(
        scope,
        `redirected the teammate text from ${toE164} to ${next}, the teammate is not available`
      );
      toE164 = next;
      recipientLabel = "the account owner";
    }
  }
  // Teammate texts are internal and are not gated by a lead's do-not-contact
  // flag. A lead who asked to stop is skipped here; a text they send us is
  // still answered, because this step is outbound follow-up only.
  if (!internalAgentSend && (await isContactDoNotContact(supabase, run.business_id, toE164))) {
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: DO_NOT_CONTACT_SKIP_REASON, to: toE164 }
    };
  }
  // A number flagged unreachable after a wrong-person call (or a dead
  // carrier number) is never texted again: the flag is the permanent
  // record that the number does not reach the contact. Lead-facing only,
  // like the do-not-contact check above it.
  if (!internalAgentSend && (await isContactPhoneUnreachable(supabase, run.business_id, toE164))) {
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: PHONE_UNREACHABLE_SKIP_REASON, to: toE164 }
    };
  }
  if (await isRecipientOptedOut(supabase, run.business_id, toE164)) {
    return { kind: "ok", skipped: true, result: { skipped: "recipient_opted_out", to: toE164 } };
  }
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) return { kind: "fail", error: "send_sms: Telnyx messaging is not configured" };

  // Our own sending DID can never be a destination, whoever the recipient is:
  // Telnyx rejects source == destination outright (40310). Fail IMMEDIATELY
  // with a readable message instead of burning MAX_ATTEMPTS on a permanent 400.
  if (toE164 === cfg.from) {
    return {
      kind: "fail",
      error:
        `send_sms: destination ${toE164} is this business's own texting number, and a ` +
        "text cannot be sent from a number to itself."
    };
  }
  // The business's OTHER self-numbers (businesses.phone, the Safe Mode forward
  // cell) mean something different, and the difference cost Amy a live lead.
  // Reaching one of them is normally proof that an upstream extraction grabbed
  // the business's contact info instead of the lead's, so the step fails
  // rather than texting ourselves. But those two fields are owner-typed and on
  // a small team they hold the OWNER'S PERSONAL CELL, which is also a roster
  // line, so an intentional teammate text lands on them legitimately.
  //
  // On Aug 28 2026 Amy claimed her own HomeLight referral. The post-claim
  // hand-off (`to: "{{vars.claimed_agent_phone}}"`) resolved to her cell,
  // which is both businesses.phone and forward_to_e164 for her tenant, this
  // guard called it a bad extraction, and the run died one second after filing
  // the lead: the lead never got her intro text or email, Amy never got the
  // details, and the portal note was never posted. The extraction had been
  // perfectly correct.
  //
  // So the bad-extraction reading only applies when the recipient is NOT a
  // teammate. internalAgentSend is already resolved above (declared agent
  // recipients plus roster numbers matched live), and a roster read error
  // leaves it false, which lands back on the old, stricter behavior.
  // isSelfPhone normalizes BOTH sides (businesses.phone is free-form), so this
  // guard and the extraction scrub can never disagree.
  if (
    !internalAgentSend &&
    isSelfPhone(toE164, await businessSelfNumbers(supabase, run.business_id))
  ) {
    return {
      kind: "fail",
      error:
        `send_sms: destination ${toE164} is this business's own number, refusing to ` +
        "text ourselves. The extracted lead phone is wrong (the extraction likely " +
        "picked up the business's contact info instead of the lead's)."
    };
  }

  // A generate_image attachment to an international destination is refused
  // BEFORE the reserve: the P2P gateway cannot carry MMS and A2P numbers
  // cannot reach the destination, so the step skips with a designed reason
  // at zero units instead of bouncing off Telnyx. A browse screenshot is
  // context for the text, so that case falls through and the image is
  // dropped below (the text still goes out).
  const destinationCountry = smsDestinationCountry(toE164);
  if (action.mediaUrl && isInternationalSmsDestination(destinationCountry)) {
    return { kind: "ok", skipped: true, result: { skipped: INTERNATIONAL_MMS_SKIP_REASON } };
  }
  // Only a step that asked for the screenshot attaches one. A teammate text
  // with attachScreenshot false is that way on purpose (HomeLight stops
  // route and route_text from MMS-ing the post-claim overlay).
  const lookedForMedia = wantsScreenshots(action);
  const screenshotUrls =
    lookedForMedia && !isInternationalSmsDestination(destinationCountry)
      ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
      : [];
  const mediaUrls = [action.mediaUrl, ...screenshotUrls].filter(
    (u): u is string => typeof u === "string" && u.length > 0
  );
  // A TEXT to an international destination with no P2P gateway configured
  // has no route either: it would ride the tenant's A2P long code, which
  // cannot originate outside US/CA at all (Telnyx ticket #557577), into a
  // guaranteed permanent 409 that fails the step terminally and kills the
  // run, silently discarding every nurture, human-alert, and wrap-up step
  // behind it (KYP Ads / VFM, Aug 12 2026: an Indian lead's run died at the
  // greeting with 13 steps never run). The reserve's destination gate
  // already SKIPS undeliverable-by-policy sends (denylist, velocity,
  // unknown prefix); this is the same designed skip for
  // undeliverable-by-route, logged at warn so the account's log tail shows
  // the lead is unreachable by text. With TELNYX_INTL_GATEWAY_E164 set the
  // send proceeds instead, and telnyxSendSms swaps the from-number to the
  // gateway at its own seam.
  //
  // A LEAD-facing skip does not end at "skipped". The lead still deserves
  // the message, so when they have an email address (the step's own
  // after-hours fallback var, else the address filed on their contact
  // record) the same text goes out by email through the tenant's AI
  // mailbox, exactly like the after-hours email-instead branch. And the run
  // remembers the skip (recordUntextableSms) so every owner-facing alert
  // that follows says what really happened instead of "I sent them the
  // greeting" (KYP Ads / VFM: the went-quiet flag used to read "no reply to
  // 3 messages" about three texts that never went out). Teammate texts skip
  // as before: the roster member is not a lead, and a tenant already sees
  // the +1-only limit on every roster surface.
  if (isInternationalSmsDestination(destinationCountry) && !internationalGatewayFrom()) {
    const countryLabel = destinationCountry ?? "unrecognized-country";
    let emailOutcome: UntextableSmsEmailOutcome = "no_email";
    let emailTo: string | null = null;
    let emailError: string | null = null;
    if (!internalAgentSend) {
      emailTo = action.quiet?.emailTo || (await contactEmailOnFile(supabase, run.business_id, toE164));
      if (emailTo && action.quiet?.emailTo && scope.vars[afterHoursEmailedMarker(index)]) {
        // The quiet-hours branch already emailed this exact message overnight
        // and deferred the text to the morning resume; the lead has it.
        emailOutcome = "emailed";
      } else if (emailTo) {
        const emailed = await emailUntextableLead(supabase, run, index, scope, {
          to: emailTo,
          subject: action.quiet?.emailSubject || "Following up on your inquiry",
          body: bodyText,
          // The step's own after-hours "send as me" mailbox choice applies
          // to this email too; otherwise the tenant AI mailbox.
          fromConnectionId: action.quiet?.emailFromConnectionId
        });
        emailOutcome = emailed.ok ? "emailed" : "email_failed";
        emailError = emailed.ok ? null : emailed.error;
      }
      recordUntextableSms(scope.vars, {
        to: toE164,
        country: destinationCountry,
        label: recipientLabel,
        email: emailOutcome,
        emailTo
      });
    }
    const emailNote =
      emailOutcome === "emailed"
        ? `; emailed the same message to ${emailTo} instead`
        : emailOutcome === "email_failed"
          ? `; tried to email ${emailTo} instead but the email failed`
          : internalAgentSend
            ? "; the text was skipped"
            : "; the text was skipped and they have no email on file";
    appendActionTaken(
      scope,
      `could not text ${recipientLabel} at ${toE164} (this account cannot send SMS to ` +
        `${countryLabel} numbers)${emailNote}`
    );
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_sms_international_skipped",
      message:
        `send_sms skipped: no SMS route to ${toE164} (${countryLabel}). Tenant numbers ` +
        "are domestic-only (US/CA) and no international gateway is configured, so this " +
        `recipient cannot be reached by text${emailNote}. The run continues without the send.`,
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        to: toE164,
        country: destinationCountry,
        lead_facing: !internalAgentSend,
        email_fallback: emailOutcome,
        email_to: emailTo,
        ...(emailError ? { email_error: emailError } : {})
      }
    });
    return {
      kind: "ok",
      skipped: true,
      result: {
        skipped: INTERNATIONAL_SMS_NO_GATEWAY_SKIP_REASON,
        to: toE164,
        country: destinationCountry,
        lead_facing: !internalAgentSend,
        email_fallback: emailOutcome,
        email_to: emailTo,
        ...(emailError ? { email_error: emailError } : {})
      }
    };
  }

  // Footer once per thread, and never a cut-off sentence. Done before the
  // reserve so the metered units match the body that can actually go out.
  // A history read that fails leaves the authored body unchanged.
  // Amy-only lead-alert header (NEW LEAD / FOLLOW-UP), added before the
  // reserve so the metered units include it. Teammate recipients only.
  let outboundSource = internalAgentSend && !groupSend
    ? applyLeadAlertCategoryHeader(run.business_id, bodyText)
    : bodyText;
  if (!internalAgentSend) {
    // Footer scope, INVERTED: the opt-out footer goes on every consumer
    // text's first SMS, and is skipped ONLY for a recipient positively
    // known to be internal: the step's explicit owner-facing flag, or a
    // number in the owner's own tables (forward cell, notification phone,
    // business phone). A non-lead consumer number (a partner text, a
    // referral-service number) is not internal, so it keeps the footer;
    // the old rule skipped the footer for any number that merely was not
    // the lead. A lookup failure fails CLOSED toward the footer: "could
    // not find out" is not positive knowledge. Roster/agent recipients
    // never reach here (internalAgentSend skips the guard entirely).
    // internalAgentSend is deliberately untouched: flipping it would also
    // lift the overnight quiet-hours deferral the flow author configured
    // on the alert step.
    const ownerCheck = await isBusinessOwnerPhone(supabase, run.business_id, toE164);
    const guarded = await guardLeadOutboundSms(supabase, {
      businessId: run.business_id,
      toE164,
      body: bodyText,
      locale: typeof scope.vars.contact_language === "string" ? scope.vars.contact_language : null,
      skipFooter: action.ownerFacing === true || ownerCheck.owner
    });
    if (!guarded.ok) {
      console.warn(
        guarded.reason === "physical_presence_claim"
          ? "send_sms: text claimed a physical visit and was not sent"
          : guarded.reason === "call_claim"
            ? "send_sms: text claimed a call with no backing and was not sent"
            : "send_sms: text looks cut off and was not sent",
        guarded.reason
      );
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_sms_incomplete",
        message: `send_sms refused: the text to ${toE164} was refused (${guarded.reason})`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, to: toE164, reason: guarded.reason }
      });
      return {
        kind: "fail",
        error: `send_sms: the text looks cut off (${guarded.reason}) and was not sent`
      };
    }
    outboundSource = guarded.text;
  } else {
    // Teammate and owner alerts are authored templates. "Heads up:" and
    // "FAILED:" are finished on purpose. Refusing them failed the rest of
    // the run. Log the shape and send. Lead texts still refuse a cut-off,
    // because that is the shape that reached Camalott and Tom.
    const incomplete = smsBodyIncompleteReason(bodyText);
    if (incomplete) {
      console.warn("send_sms: internal text looks unfinished and was sent", incomplete);
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_sms_incomplete",
        message: `send_sms: the text to ${toE164} looks unfinished (${incomplete}) and was sent, so the rest of the run is not lost`,
        payload: { run_id: run.id, flow_id: run.flow_id, step_index: index, to: toE164, reason: incomplete }
      });
    }
  }

  // Billable units for this send, computed on the prepared body BEFORE link
  // shortening (the reserve deliberately precedes link minting, and
  // shortening only ever shrinks the body, so this is a tight upper bound
  // of what Telnyx bills). Passed to release below so a failed send refunds
  // exactly what was reserved.
  const reserveUnits =
    smsTextUnits(prepareSmsBody(outboundSource), {
      mediaCount: mediaUrls.length
    }) * smsDestinationMultiplier(destinationCountry);
  const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
    "try_reserve_sms_outbound_slot",
    { p_business_id: run.business_id, p_text_units: reserveUnits, p_destination_e164: toE164 }
  );
  if (reserveErr) throw new Error(`reserve slot: ${reserveErr.message}`);
  let reserve = reserveRaw as {
    ok?: boolean;
    reason?: string;
    source?: string;
    window_start?: string | null;
    charge_id?: string | null;
  } | null;
  if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
    const recovered = await recoverSmsReserve(supabase, run.business_id, reserveUnits, toE164);
    if (recovered?.ok) reserve = recovered;
  }
  if (!reserve?.ok) {
    if (reserve?.reason === "monthly_sms_limit") {
      await alertSmsCapOnce(
        supabase,
        run.business_id,
        "ai_flow_send_sms",
        reserve?.window_start
      );
    }
    return { kind: "ok", skipped: true, result: { skipped: reserve?.reason ?? "quota" } };
  }

  const release = async () => {
    const { error } = await supabase.rpc("release_sms_outbound_slot", {
      p_business_id: run.business_id,
      p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
      p_text_units: reserveUnits,
      ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
    });
    if (error) console.error("release_sms_outbound_slot", error);
  };

  // Tracked short links: rewrite long URLs in lead-facing texts to /s/<code>
  // redirects so link clicks are measurable per flow (sms_links table).
  // Teammate notifications keep raw URLs, tracking is for lead engagement,
  // and dashboard links read clearer unshortened. Runs AFTER the quota
  // reserve so a quota-skipped step never mints link rows, and every failed
  // send below cleans its rows up, no live redirects for texts nobody got.
  // Strictly fail-safe: any error leaves the original URL and the send
  // proceeds.
  let outboundBody = outboundSource;
  let shortenedLinks: Awaited<ReturnType<typeof shortenSmsBodyUrls>>["links"] = [];
  if (!internalAgentSend) {
    const smsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
    const shortened = await shortenSmsBodyUrls(supabase, {
      businessId: run.business_id,
      text: outboundSource,
      source: "ai_flow",
      baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
      toE164,
      flowId: run.flow_id,
      runId: run.id,
      shorteningEnabled: smsShortening.shorteningEnabled,
      neverShortenDomains: smsShortening.neverShortenDomains
    });
    outboundBody = shortened.text;
    shortenedLinks = shortened.links;
  }

  // The opt-out footer was already applied once per thread (or left off a
  // control token). prepareSmsBody only normalizes encoding and length.
  // STOP/HELP/START keyword replies are a different path and stay intact.
  const text = prepareSmsBody(outboundBody);

  try {
    const send = await telnyxSendSms({
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164,
      text,
      // generate_image and/or the signed browse screenshot. telnyxSendSms
      // itself keeps media sends off the RCS-first branch (an RCS payload
      // here is text-only).
      ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
      // A cadence touch adds its own suffix so later texts do not reuse this
      // step's Telnyx key. Other sends leave the suffix unset.
      idempotencyKey: action.idempotencySuffix
        ? `aiflow:${run.id}:${index}:${action.idempotencySuffix}`
        : `aiflow:${run.id}:${index}`,
      // Lead-facing texts go RCS-first for eligible tenants (Enterprise,
      // approved agent) with Telnyx-side SMS fallback. Internal teammate
      // texts stay plain SMS, the branded business agent shouldn't be the
      // sender identity for roster notifications.
      rcsAgentId: internalAgentSend
        ? null
        : await resolveRcsAgentId(supabase, run.business_id)
    });
    if (!send.ok) {
      await release();
      // The text never went out, remove its tracked links so no live
      // /s/<code> redirect survives for a message nobody received.
      await deleteShortLinks(supabase, shortenedLinks);
      const detail = `telnyx ${send.status}: ${send.body.slice(0, 200)}`;
      // Permanent for this exact payload, since retrying resends the same
      // rejected request (rule + rationale in
      // _shared/telnyx_permanent_failure.ts). Fail the step readably
      // instead of burning the whole retry budget.
      if (isPermanentTelnyxSmsFailure(send.status)) {
        return {
          kind: "fail",
          error: `send_sms: ${telnyxSmsRejectedOperatorCopy({
            target: `the text to ${toE164}`,
            status: send.status,
            body: send.body
          })}`
        };
      }
      throw new Error(detail);
    }
    const messageId = telnyxMessageIdFromBody(send.body);
    appendActionTaken(scope, `texted ${recipientLabel} at ${toE164}`);
    const outboundLogId = await logOutboundSms(supabase, run, {
      to: toE164,
      from: cfg.from || null,
      body: text,
      source: "ai_flow",
      telnyxMessageId: messageId,
      channel: send.channel
    });
    await linkSmsLinksToOutboundLog(
      supabase,
      shortenedLinks.map((l) => l.shortCode),
      outboundLogId
    );
    // An agent recipient is a teammate, not a lead, don't file them as a lead
    // customer profile. A contact ref is still a lead-side recipient.
    if (!internalAgentSend) {
      await recordLeadCustomerProfile(supabase, run, scope, toE164);
    }
    if (lookedForMedia) {
      await logFlowTextMedia(supabase, run, {
        to: toE164,
        mediaSent: flowMediaSent(mediaUrls),
        step: "send_sms"
      });
    }
    return {
      kind: "ok",
      result: {
        to: toE164,
        messageId,
        ...(action.reminderPhoneSource
          ? { phone_source: action.reminderPhoneSource }
          : {}),
        ...(lookedForMedia ? { media_sent: flowMediaSent(mediaUrls) } : {})
      }
    };
  } catch (e) {
    await release();
    await deleteShortLinks(supabase, shortenedLinks);
    throw e;
  }
}

/**
 * send_sms with replyToGroup: post one reply into the inbound thread. The
 * planner supplied every participant except our own DID; here we additionally
 * drop our own number (defensive) and any opted-out recipient, then reserve
 * units for every recipient leg in one atomic call (Telnyx bills group MMS
 * per recipient). With 2+ recipients we send a Telnyx group MMS (its
 * dedicated /messages/group_mms endpoint, the standard endpoint rejects a
 * multi-destination SMS `to`); with exactly one we fall back to a normal 1:1
 * SMS so a degenerate "group" of one still delivers.
 */
async function sendGroupSmsStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "send_sms" }>
): Promise<StepOutcome> {
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) return { kind: "fail", error: "send_sms: Telnyx messaging is not configured" };

  const own = (cfg.from ?? "").trim();
  const seen = new Set<string>();
  const recipients: string[] = [];
  let droppedDoNotContact = false;
  let droppedPhoneUnreachable = false;
  for (const r of action.recipients ?? []) {
    const n = r.trim();
    if (!n || n === own || seen.has(n)) continue;
    seen.add(n);
    if (await isRecipientOptedOut(supabase, run.business_id, n)) continue;
    if (await isContactDoNotContact(supabase, run.business_id, n)) {
      droppedDoNotContact = true;
      continue;
    }
    if (await isContactPhoneUnreachable(supabase, run.business_id, n)) {
      droppedPhoneUnreachable = true;
      continue;
    }
    recipients.push(n);
  }
  if (recipients.length === 0) {
    return {
      kind: "ok",
      skipped: true,
      result: {
        skipped: droppedDoNotContact
          ? DO_NOT_CONTACT_SKIP_REASON
          : droppedPhoneUnreachable
          ? PHONE_UNREACHABLE_SKIP_REASON
          : "group_no_recipients"
      }
    };
  }

  // Group sends are MMS-billed and the P2P gateway is text-only, so
  // international participants cannot ride a group leg. Drop them (recorded
  // in the step result) rather than letting one leg poison the whole send;
  // if nobody domestic remains, skip the step with a designed reason.
  const partitioned = partitionInternationalSmsRecipients(recipients);
  const droppedInternational = partitioned.international;
  if (partitioned.domestic.length === 0) {
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: INTERNATIONAL_MMS_SKIP_REASON, dropped: droppedInternational }
    };
  }
  recipients.length = 0;
  recipients.push(...partitioned.domestic);

  // 2+ recipients must go out as a Telnyx group MMS (the standard /messages
  // endpoint rejects a multi-destination `to`). Group MMS requires an explicit
  // MMS-enabled sender, so a missing from-number is a permanent config error.
  // Group MMS requires an explicit MMS-enabled sender (`own`), so a missing
  // from-number is a permanent config error. The 1:1 path below may omit `from`
  // and fall back to the messaging-profile number pool, so it is NOT guarded.
  const isGroup = recipients.length >= 2;
  if (isGroup && !own) {
    return {
      kind: "fail",
      error: "send_sms: group reply needs a configured from-number (MMS-enabled)"
    };
  }

  // Group recipients are domestic by the partition above, so a browse
  // screenshot can ride as MMS. Signed once and shared across the legs.
  const groupScreenshots = wantsScreenshots(action)
    ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
    : [];
  const groupMediaUrls = [action.mediaUrl, ...groupScreenshots].filter(
    (u): u is string => typeof u === "string" && u.length > 0
  );

  const groupGuarded = await guardLeadOutboundSms(supabase, {
    businessId: run.business_id,
    toE164: recipients,
    body: action.body,
    locale: typeof scope.vars.contact_language === "string" ? scope.vars.contact_language : null
  });
  if (!groupGuarded.ok) {
    console.warn(
      groupGuarded.reason === "physical_presence_claim"
        ? "send_sms: group text claimed a physical visit and was not sent"
        : groupGuarded.reason === "call_claim"
          ? "send_sms: group text claimed a call with no backing and was not sent"
          : "send_sms: group text looks cut off and was not sent",
      groupGuarded.reason
    );
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_sms_incomplete",
      message: `send_sms refused: the group text was refused (${groupGuarded.reason})`,
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        step_index: index,
        to: recipients,
        reason: groupGuarded.reason
      }
    });
    return {
      kind: "fail",
      error: `send_sms: the text looks cut off (${groupGuarded.reason}) and was not sent`
    };
  }
  const groupBody = groupGuarded.text;

  // Billable units: Telnyx bills a group MMS PER RECIPIENT LEG (and the
  // group_mms endpoint bills as MMS even when text-only), so the reserve
  // charges recipients x MMS units in one atomic call. The old behavior
  // (one slot for the whole group) was the single largest per-slot leverage
  // in the metering system: 8 recipients billed 8 MMS legs on 1 slot. The
  // degenerate 1:1 fallback is a plain SMS and meters as its parts.
  // Group legs price per recipient's own destination country; the gate is
  // checked against the first recipient (group replies are thread
  // participants, overwhelmingly domestic; per-leg gating would need one
  // reserve per recipient and lose atomicity).
  const reserveUnits = isGroup
    ? recipients.reduce(
        (sum, r) => sum + MMS_TEXT_UNITS * smsDestinationMultiplier(smsDestinationCountry(r)),
        0
      )
    : smsTextUnits(prepareSmsBody(groupBody), {
        mediaCount: groupMediaUrls.length
      }) * smsDestinationMultiplier(smsDestinationCountry(recipients[0]));
  const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
    "try_reserve_sms_outbound_slot",
    {
      p_business_id: run.business_id,
      p_text_units: reserveUnits,
      p_destination_e164: recipients[0]
    }
  );
  if (reserveErr) throw new Error(`reserve slot: ${reserveErr.message}`);
  let reserve = reserveRaw as {
    ok?: boolean;
    reason?: string;
    source?: string;
    window_start?: string | null;
    charge_id?: string | null;
  } | null;
  if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
    const recovered = await recoverSmsReserve(
      supabase,
      run.business_id,
      reserveUnits,
      recipients[0]
    );
    if (recovered?.ok) reserve = recovered;
  }
  if (!reserve?.ok) {
    if (reserve?.reason === "monthly_sms_limit") {
      await alertSmsCapOnce(
        supabase,
        run.business_id,
        "ai_flow_send_sms",
        reserve?.window_start
      );
    }
    return { kind: "ok", skipped: true, result: { skipped: reserve?.reason ?? "quota" } };
  }

  // Group replies are lead-facing too: same tracked-short-link rewrite as the
  // 1:1 path (to_e164 stays null, one body, many recipients). Runs after the
  // reserve, with failed-send cleanup below, so no link row outlives a text
  // that never went out. Fail-safe.
  const groupSmsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
  const groupShortened = await shortenSmsBodyUrls(supabase, {
    businessId: run.business_id,
    text: groupBody,
    source: "ai_flow",
    baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
    flowId: run.flow_id,
    runId: run.id,
    shorteningEnabled: groupSmsShortening.shorteningEnabled,
    neverShortenDomains: groupSmsShortening.neverShortenDomains
  });

  const text = prepareSmsBody(groupShortened.text);

  const release = async () => {
    const { error } = await supabase.rpc("release_sms_outbound_slot", {
      p_business_id: run.business_id,
      p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
      p_text_units: reserveUnits,
      ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
    });
    if (error) console.error("release_sms_outbound_slot", error);
  };

  try {
    // Group MMS never goes over RCS; only the degenerate 1:1 send can, so the
    // channel is captured on the non-group branch where the type carries it.
    let send: { ok: boolean; status: number; body: string };
    let sendChannel: "sms" | "rcs" = "sms";
    if (isGroup) {
      send = await telnyxSendGroupMms({
        apiKey: cfg.apiKey,
        fromE164: own,
        toE164: recipients,
        text,
        ...(groupMediaUrls.length > 0 ? { mediaUrls: groupMediaUrls } : {}),
        idempotencyKey: `aiflow:${run.id}:${index}`
      });
    } else {
      const single = await telnyxSendSms({
        apiKey: cfg.apiKey,
        messagingProfileId: cfg.profile,
        fromE164: cfg.from,
        toE164: recipients[0],
        text,
        ...(groupMediaUrls.length > 0 ? { mediaUrls: groupMediaUrls } : {}),
        idempotencyKey: `aiflow:${run.id}:${index}`,
        // Degenerate group-of-one is a customer-facing text: RCS-eligible.
        rcsAgentId: await resolveRcsAgentId(supabase, run.business_id)
      });
      send = single;
      sendChannel = single.channel;
    }
    if (!send.ok) {
      await release();
      // The group text never went out, remove its tracked links.
      await deleteShortLinks(supabase, groupShortened.links);
      const detail = `telnyx ${send.status}: ${send.body.slice(0, 200)}`;
      // Same permanent-4xx rule as the 1:1 send above (408/429 stay
      // transient): retrying an invalid recipient or rejected payload can
      // only fail again.
      if (isPermanentTelnyxSmsFailure(send.status)) {
        return {
          kind: "fail",
          error: `send_sms: ${telnyxSmsRejectedOperatorCopy({
            target: "the group text",
            status: send.status,
            body: send.body
          })}`
        };
      }
      throw new Error(detail);
    }
    const messageId = telnyxMessageIdFromBody(send.body);
    appendActionTaken(scope, `replied in the group text to ${recipients.length} recipient(s)`);
    // Log one outbound row per recipient AND record a customer interaction for
    // each, mirroring the 1:1 path so every texted number shows up in Text
    // history and on the Customers page.
    // sms_outbound_log_id is a single FK, so the shared group links pair with
    // the FIRST recipient's log row, enough for thread stats/deep links.
    // Strictly the first recipient: if that insert failed, the links stay
    // unpaired rather than attach to a different recipient's thread.
    let groupOutboundLogId: string | null = null;
    for (const [i, to] of recipients.entries()) {
      const outboundLogId = await logOutboundSms(supabase, run, {
        to,
        from: cfg.from || null,
        body: text,
        source: "ai_flow",
        telnyxMessageId: messageId,
        channel: sendChannel
      });
      if (i === 0) groupOutboundLogId = outboundLogId;
      await recordLeadCustomerProfile(supabase, run, scope, to);
    }
    await linkSmsLinksToOutboundLog(
      supabase,
      groupShortened.links.map((l) => l.shortCode),
      groupOutboundLogId
    );
    return {
      kind: "ok",
      result: {
        to: recipients,
        group: true,
        messageId,
        // Partial international drops must be visible on SUCCESS too, or a
        // flow autopsy shows a clean send while some participants never got
        // the message (Bugbot).
        ...(droppedInternational.length > 0 ? { droppedInternational } : {})
      }
    };
  } catch (e) {
    await release();
    await deleteShortLinks(supabase, groupShortened.links);
    throw e;
  }
}

/** Chunked base64 encode (btoa on a giant string blows the call stack). */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * email_organize: label / move / archive / mark read via the platform
 * gateway (/api/aiflows/organize-email). No contact outreach, not a COMM step.
 */
async function emailOrganizeStep(
  run: RunRow,
  action: Extract<StepAction, { kind: "email_organize" }>
): Promise<StepOutcome> {
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  if (!base || !token) {
    return { kind: "fail", error: "email_organize: platform proxy not configured" };
  }
  const res = await fetch(`${base}/api/aiflows/organize-email`, {
    method: "POST",
    headers: platformCallHeaders(base, token),
    body: JSON.stringify({
      businessId: run.business_id,
      ...(action.connectionId ? { connectionId: action.connectionId } : {}),
      ...(action.messageId ? { messageId: action.messageId } : {}),
      ...(action.emailLogId ? { emailLogId: action.emailLogId } : {}),
      actions: {
        ...(action.markRead ? { markRead: true } : {}),
        ...(action.markUnread ? { markUnread: true } : {}),
        ...(action.archive ? { archive: true } : {}),
        ...(action.unarchive ? { unarchive: true } : {}),
        ...(action.trash ? { trash: true } : {}),
        ...(action.star ? { star: true } : {}),
        ...(action.unstar ? { unstar: true } : {}),
        ...(action.addLabels?.length ? { addLabels: action.addLabels } : {}),
        ...(action.removeLabels?.length ? { removeLabels: action.removeLabels } : {}),
        ...(action.moveToFolder ? { moveToFolder: action.moveToFolder } : {}),
        // Raw rendered text; the gateway parses and clamps it to 1-10.
        ...(action.importanceText ? { importanceText: action.importanceText } : {})
      }
    })
  });
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(`email_organize: ${res.status}: ${body.slice(0, 200)}`);
  }
  let parsed: { ok?: boolean; detail?: string; data?: { provider?: string; detail?: string } };
  try {
    parsed = (await res.json()) as typeof parsed;
  } catch {
    throw new Error("email_organize: invalid response body");
  }
  if (!parsed.ok) {
    return {
      kind: "fail",
      error: `email_organize: ${parsed.detail ?? `http ${res.status}`}`
    };
  }
  return {
    kind: "ok",
    result: {
      organized: true,
      provider: parsed.data?.provider ?? null,
      message_id: action.messageId || null,
      // Partial outcomes ride the success result so run history shows them:
      // "no_score" (the model produced no number) and
      // "importance_row_not_found" (filed fine, nothing to score) both mean the
      // step succeeded and the score did not happen. Dropping them here would
      // restore the silent success the detail exists to prevent.
      ...(parsed.data?.detail ? { detail: parsed.data.detail } : {})
    }
  };
}

/**
 * send_email: deliver a templated email and note it in vars.actions_taken.
 * Delivery itself lives in deliverFlowEmail (shared with the send_sms
 * quiet-hours email fallback).
 */
async function sendEmailStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "send_email" }> & { idempotencySuffix?: string }
): Promise<StepOutcome> {
  // The planner resolved a TEMPLATED recipient to nothing usable (the lead has
  // no email on file yet). Mirror the send_sms / send_whatsapp skip path so a
  // lead-data gap never fails a run that has already claimed the referral.
  if (action.skipReason) {
    appendActionTaken(scope, "skipped the email (no recipient address)");
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  // Extraction-derived recipients (e.g. a lead-marketing email to
  // {{vars.lead_email}}) commonly resolve to the literal "none" when the lead
  // has no address. A non-deliverable `to` 4xxs at Resend and would fail the
  // whole run after a successful claim, so skip the send instead: the owner
  // still learns the outcome via actions_taken / notify_owner. cc/bcc are
  // already isPlausibleEmail-validated in the planner, so this is the address-shape
  // check the send_sms email fallback also applies (it requires an "@"), and
  // the backstop for a LITERAL bad address the planner lets through.
  if (!isPlausibleEmail(action.to)) {
    appendActionTaken(scope, `skipped email to "${action.to}" (no valid address)`);
    return { kind: "ok", skipped: true, result: { skipped: "invalid_recipient", to: action.to } };
  }
  // Clinic welcome email guard: the clinic-sheet flow sends its welcome
  // letter before the branch that notices a blank clinic name, so a row
  // that arrived without a clinic name still got the letter with the name
  // blank. Never send it unresolved, and never send it twice to the same
  // patient, so a re-run of an early patient does not double-welcome.
  // Test runs never reach this step (they are simulated earlier); the
  // testMode check is defense in depth.
  if (!scope.testMode && isClinicSheetRun(scope.trigger)) {
    if (clinicNameUnresolved(scope.vars.clinic_name)) {
      appendActionTaken(scope, "skipped the clinic welcome email (clinic name missing)");
      return { kind: "ok", skipped: true, result: { skipped: "clinic_name_missing" } };
    }
    const alreadySent = await clinicWelcomeEmailAlreadySent(supabase, {
      businessId: run.business_id,
      flowId: run.flow_id,
      phone: typeof scope.vars.lead_phone === "string" ? scope.vars.lead_phone : "",
      email: action.to
    });
    if (alreadySent) {
      appendActionTaken(
        scope,
        `skipped the clinic welcome email to ${action.to} (already sent)`
      );
      return { kind: "ok", skipped: true, result: { skipped: "clinic_welcome_already_sent" } };
    }
  }
  const stale = skipStaleCalendarReminder(
    scope,
    `${action.subject}\n${action.body}`,
    undefined
  );
  if (stale) return stale;
  // Lead-facing mail only: a flagged contact or a DNC tag blocks the send,
  // like the text gate in send_sms. Teammate and owner mail still goes out.
  if (
    isLeadEmailAddress(scope, action.to) &&
    (await isContactEmailDoNotContact(supabase, run.business_id, action.to))
  ) {
    appendActionTaken(scope, `skipped the email to ${action.to} (do not contact)`);
    return {
      kind: "ok",
      skipped: true,
      result: { skipped: DO_NOT_CONTACT_SKIP_REASON, to: action.to }
    };
  }
  const sent = await deliverFlowEmail(supabase, run, index, scope, action);
  if (sent.kind === "ok") {
    appendActionTaken(scope, `emailed ${action.to}`);
    // Same place the SMS path files its lead: after the send actually
    // succeeded, so a contact is never created for an email that never went.
    await recordEmailedLeadCustomerProfile(supabase, run, scope, action.to);
  }
  return sent;
}

type FlowEmailArgs = {
  to: string;
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  attachScreenshot: boolean;
  /** Named screenshots to attach instead of only the latest. Wins over attachScreenshot. */
  attachScreenshots?: AttachScreenshots;
  /** Rendered `business-docs:<documentId>` ref to attach (Resend path only). */
  attachDocumentRef?: string;
  /**
   * Resolved email_log row id to answer inside. Owner-mailbox path only: the
   * platform route turns it into the provider thread id + Message-Id and
   * claims the conversation for the email coworker.
   */
  replyToEmailLogId?: string;
  /** False threads without mirroring the original's recipients. */
  replyAll?: boolean;
  /** Sign with the branded platform signature (platform mail only). */
  brandedSignature?: boolean;
  fromConnectionId?: string;
  /** Extra key segment so one flow step can send more than once (a cadence). */
  idempotencySuffix?: string;
};

/** Bucket business documents (including filed agent artifacts) live in. */
const BUSINESS_DOCS_BUCKET = "business-docs";
/**
 * Attachment byte ceiling. Resend caps the whole payload at 40 MB; base64
 * inflates by ~4/3, so 15 MB of raw bytes leaves comfortable headroom for
 * the body + a screenshot riding along.
 */
const EMAIL_ATTACH_DOC_MAX_BYTES = 15 * 1024 * 1024;

/** The platform email domain tenant mailboxes live under. */
function tenantEmailDomain(): string {
  const raw = (Deno.env.get("TENANT_EMAIL_DOMAIN") ?? "").trim();
  return raw.length > 0 ? raw.toLowerCase() : "newcoworker.com";
}

/**
 * Resolve the dedicated AI-mailbox identity for a business so flow emails send
 * AS the coworker's own address (and replies route back to it, re-triggering
 * tenant_email flows).
 *
 * NEVER returns the platform sender: an account's outbound mail must always go
 * out as that account's coworker. Provisioning normally reserves the row, but we
 * self-heal here by creating the default (business UUID) mailbox if it's missing,
 * so a flow can never fall back to "New Coworker <contact@…>". A hard DB error
 * throws → the run retries rather than silently sending from the platform.
 */
async function ensureMailboxIdentity(
  supabase: Supabase,
  businessId: string
): Promise<{ from: string; address: string }> {
  const { data, error } = await supabase
    .from("tenant_mailboxes")
    .select("local_part")
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`ensureMailboxIdentity: ${error.message}`);
  let localPart = (data as { local_part?: string } | null)?.local_part ?? null;

  if (!localPart) {
    // Default local-part is the business UUID (mirrors ensureTenantMailbox in
    // the app).
    const fallback = businessId.toLowerCase();
    const { error: insertError } = await supabase
      .from("tenant_mailboxes")
      .insert({ business_id: businessId, local_part: fallback, personalized: false });
    if (insertError) {
      // 23505 = unique violation. The benign case is a concurrent insert for
      // THIS business (business_id PK), re-read and use the reserved row. But a
      // 23505 can also mean the local_part is already claimed by ANOTHER tenant;
      // in that case there's no row for this business and we must NOT fall back
      // to the default address (it would resolve to the wrong mailbox). Throw so
      // the run surfaces the conflict instead of sending as someone else.
      if ((insertError as { code?: string }).code !== "23505") {
        throw new Error(`ensureMailboxIdentity insert: ${insertError.message}`);
      }
      const { data: row } = await supabase
        .from("tenant_mailboxes")
        .select("local_part")
        .eq("business_id", businessId)
        .maybeSingle();
      localPart = (row as { local_part?: string } | null)?.local_part ?? null;
      if (!localPart) {
        throw new Error(
          `ensureMailboxIdentity: default mailbox local-part conflict for ${businessId}`
        );
      }
    } else {
      localPart = fallback;
    }
  }

  const address = `${String(localPart).toLowerCase()}@${tenantEmailDomain()}`;
  const { data: biz } = await supabase
    .from("businesses")
    .select("name")
    .eq("id", businessId)
    .maybeSingle();
  const name = (biz as { name?: string } | null)?.name?.trim();
  return { from: name ? `${name} <${address}>` : address, address };
}

/**
 * Deliver one flow email.
 *
 * Default path: platform Resend transport, but always sending FROM the tenant's
 * own AI mailbox (created on the fly if missing), never the platform identity.
 * Optionally attaches the screenshot a prior browse_extract stored (downloaded
 * from the private bucket by path, never by fetching a templatable URL). Missing
 * RESEND_API_KEY is a permanent setup error; a Resend/storage IO failure throws
 * so the run retries.
 *
 * `fromConnectionId` path: the owner chose "send as me", the worker calls the
 * app's gateway-guarded /api/aiflows/send-owner-email, which sends through the
 * owner's connected Gmail/Outlook (plain text only). A 200 ok:false
 * means the connection is missing/wrong, a permanent setup error; transport /
 * 5xx failures throw so the run retries.
 */
async function deliverFlowEmail(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: FlowEmailArgs
): Promise<StepOutcome> {
  if (action.fromConnectionId) {
    return deliverOwnerMailboxEmail(supabase, run, action);
  }
  const apiKey = Deno.env.get("RESEND_API_KEY") ?? "";
  if (!apiKey) return { kind: "fail", error: "send_email: RESEND_API_KEY is not configured" };

  const SCREENSHOT_FILENAME = "lead-screenshot.jpg";
  const attachments: { filename: string; content: string }[] = [];
  // Metadata logged onto email_log.attachments so the dashboard reading pane
  // can show + sign each attachment. A browse screenshot is copied into
  // email-attachments under this business before the row is written, so the
  // email keeps its own bytes when the 90-day screenshot sweep runs.
  const attachmentMetas: {
    filename: string;
    mime_type: string;
    size_bytes: number;
    storage_path: string;
    bucket: string;
  }[] = [];
  // Copy (or refuse) each attached screenshot before any send. A copy
  // failure throws out of this await, so the Resend fetch below does not
  // run. Selection is the published paths only (latest, or the named
  // registry list / "all"): a folder listing would also see failure and
  // debug shots the flow never published (see screenshotMmsUrls). Every
  // path is tenant-guarded inside selectScreenshotPaths.
  const shotPaths = wantsScreenshots(action)
    ? selectScreenshotPaths(
        run.business_id,
        scope.vars[SCREENSHOT_REGISTRY_VAR],
        action.attachScreenshots,
        scope.vars.screenshot_path
      )
    : [];
  for (const [shotIndex, path] of shotPaths.entries()) {
    const filename =
      shotIndex === 0 ? SCREENSHOT_FILENAME : `lead-screenshot-${shotIndex + 1}.jpg`;
    const shot: FlowEmailScreenshot = await sendFlowEmailAfterScreenshot({
      resolve: async () =>
        resolveFlowEmailScreenshot({
          businessId: run.business_id,
          sourcePath: path,
          filename,
          download: async (objectPath) => {
            const { data, error } = await supabase.storage.from(SCREENSHOT_BUCKET).download(objectPath);
            if (error) return { data: null, error: { message: error.message } };
            if (!data) return { data: null, error: null };
            return { data: new Uint8Array(await data.arrayBuffer()), error: null };
          },
          upload: async (bucket, dest, body) => {
            const { error: upErr } = await supabase.storage.from(bucket).upload(dest, body, {
              contentType: "image/jpeg",
              upsert: true
            });
            return { error: upErr ? { message: upErr.message } : null };
          },
          log: (message, details) => console.error(message, details)
        }),
      send: async (ready) => ready
    });
    if (shot.action === "fail") {
      return { kind: "fail", error: shot.error };
    }
    if (shot.action === "attach") {
      attachments.push({
        filename: shot.meta.filename,
        content: bytesToBase64(shot.bytes)
      });
      attachmentMetas.push(shot.meta);
    }
  }
  if (action.attachDocumentRef) {
    // Tenant gate: the ref must resolve to a READY document row keyed on THIS
    // run's own business id, another tenant's document id reads as missing.
    // Unlike a blank-rendered template (planned without the ref), a non-blank
    // ref that can't resolve is a permanent input problem: fail loudly rather
    // than quietly sending without the file the owner promised.
    const docMatch = /^business-docs:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      action.attachDocumentRef.trim()
    );
    if (!docMatch) {
      return {
        kind: "fail",
        error: `send_email: unrecognized attachment ref "${action.attachDocumentRef.slice(0, 120)}"`
      };
    }
    const { data: doc, error: docErr } = await supabase
      .from("business_documents")
      .select("id, title, status, mime_type, storage_path")
      .eq("business_id", run.business_id)
      .eq("id", docMatch[1])
      .maybeSingle();
    // A lookup fault is transient, throw so the run retries; failing open
    // here could only manifest as a false "document not found".
    if (docErr) throw new Error(`send_email: attachment lookup failed: ${docErr.message}`);
    const row = doc as {
      status?: string;
      mime_type?: string;
      storage_path?: string;
      title?: string;
    } | null;
    if (!row || row.status !== "ready") {
      return {
        kind: "fail",
        error: "send_email: attachment document not found in this business's Documents (or not ready)"
      };
    }
    const storagePath = row.storage_path ?? "";
    const { data, error } = await supabase.storage.from(BUSINESS_DOCS_BUCKET).download(storagePath);
    if (error || !data) {
      throw new Error(`send_email: attachment download failed: ${error?.message ?? "no data"}`);
    }
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > EMAIL_ATTACH_DOC_MAX_BYTES) {
      return {
        kind: "fail",
        error: `send_email: attachment document is empty or over ${EMAIL_ATTACH_DOC_MAX_BYTES} bytes`
      };
    }
    const filename = storagePath.split("/").pop() || row.title || "document";
    attachments.push({ filename, content: bytesToBase64(bytes) });
    attachmentMetas.push({
      filename,
      mime_type: row.mime_type ?? "application/octet-stream",
      size_bytes: bytes.byteLength,
      storage_path: storagePath,
      bucket: BUSINESS_DOCS_BUCKET
    });
  }

  // Always send AS the tenant's own AI mailbox (creating it if missing) so the
  // platform identity is NEVER used on a business's behalf, and replies come
  // back to the coworker (re-triggering tenant_email flows).
  const mailbox = await ensureMailboxIdentity(supabase, run.business_id);
  const fromHeader = mailbox.from;
  const replyTo = mailbox.address;

  const res = await fetch(`${resendApiBase()}/emails`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // Resend de-duplicates on retry, mirroring the Telnyx idempotency keys.
      "Idempotency-Key": action.idempotencySuffix
        ? `aiflow-email/${run.id}/${index}/${action.idempotencySuffix}`
        : `aiflow-email/${run.id}/${index}`
    },
    body: JSON.stringify({
      from: fromHeader,
      to: action.to,
      ...(action.cc && action.cc.length > 0 ? { cc: action.cc } : {}),
      ...(action.bcc && action.bcc.length > 0 ? { bcc: action.bcc } : {}),
      reply_to: replyTo,
      subject: action.subject,
      text: action.body,
      ...(attachments.length > 0 ? { attachments } : {})
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`send_email: resend ${res.status}: ${body.slice(0, 200)}`);
  }
  let emailId: string | null = null;
  try {
    emailId = ((await res.json()) as { id?: string })?.id ?? null;
  } catch {
    emailId = null;
  }
  await logFlowEmail(supabase, run, {
    to: action.to,
    cc: action.cc,
    bcc: action.bcc,
    from: fromHeader,
    subject: action.subject,
    body: action.body,
    source: "tenant_mailbox_outbound",
    providerMessageId: emailId,
    attachments: attachmentMetas
  });
  return {
    kind: "ok",
    result: { to: action.to, emailId, attached: attachments.length > 0 }
  };
}

/**
 * run_agent: hand the rendered input (text or a document ref) to the
 * platform's gateway-guarded run-agent endpoint, which re-checks the agent
 * exists + is enabled, resolves the document when a ref rode along,
 * executes the transformation on central Gemini, meters the spend into the
 * shared AI budget, records the agent_runs history row (source='flow'),
 * optionally files the artifact into Business Documents, and returns the
 * artifact, stamped here into {{vars.<saveAs>}} (plus
 * {{vars.<saveAs>_document_id}} / _document_title when filed).
 */
/**
 * Headers for a worker to platform callback.
 *
 * The Origin is load-bearing, not decoration. Vercel rejects an origin-less
 * cross-site POST to several of these routes with
 * `{"error":"FORBIDDEN","message":"CSRF validation failed"}` BEFORE the
 * handler runs, and a server-to-server `fetch` sends no Origin at all. That
 * silently blocked every `run_agent` and connected-mailbox `email_organize`
 * call a flow ever made: `agent_runs` had zero rows with `source = 'flow'`
 * across the whole history of the feature.
 *
 * The bearer token remains the actual authentication (gatewayBusinessGuard
 * binds it to the business); this only satisfies a browser-shaped check that
 * a token-authenticated backend call should never have been subject to.
 * Same-origin by construction: it names the platform we are calling.
 */
function platformCallHeaders(base: string, token: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`
  };
  try {
    headers.Origin = new URL(base).origin;
  } catch {
    // A malformed AIFLOW_PLATFORM_URL fails later at fetch with a clearer
    // error than anything we could add here.
  }
  return headers;
}

async function runAgentStep(
  scope: Scope,
  run: RunRow,
  action: Extract<StepAction, { kind: "run_agent" }>
): Promise<StepOutcome> {
  const label = action.agentName ? `agent "${action.agentName}"` : "agent";
  // Templated input rendered to nothing: the lead/run simply has no content
  // to transform, skip (var lands ""), don't fail the flow.
  if (action.skipReason) {
    scope.vars[action.saveAs] = "";
    scope.vars[`${action.saveAs}_document_id`] = "";
    scope.vars[`${action.saveAs}_document_title`] = "";
    appendActionTaken(scope, `skipped ${label} run (${action.skipReason})`);
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  if (!base || !token) {
    return { kind: "fail", error: "run_agent: platform proxy not configured" };
  }
  const res = await fetch(`${base}/api/aiflows/run-agent`, {
    method: "POST",
    headers: platformCallHeaders(base, token),
    body: JSON.stringify({
      businessId: run.business_id,
      agentId: action.agentId,
      ...(action.documentRef
        ? { documentRef: action.documentRef }
        : { input: action.input }),
      ...(action.saveTitle ? { saveDocument: { title: action.saveTitle } } : {}),
      flowRunId: run.id
    })
  });
  // 5xx = transport/platform fault → throw so the run retries. 2xx/4xx carry
  // a { ok, detail } body: ok:false there is a permanent setup/budget error
  // (agent missing/disabled, budget exhausted, model refused) → fail without
  // burning retries on a deterministic outcome.
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(`run_agent: platform call ${res.status}: ${body.slice(0, 200)}`);
  }
  let parsed: {
    ok?: boolean;
    detail?: string;
    data?: {
      output?: string;
      runId?: string;
      filed?: { documentId: string; title: string } | null;
      fileError?: string;
    };
  };
  try {
    parsed = (await res.json()) as typeof parsed;
  } catch {
    throw new Error("run_agent: platform call returned an invalid body");
  }
  if (!parsed.ok || typeof parsed.data?.output !== "string") {
    return {
      kind: "fail",
      error: `run_agent: ${label} run failed (${parsed.detail ?? `http ${res.status}`})`
    };
  }
  scope.vars[action.saveAs] = parsed.data.output;
  // Filed-artifact linkage for later steps (share_document pickers can't
  // reference these, but notify_owner/send_email templates can).
  scope.vars[`${action.saveAs}_document_id`] = parsed.data.filed?.documentId ?? "";
  scope.vars[`${action.saveAs}_document_title`] = parsed.data.filed?.title ?? "";
  appendActionTaken(scope, `ran ${label} (${parsed.data.output.length} chars → {{vars.${action.saveAs}}})`);
  if (parsed.data.filed) {
    appendActionTaken(scope, `filed ${label} output as "${parsed.data.filed.title}"`);
  }
  return {
    kind: "ok",
    result: {
      agentId: action.agentId,
      ...(action.agentName ? { agentName: action.agentName } : {}),
      agent_run_id: parsed.data.runId ?? null,
      output_chars: parsed.data.output.length,
      saved_as: action.saveAs,
      ...(action.documentRef ? { document: action.documentRef } : {}),
      ...(parsed.data.filed ? { filed: parsed.data.filed } : {}),
      ...(parsed.data.fileError ? { file_error: parsed.data.fileError } : {})
    }
  };
}

/** Send via the owner's connected mailbox through the platform adapter. */
async function deliverOwnerMailboxEmail(
  supabase: Supabase,
  run: RunRow,
  action: FlowEmailArgs
): Promise<StepOutcome> {
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  if (!base || !token) {
    return { kind: "fail", error: "send_email: platform proxy not configured for owner-mailbox send" };
  }
  const res = await fetch(`${base}/api/aiflows/send-owner-email`, {
    method: "POST",
    headers: platformCallHeaders(base, token),
    body: JSON.stringify({
      businessId: run.business_id,
      connectionId: action.fromConnectionId,
      toEmail: action.to,
      ...(action.cc && action.cc.length > 0 ? { cc: action.cc } : {}),
      ...(action.bcc && action.bcc.length > 0 ? { bcc: action.bcc } : {}),
      subject: action.subject,
      bodyText: action.body,
      // The route resolves this to the row's provider thread id + Message-Id
      // and threads the send, then claims the conversation for the email
      // coworker. Forwarded raw: the worker holds no email_log access.
      ...(action.replyToEmailLogId ? { replyToEmailLogId: action.replyToEmailLogId } : {}),
      // Off for a flow that writes separate, tailored notes: mirroring the
      // original's recipients would put both parties back on both messages.
      ...(action.replyAll === false ? { replyAll: false } : {}),
      ...(action.brandedSignature ? { brandedSignature: true } : {})
    })
  });
  // 5xx = provider/transport fault → throw so the run retries. 2xx/4xx carry a
  // { ok, detail } body: ok:false there is a permanent setup error (connection
  // missing / not an email connection / bad args) → fail without retries.
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(`send_email: owner-mailbox send ${res.status}: ${body.slice(0, 200)}`);
  }
  let parsed: {
    ok?: boolean;
    detail?: string;
    data?: {
      messageId?: string | null;
      provider?: string;
      fromEmail?: string | null;
      threadId?: string | null;
    };
  };
  try {
    parsed = (await res.json()) as typeof parsed;
  } catch {
    throw new Error("send_email: owner-mailbox send returned an invalid body");
  }
  if (!parsed.ok) {
    return {
      kind: "fail",
      error: `send_email: owner-mailbox send failed (${parsed.detail ?? `http ${res.status}`})`
    };
  }
  await logFlowEmail(supabase, run, {
    to: action.to,
    cc: action.cc,
    bcc: action.bcc,
    // The adapter reports the address the mail left from; null (rendered as a
    // dash) when the connection metadata has none. Never the provider name:
    // "google" in a FROM column reads as a bug.
    from: parsed.data?.fromEmail ?? null,
    subject: action.subject,
    body: action.body,
    source: "owner_mailbox",
    providerMessageId: parsed.data?.messageId ?? null,
    threadId: parsed.data?.threadId ?? null
  });
  return {
    kind: "ok",
    result: {
      to: action.to,
      emailId: parsed.data?.messageId ?? null,
      provider: parsed.data?.provider ?? null,
      sent_from: "owner_mailbox"
    }
  };
}

/**
 * Booking link click guard (KYP Ads, NCPO brief Dec 4): a lead who tapped
 * a tracked booking link must not be tagged Inactive as a cold lead.
 *
 * The guard runs in runStep, not the planner: planStep is pure and cannot
 * read sms_links. It hooks the two steps the cold sequence already has,
 * in order: a cold notify_owner alert is rerouted to the "opened the
 * calendar but didn't book" alert, and the update_contact step that adds
 * the Inactive tag is skipped, with the lead getting one more text with
 * the same booking link. No flow edit is needed: the check is default-on
 * for every flow (options.checkBookingLinkBeforeInactive opts out), and
 * the reroute/nudge markers in scope.vars keep each send to once per run.
 */
function bookingLinkLeadPhone(scope: Scope): string {
  const raw = scope.vars?.lead_phone;
  return typeof raw === "string" ? raw.trim() : "";
}

function bookingLinkLeadName(scope: Scope): string {
  const raw = bookingLinkLeadNameRaw(scope);
  return raw ? raw : "This lead";
}

/**
 * Raw lead name, "" when absent: the lead-facing nudge greeting. The
 * "This lead" fallback in bookingLinkLeadName is owner-facing only;
 * passing it to the nudge would greet a nameless lead as "Hi This,".
 */
function bookingLinkLeadNameRaw(scope: Scope): string {
  const raw = scope.vars?.lead_name;
  return typeof raw === "string" ? raw.trim() : "";
}

function bookingLinkClickZone(scope: Scope): string {
  return scope.businessTimezone ?? scope.contactTimezone ?? "UTC";
}

/**
 * The quiet-hours plan for the one extra booking link text: the flow's
 * own lead-facing quiet hours when it has any, else the flow time window
 * as a quiet plan (do not send after it closes, resume when it opens).
 * Undefined when the flow configures neither, so the text goes out
 * immediately, exactly like the flow's own sends would.
 */
function bookingLinkNudgeQuiet(scope: Scope): SendSmsQuietPlan | undefined {
  const q = scope.flowQuietHours;
  if (q) {
    return {
      timezone: resolveRecipientZone(scope, q.timezone, q.lockTimezone === true),
      ...(q.lockTimezone === true ? { lockTimezone: true as const } : {}),
      noSendAfter: q.noSendAfter,
      resumeAt: q.resumeAt,
      ...(scope.contactTimezoneCandidates?.length
        ? { candidateTimezones: scope.contactTimezoneCandidates }
        : {}),
      emailTo: "",
      emailSubject: "Following up on your inquiry"
    };
  }
  const window = scope.timeWindow;
  if (!window) return undefined;
  return {
    timezone: resolveRecipientZone(scope, window.timezone),
    noSendAfter: window.end,
    resumeAt: window.start,
    // The nudge goes out through sendSmsStep, outside the flow
    // time-window gate, so the window's days carry into the quiet plan:
    // a closed day defers the nudge to the next open day at resumeAt.
    // (FlowTimeWindow has no windows list on this main, so there is no
    // list to carry.)
    ...(window.daysOfWeek ? { daysOfWeek: window.daysOfWeek } : {}),
    ...(scope.contactTimezoneCandidates?.length
      ? { candidateTimezones: scope.contactTimezoneCandidates }
      : {}),
    emailTo: "",
    emailSubject: "Following up on your inquiry"
  };
}

/**
 * Cold lead owner alerts gain the lead's tracked link clicks, and when
 * the lead tapped a booking link in the last 3 days the alert is
 * rerouted to the "opened the calendar but didn't book" text instead.
 * Non-cold alerts are untouched, and an alert with no clicks reads
 * exactly as today. When the run was already rerouted (update_contact
 * sent the calendar alert and set the flag), the notify_owner alert is
 * skipped instead: null, so the caller records a skipped step with the
 * reason rather than sending the cold text again. The lead-owner path
 * never reroutes and its recipient never got the calendar alert, so it
 * keeps the click summary append.
 */
async function applyBookingLinkClickToOwnerAlert<
  A extends
    | Extract<StepAction, { kind: "notify_owner" }>
    | Extract<StepAction, { kind: "notify_lead_owner" }>
>(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: A,
  opts: { reroute: boolean }
): Promise<A | null> {
  if (scope.bookingLinkCheckApplies === false) return action;
  if (!isColdLeadOwnerAlert(action.message)) return action;
  const phone = bookingLinkLeadPhone(scope);
  if (!phone) return action;
  // sms_links.to_e164 stores the coerced number, so the lookup must use
  // the same coerceDialableE164 number the step does: a loose NANP
  // lead_phone would otherwise find no clicks.
  const e164 = coerceDialableE164(phone, { defaultCountry: scope.phoneCountry });
  if (!e164) return action;
  const clicks = await listRecentLinkClicks(supabase, {
    businessId: run.business_id,
    toE164: e164,
    days: BOOKING_LINK_CLICK_LOOKBACK_DAYS,
    now: new Date()
  });
  if (clicks.length === 0) return action;
  const zone = bookingLinkClickZone(scope);
  const recent = recentBookingClick(clicks, new Date());
  // A flow that tags Inactive before the cold alert already sent the
  // calendar alert from the update_contact path and set the flag; this
  // path must not send it a second time. When the flag is unset it
  // reroutes; when it is already set the owner already has the calendar
  // alert with the click info, so the cold text (which says the lead was
  // marked Inactive) would contradict the reroute and the alert is
  // skipped instead, with null so the caller records the skip reason.
  if (opts.reroute && recent && scope.vars[BOOKING_LINK_REROUTED_VAR] !== "1") {
    scope.vars[BOOKING_LINK_REROUTED_VAR] = "1";
    return {
      ...action,
      message: bookingClickRerouteAlert(bookingLinkLeadName(scope), recent, zone, clicks)
    };
  }
  if (opts.reroute && recent && scope.vars[BOOKING_LINK_REROUTED_VAR] === "1") {
    return null;
  }
  return { ...action, message: `${action.message}\n${formatLinkClickSummary(clicks, zone)}` };
}

/**
 * The Inactive tag guard: when the lead tapped a tracked booking link in
 * the last 3 days, skip the tag, alert the owner (unless the cold alert
 * step already rerouted this run), and send the lead the booking link
 * once more. Returns null when the tag should land as today.
 */
async function maybeRerouteInactiveForBookingClick(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "update_contact" }>
): Promise<StepOutcome | null> {
  if (scope.bookingLinkCheckApplies === false) return null;
  if (action.skipReason) return null;
  if (!action.addTags.some((tag) => tag.trim().toLowerCase() === "inactive")) return null;
  // The click lookup and the nudge must use the step's own coerced number
  // (action.e164, the contact being updated): the step's phoneVar may be
  // something other than lead_phone, and sms_links.to_e164 stores the
  // coerced number, so the raw lead_phone var would find no clicks and
  // could text the wrong number.
  const phone = action.e164;
  if (!phone) return null;
  const clicks = await listRecentLinkClicks(supabase, {
    businessId: run.business_id,
    toE164: phone,
    days: BOOKING_LINK_CLICK_LOOKBACK_DAYS,
    now: new Date()
  });
  const recent = recentBookingClick(clicks, new Date());
  if (!recent) return null;
  const zone = bookingLinkClickZone(scope);
  const leadName = bookingLinkLeadName(scope);
  // Owner alert first, unless the cold alert step already rerouted this run.
  if (scope.vars[BOOKING_LINK_REROUTED_VAR] !== "1") {
    const alertOutcome = await notifyOwnerStep(supabase, run, index, {
      kind: "notify_owner",
      message: bookingClickRerouteAlert(leadName, recent, zone, clicks)
    });
    if (alertOutcome.kind !== "ok") return alertOutcome;
    scope.vars[BOOKING_LINK_REROUTED_VAR] = "1";
  }
  // One extra booking link text, through the normal send path so quiet
  // hours, DNC, and link shortening all apply. A defer parks the run and
  // the step retries at resume; a failed send is noted, not fatal: the
  // tag skip is the decision, the nudge is best-effort.
  if (scope.vars[BOOKING_LINK_NUDGE_SENT_VAR] !== "1") {
    const quiet = bookingLinkNudgeQuiet(scope);
    const nudgeOutcome = await sendSmsStep(supabase, run, index, scope, {
      kind: "send_sms",
      to: phone,
      // The nudge is lead-facing, so it gets the raw name (empty when
      // absent, which bookingClickNudgeText greets as "Hi there,"); the
      // "This lead" fallback stays with the owner alert above.
      body: bookingClickNudgeText(bookingLinkLeadNameRaw(scope), recent.originalUrl),
      ...(quiet ? { quiet } : {})
    });
    if (nudgeOutcome.kind === "defer") return nudgeOutcome;
    if (nudgeOutcome.kind === "ok" && !nudgeOutcome.skipped) {
      scope.vars[BOOKING_LINK_NUDGE_SENT_VAR] = "1";
    } else {
      appendActionTaken(
        scope,
        `the booking link nudge to ${leadName} did not go out ` +
          `(${nudgeOutcome.kind === "ok" ? "skipped" : "failed"}), the Inactive tag was still skipped`
      );
    }
  }
  appendActionTaken(
    scope,
    `${leadName} tapped the booking link ${formatClickTime(recent.clickedAt, zone)} so the Inactive tag was skipped`
  );
  return {
    kind: "ok",
    skipped: true,
    result: { skipped: "booking_link_click_reroute", customer_e164: phone }
  };
}

async function notifyOwnerStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  action: Extract<StepAction, { kind: "notify_owner" }>,
  mediaUrls?: string[],
  opts?: { skipRender?: boolean; idempotencyKey?: string }
): Promise<StepOutcome> {
  // A batched no-reply result and a flush send both skip the render: the
  // planned message already carries its lead header, and rendering would
  // stamp this run as alerted (stampOwnerAlert) before anything went out.
  // A flush summary must never gain the representative run's single-lead
  // header either, so it travels verbatim.
  if (!action.notifyBatch && !opts?.skipRender) {
    const rendered = await renderOwnerAlert(supabase, run, action.message);
    if (rendered.kind === "wait") return rendered.wait;
    action = { ...action, message: rendered.text };
  }
  await telemetryRecord(supabase, "ai_flow_notify_owner", {
    run_id: run.id,
    business_id: run.business_id,
    message: action.message.slice(0, 300)
  });
  // Best-effort owner SMS to the configured forward number.
  const { data: settingsRow } = await supabase
    .from("business_telnyx_settings")
    .select("forward_to_e164")
    .eq("business_id", run.business_id)
    .maybeSingle();
  const configured = (
    (settingsRow as { forward_to_e164?: string | null } | null)?.forward_to_e164 ?? ""
  ).trim();
  // The forward number is the account owner. Time off still reaches them
  // when they are the only recipient. Checked before the cooldown stamp so
  // a lookup failure retries instead of silencing the next attempt.
  let destination = configured;
  if (destination) {
    const filtered = await filterFlowAlertPhones(supabase, run.business_id, [destination]);
    destination = filtered.recipients[0] ?? "";
  }
  // Batched no-reply results never reach the send ladder below: the run is
  // complete once this result is recorded (recordStep stores the outcome in
  // ai_flow_run_steps), and the per-minute tick flushes the burst as one
  // summary. The cooldown claim is deliberately skipped here: the batch
  // window IS the coalescing, and claiming at queue time would stamp a
  // window for a text that has not gone out yet and silently drop later
  // names when the key is shared across leads.
  if (action.notifyBatch) {
    const batch = action.notifyBatch;
    const batchKey = noReplyBatchGroupKey({
      businessId: run.business_id,
      flowId: run.flow_id,
      stepId: batch.stepId,
      destination
    });
    await telemetryRecord(supabase, "ai_flow_notify_owner_batched", {
      run_id: run.id,
      business_id: run.business_id,
      step_id: batch.stepId,
      batch_key: batchKey
    });
    return {
      kind: "ok",
      result: {
        notified: "batched",
        batch: "no_reply",
        batch_key: batchKey,
        batch_step_id: batch.stepId,
        batch_lead_name: batch.leadName,
        batch_prefix: batch.prefix,
        batch_rest: batch.rest,
        batch_message: action.message,
        batch_destination: destination
      }
    };
  }
  const cfg = await messagingConfig(supabase, run.business_id);
  // Email-fallback plumbing (owner_notify_fallback.ts): the notify CONTENT
  // still reaches the owner when SMS cannot carry it.
  const fallbackNotifyUrl = `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/notifications`;
  const fallbackBearer = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const emailFallback = (
    reason: OwnerNotifyFallbackReason,
    detail?: string | null
  ): Promise<OwnerNotifyFallbackResult> =>
    sendOwnerNotifyFallback(supabase, {
      businessId: run.business_id,
      runId: run.id,
      stepIndex: index,
      message: action.message,
      reason,
      phone: destination || configured || null,
      detail: detail ?? null,
      notifyUrl: fallbackNotifyUrl,
      bearer: fallbackBearer,
      // A caller-supplied idempotency key dedupes the email leg on
      // that key (not run+step), matching the SMS legs below.
      ...(opts?.idempotencyKey ? { dedupeKey: opts.idempotencyKey } : {})
    });
  // Cooldown claim BEFORE any work that costs money or mints rows, and
  // BEFORE the channel choice: the window rate-limits the NOTIFICATION,
  // however it travels, so the email fallback honors it exactly like the
  // text. The RPC decides atomically (see the migration): true means send,
  // false means an alert for this key already went out inside the window.
  // An RPC error fails OPEN and sends: a duplicate text is a nuisance, a
  // swallowed lead alert is a lost lead.
  //
  // The claim STAMPS the window, so every path that ends without a
  // notification having gone out has to give it back (`releaseClaim`
  // below), or a carrier error would silence the retry with the failed
  // attempt's own stamp. Same shape as link-click-notify.ts releasing
  // `notified_at`.
  let claimHeld = false;
  if (action.cooldown) {
    const { data: claimed, error: claimErr } = await supabase.rpc(
      "ai_flow_claim_notify_cooldown",
      {
        p_business_id: run.business_id,
        p_flow_id: run.flow_id,
        p_step_id: action.cooldown.stepId,
        p_cooldown_key: action.cooldown.key,
        p_minutes: action.cooldown.minutes
      }
    );
    if (claimErr) {
      console.warn("notify_owner: cooldown claim failed, sending anyway", claimErr.message);
    } else if (claimed === false) {
      await telemetryRecord(supabase, "ai_flow_notify_owner_cooldown_skip", {
        run_id: run.id,
        business_id: run.business_id,
        step_id: action.cooldown.stepId,
        minutes: action.cooldown.minutes
      });
      return { kind: "ok", skipped: true, result: { notified: null, skipped: "cooldown" } };
    } else {
      claimHeld = true;
    }
  }
  // Deleting the row (rather than restoring a previous timestamp) is the
  // correct undo: a claim only succeeds when the window was ABSENT or
  // already EXPIRED, and to every future claim those two states are the
  // same thing. Best-effort, like the rest of this teardown: a failed
  // release costs one suppressed alert, never a crash on the error path.
  const releaseClaim = async (): Promise<void> => {
    if (!claimHeld || !action.cooldown) return;
    claimHeld = false;
    try {
      const { error } = await supabase
        .from("ai_flow_notify_cooldowns")
        .delete()
        .eq("business_id", run.business_id)
        .eq("flow_id", run.flow_id)
        .eq("step_id", action.cooldown.stepId)
        .eq("cooldown_key", action.cooldown.key);
      if (error) console.warn("notify_owner: cooldown release failed", error.message);
    } catch (e) {
      console.warn("notify_owner: cooldown release threw", e instanceof Error ? e.message : e);
    }
  };
  if (!destination) {
    // Previously a SILENT success: no forwarding number meant the owner
    // simply never learned the flow wanted them. The content now goes by
    // email, with a note inviting them to add a number. A failed post
    // reverts to the old silent outcome rather than failing the run over
    // a bonus channel.
    const fb = await emailFallback("no_phone");
    if (fb === "post_failed") {
      await releaseClaim();
      return { kind: "ok", result: { notified: null } };
    }
    await telemetryRecord(supabase, "ai_flow_notify_owner_email_fallback", {
      run_id: run.id,
      business_id: run.business_id,
      reason: "no_phone"
    });
    return { kind: "ok", result: { notified: "email", fallback: "no_phone" } };
  }
  // ORDER MATTERS: this sits ABOVE the `!cfg` guard on purpose. Whether we
  // hold a messaging profile has no bearing on a number that cannot receive
  // our SMS in the first place, so the email is the right answer either way.
  // With the checks the other way round (as they were until this change, a
  // leftover of the single `if (forward && cfg)` guard this branch was split
  // out of), a tenant with no messaging profile AND an unreachable number
  // fell through to a silent `notified: null`, which is precisely the loss
  // the fallback exists to end.
  if (isInternationalSmsDestination(smsDestinationCountry(destination))) {
    // With the platform alpha sender configured (post-registration,
    // TELNYX_INTL_ALPHA_PROFILE_ID set), the notify rides the one-way
    // NEWCOWORKER identity with its no-reply line: an international owner
    // still gets the text, on their actual phone. Any failure (an
    // unregistered destination country, a carrier reject) falls through to
    // the email fallback below, so the owner never gets less than today.
    const alphaProfile = alphaOwnerAlertProfile(smsDestinationCountry(destination));
    const alphaApiKey = cfg?.apiKey ?? Deno.env.get("TELNYX_API_KEY") ?? "";
    if (alphaProfile && alphaApiKey) {
      const alphaText = prepareSmsBody(
        withAlphaNoReplyLine(
          applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${action.message}`)
        )
      );
      const alphaSend = await sendQuotaReservedSms(supabase, run.business_id, {
        apiKey: alphaApiKey,
        messagingProfileId: alphaProfile,
        toE164: destination,
        text: alphaText,
        idempotencyKey: opts?.idempotencyKey
          ? `${opts.idempotencyKey}:alpha`
          : `aiflow-notify-alpha:${run.id}:${index}`
      }, { surface: "notify_owner_alpha" });
      if (alphaSend.ok) {
        await logOutboundSms(supabase, run, {
          to: destination,
          from: null,
          body: alphaText,
          source: "owner_notify",
          telnyxMessageId: telnyxMessageIdFromBody(alphaSend.body)
        });
        await telemetryRecord(supabase, "ai_flow_notify_owner_alpha_sms", {
          run_id: run.id,
          business_id: run.business_id
        });
        return { kind: "ok", result: { notified: destination, channel: "alpha_sms" } };
      }
      if (alphaSend.capped) {
        // The monthly cap refused the text; the content goes by email with
        // the cap explanation, exactly like the unreachable-number path
        // below. If even the email post fails, throw so the run retries.
        const fb = await emailFallback("monthly_sms_limit");
        if (fb === "post_failed") {
          await releaseClaim();
          throw new Error("notify_owner email fallback post failed (monthly_sms_limit)");
        }
        await telemetryRecord(supabase, "ai_flow_notify_owner_email_fallback", {
          run_id: run.id,
          business_id: run.business_id,
          reason: "monthly_sms_limit"
        });
        return { kind: "ok", result: { notified: "email", fallback: "monthly_sms_limit" } };
      }
      await telemetryRecord(supabase, "ai_flow_notify_owner_alpha_sms_failed", {
        run_id: run.id,
        business_id: run.business_id,
        status: alphaSend.status
      });
    }
    // The forwarding number cannot receive our SMS from long codes
    // (domestic-only: Telnyx ticket #557577, Aug 2026), and either no alpha
    // sender is configured or its send just failed. The content goes by
    // email with fix-it guidance, since this state is the owner's own
    // configured number and the dashboard warned about it at save time. If
    // even the email post fails, throw so the run retries: SMS being
    // impossible, the retry is the email's second chance.
    const fb = await emailFallback("sms_unreachable");
    if (fb === "post_failed") {
      await releaseClaim();
      throw new Error("notify_owner email fallback post failed (sms_unreachable)");
    }
    await telemetryRecord(supabase, "ai_flow_notify_owner_email_fallback", {
      run_id: run.id,
      business_id: run.business_id,
      reason: "sms_unreachable"
    });
    return { kind: "ok", result: { notified: "email", fallback: "sms_unreachable" } };
  }
  // Reachable number, but no messaging profile resolved, so no text can be
  // built. This is NOT an onboarding state. messagingConfig starts from the
  // platform-wide TELNYX_MESSAGING_PROFILE_ID and a business row only
  // OVERRIDES it, so getting here means that platform secret is missing, which
  // breaks SMS for every tenant at once rather than for one. Checked
  // 2026-08-07: both platform secrets are set, all five configured tenants
  // resolve a profile, and the three without a settings row have no forwarding
  // number either, so they leave through the no_phone branch above.
  //
  // Still a silent no-op for the OWNER, deliberately: a fourth fallback reason
  // would have to say "our own SMS setup is incomplete", which is neither
  // their doing nor theirs to fix, and the other three all name something they
  // can act on. It is no longer silent for US, which is the part that matters.
  // Unrecorded, the one scenario that reaches this line would drop every
  // notify_owner across the fleet with no signal anywhere, and we would hear
  // about it from a customer.
  if (!cfg) {
    console.error(
      "notify_owner: no messaging profile resolved (check the TELNYX_MESSAGING_PROFILE_ID platform secret)"
    );
    await telemetryRecord(supabase, "ai_flow_notify_owner_no_messaging_config", {
      run_id: run.id,
      business_id: run.business_id
    });
    await releaseClaim();
    return { kind: "ok", result: { notified: null, alert_to: destination } };
  }
  // Owner links are shortened for length but NOT tracked: this is Brian's
  // own tap on his own alert, and counting it would inflate the lead
  // click-through numbers the flow funnels report. `tracked: false` marks
  // the row so the click RPC redirects without logging and the analytics
  // reads skip it. Fail-safe like the lead path: any error leaves the URL
  // long, and a failed send deletes the rows so no live redirect survives
  // for a text nobody received. Third-party portal links are never
  // shortened at all: iMessage unfurls a bare agents.listwithclever.com
  // URL to the real portal, while a newcoworker.com/s/<code> link hides
  // the destination behind "newcoworker.com". Our own dashboard links
  // still shrink, so the text stays short.
  let shortened: Awaited<ReturnType<typeof shortenSmsBodyUrls>> = { text: action.message, links: [] };
  // Flipped the instant Telnyx accepts the message. Everything after that
  // point (the outbound log, the link pairing) is bookkeeping: if THAT
  // throws, the owner has the text in hand, so the teardown below must not
  // run or the retry would send a duplicate and kill a live short link.
  let sent = false;
  try {
    const notifySmsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
    shortened = await shortenSmsBodyUrls(supabase, {
      businessId: run.business_id,
      text: action.message,
      source: "owner_notify",
      baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
      toE164: destination,
      flowId: run.flow_id,
      runId: run.id,
      tracked: false,
      shorteningEnabled: notifySmsShortening.shorteningEnabled,
      neverShortenDomains: notifySmsShortening.neverShortenDomains,
      // Portal links stay full; only newcoworker.com links shorten.
      shortenExternalUrls: false
    });
    const text = prepareSmsBody(
      applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${shortened.text}`)
    );
    // Quota-reserved owner traffic: refused at the monthly cap (after one
    // auto-reload retry), with the content falling back to email below.
    const send = await sendQuotaReservedSms(supabase, run.business_id, {
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164: destination,
      text,
      // Step-indexed, like send_sms: a run whose branches fire two
      // notify_owner steps must not have the second one swallowed by Telnyx
      // as a replay of the first.
      idempotencyKey: opts?.idempotencyKey ?? `aiflow-notify:${run.id}:${index}`,
      // Domestic long-code only. The alpha and email paths above return
      // before this send, so an international owner never gets the image.
      ...(mediaUrls && mediaUrls.length > 0 ? { mediaUrls } : {})
    }, { surface: "notify_owner" });
    if (!send.ok) {
      // The monthly cap refused the text: same shape as the permanent
      // carrier-rejection branch below, but with the cap reason, so the
      // owner learns texting is paused and how to resume it. A failed
      // email post falls through to the throw so the run retries.
      if (send.capped) {
        const fb = await emailFallback("monthly_sms_limit");
        if (fb !== "post_failed") {
          await deleteShortLinks(supabase, shortened.links);
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "warn",
            event: "notify_owner_sms_capped_email_fallback",
            message: "notify_owner SMS refused at the monthly cap; content delivered by email",
            payload: { run_id: run.id, flow_id: run.flow_id, to: destination }
          });
          await telemetryRecord(supabase, "ai_flow_notify_owner_email_fallback", {
            run_id: run.id,
            business_id: run.business_id,
            reason: "monthly_sms_limit"
          });
          // The notification went out (by email), so the cooldown claim
          // stays. `sent` remains false but we return before the catch.
          return { kind: "ok", result: { notified: "email", fallback: "monthly_sms_limit" } };
        }
      }
      // A permanent carrier rejection (4xx, not 408/429) cannot change on
      // retry, so the content falls back to email NOW, with neutral
      // wording: a rejection of a reachable number can be OUR fault (the
      // Aug 6 2026 Canada-whitelist outage rejected James's +1514 with
      // 40309), so the owner is never told to fix their number here. Loud
      // for operators via system log: a burst of these is a platform
      // incident, and the fallback must not make it invisible.
      if (isPermanentTelnyxSmsFailure(send.status)) {
        const detail = `telnyx ${send.status}: ${send.body.slice(0, 200)}`;
        const fb = await emailFallback("sms_rejected", detail);
        if (fb !== "post_failed") {
          await deleteShortLinks(supabase, shortened.links);
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "warn",
            event: "notify_owner_sms_failed_email_fallback",
            message: `notify_owner SMS rejected (${send.status}); content delivered by email`,
            payload: { run_id: run.id, flow_id: run.flow_id, to: destination, detail }
          });
          await telemetryRecord(supabase, "ai_flow_notify_owner_email_fallback", {
            run_id: run.id,
            business_id: run.business_id,
            reason: "sms_rejected",
            status: send.status
          });
          // The notification went out (by email), so the cooldown claim
          // stays. `sent` remains false but we return before the catch.
          return { kind: "ok", result: { notified: "email", fallback: "sms_rejected" } };
        }
      }
      throw new Error(`notify_owner telnyx ${send.status}`);
    }
    sent = true;
    const outboundLogId = await logOutboundSms(supabase, run, {
      to: destination,
      from: cfg.from || null,
      body: text,
      source: "owner_notify",
      telnyxMessageId: telnyxMessageIdFromBody(send.body)
    });
    await linkSmsLinksToOutboundLog(
      supabase,
      shortened.links.map((l) => l.shortCode),
      outboundLogId
    );
    return { kind: "ok", result: { notified: destination } };
  } catch (e) {
    if (!sent) {
      // No text went out: give the cooldown window back so the retry is not
      // silenced by this attempt's own stamp, and drop the tracked-link rows
      // so no live /s/ redirect survives for a message nobody received.
      await releaseClaim();
      await deleteShortLinks(supabase, shortened.links);
    }
    throw e;
  }
}

/**
 * No-reply batch ledger, backed by ai_flow_run_steps (no new table, no
 * migration): a batched notify's step result carries `notified: "batched"`
 * plus the batch metadata, and the flush claim stamps
 * `batch_flushed_at` / `batch_flush_id` onto that same result JSON.
 * The claim is optimistic on `updated_at`: a concurrent tick's claim
 * moves the row first, so this tick's guarded update affects zero rows
 * and the group waits. If the guard never matches (a timestamptz
 * round-trip quirk), one re-read verifies the row is still unflushed
 * before an unguarded claim, and the Telnyx idempotency key on the
 * representative run + step index still dedupes a double send.
 */
function createNoReplyBatchStore(supabase: Supabase): NotifyBatchStore {
  const byId = new Map<string, NotifyBatchEntry>();
  const claimedFlushId = new Map<string, string>();
  const toEntry = (row: Record<string, unknown>): NotifyBatchEntry | null => {
    const result = (row.result ?? {}) as Record<string, unknown>;
    if (result.notified !== "batched") return null;
    if (result.batch_flushed_at) return null;
    const runs = row.ai_flow_runs as { flow_id?: string } | { flow_id?: string }[] | null;
    const flowId = Array.isArray(runs) ? runs[0]?.flow_id : runs?.flow_id;
    if (typeof flowId !== "string" || flowId === "") return null;
    const createdAtMs = Date.parse(String(row.created_at ?? ""));
    if (Number.isNaN(createdAtMs)) return null;
    const entry: NotifyBatchEntry = {
      id: String(row.id ?? ""),
      runId: String(row.run_id ?? ""),
      businessId: String(row.business_id ?? ""),
      flowId,
      stepIndex: typeof row.step_index === "number" ? row.step_index : 0,
      stepId: String(result.batch_step_id ?? ""),
      destination: String(result.batch_destination ?? ""),
      leadName: String(result.batch_lead_name ?? ""),
      prefix: String(result.batch_prefix ?? ""),
      rest: String(result.batch_rest ?? ""),
      message: String(result.batch_message ?? ""),
      createdAtMs,
      result,
      updatedAtIso: String(row.updated_at ?? "")
    };
    if (entry.id === "" || entry.runId === "" || entry.stepId === "") return null;
    return entry;
  };
  return {
    listUnflushedEntries: async () => {
      const since = notifyBatchListSinceIso(Date.now());
      let rows: Record<string, unknown>[];
      try {
        rows = await fetchUnflushedNotifyBatchRows(supabase, since);
      } catch (err) {
        console.error(
          "notify_batch: listing batched steps failed",
          err instanceof Error ? err.message : err
        );
        throw err;
      }
      // Entries older than the listing cutoff are outside the window, so
      // they would otherwise stay notified=batched forever without a
      // trace. Log how many are stuck; a failed count must not block the
      // flush, so it only warns.
      try {
        const stale = await countStaleUnflushedNotifyBatchRows(supabase, since);
        if (stale > 0) {
          console.warn(
            `notify_batch: ${stale} batched entries older than the listing cutoff (${since}) are still unflushed`
          );
        }
      } catch (err) {
        console.warn(
          "notify_batch: counting stale batched entries failed",
          err instanceof Error ? err.message : err
        );
      }
      const entries: NotifyBatchEntry[] = [];
      for (const row of rows) {
        const entry = toEntry(row);
        if (!entry) continue;
        byId.set(entry.id, entry);
        entries.push(entry);
      }
      return entries;
    },
    claimEntries: async (ids, flushId) => {
      const claimed: string[] = [];
      for (const id of ids) {
        const entry = byId.get(id);
        if (!entry) continue;
        const stamp = new Date().toISOString();
        const nextResult = {
          ...entry.result,
          batch_flushed_at: stamp,
          batch_flush_id: flushId
        };
        const guarded = await supabase
          .from("ai_flow_run_steps")
          .update({ result: nextResult, updated_at: stamp })
          .eq("id", id)
          .eq("updated_at", entry.updatedAtIso)
          .select("id");
        if (!guarded.error && (guarded.data?.length ?? 0) > 0) {
          claimed.push(id);
          claimedFlushId.set(id, flushId);
          byId.set(id, { ...entry, result: nextResult, updatedAtIso: stamp });
          continue;
        }
        // Guard missed: re-read, and claim only if still unflushed.
        const reread = await supabase
          .from("ai_flow_run_steps")
          .select("result, updated_at")
          .eq("id", id)
          .maybeSingle();
        const current = (reread.data?.result ?? {}) as Record<string, unknown>;
        if (reread.error || current.batch_flushed_at) continue;
        const retry = await supabase
          .from("ai_flow_run_steps")
          .update({ result: nextResult, updated_at: stamp })
          .eq("id", id)
          .select("id");
        if (!retry.error && (retry.data?.length ?? 0) > 0) {
          claimed.push(id);
          claimedFlushId.set(id, flushId);
          byId.set(id, { ...entry, result: nextResult, updatedAtIso: stamp });
        } else if (retry.error) {
          console.warn("notify_batch: claim retry failed", retry.error.message);
        }
      }
      return claimed;
    },
    releaseEntries: async (ids) => {
      for (const id of ids) {
        const flushId = claimedFlushId.get(id);
        if (!flushId) continue;
        const reread = await supabase
          .from("ai_flow_run_steps")
          .select("result, updated_at")
          .eq("id", id)
          .maybeSingle();
        if (reread.error || !reread.data) continue;
        const current = { ...((reread.data.result ?? {}) as Record<string, unknown>) };
        if (current.batch_flush_id !== flushId) continue;
        delete current.batch_flushed_at;
        delete current.batch_flush_id;
        const stamp = new Date().toISOString();
        const released = await supabase
          .from("ai_flow_run_steps")
          .update({ result: current, updated_at: stamp })
          .eq("id", id)
          .eq("updated_at", String(reread.data.updated_at ?? ""))
          .select("id");
        if (!released.error && (released.data?.length ?? 0) > 0) {
          claimedFlushId.delete(id);
          const entry = byId.get(id);
          if (entry) byId.set(id, { ...entry, result: current, updatedAtIso: stamp });
          continue;
        }
        // The updated_at guard missed: the row moved since the re-read.
        // Re-read and retry guarded on batch_flush_id, which still
        // identifies our claim; only clear the local state on success,
        // so a still-claimed row is never dropped silently.
        const fresh = await supabase
          .from("ai_flow_run_steps")
          .select("result, updated_at")
          .eq("id", id)
          .maybeSingle();
        if (fresh.error || !fresh.data) {
          console.error(
            "notify_batch: release failed for step",
            id,
            fresh.error?.message ?? "release re-read returned no row"
          );
          continue;
        }
        const freshResult = { ...((fresh.data.result ?? {}) as Record<string, unknown>) };
        if (freshResult.batch_flush_id !== flushId) continue;
        delete freshResult.batch_flushed_at;
        delete freshResult.batch_flush_id;
        const retryStamp = new Date().toISOString();
        const retried = await supabase
          .from("ai_flow_run_steps")
          .update({ result: freshResult, updated_at: retryStamp })
          .eq("id", id)
          .eq("result->>batch_flush_id", flushId)
          .select("id");
        if (!retried.error && (retried.data?.length ?? 0) > 0) {
          claimedFlushId.delete(id);
          const entry = byId.get(id);
          if (entry) byId.set(id, { ...entry, result: freshResult, updatedAtIso: retryStamp });
        } else {
          console.error(
            "notify_batch: release failed for step",
            id,
            retried.error?.message ?? "no rows matched the batch_flush_id guard"
          );
        }
      }
    },
    getFlowDefinition: async (businessId, flowId) => {
      const { data, error } = await supabase
        .from("ai_flows")
        .select("definition")
        .eq("business_id", businessId)
        .eq("id", flowId)
        .maybeSingle();
      if (error || !data) return null;
      const definition = (data as { definition?: Record<string, unknown> }).definition ?? {};
      const tw = definition.timeWindow as
        | { timezone?: unknown; start?: unknown; end?: unknown; daysOfWeek?: unknown }
        | null
        | undefined;
      if (!tw || typeof tw !== "object") return { timeWindow: null };
      if (typeof tw.timezone !== "string" || typeof tw.start !== "string" || typeof tw.end !== "string") {
        return { timeWindow: null };
      }
      return {
        timeWindow: {
          timezone: tw.timezone,
          start: tw.start,
          end: tw.end,
          ...(Array.isArray(tw.daysOfWeek) ? { daysOfWeek: tw.daysOfWeek as number[] } : {})
        }
      };
    }
  };
}

/**
 * Flush due no-reply batches through the normal notify_owner ladder,
 * using one entry's own run as the representative: its id + step index
 * form the Telnyx idempotency key, so a retried flush cannot double-send.
 * The summary travels verbatim (skipRender): it must never gain the
 * representative run's single-lead header. A send that notifies nobody
 * (no number and the email fallback post failed, or no messaging profile)
 * counts as failed, so the claim is released and the next tick retries.
 */
async function flushDueNoReplyNotifyBatches(
  supabase: Supabase
): Promise<{ flushed: number; deferred: number; failed: number }> {
  const sender: NotifyBatchSender = {
    sendSummary: async ({ representative, message }) => {
      const { data: runRow, error } = await supabase
        .from("ai_flow_runs")
        .select("*")
        .eq("id", representative.runId)
        .maybeSingle();
      if (error || !runRow) {
        console.error(
          "notify_batch: representative run missing",
          representative.runId,
          error?.message ?? ""
        );
        return { ok: false };
      }
      try {
        const outcome = await notifyOwnerStep(
          supabase,
          runRow as RunRow,
          representative.stepIndex,
          { kind: "notify_owner", message },
          undefined,
          { skipRender: true }
        );
        if (outcome.kind === "ok" && outcome.result?.notified != null) return { ok: true };
        return { ok: false };
      } catch (err) {
        console.error(
          "notify_batch: summary send threw",
          err instanceof Error ? err.message : err
        );
        return { ok: false };
      }
    }
  };
  return await flushDueNoReplyBatches(
    createNoReplyBatchStore(supabase),
    sender,
    Date.now()
  );
}

/**
 * notify_lead_owner: text whoever this lead BELONGS to. Resolution order:
 *   1. contact matched by the resolved phone (alias-aware), else by a UNIQUE
 *      display-name match (realtor.com reply relays carry only a name);
 *   2. that contact's owning employee (contacts.owner_employee_id, stamped
 *      when a teammate claims the lead) with an active roster row + phone;
 *   3. otherwise the business owner (the Jennifer Phillips case: owner-direct
 *      kept the lead, so no employee owns the contact).
 * Every resolution failure falls DOWN this ladder, never out, a forwarded
 * lead reply must reach someone. The decision is recorded on the step result
 * so run history shows who was picked and why.
 */
async function notifyLeadOwnerStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "notify_lead_owner" }>
): Promise<StepOutcome> {
  const rendered = await renderOwnerAlert(supabase, run, action.message, {
    stamp: false,
    phone: action.phone
  });
  if (rendered.kind === "wait") return rendered.wait;
  action = { ...action, message: rendered.text };
  // --- locate the contact -------------------------------------------------
  let contactId: string | null = null;
  let ownerEmployeeId: string | null = null;
  let matchedBy: "phone" | "name" | null = null;
  const phoneE164 = action.phone
    ? isE164(action.phone)
      ? action.phone
      : normalizeNanpToE164(action.phone)
    : null;
  try {
    if (phoneE164) {
      const { data } = await supabase
        .from("contacts")
        .select("id, owner_employee_id")
        .eq("business_id", run.business_id)
        .or(`customer_e164.eq.${phoneE164},alias_e164s.cs.{${phoneE164}}`)
        .limit(1)
        .maybeSingle();
      const row = data as { id?: string; owner_employee_id?: string | null } | null;
      if (row?.id) {
        contactId = row.id;
        ownerEmployeeId = row.owner_employee_id ?? null;
        matchedBy = "phone";
      }
    }
    if (!contactId && action.name) {
      // Name matching requires EXACTLY one hit, two "John Smith"s means we
      // cannot know whose lead this is, so it goes to the business owner.
      const { data } = await supabase
        .from("contacts")
        .select("id, owner_employee_id")
        .eq("business_id", run.business_id)
        .ilike("display_name", action.name.replace(/[%_\\]/g, "\\$&"))
        .limit(2);
      const rows = (data ?? []) as Array<{ id: string; owner_employee_id?: string | null }>;
      if (rows.length === 1) {
        contactId = rows[0].id;
        ownerEmployeeId = rows[0].owner_employee_id ?? null;
        matchedBy = "name";
      }
    }
  } catch (e) {
    console.error("notify_lead_owner contact lookup", e);
  }

  // --- resolve the owning employee ----------------------------------------
  let member: { id: string; name: string; phone: string; email: string | null } | null = null;
  if (ownerEmployeeId) {
    try {
      const { data } = await supabase
        .from("ai_flow_team_members")
        .select("id, name, phone_e164, email, active")
        .eq("business_id", run.business_id)
        .eq("id", ownerEmployeeId)
        .maybeSingle();
      const m = data as
        | { id?: string; name?: string; phone_e164?: string | null; email?: string | null; active?: boolean }
        | null;
      if (m?.id && m.active && m.phone_e164?.trim()) {
        member = {
          id: m.id,
          name: m.name ?? "",
          phone: m.phone_e164.trim(),
          email: m.email?.trim() || null
        };
      }
    } catch (e) {
      console.error("notify_lead_owner member lookup", e);
    }
  }
  // Solo-owner rung: a located contact with no stamped owner still has
  // exactly one possible answer on a one-person owner-only roster, so the
  // direct teammate delivery applies instead of the team/owner fallbacks.
  // resolveSoloOwner never throws and returns null on any doubt, which
  // keeps today's ladder as the fail direction.
  if (!member && contactId) {
    const solo = await resolveSoloOwner(supabase, run.business_id);
    if (solo) {
      member = { id: solo.memberId, name: solo.name, phone: solo.phone, email: solo.email };
    }
  }

  /**
   * Recorded per OUTCOME rather than once up front.
   *
   * The single call this replaces ran before the delivery decision and labelled
   * anything without a contact owner "business_owner", so once the team
   * fallback existed every successful team alert was logged as an owner
   * delivery: the telemetry would have said the feature was not being used
   * while it was being used (Bugbot, #1317).
   */
  const recordTarget = async (target: string): Promise<void> => {
    await telemetryRecord(supabase, "ai_flow_notify_lead_owner", {
      run_id: run.id,
      business_id: run.business_id,
      target,
      matched_by: matchedBy
    });
  };

  // Signed once and reused on every delivery of this step, and only when
  // the step asked. International recipients drop it (text-only gateway);
  // a missing shot sends the text.
  const screenshotUrls = wantsScreenshots(action)
    ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
    : [];

  // The contact owner, plus whoever claimed the lead when that is a
  // different phone. Time off drops them unless the account owner is the
  // only person left. An empty list falls through to the team, then the
  // owner, so the alert does not succeed while texting nobody.
  let memberRecipients: BroadcastMember[] | null = null;
  if (member) {
    const rosterRecipients = withClaimer(
      [{ id: member.id, name: member.name, phone: member.phone }],
      runClaimer(run, scope)
    );
    const filtered = await filterFlowAlertPhones(
      supabase,
      run.business_id,
      rosterRecipients.map((recipient) => recipient.phone)
    );
    const still = rosterRecipients.filter((recipient) =>
      filtered.recipients.includes(recipient.phone)
    );
    if (still.length > 0) memberRecipients = still;
  }
  if (member && memberRecipients) {
    await recordTarget("contact_owner");
    const cfg = await messagingConfig(supabase, run.business_id);
    const recipients = memberRecipients;
    const notified: string[] = [];
    let mediaSent = false;
    // When the monthly cap refuses a teammate's text, the content still
    // reaches them: their roster email first, else the owner-notify
    // fallback (owner email + dashboard). Only the primary (the lead's
    // owner) gets the fallback; a claimer copy failing must not re-page
    // the owner about a text they already have.
    let emailFallbackUsed = false;
    const capFallback = async (recipientEmail: string | null, phone: string): Promise<boolean> => {
      if (recipientEmail) {
        const sentEmail = await emailTeammateAlert({
          toEmail: recipientEmail,
          text: `${action.message}\n\n${MONTHLY_SMS_LIMIT_FALLBACK_NOTE}`
        });
        if (sentEmail) return true;
      }
      return emailOwnerSmsFallback(supabase, run, index, action.message, phone);
    };
    if (cfg) {
      let primary = true;
      for (const recipient of recipients) {
        // Same untracked shortening as notify_owner: a teammate's tap on their
        // own alert is not lead engagement.
        const memberSmsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
        const shortened = await shortenSmsBodyUrls(supabase, {
          businessId: run.business_id,
          text: action.message,
          source: "owner_notify",
          baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
          toE164: recipient.phone,
          flowId: run.flow_id,
          runId: run.id,
          tracked: false,
          shorteningEnabled: memberSmsShortening.shorteningEnabled,
          neverShortenDomains: memberSmsShortening.neverShortenDomains
        });
        // Prefixed like notify_owner. This step's own business-owner fallback
        // below routes through notifyOwnerStep and comes out prefixed, so
        // without this the SAME alert looked different depending on whether a
        // teammate happened to own the contact.
        const text = prepareSmsBody(
          applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${shortened.text}`)
        );
        const ownerMedia = domesticMmsUrls(recipient.phone, screenshotUrls);
        // The contact owner's key stays `aiflow-lead-owner:${run}:${index}` so
        // a retry does not send them a second copy. An extra claimer gets a
        // suffix so their send is not swallowed as that duplicate.
        const idempotencyKey = primary
          ? `aiflow-lead-owner:${run.id}:${index}`
          : `aiflow-lead-owner:${run.id}:${index}:claimer`;
        const isOwner = primary;
        primary = false;
        // Same teardown rule as notify_owner: `sent` guards it, so a throw from
        // the bookkeeping AFTER Telnyx accepted the message cannot kill a live
        // short link the teammate already received.
        let sent = false;
        try {
          // Quota-reserved teammate traffic: refused at the monthly cap,
          // with the content falling back to email (primary only, below).
          const send = await sendQuotaReservedSms(supabase, run.business_id, {
            apiKey: cfg.apiKey,
            messagingProfileId: cfg.profile,
            fromE164: cfg.from,
            toE164: recipient.phone,
            text,
            idempotencyKey,
            ...(ownerMedia ? { mediaUrls: ownerMedia } : {})
          }, { surface: "notify_lead_owner" });
          if (send.capped) {
            if (!isOwner) {
              console.error("notify_lead_owner claimer capped", recipient.phone);
              await deleteShortLinks(supabase, shortened.links);
              continue;
            }
            const delivered = await capFallback(member?.email ?? null, recipient.phone);
            if (!delivered) {
              throw new Error(
                "notify_lead_owner email fallback post failed (monthly_sms_limit)"
              );
            }
            emailFallbackUsed = true;
            await deleteShortLinks(supabase, shortened.links);
            continue;
          }
          if (!send.ok) throw new Error(`notify_lead_owner telnyx ${send.status}`);
          sent = true;
          const outboundLogId = await logOutboundSms(supabase, run, {
            to: recipient.phone,
            from: cfg.from || null,
            body: text,
            // This is an owner/teammate notice, not a route_to_team claim offer:
            // "agent_offer" here made forwarded-lead texts indistinguishable from
            // offers in sms_outbound_log and in the per-source reporting.
            source: "owner_notify",
            telnyxMessageId: telnyxMessageIdFromBody(send.body)
          });
          await linkSmsLinksToOutboundLog(
            supabase,
            shortened.links.map((l) => l.shortCode),
            outboundLogId
          );
          const thisMedia = flowMediaSent(ownerMedia);
          mediaSent = mediaSent || thisMedia;
          if (wantsScreenshots(action)) {
            await logFlowTextMedia(supabase, run, {
              to: recipient.phone,
              mediaSent: thisMedia,
              step: "notify_lead_owner"
            });
          }
          notified.push(recipient.phone);
        } catch (e) {
          if (!sent) await deleteShortLinks(supabase, shortened.links);
          // The contact owner is the step. A claimer copy failing must not
          // drop the alert the owner already has, or fail a step that already
          // delivered.
          if (isOwner) throw e;
          console.error("notify_lead_owner claimer send", recipient.phone, e);
        }
      }
    }
    appendActionTaken(
      scope,
      `forwarded the message to ${recipients.map((r) => r.name || r.phone).join(", ")}, they own this lead`
    );
    return {
      kind: "ok",
      result: {
        target: "contact_owner",
        member_id: member.id,
        notified: emailFallbackUsed ? "email" : recipients[0].phone,
        media_sent: mediaSent,
        ...(emailFallbackUsed ? { fallback: "monthly_sms_limit" } : {}),
        ...(notified.length > 1 ? { also_notified: notified.slice(1) } : {}),
        matched_by: matchedBy,
        ...(cfg ? {} : { note: "messaging not configured; send skipped" })
      }
    };
  }

  // No teammate owns this lead. Two shapes of fallback.
  //
  // "team" alerts every active roster member who can be team-broadcast. That
  // exclusion is the point rather than a side effect: a member whose row says
  // team_broadcast_enabled is false has been deliberately kept out of team
  // traffic (on Amy's account that is Amy, who is the backstop for an unowned
  // lead, not its audience).
  //
  // It is an ALERT, not an offer: nobody is asked to reply, no deadline runs,
  // and the run does not park. route_to_team with broadcastAll is the
  // offer-shaped alternative and a different thing.
  if (action.unownedFallback === "team") {
    const alerted = await alertBroadcastTeam(
      supabase,
      run,
      index,
      scope,
      action,
      screenshotUrls
    );
    if (alerted) {
      await recordTarget("team_broadcast");
      return alerted;
    }
    // Nobody eligible at all (empty roster, everyone opted out of team
    // traffic). Fall through to the owner rather than alerting no one.
  }

  // Business-owner fallback: same delivery as notify_owner.
  await recordTarget("business_owner");
  const outcome = await notifyOwnerStep(
    supabase,
    run,
    index,
    {
      kind: "notify_owner",
      message: action.message
    },
    screenshotUrls.length > 0 ? screenshotUrls : undefined
  );
  // The forward number is the business owner. A teammate who claimed this
  // lead is a different phone, and the owner-fallback path would otherwise
  // never text them. When the claimer IS that forward number, the send above
  // already reached them.
  let claimerNotified: string | null = null;
  const claimer = runClaimer(run, scope);
  const ownerTo = outcome.kind === "ok" ? ownerPhoneForLog(outcome.result) : "";
  if (outcome.kind === "ok" && claimer && claimer.phone !== ownerTo) {
    const ownerPhone = ownerTo || (await ownerForwardE164(supabase, run.business_id)) || "";
    if (claimer.phone !== ownerPhone) {
      claimerNotified = await sendClaimerNotice(
        supabase,
        run,
        index,
        action.message,
        screenshotUrls,
        claimer,
        wantsScreenshots(action)
      );
    }
  }
  const ownerMediaSent = ownerTo
    ? flowMediaSent(domesticMmsUrls(ownerTo, screenshotUrls))
    : false;
  if (ownerTo && wantsScreenshots(action)) {
    await logFlowTextMedia(supabase, run, {
      to: ownerTo,
      mediaSent: ownerMediaSent,
      step: "notify_lead_owner"
    });
  }
  appendActionTaken(
    scope,
    contactId
      ? "forwarded the message to the owner, no teammate owns this lead"
      : "forwarded the message to the owner, the lead's contact could not be resolved"
  );
  const base = outcome.kind === "ok" ? (outcome.result ?? {}) : {};
  return outcome.kind === "ok"
    ? {
        ...outcome,
        result: {
          ...base,
          target: "business_owner",
          matched_by: matchedBy,
          media_sent: ownerMediaSent,
          ...(claimerNotified ? { claimer_notified: claimerNotified } : {})
        }
      }
    : outcome;
}

/** A phone from a notify_owner result, for the media log. */
function ownerPhoneForLog(result: Record<string, unknown> | undefined): string {
  const notified = result?.notified;
  return typeof notified === "string" && notified.startsWith("+") ? notified : "";
}

/**
 * One extra copy of a lead-owner alert, to the person who claimed the lead.
 * Best-effort: the owner already has the text, so a failure here is logged
 * and does not fail the step.
 */
async function sendClaimerNotice(
  supabase: Supabase,
  run: RunRow,
  index: number,
  message: string,
  screenshotUrls: string[],
  claimer: BroadcastMember,
  lookedForMedia: boolean
): Promise<string | null> {
  // The owner already has the text. Skip the extra copy when the claimer
  // is on time off, unless they are the account owner and the only
  // recipient of this copy. A lookup failure skips the copy too: it must
  // not fail a step that already delivered.
  try {
    const filtered = await filterFlowAlertPhones(supabase, run.business_id, [claimer.phone]);
    if (!filtered.recipients.includes(claimer.phone)) return null;
  } catch (err) {
    console.error("notify_lead_owner claimer availability", err);
    return null;
  }
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) return null;
  const claimerSmsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
  const shortened = await shortenSmsBodyUrls(supabase, {
    businessId: run.business_id,
    text: message,
    source: "owner_notify",
    baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
    toE164: claimer.phone,
    flowId: run.flow_id,
    runId: run.id,
    tracked: false,
    shorteningEnabled: claimerSmsShortening.shorteningEnabled,
    neverShortenDomains: claimerSmsShortening.neverShortenDomains
  });
  const text = prepareSmsBody(
    applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${shortened.text}`)
  );
  const media = domesticMmsUrls(claimer.phone, screenshotUrls);
  let sent = false;
  try {
    const send = await sendQuotaReservedSms(supabase, run.business_id, {
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164: claimer.phone,
      text,
      idempotencyKey: `aiflow-lead-owner:${run.id}:${index}:claimer`,
      ...(media ? { mediaUrls: media } : {})
    }, { surface: "notify_lead_owner_claimer" });
    if (send.capped) {
      // A claimer copy is secondary: the lead owner already has the alert
      // (or their own email fallback). Log the cap and skip the copy
      // rather than failing a step that already delivered.
      console.error("notify_lead_owner claimer capped", claimer.phone);
      await deleteShortLinks(supabase, shortened.links);
      return null;
    }
    if (!send.ok) throw new Error(`notify_lead_owner claimer telnyx ${send.status}`);
    sent = true;
    const outboundLogId = await logOutboundSms(supabase, run, {
      to: claimer.phone,
      from: cfg.from || null,
      body: text,
      source: "owner_notify",
      telnyxMessageId: telnyxMessageIdFromBody(send.body)
    });
    await linkSmsLinksToOutboundLog(
      supabase,
      shortened.links.map((l) => l.shortCode),
      outboundLogId
    );
    if (lookedForMedia) {
      await logFlowTextMedia(supabase, run, {
        to: claimer.phone,
        mediaSent: flowMediaSent(media),
        step: "notify_lead_owner"
      });
    }
    return claimer.phone;
  } catch (e) {
    if (!sent) await deleteShortLinks(supabase, shortened.links);
    console.error("notify_lead_owner claimer send", claimer.phone, e);
    return null;
  }
}

/**
 * Alert every roster member who can be team-broadcast, optionally narrowed to
 * one tag.
 *
 * Returns the step outcome when at least one person was alerted, or null when
 * nobody was eligible, which is the caller's signal to fall back to the owner.
 * Alerting nobody is the one outcome this must never produce.
 *
 * The tag filter FAILS SAFE for the same reason: tags are free text with
 * nothing validating them, so a tag that matches no one alerts the whole
 * eligible audience instead. A typo costs noise; the alternative costs a lead.
 */
async function alertBroadcastTeam(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "notify_lead_owner" }>,
  screenshotUrls: string[]
): Promise<StepOutcome | null> {
  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("id, name, phone_e164, email, active, team_broadcast_enabled, tags")
    .eq("business_id", run.business_id)
    .eq("active", true);
  if (error) {
    console.error("notify_lead_owner team alert roster read", error);
    return null;
  }
  // Email by phone for the cap fallback: the shared broadcast selector
  // strips roster rows down to id/name/phone, so the map is built here
  // from the raw rows before selection.
  const emailByPhone = new Map<string, string>();
  for (const row of (data ?? []) as Array<{ phone_e164?: string | null; email?: string | null }>) {
    const phone = (row.phone_e164 ?? "").trim();
    const email = (row.email ?? "").trim();
    if (phone && email) emailByPhone.set(phone, email);
  }
  // Eligibility and the fail-safe tag filter live in `_shared`, so this path
  // and the urgent-alert dispatcher cannot drift apart on who counts as the
  // team for an unowned lead.
  const rosterRows = (data ?? []) as BroadcastMemberRow[];
  // Eligible teammates, plus the claimer even when their row has
  // team_broadcast_enabled false. That flag keeps an owner out of unowned
  // noise. It must not keep them out of a lead they already claimed.
  const targets = withClaimer(
    selectBroadcastTeam(rosterRows, action.teamTag),
    runClaimer(run, scope)
  );
  if (targets.length === 0) return null;
  const filtered = await filterFlowAlertPhones(
    supabase,
    run.business_id,
    targets.map((target) => target.phone)
  );
  const availableTargets = targets.filter((target) => filtered.recipients.includes(target.phone));
  // Nobody from the original list can take it. Fall through to the owner
  // path (which still texts the account owner when they are on time off)
  // instead of sending the fallback from here and then again below.
  if (availableTargets.length === 0) return null;

  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) {
    return {
      kind: "ok",
      result: {
        target: "team_broadcast",
        note: "messaging not configured; send skipped",
        would_notify: availableTargets.length,
        would_notify_phones: availableTargets.map((target) => target.phone),
        skipped_unavailable: targets.length - availableTargets.length
      }
    };
  }
  const notified: string[] = [];
  const emailNotified: string[] = [];
  let mediaSent = false;
  for (const t of availableTargets) {
    const phone = t.phone;
    const teamSmsShortening = await resolveSmsShorteningSettings(supabase, run.business_id);
    const shortened = await shortenSmsBodyUrls(supabase, {
      businessId: run.business_id,
      text: action.message,
      source: "owner_notify",
      baseUrl: Deno.env.get("NEXT_PUBLIC_APP_URL"),
      toE164: phone,
      flowId: run.flow_id,
      runId: run.id,
      tracked: false,
      shorteningEnabled: teamSmsShortening.shorteningEnabled,
      neverShortenDomains: teamSmsShortening.neverShortenDomains
    });
    const text = prepareSmsBody(
      applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${shortened.text}`)
    );
    const teamMedia = domesticMmsUrls(phone, screenshotUrls);
    let sent = false;
    try {
      const send = await sendQuotaReservedSms(supabase, run.business_id, {
        apiKey: cfg.apiKey,
        messagingProfileId: cfg.profile,
        fromE164: cfg.from,
        toE164: phone,
        // Per RECIPIENT, so one teammate's failed send cannot suppress the
        // others as a duplicate.
        idempotencyKey: `aiflow-team-alert:${run.id}:${index}:${t.id}`,
        text,
        ...(teamMedia ? { mediaUrls: teamMedia } : {})
      }, { surface: "broadcast_team" });
      if (send.capped) {
        // The monthly cap refused this teammate's text: email them when a
        // roster email is on file, else leave them unreached (the caller
        // falls through to the owner when NOBODY was reached). The cap
        // alert itself already went out once for the window.
        const teammateEmail = emailByPhone.get(phone);
        const emailed = teammateEmail
          ? await emailTeammateAlert({
              toEmail: teammateEmail,
              text: `${action.message}\n\n${MONTHLY_SMS_LIMIT_FALLBACK_NOTE}`
            })
          : false;
        await deleteShortLinks(supabase, shortened.links);
        if (emailed) {
          emailNotified.push(phone);
        } else {
          console.error("notify_lead_owner team alert capped", phone);
        }
        continue;
      }
      if (!send.ok) throw new Error(`team alert telnyx ${send.status}`);
      sent = true;
      const outboundLogId = await logOutboundSms(supabase, run, {
        to: phone,
        from: cfg.from || null,
        body: text,
        source: "owner_notify",
        telnyxMessageId: telnyxMessageIdFromBody(send.body)
      });
      await linkSmsLinksToOutboundLog(
        supabase,
        shortened.links.map((l) => l.shortCode),
        outboundLogId
      );
      const thisMedia = flowMediaSent(teamMedia);
      mediaSent = mediaSent || thisMedia;
      if (wantsScreenshots(action)) {
        await logFlowTextMedia(supabase, run, {
          to: phone,
          mediaSent: thisMedia,
          step: "team_broadcast"
        });
      }
      notified.push(phone);
    } catch (e) {
      if (!sent) await deleteShortLinks(supabase, shortened.links);
      // One teammate's failure must not silence the rest of the team.
      console.error("notify_lead_owner team alert send", phone, e);
    }
  }
  if (notified.length === 0 && emailNotified.length === 0) return null;
  appendActionTaken(
    scope,
    `alerted the team (${availableTargets.map((t) => t.name || t.phone).join(", ")}), nobody owns this lead`
  );
  return {
    kind: "ok",
    result: {
      target: "team_broadcast",
      notified,
      ...(emailNotified.length > 0 ? { notified_by_email: emailNotified } : {}),
      media_sent: mediaSent,
      ...(action.teamTag
        ? { tag: action.teamTag, tag_matched: broadcastTagMatched(rosterRows, action.teamTag) }
        : {})
    }
  };
}

/**
 * arm_voice_transfer: upsert the business's voice_expected_transfers window so
 * telnyx-voice-inbound bridges the next unmatched inbound call straight to the
 * target instead of the AI answering. One row per business (PK business_id):
 * re-arming extends the window and resets consumption, the latest cue wins.
 * An unresolvable toRef FAILS the step (silently arming nothing would strand
 * the very call this step exists to catch).
 */
async function armVoiceTransferStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "arm_voice_transfer" }>
): Promise<StepOutcome> {
  let toE164 = action.toE164 ?? "";
  let targetLabel = toE164;
  if (action.toRef) {
    const resolved = await resolveContactRef(supabase, run.business_id, action.toRef);
    if (!resolved) {
      return {
        kind: "fail",
        error: `arm_voice_transfer: ${action.toRef.source} reference could not be resolved (removed or no phone)`
      };
    }
    toE164 = resolved.phone;
    targetLabel = resolved.name || resolved.phone;
  }
  if (!toE164) {
    return { kind: "fail", error: "arm_voice_transfer: no target number" };
  }
  // Same availability rule as the team text offer. A person on time off is
  // not armed, including the account owner: the owner exception is for
  // alert texts, not for ringing them. A lookup failure throws so the run
  // retries instead of arming a number we could not check.
  let availability;
  try {
    availability = await loadRosterAvailability(supabase, run.business_id, new Date());
  } catch (err) {
    throw new Error(
      `arm_voice_transfer: availability lookup failed (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!handoffTargetAvailable(toE164, availability)) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_handoff_unavailable",
      message: `arm_voice_transfer: ${targetLabel} is not on the active, available roster; skipped`,
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        skipped: [toE164],
        rung: [],
        notify_e164: "",
        owner_alert_kept: false
      }
    });
    appendActionTaken(
      scope,
      `expected-call window skipped: ${targetLabel} is not on the active, available roster`
    );
    return { kind: "ok", skipped: true, result: { skipped: "unavailable" } };
  }
  const armedAtMs = Date.now();
  const expiresAt = new Date(armedAtMs + action.windowMinutes * 60_000).toISOString();
  const { error } = await supabase.from("voice_expected_transfers").upsert(
    {
      business_id: run.business_id,
      to_e164: toE164,
      whisper: action.whisper ?? null,
      expires_at: expiresAt,
      armed_by_flow_id: run.flow_id,
      // Exact arming run (run.id is the claimed ai_flow_runs row) and
      // the arm instant, so the pre-call brief reads THIS run's
      // announcement/cue sender instead of guessing the newest run of
      // the flow, and armed_at stays put when a failed transfer
      // releases the window (updated_at moves then).
      armed_by_run_id: run.id,
      armed_at: new Date(armedAtMs).toISOString(),
      consumed_at: null,
      consumed_call_control_id: null
    },
    { onConflict: "business_id" }
  );
  if (error) throw new Error(`arm_voice_transfer upsert: ${error.message}`);
  await telemetryRecord(supabase, "ai_flow_voice_transfer_armed", {
    run_id: run.id,
    business_id: run.business_id,
    flow_id: run.flow_id,
    window_minutes: action.windowMinutes
  });
  appendActionTaken(
    scope,
    `armed a ${action.windowMinutes}-minute expected-call window to ${targetLabel}`
  );
  return {
    kind: "ok",
    result: { to: toE164, window_minutes: action.windowMinutes, expires_at: expiresAt }
  };
}

/**
 * voice_brief: hand what this run just learned to the AI that is ON a call with
 * the partner right now (voice_set_call_brief replaces the live session's
 * context_note; the on-box bridge polls it and briefs the model mid-sentence).
 *
 * Best-effort BY DESIGN, and a no-op on most runs: the AI-first call only
 * happens for some referrals, so "no live call to brief" is the normal case and
 * must never fail a run whose texts and emails still need to go out.
 */
async function voiceBriefStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "voice_brief" }>
): Promise<StepOutcome> {
  if (action.skipReason) {
    return { kind: "ok", result: { skipped: action.skipReason } };
  }
  const { data, error } = await supabase.rpc("voice_set_call_brief", {
    p_business_id: run.business_id,
    p_from_e164: action.fromE164,
    p_note: action.note,
    p_within_minutes: action.withinMinutes
  });
  if (error) {
    // A briefing hiccup must not cost the lead its follow-up steps.
    console.error("voice_brief: rpc failed", error.message);
    return { kind: "ok", result: { skipped: "brief_rpc_error", detail: error.message } };
  }
  const briefed = typeof data === "number" ? data : Number(data ?? 0);
  if (briefed > 0) {
    appendActionTaken(scope, `briefed the AI on the live call from ${action.fromE164}`);
    await telemetryRecord(supabase, "ai_flow_voice_brief_delivered", {
      run_id: run.id,
      business_id: run.business_id,
      flow_id: run.flow_id,
      sessions: briefed
    });
  }
  return { kind: "ok", result: { briefed, from: action.fromE164 } };
}

/** The most recent AI-intake session for a partner line, live or finished. */
type CallSessionRow = {
  call_control_id?: string;
  status?: string;
  context?: {
    ai_takeover?: { captured?: Record<string, unknown> } | null;
    /** Stamped by voice_link_call_run when a run parks on this call. */
    flow_run?: { run_id?: unknown } | null;
  } | null;
};

/**
 * wait_for_call: park until the AI's call from `fromE164` ends, then continue
 * with what it captured.
 *
 * Three shapes, because the flow and the call race each other:
 *   - a LIVE session   → link the run to it and park (hangup and the bridge
 *                        both resume us; hangup may beat the captured write,
 *                        so the resume path settles one beat if needed);
 *   - a FINISHED one   → the call beat us here; hydrate and carry on;
 *   - none at all      → the AI never took this one (rang humans, no budget);
 *                        `no_call` into saveAs so later steps can branch on it.
 *
 * Never fails a run: a follow-up that still has texts and emails to send must
 * not die because the call bookkeeping went sideways.
 */
async function waitForCallStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "wait_for_call" }>
): Promise<StepOutcome> {
  // The call this step settled on, pinned for the rest of the run. Without it,
  // every pass (the capture-settle defer, the resume) re-runs the newest-in-
  // window lookup, so a SECOND referral call arriving on the same partner line
  // could hand this run the other lead's captured details.
  const pinVar = `${action.marker}_call`;
  const pinned = typeof scope.vars[pinVar] === "string" ? (scope.vars[pinVar] as string) : "";

  const readSession = async (): Promise<CallSessionRow | null> => {
    const base = supabase
      .from("voice_handoff_sessions")
      .select("call_control_id, status, context")
      .eq("business_id", run.business_id);
    const sinceIso = new Date(Date.now() - action.withinMinutes * 60_000).toISOString();
    const { data, error } = pinned
      ? await base.eq("call_control_id", pinned).maybeSingle()
      : await base
          .eq("from_e164", action.fromE164)
          .gte("created_at", sinceIso)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
    if (error) console.error("wait_for_call: session lookup", error.message);
    return (data ?? null) as CallSessionRow | null;
  };
  let sess = await readSession();
  // Pin on the way in, so the settle defer and the resume both come back to the
  // same call even if the partner rings again in the meantime.
  if (!pinned && typeof sess?.call_control_id === "string" && sess.call_control_id) {
    scope.vars[pinVar] = sess.call_control_id;
  }

  /**
   * `from` is passed explicitly rather than read off `sess`, because one exit
   * must NOT hydrate: a session another run already owns belongs to a different
   * referral, and copying its captured details here would hand this run another
   * lead's phone number.
   */
  const finish = (
    outcome: string,
    detail: Record<string, unknown>,
    from: CallSessionRow | null,
    opts?: { recordCallId?: boolean }
  ): StepOutcome => {
    // Namespaced by capturePrefix so the AI's values can never overwrite what
    // the partner's own page produced: the flow shows the team both.
    const hydrated = capturedCallVars(from?.context?.ai_takeover?.captured, action.capturePrefix);
    Object.assign(scope.vars, hydrated);
    // Backfill the flow's canonical vars so a single one can drive the sends.
    // Empty-only, so a value the partner DID release keeps winning.
    const filled: string[] = [];
    for (const { from, to } of action.backfill) {
      const spoken = capturedSpoken(hydrated, action.capturePrefix, from);
      if (!spoken) continue;
      if (!isEmptyVarValue(scope.vars[to])) continue;
      scope.vars[to] = spoken;
      filled.push(to);
    }
    scope.vars[action.saveAs] = outcome;
    if (outcome === "answered" && action.fromE164 === HOMELIGHT_CLAIM_FROM_E164) {
      scope.vars.claim_state = HOMELIGHT_CLAIM_CONFIRMED;
    }
    // Keep the outcome's companion vars in step with it. This step does not
    // DECLARE them (only place_ai_call does), but it shares both the
    // awaiting_call park status and the timeout sweep with that step, and the
    // sweep writes companions for every run it resumes. Left alone, a
    // wait_for_call that timed out would carry the outbound phrase "no answer
    // yet" beside its own "no_call" outcome. The two also default to the same
    // `call_outcome` var name, so a flow using both steps would otherwise
    // strand the earlier call's label next to this step's outcome.
    const [waitReasonVar, waitLabelVar, waitAnsweredByVar] =
      callOutcomeCompanionVars(action.saveAs);
    scope.vars[waitReasonVar] = "";
    scope.vars[waitLabelVar] = callOutcomeLabel(outcome);
    // A linked inbound reach handoff may have resumed this run as
    // "transferred" with the proven answerer already stored beside
    // saveAs. The finish knows only the coarse outcome, so it must keep
    // that name (and its stamp) instead of rewriting it to the
    // "a teammate" fallback; only a finish with no stored answerer
    // falls back or blanks.
    const waitAnsweredByAtVar = callOutcomeAnsweredByAtVar(action.saveAs);
    const finishedAnsweredBy = waitFinishAnsweredBy(
      outcome,
      scope.vars[waitAnsweredByVar],
      scope.vars[waitAnsweredByAtVar],
      new Date().toISOString()
    );
    scope.vars[waitAnsweredByVar] = finishedAnsweredBy.answeredBy;
    scope.vars[waitAnsweredByAtVar] = finishedAnsweredBy.answeredByAt;
    scope.vars[action.marker] = "1";
    // The standard fields are always published (as "none"), so count only the
    // ones the AI genuinely came away with.
    const names = Object.keys(hydrated).filter((k) => !isEmptyVarValue(hydrated[k]));
    if (names.length > 0) {
      appendActionTaken(scope, `picked up ${names.length} detail(s) the AI captured on the call`);
    }
    if (filled.length > 0) {
      appendActionTaken(scope, `used what the seller said for ${filled.join(", ")}`);
    }
    return {
      kind: "ok",
      // call_control_id rides the result whenever `from` is a session
      // this run may claim, so an already-finished partner call (never
      // flow_run-linked) keeps its tie to this run; `from` is null for
      // a call owned by another run, and that finish records no id.
      // recordCallId false is the claim-lookup-error finish: hydrate
      // the captured details, but tie no call to this run.
      result: waitForCallFinishResult({
        detail,
        outcome,
        captured: names,
        backfilled: filled,
        callControlId: opts?.recordCallId === false ? null : from?.call_control_id ?? null
      })
    };
  };

  // The call's captured fields are written by the bridge during teardown, so a
  // hangup that resumes us a moment early (or a call that just ended) may not
  // have them yet. One short beat, once only, so a call that captured nothing
  // at all still finishes promptly.
  const settleCaptured = (): StepOutcome | null => {
    const settleMarker = `${action.marker}_settled`;
    if (!sess?.context?.ai_takeover?.captured && scope.vars[settleMarker] === undefined) {
      scope.vars[settleMarker] = "1";
      return {
        kind: "defer",
        resumeAtMs: Date.now() + 60_000,
        reason: "waiting for the call's captured details to land"
      };
    }
    return null;
  };

  // Coming back from the park: hangup, the bridge, or the timeout sweep woke us.
  if (action.resumed) {
    // Defensive: the session we pinned is flow_run-linked to a
    // DIFFERENT run (the pin outlived a flow edit, or the newest-in-
    // window lookup settled on another referral's call before the
    // park). Hydrating it would hand this run that lead's captured
    // details and tie that call's owner summary to this lead.
    const resumedOwnerRunId = waitCallSessionOwnerRunId(sess?.context);
    if (resumedOwnerRunId !== null && resumedOwnerRunId !== run.id) {
      return finish("no_call", { waited: false, reason: "call_owned_by_another_run" }, null);
    }
    const resumedOutcome = typeof scope.vars[action.saveAs] === "string"
      ? (scope.vars[action.saveAs] as string)
      : "";
    // resume_overdue_call_waits is shared with place_ai_call and writes its
    // "no_answer" sentinel on timeout. This step only ever promises
    // answered/no_call, so normalize rather than leak a third value into flows
    // that branch on it. A linked session that already finished is answered:
    // the sweep means the webhook never woke us, not that the call missed.
    const { outcome, timedOut } = waitCallOutcomeFromResume({
      resumedOutcome,
      sessionStatus: sess?.status
    });
    if (outcome === "answered") {
      const settling = settleCaptured();
      if (settling) return settling;
    }
    return finish(outcome, { resumed: true, timed_out: timedOut }, sess);
  }

  const park = (): StepOutcome => ({
    kind: "pause_call",
    e164: action.fromE164,
    respondByMs: action.timeoutMinutes * 60_000,
    saveAs: action.saveAs,
    marker: action.marker,
    // We waited on a call the PARTNER placed, so there is no dialed leg of
    // ours to record; the session's flow_run link is what resumes this run.
    callControlId: ""
  });

  if (sess?.status === "ai_intake") {
    // Atomic under the row lock, and it re-checks liveness, so it also tells us
    // the call is still live at the instant it links.
    const { data: linked, error: linkErr } = await supabase.rpc("voice_link_call_run", {
      p_business_id: run.business_id,
      // The specific call we settled on, never "whatever is live on this line":
      // two live calls from one partner would otherwise both get this link, and
      // either hangup would resume a run waiting on the other.
      p_call_control_id: sess.call_control_id ?? "",
      p_link: {
        run_id: run.id,
        save_as: action.saveAs,
        marker: action.marker,
        step_index: index
      },
      p_within_minutes: action.withinMinutes
    });
    if (linkErr) console.error("wait_for_call: link rpc", linkErr.message);
    const count = typeof linked === "number" ? linked : Number(linked ?? 0);
    if (count > 0) return park();
    // Refused. Re-read to find out which of the three reasons it was, rather
    // than continuing against the row we read before the RPC.
    sess = await readSession();
    if (sess?.status === "ai_intake") {
      const existing = sess.context?.flow_run ?? null;
      // Already ours: a worker crash between the link and the park write. Park.
      if (existing?.run_id === run.id) return park();
      // Another run owns this call, so it is a DIFFERENT referral's conversation.
      // Don't park on a link that will never resume us, and hydrate nothing:
      // those captured details belong to the other lead.
      return finish("no_call", { waited: false, reason: "call_owned_by_another_run" }, null);
    }
  }

  if (!sess) {
    // No call on this line at all. Historically this gave up instantly, which
    // made `timeoutMinutes` dead config: it is the ceiling on waiting for a
    // LIVE call to end, and nothing ever waited for one to begin. With
    // `awaitStartMinutes` set, poll for one instead.
    //
    // A DEFER, not a park: there is no call_control_id to link yet, so
    // voice_link_call_run has nothing to attach to and resume_overdue_call_waits
    // would never fire. The defer path needs no new plumbing (the worker ticks
    // every minute) and hands the attempt back, so polling never eats the
    // MAX_ATTEMPTS budget. Same shape as the captured-details settle beat below.
    if (action.awaitStartMinutes > 0) {
      const deadlineVar = `${action.marker}_await_until`;
      const stored = scope.vars[deadlineVar];
      const parsed = typeof stored === "string" ? Number(stored) : NaN;
      // Require a POSITIVE finite epoch, not merely a finite one: Number("")
      // is 0, which would read as a deadline already in the past and silently
      // turn the whole wait into an instant give-up. Run context is persisted
      // JSON that outlives flow edits, so a junk value must re-stamp rather
      // than disable the feature.
      const restored = Number.isFinite(parsed) && parsed > 0;
      const deadline = restored ? parsed : Date.now() + action.awaitStartMinutes * 60_000;
      if (!restored) scope.vars[deadlineVar] = String(deadline);
      if (Date.now() < deadline) {
        return {
          kind: "defer",
          // Never overshoot the deadline: the last hop lands exactly on it.
          resumeAtMs: Math.min(Date.now() + 60_000, deadline),
          reason: "waiting for the AI's call to start"
        };
      }
      return finish("no_call", { waited: true, reason: "no_session_timeout" }, null);
    }
    return finish("no_call", { waited: false, reason: "no_session" }, null);
  }

  // The call is over. The live path's ownership refusal comes from
  // voice_link_call_run, but a finished session never reaches that
  // RPC, so re-check ownership before hydrating or recording the
  // call id: a session linked to another run, or an unlinked one an
  // earlier run already claimed on its step result, is a different
  // referral's conversation. No raw context update here; the claim
  // is read-only and the backstop drops contested ids, so two runs
  // racing the same unlinked call alert for both leads instead of
  // silencing either.
  const ownerRunId = waitCallSessionOwnerRunId(sess.context);
  let otherRunClaim: "claimed" | "unclaimed" | "unknown" | "not_checked" = "not_checked";
  if (ownerRunId === null && sess.call_control_id) {
    const { data: claimRow, error: claimErr } = await supabase
      .from("ai_flow_run_steps")
      .select("run_id")
      .eq("business_id", run.business_id)
      .eq("result->>call_control_id", sess.call_control_id)
      .neq("run_id", run.id)
      .limit(1)
      .maybeSingle();
    if (claimErr) {
      console.error("wait_for_call: finished-call claim lookup", claimErr.message);
      otherRunClaim = "unknown";
    } else {
      otherRunClaim = claimRow ? "claimed" : "unclaimed";
    }
  }
  const ownership = waitCallFinishedOwnership({
    ownerRunId,
    runId: run.id,
    otherRunClaim
  });
  if (ownership === "refuse_owned_by_another_run") {
    return finish("no_call", { waited: false, reason: "call_owned_by_another_run" }, null);
  }
  // Same captured-settle beat as the resume path. The ownership
  // check re-runs on the settle pass, so a claim landing during the
  // beat still refuses instead of binding.
  const settling = settleCaptured();
  if (settling) return settling;
  if (ownership === "finish_without_call_id") {
    return finish("answered", { waited: false, call_claim_unverified: true }, sess, {
      recordCallId: false
    });
  }
  return finish("answered", { waited: false }, sess);
}

async function httpCallStep(
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "http_call" }>
): Promise<StepOutcome> {
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const token = Deno.env.get("ROWBOAT_GATEWAY_TOKEN") ?? "";
  // The run row is the authoritative tenant id; the trigger context does not
  // carry business_id, so reading it from scope.trigger would send an empty id.
  const businessId = run.business_id;
  if (!base || !token) return { kind: "fail", error: "http_call: platform proxy not configured" };
  const res = await fetch(`${base}/api/integrations/custom/call`, {
    method: "POST",
    headers: platformCallHeaders(base, token),
    body: JSON.stringify({
      businessId,
      label: action.label,
      method: action.method,
      path: action.path,
      body: action.body
    })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`http_call ${res.status}: ${text.slice(0, 200)}`);
  if (action.saveAs) scope.vars[action.saveAs] = text.slice(0, 4000);
  return { kind: "ok", result: { status: res.status } };
}

/**
 * Wait ceiling for a parked place_ai_call run: long enough for the longest
 * non-transferred AI call (session caps end those in minutes), short enough
 * that a lost hangup webhook only stalls the run briefly. A TRANSFERRED call
 * can outlive this (a human conversation has no cap), that's fine, because
 * the bridge resumes the run with "transferred" the moment the transfer
 * starts, long before the ceiling.
 */
const PLACE_CALL_WAIT_CEILING_MINUTES = 45;
/** How long a budget-blocked place_ai_call defers before re-probing. */
const PLACE_CALL_BUDGET_RETRY_MINUTES = 240;

/**
 * Place an outbound AI call for a batch flow (the `place_ai_call` step) and
 * park the run until the call's outcome lands.
 *
 * Exactly-once dialing: the run state machine alone can't prevent a re-dial
 * when the worker crashes between the dial and the park write, so the same
 * voice_outbound_dial_log ledger the schedule sweep uses locks the (run,
 * step) occurrence FIRST, a 23505 means an earlier attempt already dialed,
 * so we re-park and let the webhook/timeout resolve the outcome instead of
 * ringing the callee again.
 *
 * Refusal semantics:
 *   - pre-dial budget block → release the ledger lock and DEFER the run
 *     (re-probe later; a temporary budget block must not burn the attempt);
 *   - other pre-dial refusals (config/validation) → not_placed outcome,
 *     continue (the flow's outcome gating decides what happens next);
 *   - post-dial failures → "failed" outcome, continue (the leg was hung up
 *     before the AI attached; no resume will arrive, and the callee was
 *     already rung so this occurrence never re-dials);
 *   - ambiguous no-response from originate → park (a dial and the session
 *     write may have landed; the webhook resumes, the sweep backstops).
 */
/**
 * Text the person who claimed (else the dial target) that the warm call
 * did not go out. The generation is stored before the send so a replay of
 * this same failure reuses the Telnyx idempotency key, and a later Reply 1
 * that also fails gets a new key. Never throws: a text failure must not
 * replay the dial.
 */
async function sendWarmCallFailureSms(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  routing: OfferRouting,
  marker: string,
  ownerE164: string,
  notice: string
): Promise<void> {
  const to = warmCallFailureRecipient(routing.reply_from, ownerE164);
  if (!to) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_warm_call_fail_notice_skipped",
      message: "Warm call failed and there was no number to text",
      payload: { run_id: run.id }
    });
    return;
  }
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) {
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_warm_call_fail_notice_skipped",
      message: "Warm call failed and this business has no messaging profile",
      payload: { run_id: run.id, to }
    });
    return;
  }
  const genVar = `${marker}_fail_notices`;
  const generation = warmCallFailureGeneration(scope.vars[genVar]);
  scope.vars[genVar] = String(generation);
  try {
    const send = await sendQuotaReservedSms(supabase, run.business_id, {
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164: to,
      text: notice,
      idempotencyKey: warmCallFailureIdempotencyKey(run.id, generation)
    }, { surface: "warm_call_failure" });
    if (send.capped) {
      // The monthly cap refused the failure notice: the owner still learns
      // the warm call failed, by email, so the dead call is not silent.
      // A failed email post only logs; this helper never throws by design.
      const emailed = await emailOwnerSmsFallback(
        supabase,
        run,
        fallbackStepIndexFor(`warm-call-failure:${run.id}:${generation}`),
        notice,
        to
      );
      if (!emailed) console.error("warm call failure email fallback post failed");
      return;
    }
    if (!send.ok) {
      console.error("warm call failure sms", send.status, send.body.slice(0, 200));
      return;
    }
    await logOutboundSms(supabase, run, {
      to,
      from: cfg.from || null,
      body: notice,
      source: "owner_notify",
      telnyxMessageId: telnyxMessageIdFromBody(send.body)
    });
  } catch (e) {
    console.error("warm call failure sms", e);
  }
}

/**
 * Offer the owner a live bridge to the lead, then place the owner leg.
 * A timeout, a decline, a missing phone, or a tier block finishes the step
 * and lets the flow continue. The call itself parks like place_ai_call.
 * A capacity or budget refusal that never dialed retries on the same
 * 2, 5, 12 minute backoff as place_ai_call. A terminal failure keeps the
 * offer claimable and texts the owner to reply 1.
 */
async function warmCallStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "warm_call" }>,
  routing: OfferRouting
): Promise<StepOutcome> {
  const finish = (outcome: WarmCallOutcome, endRun = false): StepOutcome => {
    scope.vars[action.saveAs] = outcome;
    scope.vars[warmCallContinueVar(action.saveAs)] = warmCallContinues(outcome);
    scope.vars[action.marker] = "1";
    if (outcome === "no_reply") {
      // The booking text still goes out. Keep the offer late-claimable
      // for the 24-hour window so a later "1" dials instead of falling
      // through to an unrelated approval.
      keepWarmCallClaimable(routing, Date.now());
    } else {
      stampOfferEnded(routing, Date.now());
      delete routing.step_index;
      delete routing.offered;
      delete routing.last_event;
    }
    appendActionTaken(scope, `Warm call: ${outcome}`);
    return {
      kind: "ok",
      result: { warm_call: outcome },
      ...(endRun ? { endRun: true } : {})
    };
  };

  const entry = warmCallEntry({
    markerSet: scope.vars[action.marker] === "1",
    lastEvent: routing.last_event,
    lateClaim: routing.late_claim === true
  });
  if (entry === "end") {
    // The late-claim call already finished. Ending here keeps the booking
    // text, which went out on the timeout, from being sent again.
    delete routing.late_claim;
    return { kind: "ok", skipped: true, endRun: true, result: { warm_call: "already_done" } };
  }
  if (entry === "skip") {
    return { kind: "ok", skipped: true, result: { warm_call: "already_done" } };
  }

  const { data: biz, error: bizErr } = await supabase
    .from("businesses")
    .select("tier, name, owner_name")
    .eq("id", run.business_id)
    .maybeSingle();
  if (bizErr) {
    return { kind: "fail", error: `warm_call: business lookup failed (${bizErr.message})` };
  }
  const bizRow = biz as { tier?: string; name?: string | null; owner_name?: string | null } | null;
  const ownerE164 = (await ownerForwardE164(supabase, run.business_id)) ?? "";
  const decision = decideWarmCallStep({
    markerSet: false,
    lastEvent: routing.last_event,
    leadPhone: action.leadE164,
    tierAllowed: outboundAiCallsAllowedForTier(bizRow?.tier),
    ownerE164,
    responseMinutes: action.responseMinutes,
    offerBody: action.offerBody
  });

  if (decision.kind === "finish") return finish(decision.outcome);
  if (decision.kind === "done") {
    return { kind: "ok", skipped: true, result: { warm_call: "already_done" } };
  }

  if (decision.kind === "offer") {
    const stamp = warmCallOfferRouting(decision.ownerE164, action.leadFirst);
    routing.offered = stamp.offered;
    routing.offered_name = stamp.offered_name;
    routing.first_to_claim = false;
    routing.warm_call = true;
    if (stamp.warm_call_lead) routing.warm_call_lead = stamp.warm_call_lead;
    else delete routing.warm_call_lead;
    const log = Array.isArray(routing.offered_log) ? routing.offered_log : [];
    if (!log.includes(decision.ownerE164)) routing.offered_log = [...log, decision.ownerE164];
    delete routing.owner_direct;
    delete routing.last_event;
    stampOfferPark(routing, Date.now(), Date.now() + decision.respondByMs);
    return {
      kind: "pause_agent",
      e164: decision.ownerE164,
      respondByMs: decision.respondByMs,
      offerText: decision.body,
      idempotencyKey: `warm-offer-${run.id}`,
      operational: true
    };
  }

  const { data: page } = await supabase
    .from("booking_pages")
    .select("enabled, slug, token")
    .eq("business_id", run.business_id)
    .eq("is_primary", true)
    .maybeSingle();
  const bookingUrl = warmCallBookingUrl(
    Deno.env.get("NEXT_PUBLIC_APP_URL"),
    page as { enabled?: boolean | null; slug?: string | null; token?: string | null } | null
  );
  const businessName = (bizRow?.name ?? "").trim();
  let rosterName = "";
  try {
    const { data: member, error: memberErr } = await supabase
      .from("ai_flow_team_members")
      .select("name")
      .eq("business_id", run.business_id)
      .eq("active", true)
      .eq("phone_e164", ownerE164)
      .limit(1)
      .maybeSingle();
    if (memberErr) console.error("warm call roster name", memberErr);
    else rosterName = ((member as { name?: string | null } | null)?.name ?? "").trim();
  } catch (err) {
    console.error("warm call roster name", err);
  }
  const ownerFirst = resolveWarmCallOwnerFirst({
    rosterName,
    ownerName: bizRow?.owner_name,
    businessName,
    storedFirst: ""
  });
  const followUpBody = warmCallFollowUpBody({
    leadFirst: action.leadFirst,
    ownerFirst,
    businessName,
    bookingUrl
  });
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const bearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  // The lead leg is a dial to the lead, so it runs the same guard as
  // place_ai_call: a flagged contact or a DNC tag refuses before anything
  // is dialed. A guard lookup error throws so the run retries instead of
  // dialing blind. A guard refusal is not a dial failure: the guard's own
  // reason is carried through so the failure plan can skip consent blocks,
  // defer the dial cap, and reserve the reply-1 text for a real dial
  // failure.
  const guard = await callDialGuard(supabase, {
    businessId: run.business_id,
    toE164: action.leadE164,
    nowMs: Date.now()
  });
  const placed = guard.allowed
    ? await placeOutboundCall(supabaseUrl, bearer, {
        businessId: run.business_id,
        flowId: run.flow_id,
        warmCall: {
          ownerE164,
          leadE164: action.leadE164,
          leadFirst: action.leadFirst,
          ownerFirst,
          businessName,
          bookingUrl,
          followUpBody,
          runId: run.id,
          saveAs: action.saveAs,
          marker: action.marker,
          stepIndex: index
        }
      })
    : {
        ok: false,
        retryable: false,
        errorCode: guard.reason,
        reason: guard.reason
      };
  if (!placed.ok || !placed.callControlId) {
    // last_event stays "claim" across a defer so the resume dials again
    // instead of re-offering. It is cleared only when the dial lands, or
    // by keepWarmCallClaimable when we give up.
    const countVar = capacityRetryCountVar(action.marker);
    const soFarRaw = Number(scope.vars[countVar] ?? "0");
    const plan = decideWarmCallDialFailure(
      {
        ok: false,
        retryable: placed.retryable,
        errorCode: placed.errorCode,
        reason: placed.reason
      },
      {
        retriesSoFar: Number.isFinite(soFarRaw) ? soFarRaw : 0,
        leadLabel: action.leadFirst
      }
    );
    if (plan?.kind === "retry") {
      scope.vars[countVar] = String(plan.retriesSoFar + 1);
      appendActionTaken(
        scope,
        `Warm call waiting on ${plan.errorCode} (retry ${plan.retriesSoFar + 1})`
      );
      return {
        kind: "defer",
        resumeAtMs: Date.now() + plan.delayMs,
        reason: `warm call ${plan.errorCode} (retry ${plan.retriesSoFar + 1})`,
        event: "ai_flow_warm_call_capacity_retry",
        detail: { placedReason: plan.reason, errorCode: plan.errorCode }
      };
    }
    if (plan?.kind === "skip") {
      // A guard refusal is not a dial failure: the call never went out, so
      // there is no failure text to send, no admin alert, and no re-dial
      // to invite. Record the guard's reason and end the step; the offer
      // is closed so a later "1" cannot re-trigger a dial the guard will
      // refuse again.
      const endRun = routing.late_claim === true;
      delete scope.vars[countVar];
      scope.vars[action.saveAs] = "failed";
      scope.vars[warmCallContinueVar(action.saveAs)] = warmCallContinues("failed");
      scope.vars[action.marker] = "1";
      delete routing.last_event;
      stampOfferEnded(routing, Date.now());
      delete routing.step_index;
      delete routing.offered;
      if (endRun) delete routing.late_claim;
      appendActionTaken(scope, `Warm call skipped (${plan.reason})`);
      return {
        kind: "ok",
        result: { warm_call: "failed", reason: plan.reason, errorCode: plan.errorCode },
        ...(endRun ? { endRun: true } : {})
      };
    }
    const stopReason = plan?.kind === "stop" ? plan.reason : placed.reason ?? "dial_failed";
    const stopCode = plan?.kind === "stop" ? plan.errorCode : placed.errorCode ?? "";
    const notice =
      plan?.kind === "stop"
        ? plan.notice
        : warmCallPlaceFailureText(
            action.leadFirst,
            warmCallFailurePhrase(placed.errorCode, placed.reason)
          );
    // A late claim already sent the booking text on the timeout. Failing
    // the dial must not run the steps after this one a second time.
    const endRun = routing.late_claim === true;
    delete scope.vars[countVar];
    scope.vars[action.saveAs] = "failed";
    scope.vars[warmCallContinueVar(action.saveAs)] = warmCallContinues("failed");
    scope.vars[action.marker] = "1";
    keepWarmCallClaimable(routing, Date.now());
    if (endRun) delete routing.late_claim;
    appendActionTaken(scope, `Warm call failed (${stopReason})`);
    await sendWarmCallFailureSms(
      supabase,
      run,
      scope,
      routing,
      action.marker,
      ownerE164,
      notice
    );
    try {
      await alertWarmCallFailed((name) => Deno.env.get(name), (url, init) => fetch(url, init), {
        businessId: run.business_id,
        runId: run.id,
        leadLabel: action.leadFirst,
        reason: stopReason,
        errorCode: stopCode
      });
    } catch (err) {
      console.error("warm call: failed alert threw", err);
    }
    return {
      kind: "ok",
      result: { warm_call: "failed", reason: stopReason, errorCode: stopCode },
      ...(endRun ? { endRun: true } : {})
    };
  }
  delete scope.vars[capacityRetryCountVar(action.marker)];
  delete routing.last_event;
  stampOfferEnded(routing, Date.now());
  delete routing.step_index;
  delete routing.offered;
  return {
    kind: "pause_call",
    e164: action.leadE164,
    respondByMs: WARM_CALL_PARK_MS,
    saveAs: action.saveAs,
    marker: action.marker,
    callControlId: placed.callControlId
  };
}

async function placeAiCallStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  scope: Scope,
  action: Extract<StepAction, { kind: "place_ai_call" }>
): Promise<StepOutcome> {
  // Every path that resolves this call writes all three vars through here, so
  // the outcome, the reason, and the human label can never disagree about the
  // same call. Reason tokens come from CALL_REASON; a raw string still works
  // (the label falls back to the outcome's own phrase).
  const setOutcome = (outcome: string, reason: string): void => {
    const [reasonVar, labelVar, answeredByVar] = callOutcomeCompanionVars(action.saveAs);
    scope.vars[action.saveAs] = outcome;
    scope.vars[reasonVar] = reason;
    scope.vars[labelVar] = callOutcomeLabel(outcome, reason);
    // Refusals never connected anyone; clearing here keeps a retry attempt
    // from inheriting the previous attempt's answerer.
    scope.vars[answeredByVar] = callOutcomeAnsweredBy(outcome);
    scope.vars[callOutcomeAnsweredByAtVar(action.saveAs)] = "";
    scope.vars[action.marker] = "1";
  };

  /**
   * Refused BEFORE anything was dialed. Recorded as a skip because the step
   * genuinely never acted, which is what makes it read correctly in the run
   * history next to a `when`-unmet step.
   */
  const skipNotPlaced = (reason: string): StepOutcome => {
    setOutcome(CALL_NOT_PLACED_SENTINEL, reason);
    appendActionTaken(scope, `AI call skipped (${reason})`);
    return { kind: "ok", skipped: true, result: { skipped: reason } };
  };

  // Lead-data gap (no usable callee phone): resolve to the not_placed
  // sentinel and continue, mirrors send_sms's skip semantics.
  if (action.skipReason) return skipNotPlaced(action.skipReason);

  // Standard+ gate before the dial ledger: Starter never rings, and a
  // skipped step must not leave a terminal ledger row that blocks retries
  // after upgrade.
  {
    const { data: bizRow, error: bizErr } = await supabase
      .from("businesses")
      .select("tier")
      .eq("id", run.business_id)
      .maybeSingle();
    if (bizErr) {
      return { kind: "fail", error: `place_ai_call: tier lookup failed (${bizErr.message})` };
    }
    if (!outboundAiCallsAllowedForTier((bizRow as { tier?: string } | null)?.tier)) {
      return skipNotPlaced(CALL_REASON.TIER_BLOCKED);
    }
  }

  // Per-step calling window. Unlike the flow-level window (which defers the
  // whole run), a step can choose to SKIP outside its hours: on a lead flow
  // the intro text, the owner email, and the team offer must still go out on
  // time for a lead that arrives at 22:40, even though the call cannot.
  if (action.callWindow) {
    // The step's own window resolves like the flow window: a blank or
    // "recipient" zone reads the run contact / step location / business,
    // and ambiguous candidate zones decide across all of them. A raw
    // "recipient" never resolves, so outside: "skip" used to drop the call
    // and the default defer path retried every hour indefinitely.
    const candidates = (scope.contactTimezoneCandidates ?? []).filter(
      (zone) => typeof zone === "string" && zone.trim()
    );
    // A known unique contact zone beats ambiguous candidates; the worker
    // sets one or the other, never both, so this is only a guard.
    const ambiguous = candidates.length >= 2 && !scope.contactTimezone;
    const windowZone = ambiguous
      ? ""
      : resolveRecipientZone(scope, action.callWindow.timezone);
    const decision = ambiguous
      ? timeWindowDecisionMultiZone(Date.now(), {
          timezones: candidates,
          start: action.callWindow.start,
          end: action.callWindow.end,
          daysOfWeek: action.callWindow.daysOfWeek,
          windows: action.callWindow.windows
        })
      : timeWindowDecision(Date.now(), { ...action.callWindow, timezone: windowZone });
    if (!decision.allowed) {
      // An unresolvable zone fails closed as a one-hour deferral, not a
      // permanent skip: skip is only for a clock that is actually outside
      // the window. A zone that resolves later must get its call.
      if (action.callWindow.outside === "skip" && !decision.unresolvedZone) {
        return skipNotPlaced(CALL_REASON.OUTSIDE_CALL_WINDOW);
      }
      return {
        kind: "defer",
        resumeAtMs: applyResumeJitter(decision.resumeAtMs, WINDOW_RESUME_JITTER_MS),
        reason: "call_window"
      };
    }
  }

  // Consent and volume, checked AFTER the tier gate (so a plan refusal does
  // not spend an opt-out RPC) and BEFORE the dial ledger (so a refusal never
  // leaves a row claiming this occurrence already dialed). Throws on an
  // unanswerable opt-out lookup rather than dialing someone who may have
  // asked us to stop.
  {
    let verdict;
    try {
      verdict = await callDialGuard(supabase, {
        businessId: run.business_id,
        toE164: action.to,
        nowMs: Date.now()
      });
    } catch (err) {
      return {
        kind: "fail",
        error: `place_ai_call: opt-out check failed (${err instanceof Error ? err.message : String(err)})`
      };
    }
    if (!verdict.allowed) return skipNotPlaced(verdict.reason);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const bearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!supabaseUrl || !bearer) {
    return { kind: "fail", error: "place_ai_call: voice origination is not configured" };
  }

  // Time off, weekly schedule, and the named-routing opt-out. Loaded once
  // and reused for the ring list, the single transfer, and the summary.
  // Throw (retry) on a lookup failure: a swallowed error would ring the
  // person whose vacation we failed to read. This is before the dial
  // ledger, so a retry does not double-dial.
  let availability;
  try {
    availability = await loadRosterAvailability(supabase, run.business_id, new Date());
  } catch (err) {
    throw new Error(
      `place_ai_call: availability lookup failed (${err instanceof Error ? err.message : String(err)})`
    );
  }

  // Resolve dynamic refs to live numbers (resolve-before-dial). Failures are
  // config errors, fail loudly rather than calling with a wrong target.
  let notifyE164 = action.notifyE164 ?? "";
  if (action.notifyRef) {
    const resolved = await resolveContactRef(supabase, run.business_id, action.notifyRef);
    if (!resolved) {
      return {
        kind: "fail",
        error: `place_ai_call: notify ${action.notifyRef.source} reference could not be resolved (removed or no phone)`
      };
    }
    notifyE164 = resolved.phone;
  }
  // notifyOwner: the tenant-neutral recipient (what lets a shared template
  // carry a call step). Resolved to the owner's configured alert number, the
  // same one notify_owner texts.
  if (action.notifyOwner === true) {
    const owner = availability.ownerE164;
    if (!owner) {
      return {
        kind: "fail",
        error:
          "place_ai_call: the call summary goes to the owner, but no owner alert number is configured (Settings, then Notifications)"
      };
    }
    notifyE164 = owner;
  }
  // NOTE: the "no notify number" check moved BELOW the reach block:
  // notifyFirstReachTarget resolves its recipient from the rotated ladder,
  // which does not exist yet at this point.
  let transfer: { toE164: string; preSmsBody?: string; agentName?: string } | undefined;
  const skippedE164: string[] = [];
  if (action.transferToE164 || action.transferToRef) {
    let transferTo = action.transferToE164 ?? "";
    let agentName = action.transferToRef?.label ?? "";
    if (action.transferToRef) {
      const resolved = await resolveContactRef(supabase, run.business_id, action.transferToRef);
      if (!resolved) {
        return {
          kind: "fail",
          error: `place_ai_call: transfer ${action.transferToRef.source} reference could not be resolved (removed or no phone)`
        };
      }
      transferTo = resolved.phone;
      agentName = resolved.name || agentName;
    }
    // A single transfer target on time off is omitted. The call still
    // places, and nobody is rung or texted a heads-up. The owner is not
    // put back onto the ring list.
    const keptTransfer = availableHandoffTargets(
      [{ e164: transferTo, name: agentName }],
      availability.roster,
      availability.offIds,
      availability.clock
    );
    if (keptTransfer.length > 0) {
      transfer = {
        toE164: transferTo,
        ...(action.preSmsBody ? { preSmsBody: action.preSmsBody } : {}),
        ...(agentName ? { agentName } : {})
      };
    } else if (transferTo.trim()) {
      skippedE164.push(transferTo.trim());
    }
  }
  // The reach ladder: resolve every ref NOW, in order, so the bridge gets
  // plain numbers and names and never touches the roster tables mid-call. A
  // ref that no longer resolves fails the step the same way a broken
  // transfer ref does: a ladder that silently dropped its first target
  // would ring the wrong person first, which is worse than failing loudly.
  let reach: { targets: { name: string; e164: string }[]; ringSeconds?: number; preSmsBody?: string } | undefined;
  // Set when rotation ran: the roster id owed the cursor stamp, written only
  // once the dial is genuinely going to happen (after the ledger insert).
  let reachStampRefId: string | undefined;
  if (action.reachRefs && action.reachRefs.length > 0) {
    let targets: ReachLadderTarget[] = [];
    for (const ref of action.reachRefs) {
      const resolved = await resolveContactRef(supabase, run.business_id, ref);
      if (!resolved) {
        return {
          kind: "fail",
          error: `place_ai_call: reachTeammate ${ref.source} reference "${ref.label ?? ref.id}" could not be resolved (removed or no phone)`
        };
      }
      targets.push({
        name: resolved.name || ref.label || "",
        e164: resolved.phone,
        refId: ref.id,
        source: ref.source
      });
    }
    // Round-robin the first N targets by who least recently rang FIRST, so
    // two teammates take turns while the last resort stays last. Any
    // failure here (cursor read, stamp) degrades to the authored order and
    // logs: rotation fairness must never cost a seller their call.
    if (
      typeof action.reachRotateFirst === "number" &&
      action.reachRotateFirst >= 2 &&
      action.reachRotateFirst <= targets.length
    ) {
      try {
        const windowIds = targets.slice(0, action.reachRotateFirst).map((t) => t.refId);
        const { data: cursorRows, error: curErr } = await supabase
          .from("ai_flow_team_members")
          .select("id, last_reach_first_at, created_at")
          .in("id", windowIds);
        if (curErr) throw new Error(curErr.message);
        const cursors = ((cursorRows ?? []) as {
          id: string;
          last_reach_first_at: string | null;
          created_at: string;
        }[]).map((r) => ({
          memberId: r.id,
          lastReachFirstAt: r.last_reach_first_at,
          createdAt: r.created_at
        }));
        targets = rotateReachOrder(targets, action.reachRotateFirst, cursors, (t) => t.refId);
        // The STAMP waits until the dedupe ledger insert succeeds below: a
        // crash-retry re-entering this step (duplicate dedupe_key) computes
        // an order but never dials, and stamping there would skew who rings
        // first on later leads without any phone having rung.
        reachStampRefId = targets[0].refId;
      } catch (err) {
        console.error(
          "reach rotation failed; using authored ladder order",
          err instanceof Error ? err.message : err
        );
      }
    }
    // reachAssignedAgentFirst: the dialed contact's owning employee rings
    // FIRST, ahead of the authored ladder, so the teammate who already owns
    // the lead gets the first chance at the live transfer. Moved AFTER
    // rotation on purpose: rotateFirst still orders the authored refs
    // exactly as before, and the moved target then passes through the same
    // availability filter as every other rung (time off still skips them).
    // When the owner is already an employee ref they move to the front
    // (dropping the later copy) instead of keeping their position, so they
    // ring exactly once and first. A contact with no assigned agent leaves
    // the authored order untouched. The move never takes the rotation cursor
    // stamp: selectReachStampMemberId below still stamps the authored
    // rotation winner, from the authored order captured before the move.
    const authoredOrder = targets.map((t) => ({
      memberId: t.source === "employee" ? t.refId : undefined,
      e164: t.e164
    }));
    if (action.reachAssignedAgentFirst === true) {
      const agent = await resolveAssignedAgentMember(supabase, run.business_id, action.to);
      if (agent) {
        targets = prependAssignedAgentToLadder(targets, agent);
      }
    }
    // Rotate the full authored list first, then drop anyone not on the
    // active, available roster. Filtering first would pull the last resort
    // into the rotation window. Preferred windows do not reshuffle this
    // order. The stamp goes to the first available AUTHORED rung (the
    // rotation winner, or the next authored rung when the winner was
    // filtered out), never to a rung only because it moved to the front,
    // and only when rotation itself succeeded. An empty ladder still places
    // the call.
    // memberId only for employees. A saved contact's id is a contacts row,
    // which is never on the roster, so passing it would drop the contact
    // every time. Contacts are matched by phone: no roster match means keep
    // the number (an answering service), a roster match still honors time off.
    const tagged = targets.map((t) => ({
      memberId: t.source === "employee" ? t.refId : undefined,
      e164: t.e164,
      name: t.name
    }));
    const rung = availableHandoffTargets(
      tagged,
      availability.roster,
      availability.offIds,
      availability.clock
    );
    if (reachStampRefId) {
      reachStampRefId = selectReachStampMemberId(rung, authoredOrder);
    }
    const kept = new Set<typeof tagged[number]>(rung);
    for (const target of tagged) {
      if (!kept.has(target)) skippedE164.push(target.e164);
    }
    if (rung.length > 0) {
      reach = {
        targets: rung.map((t) => ({ name: t.name ?? "", e164: t.e164 })),
        ...(typeof action.reachRingSeconds === "number"
          ? { ringSeconds: action.reachRingSeconds }
          : {}),
        ...(action.reachPreSmsBody ? { preSmsBody: action.reachPreSmsBody } : {})
      };
    }
    // The summary follows whoever rings first on THIS call. If nobody
    // remains, fall back to the owner alert number rather than failing the
    // call or texting the person on time off. Authored as exactly-one with
    // the other notify sources, so nothing is overwritten here.
    if (action.notifyFirstReachTarget === true) {
      notifyE164 = rung[0]?.e164 || availability.ownerE164 || "";
    }
  }
  // Summary texts use the same roster check. notifyOwner is the owner-only
  // case: the owner still receives the alert while on time off. A teammate
  // who is the only configured recipient and is unavailable falls back to
  // the owner alert number. That fallback is not filtered again.
  let ownerAlertKept = false;
  if (notifyE164) {
    const beforeNotify = notifyE164;
    const summary = availableSummaryRecipients({
      roster: availability.roster,
      offIds: availability.offIds,
      clock: availability.clock,
      ownerE164: availability.ownerE164,
      recipients: [notifyE164]
    });
    if (summary.recipients.length > 0) {
      notifyE164 = summary.recipients[0]!;
      ownerAlertKept = summary.ownerKeptDespiteTimeOff;
    } else if (availability.ownerE164) {
      notifyE164 = availability.ownerE164;
      ownerAlertKept = availableSummaryRecipients({
        roster: availability.roster,
        offIds: availability.offIds,
        clock: availability.clock,
        ownerE164: availability.ownerE164,
        recipients: [availability.ownerE164]
      }).ownerKeptDespiteTimeOff;
    } else {
      notifyE164 = "";
    }
    if (notifyE164 !== beforeNotify && !skippedE164.includes(beforeNotify)) {
      skippedE164.push(beforeNotify);
    }
  }
  if (skippedE164.length > 0 || ownerAlertKept) {
    const message =
      skippedE164.length > 0
        ? `place_ai_call: ${skippedE164.join(", ")} is not on the active, available roster; skipped`
        : "place_ai_call: owner alert still sent; the owner is not on the active, available roster";
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_handoff_unavailable",
      message,
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        skipped: skippedE164,
        rung: reach?.targets.map((t) => t.e164) ?? [],
        notify_e164: notifyE164,
        owner_alert_kept: ownerAlertKept
      }
    });
    appendActionTaken(scope, message);
  }
  if (!notifyE164) {
    return { kind: "fail", error: "place_ai_call: no notify number configured" };
  }

  // Copy the summary to the contact's assigned agent when the step asks
  // for it. Resolved from the callee's owner_employee_id against the
  // availability already loaded above; a missing, unavailable, or
  // already-primary agent means no copy, and the call still places.
  let copyNotifyE164 = "";
  if (action.copySummaryToAssignedAgent === true) {
    copyNotifyE164 =
      (await resolveAssignedAgentCopy(supabase, run.business_id, {
        calleeE164: action.to,
        notifyE164,
        availability
      })) ?? "";
  }
  // A named copy recipient (alsoNotifyRef). Validation keeps it exclusive
  // with the assigned-agent copy; it never fails the call: an unresolvable
  // ref (removed teammate, no phone) or the primary recipient again simply
  // means no copy.
  // Same roster check as every other recipient: a teammate on time off or
  // off-hours (or opted out by named routing) gets no copy.
  if (!copyNotifyE164 && action.alsoNotifyRef) {
    const ref = action.alsoNotifyRef;
    let copy: Awaited<ReturnType<typeof resolveContactRef>> = null;
    try {
      copy = await resolveContactRef(supabase, run.business_id, ref);
    } catch (e) {
      console.error("place_ai_call: alsoNotifyRef lookup failed, no summary copy", {
        run_id: run.id,
        error: e instanceof Error ? e.message : String(e)
      });
    }
    const available =
      copy && copy.phone
        ? availableHandoffTargets(
            [{ memberId: ref.source === "employee" ? ref.id : undefined, e164: copy.phone }],
            availability.roster,
            availability.offIds,
            availability.clock
          ).length > 0
        : false;
    if (copy && copy.phone && copy.phone !== notifyE164 && available) {
      copyNotifyE164 = copy.phone;
    } else if (!copy) {
      console.warn("place_ai_call: alsoNotifyRef could not be resolved, no summary copy", {
        run_id: run.id,
        source: action.alsoNotifyRef.source
      });
    }
  }

  // The park ceiling is the LOST-WEBHOOK backstop only: a call that ends
  // normally resumes on hangup and a transferred one resumes the moment the
  // bridge connects. A step lowers it when something time-sensitive waits
  // behind the call (a team offer), since this is the worst case that step
  // can be delayed by.
  const waitMinutes = action.waitMinutes ?? PLACE_CALL_WAIT_CEILING_MINUTES;
  const pause = (callControlId: string): StepOutcome => ({
    kind: "pause_call",
    e164: action.to,
    respondByMs: waitMinutes * 60_000,
    saveAs: action.saveAs,
    marker: action.marker,
    callControlId
  });

  const dedupeKey = `pac:${run.id}:${index}`;
  const { error: insErr } = await supabase.from("voice_outbound_dial_log").insert({
    flow_id: run.flow_id,
    business_id: run.business_id,
    dedupe_key: dedupeKey,
    // Counted by the per-lead dial cap on later calls to this same number.
    to_e164: action.to,
    status: "placed"
  });
  if (insErr) {
    if ((insErr as { code?: string }).code === "23505") {
      // A previous attempt already dialed this step (crash between dial and
      // park). Never ring the callee again, park and let the webhook (or
      // the timeout sweep's no_answer sentinel) resolve it.
      return pause("");
    }
    throw new Error(`place_ai_call dial ledger insert: ${insErr.message}`);
  }
  // The dial is now committed to happen (the ledger row is ours), so the
  // rotated-first teammate genuinely rings: stamp the cursor. Best-effort;
  // a failed stamp costs fairness on a later lead, never this call.
  if (reachStampRefId) {
    const { error: stampErr } = await supabase
      .from("ai_flow_team_members")
      .update({ last_reach_first_at: new Date().toISOString() })
      .eq("id", reachStampRefId)
      .eq("business_id", run.business_id);
    if (stampErr) {
      console.error("reach rotation cursor stamp failed", stampErr.message);
    }
  }

  const result = await placeOutboundCall(supabaseUrl, bearer, {
    businessId: run.business_id,
    flowId: run.flow_id,
    call: buildPlaceCallOriginatePayload({
      toE164: action.to,
      persona: action.persona,
      contextNote: action.contextNote,
      voicemailScript: action.voicemailScript,
      noAnswerSummaryNote: action.noAnswerSummaryNote,
      captureFields: action.captureFields,
      notifyE164,
      copyNotifyE164,
      transfer,
      reach,
      flowRun: { runId: run.id, saveAs: action.saveAs, marker: action.marker, stepIndex: index }
    })
  });

  if (result.ok) {
    // Stamp the placed leg on the ledger row (audit trail), then park.
    const { error: updErr } = await supabase
      .from("voice_outbound_dial_log")
      .update({ call_control_id: result.callControlId ?? null })
      .eq("flow_id", run.flow_id)
      .eq("dedupe_key", dedupeKey);
    if (updErr) console.error("place_ai_call ledger update", updErr);
    appendActionTaken(scope, `placed an AI call to ${action.to}`);
    return pause(result.callControlId ?? "");
  }

  if (result.errorCode === NUMBER_NOT_REACHABLE_ERROR) {
    // Permanent bad number. Keep the ledger (status blocked, so it does not
    // count as a rung dial and this occurrence will not dial again) and
    // continue the flow: a later route_to_team (or any other fallback) still
    // runs. Not a defer, and not a level-error dial failure.
    const { error: blkErr } = await supabase
      .from("voice_outbound_dial_log")
      .update({ status: "blocked", reason: NUMBER_NOT_REACHABLE_ERROR })
      .eq("flow_id", run.flow_id)
      .eq("dedupe_key", dedupeKey);
    if (blkErr) console.error("place_ai_call ledger unreachable", blkErr);
    setOutcome(CALL_NOT_PLACED_SENTINEL, CALL_REASON.NUMBER_NOT_REACHABLE);
    appendActionTaken(scope, NUMBER_NOT_REACHABLE_PHRASE);
    return {
      kind: "ok",
      result: {
        outcome: CALL_NOT_PLACED_SENTINEL,
        reason: CALL_REASON.NUMBER_NOT_REACHABLE
      }
    };
  }

  // Ambiguous no-response: the dial (and even the session write) may have
  // landed. Keep the ledger lock and park, the webhook resumes a placed
  // call, and the timeout sweep backstops a phantom one with no_answer.
  if (result.errorCode === "originate_unreachable") {
    return pause("");
  }

  if (result.retryable) {
    // Refused BEFORE any dial, release the ledger lock so a later attempt
    // (deferral retry, or a future flow occurrence) may dial.
    const { error: delErr } = await supabase
      .from("voice_outbound_dial_log")
      .delete()
      .eq("flow_id", run.flow_id)
      .eq("dedupe_key", dedupeKey);
    if (delErr) console.error("place_ai_call ledger release", delErr);
    if (result.errorCode === "budget") {
      // Over the voice budget: defer the whole run and re-probe later, a
      // temporary budget block must not burn this follow-up attempt.
      return {
        kind: "defer",
        resumeAtMs: Date.now() + PLACE_CALL_BUDGET_RETRY_MINUTES * 60_000,
        reason: `voice budget (${result.reason ?? "blocked"})`
      };
    }
    if (result.errorCode === "capacity") {
      // Telnyx (or the platform pre-dial gate) refused the dial for
      // concurrent-channel capacity. Transient by nature: channels free
      // within minutes as ringing legs resolve, so retry on a short jittered
      // backoff instead of burning this follow-up attempt (the 2026-08-16
      // incident resolved this exact case to not_placed, which cancelled the
      // seller ladder and false-alerted the owner). The counter lives in
      // scope.vars, so it survives the defer; the step re-runs its window,
      // STOP, and dial-cap guards on every resume.
      const countVar = capacityRetryCountVar(action.marker);
      const soFarRaw = Number(scope.vars[countVar] ?? "0");
      const retryPlan = capacityRetryPlan(Number.isFinite(soFarRaw) ? soFarRaw : 0);
      if (retryPlan.kind === "defer") {
        scope.vars[countVar] = String(retryPlan.retriesSoFar + 1);
        return {
          kind: "defer",
          resumeAtMs: Date.now() + retryPlan.delayMs,
          reason: `carrier capacity (retry ${retryPlan.retriesSoFar + 1})`
        };
      }
      // Bounded retries exhausted: resolve the truthful terminal reason so
      // flow gating can distinguish capacity from config failures.
      setOutcome(CALL_NOT_PLACED_SENTINEL, CALL_REASON.CARRIER_CAPACITY);
      appendActionTaken(scope, "AI call not placed (carrier capacity, retries exhausted)");
      return {
        kind: "ok",
        result: { outcome: CALL_NOT_PLACED_SENTINEL, reason: CALL_REASON.CARRIER_CAPACITY }
      };
    }
    // Config/validation refusal (no Telnyx connection, invalid callee, ...):
    // record the not_placed outcome and continue so notify/branch steps
    // still run and the owner can see why in the run history. NOT a skip: the
    // step ran and origination answered, unlike the pre-dial refusals above.
    const reason = result.reason ?? "refused";
    setOutcome(CALL_NOT_PLACED_SENTINEL, reason);
    appendActionTaken(scope, `AI call not placed (${reason})`);
    return {
      kind: "ok",
      result: { outcome: CALL_NOT_PLACED_SENTINEL, reason }
    };
  }

  // Failed AFTER the dial (post-dial budget refusal, session persist failure,
  // lost call id): originate hung the leg up before the AI attached and no
  // session run-link was written, so no resume will ever arrive. Record the
  // failed outcome and continue; the ledger row stays terminal (the callee
  // was rung, this occurrence never re-dials).
  const { error: failUpdErr } = await supabase
    .from("voice_outbound_dial_log")
    .update({ status: "failed", reason: result.reason ?? null })
    .eq("flow_id", run.flow_id)
    .eq("dedupe_key", dedupeKey);
  if (failUpdErr) console.error("place_ai_call ledger fail-update", failUpdErr);
  const failReason = result.reason ?? "error";
  setOutcome("failed", failReason);
  appendActionTaken(scope, `AI call failed (${failReason})`);
  return { kind: "ok", result: { outcome: "failed", reason: failReason } };
}

async function matchingAlwaysAllowForGate(
  supabase: Supabase,
  run: RunRow,
  flat: { step: FlowStep }[],
  index: number
): Promise<string | null> {
  const step = flat[index]?.step;
  if (!step || step.type !== "approval_gate") return null;
  const guardCount = Math.max(1, step.guardsNextSteps ?? 1);
  const kinds = flat.slice(index + 1, index + 1 + guardCount).map((entry) => entry.step.type);
  if (!alwaysAllowScopeAllowed(kinds)) return null;
  try {
    const { data, error } = await supabase
      .from("owner_always_allow_rules")
      .select("id, action_kind, flow_id, revoked_at")
      .eq("business_id", run.business_id)
      .eq("action_kind", kinds[0])
      .is("revoked_at", null);
    if (error || !data) return null;
    const match = pickAlwaysAllowRule(data as { id: string; action_kind: string; flow_id: string | null; revoked_at: string | null }[], {
      actionKind: kinds[0],
      flowId: run.flow_id
    });
    return match?.id ?? null;
  } catch (err) {
    console.warn("always allow lookup failed", err instanceof Error ? err.message : String(err));
    return null;
  }
}

function approvalStep(
  approval: Record<string, unknown>,
  scope: Scope,
  index: number,
  action: Extract<StepAction, { kind: "await_approval" }>
): StepOutcome {
  if (approval.decision === "approve" && approval.consumed !== true) {
    approval.consumed = true;
    return { kind: "ok", result: { approved: true } };
  }
  // "Bypass quiet hours": approve AND drop the quiet-hours gate on every
  // remaining send_sms step in this run. The flag rides in scope.vars (which
  // buildContext persists), so it survives re-claims and later gates.
  if (approval.decision === "bypass_quiet_hours" && approval.consumed !== true) {
    approval.consumed = true;
    scope.vars[BYPASS_QUIET_HOURS_VAR] = true;
    return { kind: "ok", result: { approved: true, quiet_hours_bypassed: true } };
  }
  // "Skip": don't run the action this gate guards, the step immediately
  // following the gate, but keep the rest of the workflow going (later
  // emails, team routing, timeline updates). A full stop is "cancel" (always
  // the LAST reply digit / dashboard Cancel), which never reaches the worker:
  // the decide paths set the run to canceled directly.
  if (approval.decision === "skip" && approval.consumed !== true) {
    approval.consumed = true;
    return {
      kind: "ok",
      result: { approved: false, skipped_gated_step: true },
      skipNextStep: action.guardsNextSteps ?? true
    };
  }
  // Stash the prompt for the dashboard approvals inbox.
  approval.prompt = action.prompt;
  return { kind: "pause" };
}

/**
 * route_to_team: offer the lead to one team agent at a time over SMS, escalating
 * on reject/timeout, and falling back to the owner when the roster is exhausted.
 *
 * Re-entrant via `routing` (persisted in context.routing): the inbound webhook
 * stamps last_event='claim'|'reject' on an agent's 1/2 reply and the escalation
 * sweep stamps 'timeout'; this handler resumes accordingly. Rowboat owns agent
 * SELECTION (its vault memory holds the roster + rotation); the engine owns the
 * ORCHESTRATION (offer SMS, deadline, escalation, owner fallback).
 */
// Sentinel pinned-name used when an agentRef can't be resolved: it matches no
// real roster row (names are compared trimmed/lower-cased), so the offer falls
// through to the owner fallback, the same "pinned agent missing" path as a
// stale agentName, instead of round-robin to an unintended teammate.
const UNRESOLVED_AGENT_REF = "\u0000__unresolved_agent_ref__";

/**
 * Resolve a dynamic pin (route_to_team.agentNameVar): the var's VALUE names a
 * teammate the flow's author (typically the owner mid-message: "I want Gabby
 * to have this") wants this lead pinned to, resolved against the ACTIVE
 * roster at execution time so it never desyncs as employees join or rename.
 *
 * Tiers, all trimmed/case-insensitive: exact full name, then exact first
 * name, then UNIQUE prefix of the full or first name (3+ chars, so "Gabby"
 * resolves "Gabrielle"). An ambiguous prefix (two Gabrielas) resolves
 * nothing: misrouting a lead is worse than handing it back.
 *
 * Returns:
 *   undefined                  var empty / "none": the step is UN-pinned
 *   "<exact roster name>"      resolved: pin to this member
 *   UNRESOLVED_AGENT_REF       named but not resolvable: owner fallback via
 *                              the same pinned-agent-missing path agentRef uses
 */
async function resolveAgentNameVarPin(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  varName: string
): Promise<string | undefined> {
  const raw = scope.vars?.[varName];
  const wanted = typeof raw === "string" ? raw.trim() : "";
  if (!wanted || wanted.toLowerCase() === "none") return undefined;

  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("name")
    .eq("business_id", run.business_id)
    .eq("active", true);
  if (error) {
    // A transient roster read error must not misroute: treat as unresolved
    // (owner fallback) rather than un-pinned (which could cascade the lead
    // to someone the owner explicitly did not pick).
    console.error("resolveAgentNameVarPin roster read", error);
    return UNRESOLVED_AGENT_REF;
  }
  const roster = ((data ?? []) as { name?: string | null }[])
    .map((r) => (r.name ?? "").trim())
    .filter((n) => n.length > 0);

  const match = matchRosterName(wanted, roster);
  if (match.kind === "unpinned") return undefined;
  if (match.kind === "pinned") return match.name;

  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "warn",
    event: "ai_flow_dynamic_pin_unresolved",
    message:
      `route_to_team: the asked-for teammate "${wanted}" did not resolve to exactly one ` +
      "active roster member; falling back to the owner, never to an unintended teammate",
    payload: { run_id: run.id, flow_id: run.flow_id, requested: wanted, var: varName }
  });
  appendActionTaken(
    scope,
    `could not match "${wanted}" to one active roster member, so the lead went to the owner instead`
  );
  return UNRESOLVED_AGENT_REF;
}

/**
 * Is lead auto-assignment on for this business? (Truly Issue 7, Employees
 * page toggle.) Fails CLOSED to offer-and-claim on any read error: wrongly
 * hard-assigning a lead is worse than wrongly asking for a claim.
 */
async function leadAutoAssignEnabled(supabase: Supabase, businessId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("businesses")
      .select("lead_auto_assign")
      .eq("id", businessId)
      .maybeSingle();
    if (error) {
      console.error("leadAutoAssignEnabled", error);
      return false;
    }
    return (data as { lead_auto_assign?: boolean } | null)?.lead_auto_assign === true;
  } catch (e) {
    console.error("leadAutoAssignEnabled", e);
    return false;
  }
}

async function routeToTeamStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  // Typed contract shared with the inbound webhook, see
  // _shared/ai_flows/routing.ts for each field's full lifecycle.
  routing: OfferRouting,
  // This step's index: auto-assignment stamps it as route_step_index so a
  // teammate's "86" can re-open the finished run (offer mode stamps it at
  // park time in executeRun instead).
  stepIndex: number
): Promise<StepOutcome> {
  const tried: string[] = Array.isArray(routing.tried)
    ? (routing.tried as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  routing.tried = tried;
  // Stamp what this step asks onto the parked run: the inbound webhook has
  // no flow definition, and it needs to know a pending spoke check from a
  // claim offer to word its ambiguity prompt (spoke wording, never claim
  // wording) and to require a name on a bare "2" (see spoke_check.ts).
  routing.spoke_check = isSpokeCheckStep(action);

  // Owner-direct nudge park resume: this run's awaiting_agent state is the
  // OWNER acknowledging a high-value keep-for-owner alert, not a teammate
  // offer. Every event (the owner's "1" ack, a "2", or a nudge timeout) is
  // consumed HERE, the claim/reject/escalation machinery below must never
  // run for it, or the $1M+ lead it deliberately kept from the team would
  // fall into the roster loop.
  if (routing.owner_direct === true) {
    return ownerDirectResume(supabase, run, scope, action, routing);
  }

  // Dynamic pin (agentRef): resolve the referenced roster member's CURRENT name
  // and pin to it (stable across renames). agentRef is always an employee
  // (enforced at author time); an unresolved ref pins to a sentinel so the offer
  // falls through to the owner fallback rather than to an unintended teammate.
  let pinnedAgentName = action.agentName;
  if (action.agentRef) {
    const referenced = await resolveContactRef(supabase, run.business_id, action.agentRef);
    pinnedAgentName = referenced?.name ?? UNRESOLVED_AGENT_REF;
  }
  // Dynamic pin (agentNameVar): the var's value names the teammate ("I want
  // Gabby to have this"), resolved against the live roster; empty/"none"
  // leaves the step un-pinned. Exclusive with the other pin modes at author
  // time, so overwriting is safe.
  if (action.agentNameVar) {
    pinnedAgentName = await resolveAgentNameVarPin(supabase, run, scope, action.agentNameVar);
  }

  // A teammate retroactively UNCLAIMED a lead they'd taken (inbound "86"): clear
  // the claim, hand it back to the owner, and finalize WITHOUT replaying the
  // steps after route_to_team. The inbound webhook re-opened the run at this
  // step and stamped last_event='unclaim' + reply_from. Handled before the
  // claim block so an unclaim is never mistaken for a claim.
  if (routing.last_event === "unclaim") {
    const releasedBy =
      typeof routing.reply_from === "string" && routing.reply_from
        ? routing.reply_from
        : typeof routing.claimed_by === "string"
          ? routing.claimed_by
          : "";
    const releasedName =
      typeof routing.claimed_name === "string" && routing.claimed_name
        ? routing.claimed_name
        : typeof routing.offered_name === "string"
          ? routing.offered_name
          : "";
    const who = releasedName || releasedBy || "A teammate";
    // The lead is no longer claimed by anyone: clear claim state and reset the
    // gating var so claim-gated steps would NOT run (we end the run anyway).
    delete routing.last_event;
    delete routing.reply_from;
    delete routing.offered;
    delete routing.offered_name;
    delete routing.offered_all;
    delete routing.offered_names;
    delete routing.offer_deadline_ms;
    delete routing.claimed_by;
    delete routing.claimed_name;
    delete routing.claimed_at_ms;
    delete routing.late_claimed;
    delete routing.claim_timeframe;
    delete routing.claim_named;
    delete routing.spoke_check;
    scope.vars.claimed_agent = "none";
    scope.vars.claimed_agent_phone = "none";
    scope.vars.claimed_agent_eta_minutes = "0";
    // Notify the owner the lead bounced back. Reuse the tenant's owner-fallback
    // copy (their "back to you" wording) with a leading line naming who let it
    // go, so the owner knows it was claimed-then-released (not never claimed).
    const fallbackBody = renderTemplate(action.ownerFallbackTemplate, scope, { collapseEmpty: true });
    const body = `${who} released this lead, it's back with you.\n${fallbackBody}`;
    await sendOwnerSms(supabase, run, body, `aiflow-unclaimed:${run.id}`);
    // Email twin of the release notice: the inbox that heard "claimed by X"
    // must also hear the retraction, or it keeps a stale owner on record.
    if (action.claimedNotifyEmail) {
      const leadLabel = claimEmailLeadLabel(scope);
      await sendClaimOutcomeEmail(supabase, run, {
        to: action.claimedNotifyEmail,
        subject: `Lead released: ${leadLabel} by ${who}`,
        body:
          `${who} released this lead (replied "86"); it is back with the owner ` +
          `and unclaimed.\n${fallbackBody}`,
        idempotencyKey: `aiflow-unclaimed-email:${run.id}`
      });
    }
    appendActionTaken(scope, `lead unclaimed by ${who}; returned to the owner`);
    return {
      kind: "ok",
      result: { routed: "unclaimed", unclaimed_by: releasedBy },
      endRun: true
    };
  }

  // An agent claimed (inbound '1', live, late, or first-to-claim yank):
  // finalize and optionally tell the owner.
  if (routing.last_event === "claim") {
    // Late claim: the offer had already lapsed (and likely fallen back to the
    // owner) when the agent texted "1". Notify the owner the same way, then
    // finalize WITHOUT replaying the steps after route_to_team. ("86" is the
    // OPPOSITE, a retroactive unclaim, handled above.)
    const lateClaim = routing.late_claim === true;
    // A claim only means ownership. What a "1" means depends on the step
    // it answered, never on the reply form: on a spoke-check step it is a
    // spoke yes, bare or named ("1, <name>" picks which lead when several
    // spoke checks are pending); on a claim offer it sets ownership only,
    // with a neutral owner notice and claimed_agent left "none" when the
    // claimed template asserts they spoke (Dec 25 2026). See spoke_check.ts.
    const claimOutcome = decideClaimOutcome({
      spokeCheck: isSpokeCheckStep(action),
      claimedAssertsSpoke: claimedTemplateAssertsSpoke(action),
      namedClaim: routing.claim_named === true,
      lateClaim
    });
    // Who the claim finalizes as: the claim record outranks the park
    // fields (see resolveClaimAttribution in _shared/ai_flows/routing.ts).
    // A dashboard claim on a still-live single offer leaves the original
    // offeree parked in offered / offered_name, so resolving through those
    // first would finalize the claim as the offeree instead of the
    // teammate who claimed. SMS claims never stamp claimed_by /
    // claimed_name, so their behavior is unchanged.
    const { claimedBy, claimedName: stampedName } = resolveClaimAttribution(routing);
    let claimedName = stampedName;
    // Belt and braces: ask the roster directly when nothing rode along with
    // the claim. The late-claim path in the webhook already does this, so an
    // on-time claim naming nobody was the odd one out.
    if (!claimedName && claimedBy) {
      claimedName = (await activeRosterMemberByPhone(supabase, run.business_id, claimedBy))?.name ?? "";
    }
    // BROADCAST: the OTHER live offerees lost the race, captured here (before
    // the routing cleanup below) so they can be texted a courtesy notice.
    const broadcastLosers = Array.isArray(routing.offered_all)
      ? routing.offered_all.filter((p) => p && p !== claimedBy)
      : [];
    const broadcastNames = routing.offered_names ?? {};
    // Optional ETA the teammate stated when claiming ("4, 20 min" → "20 min"),
    // stamped on routing by the inbound webhook. Surfaced to the owner (claim
    // notice + actions_taken/notify_owner) so they know WHEN the lead is contacted.
    const claimTimeframe =
      typeof routing.claim_timeframe === "string" ? routing.claim_timeframe.trim() : "";
    routing.claimed_by = claimedBy;
    routing.claimed_name = claimedName;
    // The claim's real timestamp (see the routing contract): the webhook
    // requeues a consumed "1" immediately, so finalization time IS the claim
    // moment to within a worker cycle. Analytics read this instead of
    // approximating from run timestamps.
    routing.claimed_at_ms = Date.now();
    // Engine-provided var so LATER steps can gate on "a teammate accepted" via
    // `when: { var: "claimed_agent", notEquals: "none" }`. Mirrors routing into
    // scope.vars (which `when` guards read). Name preferred, phone as fallback.
    scope.vars.claimed_agent = claimOutcome.claimedAgentIsNone
      ? "none"
      : claimedName || claimedBy || "none";
    // The claimer's E.164 (so a later wait_for_reply can park on THEIR next
    // text) and their stated ETA as whole minutes ("0" when absent/vague),
    // parsed here, while the timeframe is still in hand before it's cleared.
    scope.vars.claimed_agent_phone = claimedBy || "none";
    scope.vars.claimed_agent_eta_minutes = String(parseEtaMinutes(claimTimeframe));
    delete routing.last_event;
    delete routing.reply_from;
    delete routing.offered;
    delete routing.offered_name;
    delete routing.offered_all;
    delete routing.offered_names;
    delete routing.offer_deadline_ms;
    delete routing.late_claim;
    delete routing.step_index;
    delete routing.claim_timeframe;
    delete routing.claim_named;
    delete routing.spoke_check;
    // Legacy per-flow reply digits (tf_digit / late_digit) are gone: "1"
    // claims and "2" passes universally. Scrub any stamp left by an old
    // deploy so no stored run keeps a digit the webhook no longer honors.
    delete routing.tf_digit;
    delete routing.late_digit;
    if (lateClaim) routing.late_claimed = true;
    const claimerLabel = claimedName || claimedBy || "A teammate";
    const leadLabel = claimEmailLeadLabel(scope);
    // The claim notice must state what actually happened (Joseph Fellenz,
    // 2026-12-02): the facts are read once here and applied to the SMS
    // notice and its email twin, so a custom template that over-claims
    // ("the AI has stopped working this lead") is corrected at send time.
    const claimNoticeFacts = await readClaimNoticeFacts(supabase, run, scope, claimedBy);
    // A late claim, and a claim offer whose template asserts they spoke,
    // must not render that template. That copy ("confirmed they spoke")
    // is only true for a "1" answering the spoke question on time.
    // The platform line is neutral, and it still goes out when the flow has
    // no template, so the owner hears that the lead was taken.
    if (claimOutcome.neutralNotice) {
      let body = lateClaimOwnerNotice(claimerLabel, leadLabel);
      if (claimTimeframe) body += `\nETA to contact lead: ${claimTimeframe}`;
      await sendOwnerSms(
        supabase,
        run,
        correctClaimNotice(body, claimNoticeFacts),
        lateClaim ? `aiflow-late-claimed:${run.id}` : `aiflow-claimed:${run.id}`
      );
    } else if (action.claimedNotifyTemplate) {
      let body = renderTemplate(
        action.claimedNotifyTemplate,
        agentScope(scope, { name: claimedName, phone: claimedBy }),
        { collapseEmpty: true }
      );
      // Appended (not templated) so EVERY flow's live claim notice carries
      // the ETA without editing each template, and an empty ETA adds nothing.
      if (claimTimeframe) body += `\nETA to contact lead: ${claimTimeframe}`;
      await sendOwnerSms(
        supabase,
        run,
        correctClaimNotice(body, claimNoticeFacts),
        `aiflow-claimed:${run.id}`
      );
    }
    // Email twin of the claim notice (claimedNotifyEmail): fires here for
    // BOTH on-time and late claims, so the inbox record is corrected even
    // when the earlier "no one claimed" notice already went out.
    if (action.claimedNotifyEmail) {
      let emailBody = claimOutcome.neutralNotice
        ? lateClaimOwnerNotice(claimerLabel, leadLabel)
        : action.claimedNotifyTemplate
          ? renderTemplate(
              action.claimedNotifyTemplate,
              agentScope(scope, { name: claimedName, phone: claimedBy }),
              { collapseEmpty: true }
            )
          : `${claimerLabel} claimed the lead ${leadLabel}.`;
      if (claimTimeframe) emailBody += `\nETA to contact lead: ${claimTimeframe}`;
      if (lateClaim) {
        emailBody +=
          "\n\nThis claim came in AFTER the claim window closed, superseding the " +
          "earlier notice that no one claimed this lead. The lead is handled; " +
          "no reassignment is needed.";
      }
      await sendClaimOutcomeEmail(supabase, run, {
        to: action.claimedNotifyEmail,
        subject: lateClaim
          ? `Lead claimed (late, after the no-claim notice): ${leadLabel} by ${claimerLabel}`
          : `Lead claimed: ${leadLabel} by ${claimerLabel}`,
        body: correctClaimNotice(emailBody, claimNoticeFacts),
        idempotencyKey: lateClaim
          ? `aiflow-late-claimed-email:${run.id}`
          : `aiflow-claimed-email:${run.id}`
      });
    }
    // BROADCAST losers: tell each still-live offeree the lead is taken so they
    // stop watching for it. The owner's forward number is skipped, the
    // claimedNotifyTemplate owner notice above already covers the owner, and a
    // duplicate "X claimed it" would read like noise. Best-effort per
    // recipient: the claim is already durable; a Telnyx hiccup must not fail
    // the run or replay the finalization.
    if (broadcastLosers.length > 0) {
      const ownerForward = await ownerForwardE164(supabase, run.business_id);
      const claimerLabel = claimedName || "A teammate";
      for (const loser of broadcastLosers) {
        if (ownerForward && loser === ownerForward) continue;
        try {
          await sendOfferSms(
            supabase,
            run,
            loser,
            `${claimerLabel} claimed this lead, you're all set, no action needed.`,
            `aiflow-broadcast-lost:${run.id}:${loser}`
          );
        } catch (e) {
          console.error("route_to_team broadcast lost-notify send failed", e);
          await systemLog(supabase, {
            businessId: run.business_id,
            source: "aiflow",
            level: "warn",
            event: "ai_flow_offer_sms_failed",
            message: `broadcast lost-notify send failed: ${e instanceof Error ? e.message : String(e)}`,
            payload: {
              run_id: run.id,
              flow_id: run.flow_id,
              agent: loser,
              recipient_name: broadcastNames[loser] ?? ""
            }
          });
        }
      }
    }
    // Hand the claimer what the lead actually said. Until now the person who
    // took the lead was the ONLY party told nothing: the owner got a claim
    // notice, the losing offerees got a courtesy note, and the claimer got
    // silence, so an ask the AI already agreed to on their behalf ("email me
    // comps, then we can talk Monday") never reached the person who had to
    // honor it. Fuller than the offer excerpt: they are committed now.
    if (claimedBy) {
      try {
        const said = await contactSaidBlock(supabase, run, scope, action, "claim");
        if (said) {
          await sendOfferSms(
            supabase,
            run,
            claimedBy,
            said,
            `aiflow-claim-history:${run.id}:${claimedBy}`
          );
        }
      } catch (e) {
        // Never let the recap failure unwind a completed claim.
        console.error("route_to_team claim history send failed", e);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_offer_sms_failed",
          message: `claim history send failed: ${e instanceof Error ? e.message : String(e)}`,
          payload: { run_id: run.id, flow_id: run.flow_id, agent: claimedBy }
        });
      }
    }
    appendActionTaken(
      scope,
      // No "(86)" here: "86" is the retroactive UNCLAIM digit, a late claim
      // arrives as a "1" on a lapsed offer. The old label taught owners the
      // wrong digit.
      `lead ${lateClaim ? "claimed late by" : "claimed by"} ${claimedName || claimedBy}` +
        (claimOutcome.claimedAgentIsNone
          ? " (ownership only, spoke not confirmed)"
          : "") +
        (claimTimeframe ? ` (ETA: ${claimTimeframe})` : "")
    );
    // Goal Events: a claim may jump the lead's OTHER parked/queued runs (e.g.
    // a nurture flow) to a "claimed" goal. This run continues normally.
    //
    // Ordered BEFORE the ownership write on purpose. Assigning an owner
    // enqueues owner_assigned runs, and a flow triggered by that event which
    // also watches a "claimed" goal would be jumped to its own goal by the very
    // claim that created it, finishing before a single step ran. Amy Laidlaw's
    // weekly Clever follow-up did exactly that the first time it ever fired: it
    // reported "finished" with every variable empty, because the extraction
    // step that fills them was skipped by the jump. Firing first means this
    // only ever reaches runs that already existed, which is what "OTHER runs"
    // above was always meant to say.
    {
      const leadPhone = leadContactPhone(scope);
      if (leadPhone) {
        await applyGoalEvent(supabase, run.business_id, leadPhone, { kind: "claimed" });
      }
    }
    // Claim-driven ownership: the claimer becomes the contact's owner if the
    // contact is currently unowned (never steals). Best-effort by design.
    if (claimedBy) await assignContactOwnerOnClaim(supabase, run, scope, claimedBy);
    return {
      kind: "ok",
      result: { routed: lateClaim ? "late_claimed" : "claimed", claimed_by: claimedBy },
      ...(lateClaim ? { endRun: true } : {})
    };
  }

  // A pass with a stated reason ("2, out of town"): the inbound webhook stamps
  // routing.pass_reason on the reject. Record it, accumulated on
  // routing.pass_reasons (one entry per passing teammate) and in actions_taken,
  // so the owner-fallback notice and the run summary say WHY the lead bounced.
  // Cleared afterwards so a later offer never inherits a stale reason.
  const passReason =
    typeof routing.pass_reason === "string" ? routing.pass_reason.trim() : "";
  // Remember WHO said no, separately from `tried` (which also collects
  // timeouts and skips). The unclaimed-lead reminder ladder nudges silence
  // only, so it needs to tell a teammate who declined from one who never
  // replied. Recorded for BOTH routing shapes: this block runs before the
  // broadcast dispatch below, and a bare "2" (no stated reason) counts just
  // as much as "2, out of town".
  if (routing.last_event === "reject") {
    const passerPhone = typeof routing.reply_from === "string" ? routing.reply_from : "";
    if (passerPhone) {
      const passedBy = Array.isArray(routing.passed_by)
        ? (routing.passed_by as unknown[]).filter((x): x is string => typeof x === "string")
        : [];
      if (!passedBy.includes(passerPhone)) passedBy.push(passerPhone);
      routing.passed_by = passedBy;
    }
  }
  if (routing.last_event === "reject" && passReason) {
    const passerPhone = typeof routing.reply_from === "string" ? routing.reply_from : "";
    const passerName =
      (typeof routing.offered_name === "string" && routing.offered_name) ||
      // Broadcast passes carry no offered_name, resolve via the fan-out's
      // name map so the owner reads "Dave passed", not a bare phone number.
      (passerPhone && routing.offered_names?.[passerPhone]) ||
      passerPhone ||
      "a teammate";
    const reasons = Array.isArray(routing.pass_reasons)
      ? (routing.pass_reasons as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    reasons.push(`${passerName}: ${passReason}`);
    routing.pass_reasons = reasons;
    appendActionTaken(scope, `${passerName} passed (${passReason})`);
  }
  delete routing.pass_reason;

  // BROADCAST mode (agentNames, or broadcastAll = the whole active roster):
  // its own park/resume state machine, one shared deadline, first "1" wins,
  // a "2" retires just the passer, and timeout/all-passed falls back to the
  // owner. Claims and unclaims never reach here (the shared blocks above
  // consumed them, the webhook stamps the claimer into routing.offered);
  // rejects, timeouts, and the first entry do. Broadcast never enters the
  // rotation loop below and deliberately ignores lead_auto_assign: the flow
  // explicitly says who to offer, and a hard assignment would defeat
  // "whoever answers first".
  // The RUN's current shape decides the resume path, not just the step's
  // configuration. A reminder round re-parks with routing.offered_all set even
  // on a pinned or rotating step, so those runs must resume through the
  // broadcast state machine too: it is the only one that understands
  // offered_all, and the rotation loop below would mishandle a "2" arriving
  // mid-ladder (retiring the wrong agent, or offering the lead again instead
  // of falling back). offered_all only ever exists after a park, so first
  // entry on a rotating step is unaffected.
  const parkedAsBroadcast = Array.isArray(routing.offered_all) && routing.offered_all.length > 0;
  if (
    (action.agentNames && action.agentNames.length >= 2) ||
    action.broadcastAll === true ||
    parkedAsBroadcast
  ) {
    return routeBroadcastStep(
      supabase,
      run,
      scope,
      action,
      routing,
      tried,
      stepIndex,
      pinnedAgentName
    );
  }

  // First entry, reject ('2'), or timeout: retire the agent we last offered, then
  // ask Rowboat for the next one.
  const prevOffered = typeof routing.offered === "string" ? routing.offered : "";
  if (prevOffered && !tried.includes(prevOffered)) tried.push(prevOffered);
  // routing.offered is only ever set when an offer SMS actually went out, so
  // the retiring agent belongs in offered_log too. This is what backfills
  // yank rights for runs already in flight when offered_log first shipped
  // (their earlier offers predate the field).
  if (prevOffered) {
    const offeredLog = Array.isArray(routing.offered_log)
      ? (routing.offered_log as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    if (!offeredLog.includes(prevOffered)) offeredLog.push(prevOffered);
    routing.offered_log = offeredLog;
  }
  delete routing.offered;
  delete routing.offered_name;
  delete routing.last_event;
  delete routing.reply_from;

  // Keep-for-owner rule (e.g. the $1M+ price band), shared with the
  // broadcast path; see maybeOwnerDirect.
  {
    const ownerDirect = await maybeOwnerDirect(supabase, run, scope, action, routing, tried);
    if (ownerDirect) return ownerDirect;
  }

  // Owned contact: no race. Checked on EVERY rotation (re-)entry, not just
  // the first, because ownership can appear mid-race: Austin Happ's seller
  // half was claimed 53 seconds in while his buyer half was already out on
  // rung one; the rung-two re-entry is where this stops the split. A pinned
  // step keeps its pin (the spoke check pins to the claimer on purpose).
  if (!pinnedAgentName) {
    const contactOwner = await activeContactOwner(supabase, run.business_id, scope);
    if (contactOwner) {
      return finalizeOwnerAssigned(supabase, run, scope, action, routing, stepIndex, contactOwner);
    }
  }

  const leadPhone = leadPhoneE164(scope);
  // Auto-assign mode (businesses.lead_auto_assign, Truly Issue 7): the
  // rotation pick IS the assignment, no offer/claim handshake. Resolved
  // per entry (not cached) so a Settings flip applies to the next lead.
  // A read failure falls back to offer-and-claim, never the other way:
  // wrongly hard-assigning a lead is worse than wrongly asking for a claim.
  const autoAssign = await leadAutoAssignEnabled(supabase, run.business_id);
  // Solo-owner keep: a one-person owner-only roster gets one informational
  // notice instead of an offer race against themselves. Gated on
  // !autoAssign so auto-assign tenants keep the hard-assign semantics
  // (claim stamp, claimed goal, contact ownership) they opted into.
  if (!autoAssign) {
    const solo = await maybeSoloOwnerKeep(supabase, run, scope, action, routing, tried);
    if (solo) return solo;
  }
  // Owner-first routing (preferContactOwner): a repeat lead whose contact
  // already has an owning employee gets offered to "their" person first; the
  // normal cascade follows if they pass or time out (they land in `tried`).
  // A pinned agent (agentName/agentRef) wins over the preference, and a
  // preferred owner already tried is a no-op, so this only shapes the FIRST
  // offer and never loops.
  let preferredAgent: RoutedAgent | null = null;
  if (action.preferContactOwner && !pinnedAgentName) {
    const owner = await contactOwnerAgent(supabase, run.business_id, scope);
    if (owner && !tried.includes(owner.phone)) preferredAgent = owner;
  }
  for (let i = 0; i < ROUTE_MAX_LOOKUPS; i++) {
    const preferredThisPass = preferredAgent;
    const agent =
      preferredAgent ??
      (await pickNextAgent(supabase, run, scope, tried, pinnedAgentName, action.teamTag));
    preferredAgent = null;
    // No agent at all (none / parse fail / unconfigured / pinned agent missing):
    // roster is exhausted.
    if (!agent) break;
    // Rowboat repeated an agent we already tried: don't end routing on one bad
    // pick, consume another lookup and ask again (bounded by ROUTE_MAX_LOOKUPS).
    if (tried.includes(agent.phone)) continue;
    // Never offer the lead their own number: a hallucinated Rowboat pick (or a
    // corrupt roster row) must not text the lead an agent "offer".
    if (leadPhone && agent.phone === leadPhone) {
      tried.push(agent.phone);
      continue;
    }
    // A teammate who texted STOP is opted out: skip them and ask for the next.
    if (await isRecipientOptedOut(supabase, run.business_id, agent.phone)) {
      tried.push(agent.phone);
      continue;
    }
    if (autoAssign) {
      // Hard assignment: record the claim NOW (same state shape a "1" reply
      // produces, claimed_by/claimed_name on routing, claimed_agent var for
      // claim-gated later steps, contact ownership, claimed goal) and send
      // the teammate an FYI instead of an offer. routing.offered is NOT set:
      // there is no live offer for the webhook's claim/yank machinery to act
      // on. The rotation cursor was already stamped by pickNextAgent, so
      // fairness holds exactly as in offer mode.
      routing.claimed_by = agent.phone;
      routing.claimed_name = agent.name;
      // Hard assignment IS the claim in this mode, so it carries the claim
      // timestamp too (near run start by construction, which is the truth:
      // nobody spent time deciding).
      routing.claimed_at_ms = Date.now();
      routing.auto_assigned = true;
      // Rewind target for a retroactive "86" unclaim: the webhook re-opens a
      // claimed-and-finished run at route_step_index, which offer mode stamps
      // at park time, auto-assign never parks, so stamp it here or an
      // auto-assigned lead could never be handed back (Bugbot on PR #580).
      routing.route_step_index = stepIndex;
      scope.vars.claimed_agent = agent.name || agent.phone;
      // Auto-assign has no claim handshake, so there is never a stated ETA.
      scope.vars.claimed_agent_phone = agent.phone;
      scope.vars.claimed_agent_eta_minutes = "0";
      const fyiMms = wantsScreenshots(action)
        ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
        : [];
      const fyiBody =
        "New lead assigned to you (auto-assign is on, it's yours, no reply " +
        'needed; reply "86" to hand it back):\n' +
        reconcileHomeLightPendingContact(
          renderTemplate(action.offerTemplate, agentScope(scope, agent), { collapseEmpty: true }),
          scope.vars
        );
      // FYI delivery is best-effort: the assignment is the durable fact; a
      // Telnyx hiccup must not bounce the lead back into rotation. The
      // owner notice below still lands (its own channel), and the lead
      // shows as assigned on Tasks either way.
      try {
        await sendOfferSms(
          supabase,
          run,
          agent.phone,
          fyiBody,
          `aiflow-assign:${run.id}:${tried.length}`,
          fyiMms.length > 0 ? fyiMms : undefined
        );
      } catch (e) {
        console.error("route_to_team auto-assign FYI send failed", e);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_assign_sms_failed",
          message: `auto-assign FYI send failed: ${e instanceof Error ? e.message : String(e)}`,
          payload: { run_id: run.id, flow_id: run.flow_id, agent: agent.phone }
        });
      }
      if (action.claimedNotifyTemplate || action.claimedNotifyEmail) {
        // The assignment notice must state what actually happened
        // (Joseph Fellenz, 2026-12-02): same correction as a claim.
        const assignNoticeFacts = await readClaimNoticeFacts(supabase, run, scope, agent.phone);
        if (action.claimedNotifyTemplate) {
          const ownerBody = renderTemplate(action.claimedNotifyTemplate, agentScope(scope, agent), { collapseEmpty: true });
          await sendOwnerSms(
            supabase,
            run,
            correctClaimNotice(ownerBody, assignNoticeFacts),
            `aiflow-claimed:${run.id}`
          );
        }
        // Email twin of the assignment notice (same recipient/shape as a claim:
        // auto-assign IS the claim in this mode).
        if (action.claimedNotifyEmail) {
          const assigneeLabel = agent.name || agent.phone;
          const leadLabel = claimEmailLeadLabel(scope);
          await sendClaimOutcomeEmail(supabase, run, {
            to: action.claimedNotifyEmail,
            subject: `Lead assigned: ${leadLabel} to ${assigneeLabel}`,
            body: correctClaimNotice(
              action.claimedNotifyTemplate
                ? renderTemplate(action.claimedNotifyTemplate, agentScope(scope, agent), { collapseEmpty: true })
                : `${assigneeLabel} was auto-assigned the lead ${leadLabel}.`,
              assignNoticeFacts
            ),
            idempotencyKey: `aiflow-claimed-email:${run.id}`
          });
        }
      }
      appendActionTaken(scope, `lead auto-assigned to ${agent.name || agent.phone} (round robin)`);
      // Same ordering rule as the claim path above: jump the runs that already
      // existed BEFORE assigning ownership creates new ones, so an
      // owner_assigned flow watching a "claimed" goal is not jumped to its own
      // goal by the assignment that started it.
      {
        const assignedLeadPhone = leadContactPhone(scope);
        if (assignedLeadPhone) {
          await applyGoalEvent(supabase, run.business_id, assignedLeadPhone, { kind: "claimed" });
        }
      }
      await assignContactOwnerOnClaim(supabase, run, scope, agent.phone);
      await telemetryRecord(supabase, "ai_flow_route_auto_assigned", {
        run_id: run.id,
        business_id: run.business_id,
        agent: agent.phone
      });
      return {
        kind: "ok",
        result: { routed: "auto_assigned", claimed_by: agent.phone }
      };
    }
    routing.offered = agent.phone;
    routing.offered_name = agent.name;
    // Log of teammates ACTUALLY texted an offer (unlike `tried`, which also
    // collects opt-out/lead-phone skips that never saw one). The webhook's
    // first-to-claim yank grants takeover rights from this log only.
    const offeredLog = Array.isArray(routing.offered_log)
      ? (routing.offered_log as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    if (!offeredLog.includes(agent.phone)) offeredLog.push(agent.phone);
    routing.offered_log = offeredLog;
    // Reply digits are universal ("1" claim, "2" pass, "86" unclaim), so no
    // per-flow digit is stamped anymore. Clear stamps a pre-migration deploy
    // may have left so re-offered runs shed them.
    delete routing.tf_digit;
    delete routing.late_digit;
    // First to claim is ON by default; only an explicit opt-out is stamped so
    // the inbound webhook can refuse the bare-"1" yank for this flow.
    if (action.firstToClaim === false) routing.first_to_claim = false;
    else delete routing.first_to_claim;
    // After-hours offer window: the offer SMS still goes out now, but inside
    // the quiet window the claim deadline extends to quietEnd + grace so the
    // countdown effectively starts in the morning. The window resolves on the
    // offered teammate's own clock (their zone, then the step location, then
    // the business); the resolved deadline is exposed to the template as
    // {{offer.deadline}} in that zone.
    const nowMs = Date.now();
    const offerWindow = resolveOfferWindow(scope, action.offerWindow, agent.timezone);
    const deadlineMs = offerRespondByMs(nowMs, action.responseMinutes, offerWindow);
    // Absolute deadline, so a later ladder touch cannot refresh late-claim
    // eligibility by bumping updated_at. respond_by_at is the park column
    // the sweep reads; this stamp is the clock the matcher reads.
    stampOfferPark(routing, nowMs, deadlineMs);
    // The offer SMS itself is sent by executeRun AFTER the awaiting_agent state
    // is persisted (state before side effect); we only carry the rendered body
    // and a per-agent idempotency key here. The MMS URL is signed fresh per
    // offer so an escalation hours later never carries an expired link.
    const mmsUrls = wantsScreenshots(action)
      ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
      : [];
    // Name the teammate who actually answered a live handoff in this run:
    // offer copy hardcodes "connected them LIVE to a teammate", which left
    // the owner asking who took the lead (Dec 19). Unknown answerer keeps
    // the authored fallback exactly.
    let offerText = nameLiveHandoffTeammate(
      renderTemplate(
        action.offerTemplate,
        agentScope(scope, agent, formatInTimeZone(deadlineMs, offerWindow?.timezone || "UTC")),
        { collapseEmpty: true }
      ),
      scope.vars,
      action.offerTemplate
    );
    // If this teammate ALREADY holds a live offer from another run, lead with
    // a heads-up: a single "1" only answers the newest offer, so without it
    // they'd reasonably assume one reply took both leads (the Jul 2026 Dave
    // two-leads confusion). Best-effort, a count failure never blocks the offer.
    const alreadyPending = await countOtherLiveOffers(supabase, run, agent.phone);
    if (alreadyPending > 0) {
      offerText = `${multiOfferHeadsUpLine(alreadyPending + 1, leadShortLabel(leadLabelFromVars(scope.vars)))}\n${offerText}`;
    }
    // What the lead has already said, appended so every opted-in flow carries
    // it without editing each offerTemplate (same reasoning as the pass
    // reasons appended to the owner fallback).
    {
      const said = await contactSaidBlock(supabase, run, scope, action, "offer");
      if (said) offerText = `${offerText}\n\n${said}`;
    }
    if (preferredThisPass && agent.phone === preferredThisPass.phone) {
      appendActionTaken(
        scope,
        `offered ${agent.name || agent.phone} first, they own this contact`
      );
    }
    return {
      kind: "pause_agent",
      e164: agent.phone,
      respondByMs: Math.max(60_000, deadlineMs - nowMs),
      offerText,
      idempotencyKey: `aiflow-offer:${run.id}:${tried.length}`,
      ...(mmsUrls.length > 0 ? { mediaUrls: mmsUrls } : {})
    };
  }

  // Roster exhausted. With a reminder ladder configured, go back to everyone
  // who was actually texted an offer (offered_log, not `tried`, which also
  // collects opt-out and lead-phone skips that never saw the lead) before the
  // owner inherits it.
  const remindable = Array.isArray(routing.offered_log)
    ? routing.offered_log.filter((x): x is string => typeof x === "string")
    : [];
  return await remindOrOwnerFallback(supabase, run, scope, action, routing, tried, remindable);
}

/**
 * Keep-for-owner rule (e.g. the $1M+ price band): when the configured
 * condition matches on FIRST entry, before anyone was ever offered, the
 * lead is never offered to the team. The owner gets the ownerDirect SMS with
 * the details, and claimed_agent="none" makes every claim-gated later step
 * skip (the flow's unclaimed/outcome notify still fires and its actions_taken
 * line says why). Checked only when offered_log is empty so a resumed run
 * mid-escalation can never re-branch here. Returns null when the rule doesn't
 * apply (the caller continues into its offer machinery). Shared by the
 * single-offer rotation and the broadcast fan-out.
 */
async function maybeOwnerDirect(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  tried: string[]
): Promise<StepOutcome | null> {
  const everOffered = Array.isArray(routing.offered_log) && routing.offered_log.length > 0;
  if (
    !action.ownerDirectWhen ||
    !action.ownerDirectTemplate ||
    everOffered ||
    tried.length > 0 ||
    !evaluateStepCondition(action.ownerDirectWhen, scope)
  ) {
    return null;
  }
  scope.vars.claimed_agent = "none";
  scope.vars.claimed_agent_phone = "none";
  scope.vars.claimed_agent_eta_minutes = "0";
  const body = nameLiveHandoffTeammate(
    renderTemplate(action.ownerDirectTemplate, scope, { collapseEmpty: true }),
    scope.vars,
    action.ownerDirectTemplate
  );
  appendActionTaken(
    scope,
    `kept for the owner (${action.ownerDirectWhen.var} matched the keep-for-owner rule), not offered to the team`
  );
  await telemetryRecord(supabase, "ai_flow_route_owner_direct", {
    run_id: run.id,
    business_id: run.business_id,
    var: action.ownerDirectWhen.var,
    value: String(scope.vars[action.ownerDirectWhen.var] ?? "")
  });
  // Opt-in media only: without ownerDirectAttachScreenshots this text is
  // text-only exactly as today, even when offers carry screenshots. The
  // recipient is unchanged either way.
  const ownerDirectMedia =
    action.ownerDirectAttachScreenshots !== undefined
      ? await screenshotMmsUrls(supabase, run, scope, action.ownerDirectAttachScreenshots)
      : [];
  // Nudge mode (ownerDirectNudges): park on the OWNER's forward number so
  // the alert can be re-sent as ALL-CAPS reminders at 10 and 30 minutes
  // unless the owner replies "1" (an ack, never a claim, see
  // ownerDirectResume). Falls back to today's fire-and-forget alert when
  // no forward number is configured (nothing to park on).
  if (action.ownerDirectNudges) {
    const forward = await ownerForwardE164(supabase, run.business_id);
    if (forward) {
      routing.owner_direct = true;
      routing.owner_nudges = 0;
      routing.offered = forward;
      routing.offered_name = "owner";
      // Survives finalize() so a stray owner "1" after the park ends is an
      // ack, not a late-claim of some unrelated lapsed offer.
      routing.owner_direct_e164 = forward;
      const ownerDirectMms = domesticMmsUrls(forward, ownerDirectMedia);
      return {
        kind: "pause_agent",
        e164: forward,
        respondByMs: OWNER_DIRECT_NUDGE_1_MINUTES * 60_000,
        offerText: body,
        idempotencyKey: `aiflow-owner-direct:${run.id}`,
        operational: true,
        ...(ownerDirectMms ? { mediaUrls: ownerDirectMms } : {})
      };
    }
  }
  await sendOwnerSms(
    supabase,
    run,
    body,
    `aiflow-owner-direct:${run.id}`,
    ownerDirectMedia.length > 0 ? ownerDirectMedia : undefined
  );
  return { kind: "ok", result: { routed: "owner_direct" } };
}

/**
 * Solo-owner keep: the roster is exactly one ACTIVE member and that member
 * is provably the business owner (solo_owner.ts, the Deno twin of the
 * implicit-contact-owner rule from PR #1500). There is nobody to race, so
 * instead of texting the owner a "Reply 1" offer against themselves (and a
 * "nobody claimed it" fallback to the same phone on timeout), they get ONE
 * informational notice and the run advances.
 *
 * Deliberately NOT a claim: claimed_agent stays "none" (claim-gated later
 * steps skip, as they do after an owner fallback today), no claim-notice
 * SMS/email fires (those announce a claim EVENT), and contact ownership is
 * never written, so hiring a second teammate restores the offer race with
 * no backfill. First entry only, and null on ANY doubt (unreadable roster,
 * opted-out owner, lead-phone collision): the caller then runs today's
 * machinery, which is the required fail direction. Shared by the rotation
 * and broadcast paths; auto-assign tenants keep their opted-in hard-assign.
 */
async function maybeSoloOwnerKeep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  tried: string[]
): Promise<StepOutcome | null> {
  const everOffered =
    (Array.isArray(routing.offered_log) && routing.offered_log.length > 0) ||
    (Array.isArray(routing.offered_all) && routing.offered_all.length > 0);
  if (everOffered || tried.length > 0) return null;
  const solo = await resolveSoloOwner(supabase, run.business_id);
  if (!solo) return null;
  // Same self-guards as the offer loop: never text the lead their own
  // number, and a STOPped owner falls through to machinery that already
  // knows how to skip them.
  const leadPhone = leadPhoneE164(scope);
  if (leadPhone && solo.phone === leadPhone) return null;
  if (await isRecipientOptedOut(supabase, run.business_id, solo.phone)) return null;
  scope.vars.claimed_agent = "none";
  scope.vars.claimed_agent_phone = "none";
  scope.vars.claimed_agent_eta_minutes = "0";
  // Permanent marker: no live offer exists (offered/offered_log stay unset),
  // so the webhook's claim/pass/unclaim machinery never applies to this run.
  routing.solo_owner = true;
  const mmsUrls = wantsScreenshots(action)
    ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
    : [];
  // Prefix + rendered offerTemplate, the same FYI shape as the auto-assign
  // and owner-assigned notices. Deliberately no hand-back digit line:
  // nothing was claimed, so there is nothing to hand back.
  let body =
    "It's yours, you're the only teammate on the roster (no reply needed):\n" +
    reconcileHomeLightPendingContact(
      renderTemplate(action.offerTemplate, agentScope(scope, { name: solo.name, phone: solo.phone }), { collapseEmpty: true }),
      scope.vars
    );
  {
    const said = await contactSaidBlock(supabase, run, scope, action, "offer");
    if (said) body = `${body}\n\n${said}`;
  }
  appendActionTaken(
    scope,
    "kept the lead with the owner: they are the only active teammate on the roster, so no claim was needed"
  );
  await telemetryRecord(supabase, "ai_flow_route_solo_owner", {
    run_id: run.id,
    business_id: run.business_id,
    agent: solo.phone
  });
  // Best-effort delivery, the same posture as the auto-assign and
  // owner-assigned FYIs: the routing decision is the durable fact (the run
  // history carries it, and the Task Center already attributes the lead to
  // the solo owner at read time), and a Telnyx hiccup or an unconfigured
  // messaging profile must not wedge the run in retries. sendOfferSms
  // targets the roster phone directly, where sendOwnerSms would silently
  // no-op without a forward number even though the roster matched via
  // another owner number.
  try {
    await sendOfferSms(
      supabase,
      run,
      solo.phone,
      body,
      `aiflow-solo-owner:${run.id}`,
      mmsUrls.length > 0 ? mmsUrls : undefined
    );
  } catch (e) {
    console.error("route_to_team solo-owner notice send failed", e);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_solo_owner_sms_failed",
      message: `solo-owner notice send failed: ${e instanceof Error ? e.message : String(e)}`,
      payload: { run_id: run.id, flow_id: run.flow_id, agent: solo.phone }
    });
  }
  return { kind: "ok", result: { routed: "solo_owner" } };
}

/**
 * Owner fallback: nobody claimed the lead (roster/broadcast exhausted, every
 * offeree passed, or the deadline lapsed), hand it to the owner so it is
 * never dropped. Marks claimed_agent="none" so claim-gated LATER steps (e.g.
 * the lead marketing text/email) are skipped, only ungated steps like
 * notify_owner still run.
 */
/**
 * The business owner's display name, for the reminder ladder's "and then this
 * goes to X" warning. Best-effort: an unnamed owner degrades the copy to "the
 * owner" rather than failing the round.
 */
/**
 * The lead's own words, sized for where they are going. Null when the step
 * did not opt in, when no lead phone is known, or when the lead has said
 * nothing we hold. Best-effort by construction: `loadContactSaid` swallows
 * its own failures, so a history lookup can never stop an offer.
 */
async function contactSaidBlock(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  audience: "offer" | "claim"
): Promise<string | null> {
  if (action.shareContactHistory !== true) return null;
  // The SAME strict rule ownership binds by (ownershipLeadPhone), not the
  // looser leadContactPhone. When a flow declares a lead_phone var, an empty
  // value means the lead's number is UNKNOWN, never that the triggering sender
  // is the lead: on the referral flows the sender is the partner's own alert
  // line, so the loose fallback would quote CLEVER's or HOMELIGHT's message
  // history into a notice about a seller. That is the Danfar failure (2026-08-10)
  // in a worse place, because this text QUOTES the contact rather than just
  // routing to them. Contact-event flows that declare no lead_phone still fall
  // back to the trigger, where the sender genuinely is the contact.
  const phone = ownershipContactPhone(scope);
  if (!phone) return null;
  const events = await loadContactSaid(supabase, run.business_id, phone);
  return formatContactSaid(events, {
    leadLabel: leadLabelFromVars(scope.vars),
    maxItems: audience === "claim" ? SAID_CLAIM_MAX_ITEMS : SAID_OFFER_MAX_ITEMS,
    maxLineChars: audience === "claim" ? SAID_CLAIM_MAX_LINE_CHARS : SAID_OFFER_MAX_LINE_CHARS,
    // The date reads in the business timezone, read from the businesses row
    // with the now-scope at run start; unknown stays UTC inside the formatter.
    timezone: scope.businessTimezone
  });
}

async function ownerDisplayName(supabase: Supabase, businessId: string): Promise<string> {
  const { data } = await supabase
    .from("businesses")
    .select("owner_name")
    .eq("id", businessId)
    .maybeSingle();
  return ((data as { owner_name?: string | null } | null)?.owner_name ?? "").trim();
}

/**
 * One more nudge to the SAME people, or the owner if the ladder is spent.
 *
 * Sits in front of every "nobody claimed it" owner fallback. Without
 * `unclaimedReminders` configured it is a straight passthrough, so flows that
 * never opted in behave exactly as before.
 *
 * Reminders fire on SILENCE only. An explicit "2" from every teammate is a
 * decision, and re-asking people who just declined is noise, so the
 * everyone-passed path still hands the lead over immediately.
 *
 * Re-parks as a broadcast regardless of how the offer was originally routed:
 * `recipients` is who actually saw the lead, and parking with `offered_all`
 * set is what keeps their replies matching while the ladder runs.
 */
/**
 * Re-read this run's routing fresh from the row, for the reminder ladder's
 * claim race (see freshOfferEvent in offer_reminders.ts). Returns the parsed
 * fresh routing, or null when the row cannot be read: the caller degrades
 * to the leased snapshot, today's behavior, never worse.
 */
async function freshRunRouting(
  supabase: Supabase,
  run: RunRow
): Promise<OfferRouting | null> {
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("context")
      .eq("id", run.id)
      .maybeSingle();
    if (error) {
      console.error("remindOrOwnerFallback: fresh routing read failed", error);
      return null;
    }
    const row = data as { context?: unknown } | null;
    return routingOfContext((row?.context as Record<string, unknown> | null) ?? null);
  } catch (err) {
    console.error("remindOrOwnerFallback: fresh routing read threw", err);
    return null;
  }
}

/**
 * A claim/unclaim landed while the reminder was being composed: fold the
 * fresh routing over the snapshot and defer so executeRun persists it with
 * status queued. The next tick's routeToTeamStep claim/unclaim block
 * finalizes it. No reminder goes out, and the park write that would have
 * clobbered the webhook's stamp never happens. resumeAtMs is now: the run
 * is ready to finalize, not waiting on a clock.
 */
function claimMidReminderDefer(scope: Scope, event: "claim" | "unclaim"): StepOutcome {
  appendActionTaken(
    scope,
    `a ${event} landed while the reminder was being composed; reminder skipped, deferring to finalize it`
  );
  return {
    kind: "defer",
    resumeAtMs: Date.now(),
    reason: `a ${event} landed mid-reminder; deferring to finalize it`,
    event: "ai_flow_run_deferred_claim_mid_reminder"
  };
}

async function remindOrOwnerFallback(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  tried: string[],
  recipients: string[]
): Promise<StepOutcome> {
  // Claim race, first check: a teammate's "1" (or "86") may have landed
  // after this execution leased its snapshot. A stale reminder would tell
  // them the lead is "still unclaimed" in the same minute they took it,
  // and the park write below would overwrite the webhook's claim stamp.
  // Re-read the row; on a fresh event, fold it in and defer instead. This
  // guards the owner-fallback path below too, not just the reminder.
  const freshAtEntry = await freshRunRouting(supabase, run);
  const eventAtEntry = freshOfferEvent(routing, freshAtEntry);
  if (eventAtEntry && freshAtEntry) {
    mergeFreshOfferRouting(routing, freshAtEntry);
    // A dashboard claim stamps claimed_by without last_event, so the merge
    // above copies the sweep's "timeout" into the merged routing: without
    // this stamp the defer would lose the claim and the next tick would
    // send another "still unclaimed" reminder. For an "unclaim" this is a
    // no-op, the fresh row already carries last_event "unclaim".
    routing.last_event = eventAtEntry;
    return claimMidReminderDefer(scope, eventAtEntry);
  }
  const config = action.unclaimedReminders;
  // Silence only. A teammate who replied "2" has answered, so drop them here
  // rather than at the call sites: the rotation path hands us `offered_log`,
  // which is append-only and still contains everyone who ever got an offer,
  // passers included.
  const passedBy = Array.isArray(routing.passed_by)
    ? (routing.passed_by as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const live = recipients.filter(
    (p) => typeof p === "string" && p.length > 0 && !passedBy.includes(p)
  );
  if (!config || live.length === 0) {
    return await ownerFallbackOutcome(supabase, run, scope, action, routing, tried);
  }
  const completed = typeof routing.reminder_rounds === "number" ? routing.reminder_rounds : 0;
  const round = nextReminderRound(completed, config);
  if (round === null) {
    // Ladder spent: the owner inherits it, one interval after the last round.
    delete routing.reminder_rounds;
    delete routing.offered_all;
    delete routing.offered_names;
    // Freeze the offer end BEFORE dropping the deadline, or the fallback
    // stamp below has nothing left to copy.
    stampOfferEnded(routing, Date.now());
    delete routing.offer_deadline_ms;
    for (const p of live) if (!tried.includes(p)) tried.push(p);
    return await ownerFallbackOutcome(supabase, run, scope, action, routing, tried);
  }

  const nowMs = Date.now();
  // Reuse the offer-window helper so a round that would land inside quiet
  // hours is pushed to the morning instead of firing overnight. Each re-park
  // lands OUTSIDE the window, so the ladder always advances. A ladder round
  // has no single offeree, so the window resolves on the location, then the
  // business, never one teammate's clock.
  const offerWindow = resolveOfferWindow(scope, action.offerWindow);
  const deadlineMs = offerRespondByMs(nowMs, config.intervalMinutes, offerWindow);
  // HomeLight's contact email usually lands a few minutes after the lead, and
  // this run cannot read it any other way while it sits parked on the offer
  // (the reveal ladder is after the route step). Try the referral email once
  // more before each round so the reminder carries phone, email, and street
  // as soon as HomeLight has sent them, and names the lead in full.
  await refreshHomeLightContactBeforeAlert(supabase, run, scope);
  const leadLabel = homeLightLeadFullName(scope.vars) || leadLabelFromVars(scope.vars);
  const leadPhone = leadPhoneFromVars(scope.vars);
  const details = config.detailsTemplate
    ? renderTemplate(config.detailsTemplate, scope, { collapseEmpty: true })
    : undefined;
  const ownerLabel = await ownerDisplayName(supabase, run.business_id);

  const built: { e164: string; offerText: string; idempotencyKey: string }[] = [];
  for (const phone of live) {
    // The claim hint names the lead only when this teammate is juggling more
    // than one, which is exactly when a bare digit stops being unambiguous.
    const pendingForAgent = (await countOtherLiveOffers(supabase, run, phone)) + 1;
    // A HomeLight reminder while the contact details are still missing says
    // they are pending from HomeLight, never "none", and names the confirmed
    // claim so the team knows the lead is already theirs to work.
    // A spoke-check step asks whether they spoke, so its reminder repeats
    // that question. The generic claim copy here invited a claim reply to
    // a spoke question (Dec 25 2026): a claim only means ownership.
    const spokeCheck = isSpokeCheckStep(action);
    let reminder = reminderText({
      leadLabel,
      leadPhone,
      round,
      rounds: config.rounds,
      intervalMinutes: config.intervalMinutes,
      ownerLabel,
      details,
      claimHint: reminderClaimHint(pendingForAgent, leadShortLabel(leadLabel)),
      kind: spokeCheck ? "spoke_check" : "claim"
    });
    // The authored detailsTemplate is rendered into the reminder above,
    // so it rides along as the template: a details line referencing one
    // call's outcome or answerer pins that teammate instead of recency
    // naming a different person than the reminder already named.
    reminder = nameLiveHandoffTeammate(
      reconcileHomeLightPendingContact(reminder, scope.vars),
      scope.vars,
      `${config.detailsTemplate ?? ""}\n${reminder}`
    );
    const claimLine = homeLightReminderClaimLine(scope.vars);
    // The details template can already carry the same call-only notice once
    // its "Claim: claim message sent" line was rewritten; say it once.
    if (claimLine && !reminder.includes(HOMELIGHT_CALL_ONLY_CLAIM_TEXT)) {
      reminder = `${reminder}\n${claimLine}`;
    }
    built.push({
      e164: phone,
      offerText: await decorateOwnerAlertText(supabase, run, reminder, { stamp: false }),
      // The round is in the key: reusing the offer's key would let Telnyx
      // dedupe every reminder away as a repeat of the original send.
      idempotencyKey: `aiflow-offer-reminder-${round}:${run.id}:${phone}`
    });
  }

  // Claim race, second check: the compose above awaits the owner name and a
  // live-offer count per recipient, so a claim can land while the texts are
  // being built. The roster names load BEFORE the re-read, so no await sits
  // between the re-read and the park write: a dashboard claim landing during
  // the roster lookup is still seen by the fresh read, and a claim after the
  // re-read has no await left to slip through before the park. A claim here
  // still costs nothing (the texts were never sent), a claim after the park
  // would have to fight the overwrite.
  const offeredNames = await rosterNamesFor(supabase, run.business_id, live);
  const freshBeforePark = await freshRunRouting(supabase, run);
  const eventBeforePark = freshOfferEvent(routing, freshBeforePark);
  if (eventBeforePark && freshBeforePark) {
    mergeFreshOfferRouting(routing, freshBeforePark);
    // Same repair as the entry check above: the merge alone would leave
    // the sweep's "timeout" in place for a claimed_by-only dashboard
    // claim, and the defer would lose it.
    routing.last_event = eventBeforePark;
    return claimMidReminderDefer(scope, eventBeforePark);
  }

  routing.reminder_rounds = round;
  routing.offered_all = live;
  // The names map has to be re-stamped with the phones, not just left from
  // the original fan-out: the webhook reads offered_names[claimer] to name the
  // claimer in the owner's notice, and a re-park that set only offered_all
  // sent Amy Laidlaw "[AiFlow]  confirmed they spoke with ..." with an empty
  // name for every lead claimed off a reminder (Aug 2026).
  routing.offered_names = offeredNames;
  stampOfferPark(routing, nowMs, deadlineMs);
  // A reminder is not a new offeree: `offered` belongs to the single-offer
  // shape and must stay clear while a broadcast park is live.
  delete routing.offered;
  delete routing.offered_name;
  appendActionTaken(
    scope,
    `reminded ${live.length} teammate(s) the lead is still unclaimed (round ${round} of ${config.rounds})`
  );
  return {
    kind: "pause_agent_broadcast",
    recipients: built,
    respondByMs: Math.max(60_000, deadlineMs - nowMs)
  };
}

async function ownerFallbackOutcome(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  tried: string[]
): Promise<StepOutcome> {
  // Closes late claim even while current_step is still the route step.
  // Copies offer_deadline_ms into offer_ended_at_ms when the caller has
  // not already frozen it.
  stampOwnerFallback(routing, Date.now(), (await ownerForwardE164(supabase, run.business_id)) ?? "");
  scope.vars.claimed_agent = "none";
  scope.vars.claimed_agent_phone = "none";
  scope.vars.claimed_agent_eta_minutes = "0";
  // Same refresh as each reminder round: the handover text should carry the
  // contact details if HomeLight has sent them since the offer went out.
  await refreshHomeLightContactBeforeAlert(supabase, run, scope);
  let body = reconcileHomeLightPendingContact(
    renderTemplate(action.ownerFallbackTemplate, scope, { collapseEmpty: true }),
    scope.vars
  );
  // Appended (not templated) so EVERY flow's fallback notice carries the pass
  // reasons teammates stated ("2, <reason>") without editing each template.
  const passReasons = Array.isArray(routing.pass_reasons)
    ? (routing.pass_reasons as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  if (passReasons.length > 0) body += `\nPassed: ${passReasons.join("; ")}`;
  await sendOwnerSms(supabase, run, body, `aiflow-owner-fallback:${run.id}`);
  appendActionTaken(scope, "no agent claimed the lead; handed back to the owner");
  return { kind: "ok", result: { routed: "owner_fallback", tried: tried.length } };
}

/**
 * BROADCAST offers (route_to_team.agentNames): every listed roster member is
 * texted the offer at once and shares ONE claim deadline, first "1" wins
 * (the webhook's revision-gated write settles races), a "2" retires just the
 * passer, and the lead falls back to the owner when everyone passed or the
 * deadline lapsed. The list IS the offer set: broadcast never escalates into
 * the round-robin rotation. Claims/unclaims never reach here, the webhook
 * stamps the claimer into routing.offered, so routeToTeamStep's shared
 * claim/unclaim blocks (which also notify the losing offerees) consume those
 * events first. This function handles first entry (fan-out), rejects, and
 * timeouts.
 */
async function routeBroadcastStep(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  tried: string[],
  stepIndex: number,
  pinnedAgentName?: string
): Promise<StepOutcome> {
  const event = routing.last_event;
  const replyFrom = typeof routing.reply_from === "string" ? routing.reply_from : "";
  delete routing.last_event;
  delete routing.reply_from;
  const live = Array.isArray(routing.offered_all) ? [...routing.offered_all] : [];

  // Owned contact: no race. Checked on EVERY re-entry (a pass or a lapsed
  // deadline), not just first entry below, because ownership can appear
  // mid-broadcast: the dashboard Claim button, the owner dropdown, an
  // unowned-lead alert answered "1", or a parallel rotation lead's own
  // owner-assign all write it while this fan-out sits parked. Without this
  // the ladder runs itself out and the owner is texted a "nobody claimed"
  // notice about a lead that HAS an owner, and claimed_agent is set to the
  // literal "none" that later steps branch on. Mirrors the rotation path's
  // every-(re-)entry check, pin rule included: a PINNED step reaches this
  // function whenever a reminder ladder parked it as a broadcast, and its pin
  // must survive that (the spoke check pins to the claimer on purpose).
  if ((event === "reject" || event === "timeout") && !pinnedAgentName) {
    const midOfferOwner = await activeContactOwner(supabase, run.business_id, scope);
    if (midOfferOwner) {
      // Drop the park state the fallback branches drop, so no stale broadcast
      // pointer outlives the step: routing is per RUN, and a leftover
      // offered_all would send a LATER route_to_team step down the broadcast
      // state machine on its own first entry.
      delete routing.offered;
      delete routing.offered_name;
      delete routing.offered_all;
      delete routing.offered_names;
      delete routing.offer_deadline_ms;
      delete routing.reminder_rounds;
      return finalizeOwnerAssigned(
        supabase,
        run,
        scope,
        action,
        routing,
        stepIndex,
        midOfferOwner
      );
    }
  }

  if (event === "reject") {
    // The webhook already removed the passer from offered_all; retire them
    // into tried here too (and defensively drop them from the live list in
    // case this snapshot raced the webhook's).
    if (replyFrom) {
      if (!tried.includes(replyFrom)) tried.push(replyFrom);
      const idx = live.indexOf(replyFrom);
      if (idx >= 0) live.splice(idx, 1);
    }
    // A pass from the teammate whose CLAIM was still pending (they claimed,
    // then texted "2" before the worker ran) arrives via the single-offer
    // webhook path, routing.offered is still stamped from their claim.
    // Clear it: a broadcast run must never re-park with a live single-offer
    // pointer, or that passer would keep matching `offered == sender` and
    // could claim a lead they just passed on.
    delete routing.offered;
    delete routing.offered_name;
    routing.offered_all = live;
    // Re-park ONLY while the shared deadline is still in the future, a pass
    // must never extend it (the webhook nulled respond_by_at, so re-parking
    // past the deadline would also push the timeout sweep out). A pass that
    // raced the lapsed deadline falls through to the timeout handling below.
    const deadlineMs =
      typeof routing.offer_deadline_ms === "number" ? routing.offer_deadline_ms : 0;
    const remainingMs = deadlineMs - Date.now();
    if (live.length > 0 && remainingMs > 0) {
      // Someone can still claim: re-park for exactly the remaining window.
      // Empty recipients, nobody is re-texted.
      return {
        kind: "pause_agent_broadcast",
        recipients: [],
        respondByMs: remainingMs
      };
    }
    // Everyone passed (or the deadline lapsed mid-pass): retire the rest and
    // hand the lead to the owner.
    for (const p of live) if (!tried.includes(p)) tried.push(p);
    delete routing.offered_all;
    delete routing.offered_names;
    stampOfferEnded(routing, Date.now());
    delete routing.offer_deadline_ms;
    return await ownerFallbackOutcome(supabase, run, scope, action, routing, tried);
  }

  if (event === "timeout") {
    // The shared deadline lapsed with no claim. With a reminder ladder
    // configured, nudge the same offerees again instead of handing the lead
    // over on the first silence; remindOrOwnerFallback retires them and falls
    // back once the ladder is spent.
    if (action.unclaimedReminders && live.length > 0) {
      return await remindOrOwnerFallback(supabase, run, scope, action, routing, tried, live);
    }
    for (const p of live) if (!tried.includes(p)) tried.push(p);
    delete routing.offered_all;
    delete routing.offered_names;
    stampOfferEnded(routing, Date.now());
    delete routing.offer_deadline_ms;
    return await ownerFallbackOutcome(supabase, run, scope, action, routing, tried);
  }

  // First entry: the keep-for-owner rule short-circuits before any offer.
  const ownerDirect = await maybeOwnerDirect(supabase, run, scope, action, routing, tried);
  if (ownerDirect) return ownerDirect;
  // Owned contact: the fan-out never starts; the lead goes to its owner
  // (same rule as the rotation path; the webhook's claim gate backstops
  // offers that left before ownership existed).
  {
    const contactOwner = await activeContactOwner(supabase, run.business_id, scope);
    if (contactOwner) {
      return finalizeOwnerAssigned(supabase, run, scope, action, routing, stepIndex, contactOwner);
    }
  }

  // Solo-owner keep, same rule as the rotation path: a one-person owner-only
  // roster gets one informational notice, never a first-to-reply race. This
  // also covers the seeded needs-human broadcastAll flow. Availability-blind
  // on purpose (ownership outranks availability, the contact_owner_target
  // doctrine): a team_broadcast_enabled=false sole owner gets the notice
  // instead of the instant owner-fallback text to the same phone.
  {
    const solo = await maybeSoloOwnerKeep(supabase, run, scope, action, routing, tried);
    if (solo) return solo;
  }

  // Resolve the recipients; a member who texted STOP is skipped like the
  // rotation path skips them. broadcastAll resolves the WHOLE active,
  // available roster at execution time instead of a pinned name list.
  const resolved = await resolveBroadcastAgents(
    supabase,
    run,
    scope,
    action.broadcastAll === true ? "all" : (action.agentNames ?? []),
    action.teamTag
  );
  const sendable: RoutedAgent[] = [];
  for (const agent of resolved) {
    if (await isRecipientOptedOut(supabase, run.business_id, agent.phone)) continue;
    sendable.push(agent);
  }
  if (sendable.length === 0) {
    // Nobody resolvable (renamed/deactivated/opted out/on time off): the
    // offer falls through to the owner, never silently to someone else.
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_pinned_agent_missing",
      message:
        "route_to_team: no broadcast recipient is on the active, available roster; falling back to the owner",
      payload: {
        run_id: run.id,
        flow_id: run.flow_id,
        agent_names: action.agentNames ?? [],
        broadcast_all: action.broadcastAll === true,
        ...(action.teamTag ? { team_tag: action.teamTag } : {})
      }
    });
    return await ownerFallbackOutcome(supabase, run, scope, action, routing, tried);
  }

  const nowMs = Date.now();
  // One shared deadline for every recipient, so the window resolves on the
  // location, then the business, never one teammate's clock.
  const offerWindow = resolveOfferWindow(scope, action.offerWindow);
  const deadlineMs = offerRespondByMs(nowMs, action.responseMinutes, offerWindow);
  const deadlineText = formatInTimeZone(deadlineMs, offerWindow?.timezone || "UTC");
  // One signed MMS URL shared by every recipient (same run, same screenshot).
  const mmsUrls = wantsScreenshots(action)
    ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
    : [];

  routing.offered_all = sendable.map((a) => a.phone);
  routing.offered_names = Object.fromEntries(sendable.map((a) => [a.phone, a.name]));
  stampOfferPark(routing, nowMs, deadlineMs);
  // Everyone texted an offer joins offered_log, that's the late-claim/yank
  // eligibility list, same as the single-offer path.
  const offeredLog = Array.isArray(routing.offered_log)
    ? routing.offered_log.filter((x): x is string => typeof x === "string")
    : [];
  for (const a of sendable) if (!offeredLog.includes(a.phone)) offeredLog.push(a.phone);
  routing.offered_log = offeredLog;
  // Legacy per-flow digit stamps are gone; scrub like the single path.
  delete routing.tf_digit;
  delete routing.late_digit;
  // First to claim is ON by default; only an explicit opt-out is stamped.
  if (action.firstToClaim === false) routing.first_to_claim = false;
  else delete routing.first_to_claim;

  // One lookup for the whole fan-out: every recipient is being told about the
  // same lead, so loading their history per recipient would be N identical
  // query sets.
  const broadcastSaid = await contactSaidBlock(supabase, run, scope, action, "offer");
  const recipients: { e164: string; offerText: string; idempotencyKey: string; mediaUrls?: string[] }[] = [];
  for (const agent of sendable) {
    // While the HomeLight contact details are still missing, the offer says
    // they are pending from HomeLight, never "none".
    let offerText = nameLiveHandoffTeammate(
      reconcileHomeLightPendingContact(
        renderTemplate(action.offerTemplate, agentScope(scope, agent, deadlineText), { collapseEmpty: true }),
        scope.vars
      ),
      scope.vars,
      action.offerTemplate
    );
    // Same multi-offer heads-up as the single path, per recipient.
    const alreadyPending = await countOtherLiveOffers(supabase, run, agent.phone);
    if (alreadyPending > 0) {
      offerText = `${multiOfferHeadsUpLine(alreadyPending + 1, leadShortLabel(leadLabelFromVars(scope.vars)))}\n${offerText}`;
    }
    if (broadcastSaid) offerText = `${offerText}\n\n${broadcastSaid}`;
    recipients.push({
      e164: agent.phone,
      offerText,
      // Keyed by recipient (not tried.length): all broadcast offers go out in
      // one park, and the run only ever fans out once.
      idempotencyKey: `aiflow-offer:${run.id}:${agent.phone}`,
      ...(mmsUrls.length > 0 ? { mediaUrls: mmsUrls } : {})
    });
  }
  appendActionTaken(
    scope,
    `offered simultaneously to ${sendable.map((a) => a.name || a.phone).join(", ")}, first to claim`
  );
  return {
    kind: "pause_agent_broadcast",
    recipients,
    respondByMs: Math.max(60_000, deadlineMs - nowMs)
  };
}

/**
 * Cap on a broadcastAll fan-out, parity with the agentNames schema bound
 * (max 10): each recipient costs an offer SMS plus a courtesy SMS on claim,
 * and every simultaneous offer a teammate holds adds bare-digit reply
 * ambiguity. Members beyond the cap are covered by the owner fallback.
 */
const BROADCAST_ALL_MAX_RECIPIENTS = 10;

/**
 * Columns every lead-SELECTION read needs: identity, the working-info rules,
 * and the three per-mode availability opt-outs. Shared by the broadcast and
 * rotation queries because a missing column reads as `undefined`, which
 * filterRosterByAvailability treats as available: a silent way to ship the
 * feature switched off.
 */
const ROSTER_SELECTION_COLUMNS =
  "id, name, phone_e164, weekly_schedule, preferred_windows, timezone, " +
  "routing_enabled, named_routing_enabled, named_broadcast_enabled, team_broadcast_enabled, tags";

/**
 * supabase-js infers the row type from a select-string LITERAL; a shared
 * constant degrades it to GenericStringError[], so every read below casts
 * through `unknown`. Keeping one constant is worth the cast: two queries with
 * hand-copied column lists is exactly how a mode ships silently switched off.
 */
const asRosterRows = (rows: unknown): RosterSelectionRow[] =>
  (rows ?? []) as RosterSelectionRow[];

type RosterSelectionRow = {
  id: string;
  name: string;
  phone_e164: string;
  timezone?: string | null;
  weekly_schedule?: unknown;
  preferred_windows?: unknown;
  routing_enabled?: boolean | null;
  named_routing_enabled?: boolean | null;
  named_broadcast_enabled?: boolean | null;
  team_broadcast_enabled?: boolean | null;
  tags?: string[] | null;
};

/**
 * Resolve a broadcast recipient list against the ACTIVE roster. Names match
 * trimmed/case-insensitively (the same rule as the agentName pin); a member
 * on time off, outside their weekly schedule today, or opted out of this
 * broadcast mode is skipped (the same hard skips pickNextAgent applies); an
 * unknown name is logged and skipped, because the
 * roster is authoritative, never guess. The lead's own number is never
 * offered, and duplicate phones collapse. Preserves the flow's listed order.
 * `"all"` (broadcastAll) takes the ENTIRE available roster instead, in
 * rotation order (least-recently-offered first, pickNextAgent's ordering),
 * clamped to BROADCAST_ALL_MAX_RECIPIENTS with a logged warning.
 * THROWS on a roster/time-off query error so the run retries rather than
 * silently under-offering.
 */
async function resolveBroadcastAgents(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  names: string[] | "all",
  /** broadcastAll only: narrow the fan-out to the teammates carrying this tag. */
  teamTag?: string
): Promise<RoutedAgent[]> {
  const { data: rosterRows, error: rosterErr } = await supabase
    .from("ai_flow_team_members")
    .select(ROSTER_SELECTION_COLUMNS)
    .eq("business_id", run.business_id)
    .eq("active", true)
    // Rotation order (matters for the broadcastAll clamp): least recently
    // offered first, ties by seniority, the same ordering pickNextAgent
    // uses, so a clamped broadcast rotates fairly across big rosters.
    .order("last_offered_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true });
  if (rosterErr) {
    throw new Error(`route_to_team: roster query failed: ${rosterErr.message}`);
  }
  const [tzRes, offRes] = await Promise.all([
    supabase.from("businesses").select("timezone").eq("id", run.business_id).maybeSingle(),
    supabase
      .from("employee_time_off")
      .select("member_id, starts_on, ends_on")
      .eq("business_id", run.business_id)
  ]);
  if (offRes.error) {
    throw new Error(`route_to_team: time-off query failed: ${offRes.error.message}`);
  }
  const tz = (tzRes.data as { timezone?: string | null } | null)?.timezone ?? null;
  const now = new Date();
  const clock = localClock(now, tz);
  // Each member's schedule and time off are evaluated in their own zone
  // (team member, then business); the roster rows carry their clock.
  const roster = attachMemberClocks(asRosterRows(rosterRows), now, tz);
  const offIds = memberOffIds(
    ((offRes.data ?? []) as { member_id: string; starts_on: string; ends_on: string }[]),
    roster,
    clock
  );
  // Which opt-out applies: a flow that NAMES people reads
  // named_broadcast_enabled, a whole-roster fan-out reads
  // team_broadcast_enabled. Amy Laidlaw is the shape this separates: on for
  // her named HomeLight offer, off for the team-first handoff.
  const available = filterRosterByAvailability(
    roster,
    offIds,
    clock,
    names === "all" ? "team_broadcast" : "named_broadcast"
  );
  const leadPhone = leadPhoneE164(scope);
  const out: RoutedAgent[] = [];
  const pickedIds: string[] = [];
  const seenPhones = new Set<string>();
  if (names === "all") {
    // Lead-type narrowing, through the SAME selector the notify_lead_owner
    // team alert uses, so an offer and an alert can never disagree about who
    // covers sellers. Availability was already applied above, so this only
    // adds the tag rule and its fail-safe: a tag matching nobody leaves the
    // whole available roster in place rather than offering the lead to no one.
    const tagAllowed = teamTag
      ? new Set(
          selectBroadcastTeam(
            available.map((r) => ({
              id: r.id,
              name: r.name,
              phone_e164: r.phone_e164,
              tags: r.tags ?? null
            })),
            teamTag
          ).map((m) => m.id)
        )
      : null;
    // broadcastAll: the available roster IS the offer set (rotation order),
    // clamped so a big roster never triggers a mega-blast.
    for (const row of available) {
      if (tagAllowed && !tagAllowed.has(row.id)) continue;
      if (out.length >= BROADCAST_ALL_MAX_RECIPIENTS) {
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_broadcast_all_clamped",
          message:
            `route_to_team: broadcastAll clamped to ${BROADCAST_ALL_MAX_RECIPIENTS} of ` +
            `${available.length} available members (rotation order; the rest are covered by the owner fallback)`,
          payload: {
            run_id: run.id,
            flow_id: run.flow_id,
            available: available.length,
            offered: out.length
          }
        });
        break;
      }
      // Never offer the lead their own number, and never text one phone twice.
      if (leadPhone && row.phone_e164 === leadPhone) continue;
      if (seenPhones.has(row.phone_e164)) continue;
      seenPhones.add(row.phone_e164);
      pickedIds.push(row.id);
      out.push({ name: row.name, phone: row.phone_e164 });
    }
  } else {
    for (const name of names) {
      const want = name.trim().toLowerCase();
      const row = available.find((r) => r.name.trim().toLowerCase() === want);
      if (!row) {
        console.error(`route_to_team: broadcast recipient "${name}" not on the available roster`);
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_pinned_agent_missing",
          message: `route_to_team: broadcast recipient "${name}" is not on the active, available roster; skipped`,
          payload: { run_id: run.id, flow_id: run.flow_id, agent_name: name }
        });
        continue;
      }
      // Never offer the lead their own number, and never text one phone twice.
      if (leadPhone && row.phone_e164 === leadPhone) continue;
      if (seenPhones.has(row.phone_e164)) continue;
      seenPhones.add(row.phone_e164);
      pickedIds.push(row.id);
      out.push({ name: row.name, phone: row.phone_e164 });
    }
  }
  // Stamp the rotation cursor for every recipient so round-robin flows stay
  // fair alongside broadcasts. Best-effort, like pickNextAgent's stamp.
  if (pickedIds.length > 0) {
    const { error: stampErr } = await supabase
      .from("ai_flow_team_members")
      .update({ last_offered_at: new Date().toISOString() })
      .in("id", pickedIds);
    if (stampErr) {
      console.error(`route_to_team: broadcast rotation stamp failed: ${stampErr.message}`);
    }
  }
  return out;
}

/**
 * How many OTHER runs of this business currently have a live offer out to
 * `agentPhone` (status awaiting_agent/queued with routing.offered stamped,
 * the same bucket the inbound webhook matches replies against). Used for the
 * multi-offer heads-up line. Best-effort: returns 0 on a query error so a
 * counting hiccup never blocks the offer itself.
 */
async function countOtherLiveOffers(
  supabase: Supabase,
  run: RunRow,
  agentPhone: string
): Promise<number> {
  const { count, error } = await supabase
    .from("ai_flow_runs")
    .select("id", { count: "exact", head: true })
    .eq("business_id", run.business_id)
    .in("status", ["awaiting_agent", "queued"])
    .eq("context->routing->>offered", agentPhone)
    .neq("id", run.id);
  if (error) {
    console.error("countOtherLiveOffers", error);
    return 0;
  }
  // Broadcast offers park with routing.offered UNSET, the live offerees are
  // in routing.offered_all instead, so count those separately (JSONB
  // containment). A run in the claim-consumed window (the webhook stamped
  // routing.offered = this agent while offered_all is still intact) already
  // matched the single-offer count above, so drop it here rather than
  // double-count. Same best-effort posture.
  const { data: broadcastRows, error: broadcastErr } = await supabase
    .from("ai_flow_runs")
    .select("id, offered:context->routing->>offered")
    .eq("business_id", run.business_id)
    .in("status", ["awaiting_agent", "queued"])
    .filter("context->routing->offered_all", "cs", JSON.stringify([agentPhone]))
    .neq("id", run.id);
  if (broadcastErr) {
    console.error("countOtherLiveOffers (broadcast)", broadcastErr);
    return count ?? 0;
  }
  const broadcastCount = ((broadcastRows ?? []) as { id: string; offered: string | null }[]).filter(
    (r) => r.offered !== agentPhone
  ).length;
  return (count ?? 0) + broadcastCount;
}

/**
 * Scope for templating an agent-facing SMS: run vars/trigger plus {{agent.*}}
 * and (when resolved) the {{offer.deadline}} claim deadline. Carries
 * {{coworker.email}} through too so it stays resolvable in route_to_team
 * offer/claimed templates (it's documented as always available).
 */
function agentScope(scope: Scope, agent: RoutedAgent, deadline?: string): Record<string, unknown> {
  return {
    vars: scope.vars,
    trigger: scope.trigger,
    ...(scope.now ? { now: scope.now } : {}),
    ...(scope.coworker ? { coworker: scope.coworker } : {}),
    agent: { name: agent.name, phone: agent.phone },
    ...(deadline ? { offer: { deadline } } : {})
  };
}

/**
 * Resolve a single named roster member to {name, phone} for a send_sms
 * { toAgentName } step. Active members only; first match by created_at when a
 * name is duplicated. Returns null when no active member matches; THROWS on a
 * query error so the run retries rather than silently mis-sending.
 */
async function resolveAgentByName(
  supabase: Supabase,
  businessId: string,
  name: string
): Promise<RoutedAgent | null> {
  const want = name.trim().toLowerCase();
  if (!want) return null;
  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("name, phone_e164")
    .eq("business_id", businessId)
    .eq("active", true)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`send_sms: roster query failed: ${error.message}`);
  const rows = (data ?? []) as { name: string; phone_e164: string }[];
  const match = rows.find((r) => r.name.trim().toLowerCase() === want);
  const phone = match?.phone_e164?.trim();
  if (!match || !phone) return null;
  return { name: match.name, phone };
}

/**
 * Resolve a send step's dynamic teammate recipient (`toAgentNameVar`, already
 * rendered to `wanted` by the planner) against the ACTIVE roster.
 *
 * Two accepted shapes, because the vars a flow has in hand differ by path:
 *   - a NAME, matched through the shared matchRosterName tiers (exact full,
 *     exact first, unique 3+ char prefix), the same resolution route_to_team's
 *     agentNameVar uses, so "Gabby" finds "Gabrielle";
 *   - an E.164 that is ON the roster, so the post-claim `claimed_agent` var
 *     (which holds the claimer's NUMBER when their roster row has no name)
 *     still resolves instead of failing the hand-off.
 *
 * Returns null when the value names nobody resolvable. Unlike route_to_team,
 * there is no owner fallback here: this step's whole purpose is to text ONE
 * named teammate, and texting the wrong person (or silently nobody) is worse
 * than a readable step failure the owner sees on the run.
 */
async function resolveAgentByNameValue(
  supabase: Supabase,
  businessId: string,
  wanted: string
): Promise<RoutedAgent | null> {
  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("name, phone_e164")
    .eq("business_id", businessId)
    .eq("active", true)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`send: roster query failed: ${error.message}`);
  const rows = ((data ?? []) as { name?: string | null; phone_e164?: string | null }[])
    .map((r) => ({ name: (r.name ?? "").trim(), phone: (r.phone_e164 ?? "").trim() }))
    .filter((r) => r.phone.length > 0);
  const asPhone = isE164(wanted) ? wanted : normalizeNanpToE164(wanted);
  if (asPhone) {
    const byPhone = rows.find((r) => r.phone === asPhone);
    // A number that is NOT on the roster is not a teammate, and a phone is
    // never a name, so don't fall through to name matching with it.
    return byPhone ? { name: byPhone.name || "a teammate", phone: byPhone.phone } : null;
  }
  const match = matchRosterName(
    wanted,
    rows.map((r) => r.name)
  );
  if (match.kind !== "pinned") return null;
  const row = rows.find((r) => r.name === match.name);
  return row ? { name: row.name, phone: row.phone } : null;
}

/**
 * The ACTIVE roster member reachable at this E.164, or null. Used to recognize
 * a teammate recipient that the step did not declare as one: a flow can address
 * a hand-off through a templated phone var (`to: "{{vars.claimed_agent_phone}}"`)
 * rather than toAgentName/toRef, and that text is still an internal notification,
 * not lead outreach.
 *
 * Active-only, matching resolveAgentByName and the inbound webhook's employee
 * gate: a deactivated member's texts take the normal customer path everywhere
 * else, so they must here too. Returns null on a read error (the caller keeps
 * lead-side send semantics; the customer-filing guard is the fail-closed layer).
 */
async function activeRosterMemberByPhone(
  supabase: Supabase,
  businessId: string,
  e164: string
): Promise<{ name: string } | null> {
  if (!e164) return null;
  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("name")
    .eq("business_id", businessId)
    .eq("active", true)
    .eq("phone_e164", e164)
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("activeRosterMemberByPhone", error);
    return null;
  }
  if (data == null) return null;
  // A roster row with a blank name is still a teammate: the recipient label
  // degrades, the internal-send semantics must not.
  const name = (data as { name?: string | null }).name?.trim();
  return { name: name || "a teammate" };
}

/**
 * Roster names for a set of phones, shaped as `routing.offered_names`.
 *
 * One query rather than a lookup per recipient: a broadcast park re-stamps
 * this on every reminder round, and the map is what lets the webhook name the
 * claimer without a second read. Phones with no active roster row are simply
 * absent, same as the original fan-out's map.
 */
async function rosterNamesFor(
  supabase: Supabase,
  businessId: string,
  phones: readonly string[]
): Promise<Record<string, string>> {
  if (phones.length === 0) return {};
  const { data, error } = await supabase
    .from("ai_flow_team_members")
    .select("name, phone_e164")
    .eq("business_id", businessId)
    .in("phone_e164", phones);
  if (error) {
    console.error("rosterNamesFor", error);
    return {};
  }
  const rows = (data ?? []) as Array<{ name?: string | null; phone_e164?: string | null }>;
  const out: Record<string, string> = {};
  for (const r of rows) {
    const phone = r.phone_e164?.trim();
    const name = r.name?.trim();
    if (phone && name) out[phone] = name;
  }
  return out;
}

/** The lead's own phone (from vars.lead_phone) normalized to E.164, or null. */
function leadPhoneE164(scope: Scope): string | null {
  const raw = typeof scope.vars.lead_phone === "string" ? scope.vars.lead_phone.trim() : "";
  if (!raw) return null;
  return isE164(raw) ? raw : normalizeNanpToE164(raw);
}

/**
 * The phone that identifies this lead's CONTACT row: vars.lead_phone when an
 * extraction produced one, else the triggering sender (SMS-triggered flows).
 * Used by contact-ownership routing (preferContactOwner + claim auto-assign).
 */
function leadContactPhone(scope: Scope): string | null {
  const fromVars = leadPhoneE164(scope);
  if (fromVars) return fromVars;
  const from = typeof scope.trigger?.from === "string" ? scope.trigger.from.trim() : "";
  return from && isE164(from) ? from : null;
}

/**
 * The phone OWNERSHIP may bind to, stricter than leadContactPhone: when the
 * flow deals in lead phone numbers, only an extracted value counts, and
 * anything else means the lead's number is UNKNOWN, never that the
 * triggering sender is the lead. HomeLight withholds the number until after
 * claiming, so the sender is HomeLight's own alert line; the old fallback
 * made Dave the "owner" of that partner contact and the next referral
 * skipped the team race (Danfar, 2026-08-10).
 *
 * `scope.dealsInLeadPhone` reads the flow DEFINITION, so it is already true
 * at a route_to_team that runs BEFORE the extracting step. The runtime key
 * check stays as the OR fallback: it is what protects a scope built without
 * a definition to hand. Asking only the variable bag is what let the same
 * bug through a second time on a flow that routes at step 5 and extracts at
 * step 6 (Amy C., 2026-08-14). Rule in
 * _shared/ai_flows/claim_owner_gate.ts (ownershipLeadPhone).
 */
function ownershipContactPhone(scope: Scope): string | null {
  const hasKey = Object.prototype.hasOwnProperty.call(scope.vars, "lead_phone");
  const from = typeof scope.trigger?.from === "string" ? scope.trigger.from.trim() : "";
  return ownershipLeadPhone(
    scope.dealsInLeadPhone === true || hasKey,
    leadPhoneE164(scope),
    from && isE164(from) ? from : null
  );
}

/**
 * The roster member who OWNS this lead's contact (contacts.owner_employee_id),
 * resolved to {name, phone}, or null (no phone / no contact / unowned /
 * owner inactive / owner unavailable). Alias-aware like getCustomerMemory.
 * Applies the SAME rules as pickNextAgent (time off covering today,
 * out-of-schedule members, and members opted out of rotation are hard skips),
 * so ownership preference never routes around an owner's time off or their
 * standing "no rotation leads"; the normal cascade takes over.
 * Best-effort: a lookup error logs and returns null, ownership preference
 * must never stall routing.
 */
/**
 * The contact's owner for OWNERSHIP routing: active roster member with a
 * phone, deliberately WITHOUT the availability filter contactOwnerAgent
 * applies. Ownership outranks availability: a lead about someone's contact
 * waits with its owner (who may be off today) rather than being raced to a
 * teammate who would double-contact the person. Null on no phone, no
 * contact, unowned, owner inactive, or any read error (fail open to the
 * normal race).
 */
async function activeContactOwner(
  supabase: Supabase,
  businessId: string,
  scope: Scope
): Promise<RoutedAgent | null> {
  const phone = ownershipContactPhone(scope);
  if (!phone) return null;
  try {
    const { data: contact } = await supabase
      .from("contacts")
      .select("owner_employee_id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
      .maybeSingle();
    const ownerId = (contact as { owner_employee_id?: string | null } | null)?.owner_employee_id;
    if (!ownerId) return null;
    const { data: member } = await supabase
      .from("ai_flow_team_members")
      .select("id, name, phone_e164, active")
      .eq("business_id", businessId)
      .eq("id", ownerId)
      .maybeSingle();
    const m = member as { id?: string; name?: string | null; phone_e164?: string | null; active?: boolean } | null;
    if (!m?.id || !m.active || !m.phone_e164?.trim()) return null;
    return { name: m.name ?? "", phone: m.phone_e164.trim() };
  } catch (e) {
    console.error("activeContactOwner", e);
    return null;
  }
}

/**
 * Finalize a route step by assigning the lead to the contact's owner, no
 * offer race and no claim handshake: the contact already belongs to
 * someone, so a NEW lead about the same person is theirs by definition
 * (Austin Happ, 2026-08-08: the same seller arrived as a second, buyer,
 * lead two seconds later and a rotation race handed him to a second
 * teammate). State shape matches the auto-assign path exactly, so
 * claim-gated later steps, "86" release, and the claimed goal all behave
 * identically.
 */
async function finalizeOwnerAssigned(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting,
  stepIndex: number,
  owner: RoutedAgent
): Promise<StepOutcome> {
  routing.claimed_by = owner.phone;
  routing.claimed_name = owner.name;
  // Same claim-timestamp rule as every other claimed_by writer (see the
  // routing contract): assignment time is the claim time.
  routing.claimed_at_ms = Date.now();
  routing.owner_assigned = true;
  routing.route_step_index = stepIndex;
  scope.vars.claimed_agent = owner.name || owner.phone;
  scope.vars.claimed_agent_phone = owner.phone;
  scope.vars.claimed_agent_eta_minutes = "0";
  const fyiMms = wantsScreenshots(action)
    ? await screenshotMmsUrls(supabase, run, scope, action.attachScreenshots)
    : [];
  const fyiBody =
    "New lead for a contact you already own, so it's yours (no reply " +
    'needed; reply "86" to hand it back):\n' +
    reconcileHomeLightPendingContact(
      renderTemplate(action.offerTemplate, agentScope(scope, owner), { collapseEmpty: true }),
      scope.vars
    );
  try {
    await sendOfferSms(
      supabase,
      run,
      owner.phone,
      fyiBody,
      `aiflow-owner-assign:${run.id}`,
      fyiMms.length > 0 ? fyiMms : undefined
    );
  } catch (e) {
    console.error("route_to_team owner-assign FYI send failed", e);
  }
  if (action.claimedNotifyTemplate || action.claimedNotifyEmail) {
    // The assignment notice must state what actually happened (Joseph
    // Fellenz, 2026-12-02): same correction as a claim. This contact
    // already has an owner, so the facts read reports the cadence stopped.
    const ownerAssignFacts = await readClaimNoticeFacts(supabase, run, scope, owner.phone);
    if (action.claimedNotifyTemplate) {
      const ownerBody = renderTemplate(action.claimedNotifyTemplate, agentScope(scope, owner), { collapseEmpty: true });
      await sendOwnerSms(
        supabase,
        run,
        correctClaimNotice(ownerBody, ownerAssignFacts),
        `aiflow-claimed:${run.id}`
      );
    }
    if (action.claimedNotifyEmail) {
      const assigneeLabel = owner.name || owner.phone;
      const leadLabel = claimEmailLeadLabel(scope);
      await sendClaimOutcomeEmail(supabase, run, {
        to: action.claimedNotifyEmail,
        subject: `Lead assigned: ${leadLabel} to ${assigneeLabel}`,
        body: correctClaimNotice(
          `${assigneeLabel} was assigned the lead ${leadLabel}: they already own this contact from an earlier lead.`,
          ownerAssignFacts
        ),
        idempotencyKey: `aiflow-claimed-email:${run.id}`
      });
    }
  }
  appendActionTaken(
    scope,
    `assigned to ${owner.name || owner.phone}, they already own this contact`
  );
  {
    const assignedLeadPhone = leadContactPhone(scope);
    if (assignedLeadPhone) {
      await applyGoalEvent(supabase, run.business_id, assignedLeadPhone, { kind: "claimed" });
    }
  }
  await assignContactOwnerOnClaim(supabase, run, scope, owner.phone);
  await telemetryRecord(supabase, "ai_flow_route_owner_assigned", {
    run_id: run.id,
    business_id: run.business_id,
    agent: owner.phone
  });
  return {
    kind: "ok",
    result: { routed: "owner_assigned", claimed_by: owner.phone }
  };
}

async function contactOwnerAgent(
  supabase: Supabase,
  businessId: string,
  scope: Scope
): Promise<RoutedAgent | null> {
  const phone = ownershipContactPhone(scope);
  if (!phone) return null;
  try {
    const { data: contact } = await supabase
      .from("contacts")
      .select("owner_employee_id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
      .maybeSingle();
    const ownerId = (contact as { owner_employee_id?: string | null } | null)?.owner_employee_id;
    if (!ownerId) return null;
    const { data: member } = await supabase
      .from("ai_flow_team_members")
      .select(`${ROSTER_SELECTION_COLUMNS}, active`)
      .eq("business_id", businessId)
      .eq("id", ownerId)
      .maybeSingle();
    const m = member as unknown as (RosterSelectionRow & { active?: boolean }) | null;
    if (!m?.id || !m.active || !m.phone_e164?.trim()) return null;
    // Availability (in the owner's own zone): the owner on time off today, outside
    // their weekly schedule, or opted out of rotation is skipped, same as in
    // pickNextAgent.
    const [tzRes, offRes] = await Promise.all([
      supabase.from("businesses").select("timezone").eq("id", businessId).maybeSingle(),
      supabase
        .from("employee_time_off")
        .select("member_id, starts_on, ends_on")
        .eq("business_id", businessId)
        .eq("member_id", m.id)
    ]);
    const tz = (tzRes.data as { timezone?: string | null } | null)?.timezone ?? null;
    const now = new Date();
    const clock = localClock(now, tz);
    // The owner's schedule and time off are evaluated in their own zone
    // (team member, then business), not the business clock.
    const [candidate] = attachMemberClocks(
      [
        {
          id: m.id,
          name: m.name ?? "",
          phone_e164: m.phone_e164.trim(),
          weekly_schedule: m.weekly_schedule,
          preferred_windows: m.preferred_windows,
          timezone: m.timezone ?? null,
          routing_enabled: m.routing_enabled,
          named_routing_enabled: m.named_routing_enabled,
          named_broadcast_enabled: m.named_broadcast_enabled,
          team_broadcast_enabled: m.team_broadcast_enabled
        }
      ],
      now,
      tz
    );
    const offIds = memberOffIds(
      ((offRes.data ?? []) as { member_id: string; starts_on: string; ends_on: string }[]),
      candidate ? [candidate] : [],
      clock
    );
    const available = filterRosterByAvailability(
      candidate ? [candidate] : [],
      offIds,
      clock,
      "rotation"
    );
    if (available.length === 0) return null;
    // The owner's own zone rides along for the offer window: routeToTeamStep
    // resolves the claim deadline on the offered teammate's clock, same as a
    // roster pick from pickRosterAgent.
    const zone = typeof m.timezone === "string" ? m.timezone.trim() : "";
    return { name: m.name ?? "", phone: m.phone_e164.trim(), ...(zone ? { timezone: zone } : {}) };
  } catch (e) {
    console.error("contactOwnerAgent", e);
    return null;
  }
}

/**
 * Claim-driven ownership: the teammate who claimed this lead becomes the
 * contact's owner, but ONLY when the contact is currently unowned (ownership
 * is never stolen by a later claim). Best-effort: a failure logs and moves on;
 * the claim itself already succeeded.
 */
/**
 * The two facts a claim/accept notice must state accurately (Joseph
 * Fellenz, 2026-12-02): whether claiming stopped the cadence/outreach,
 * and whether SMS auto-replies will continue.
 *
 * Cadence: the nurture stop rule fires when the owner recorded at entry
 * is no longer among the current owners, so a claim that gives a
 * previously-unowned contact an owner stops it. A contact that already
 * has an owner is counted as stopped too: the claim does not move the
 * owner, and the owner now owns the follow-up either way. Whether the
 * claim assigns an owner is read the same way assignContactOwnerOnClaim
 * decides it (the claimer must be a roster member); the assignment
 * itself still happens in that function, after the notice.
 *
 * SMS auto-replies: the contact's sms_reply_mode, defaulting to auto on
 * any read failure (today's behavior). Best-effort throughout: a failed
 * read degrades to "stopped, auto-replies continue", never blocks the
 * notice.
 */
async function readClaimNoticeFacts(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  assigneePhone: string
): Promise<ClaimNoticeFacts> {
  const leadPhone = leadContactPhone(scope);
  let smsReplyMode = resolveSmsReplyMode(undefined);
  let owned = false;
  try {
    if (leadPhone) {
      const { data } = await supabase
        .from("contacts")
        .select("sms_reply_mode, owner_employee_id")
        .eq("business_id", run.business_id)
        .or(`customer_e164.eq.${leadPhone},alias_e164s.cs.{${leadPhone}}`)
        .maybeSingle();
      const row = data as { sms_reply_mode?: unknown; owner_employee_id?: string | null } | null;
      smsReplyMode = resolveSmsReplyMode(row?.sms_reply_mode);
      owned = Boolean(row?.owner_employee_id);
    }
  } catch (e) {
    console.error("claim notice facts: contact read failed", e);
  }
  let assignsOwner = false;
  if (!owned && assigneePhone) {
    try {
      const { data: member } = await supabase
        .from("ai_flow_team_members")
        .select("id")
        .eq("business_id", run.business_id)
        .eq("phone_e164", assigneePhone)
        .maybeSingle();
      assignsOwner = Boolean((member as { id?: string } | null)?.id);
    } catch (e) {
      console.error("claim notice facts: roster read failed", e);
    }
  }
  return { cadenceStopped: owned || assignsOwner, smsReplyMode };
}

async function assignContactOwnerOnClaim(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  claimedByPhone: string
): Promise<void> {
  const leadPhone = ownershipContactPhone(scope);
  if (!leadPhone || !claimedByPhone) return;
  try {
    const { data: member } = await supabase
      .from("ai_flow_team_members")
      .select("id")
      .eq("business_id", run.business_id)
      .eq("phone_e164", claimedByPhone)
      .maybeSingle();
    const memberId = (member as { id?: string } | null)?.id;
    if (!memberId) return;
    const { data: updated, error } = await supabase
      .from("contacts")
      .update({ owner_employee_id: memberId, updated_at: new Date().toISOString() })
      .eq("business_id", run.business_id)
      .or(`customer_e164.eq.${leadPhone},alias_e164s.cs.{${leadPhone}}`)
      .is("owner_employee_id", null)
      .select("id");
    if (error) {
      console.error("assignContactOwnerOnClaim", error);
      return;
    }
    if ((updated ?? []).length > 0) {
      await telemetryRecord(supabase, "ai_flow_contact_owner_assigned", {
        run_id: run.id,
        business_id: run.business_id,
        member_id: memberId
      });
      // owner_assigned triggers: the claim just gave this lead an owner,
      // that may start other flows (e.g. an intro text from the new owner).
      // Loop-guarded against the claiming flow; idempotent per run.
      const claimedName =
        typeof (scope.vars.claimed_agent as unknown) === "string" &&
        scope.vars.claimed_agent !== "none"
          ? String(scope.vars.claimed_agent)
          : "";
      await enqueueContactEventRuns(supabase, run.business_id, {
        kind: "owner_assigned",
        contact: { e164: leadPhone },
        ...(claimedName ? { ownerName: claimedName } : {}),
        sourceFlowId: run.flow_id,
        dedupeKey: `ce:owner:${run.id}`
      });
      // A teammate taking the lead IS the "Contacted" moment on the pipeline
      // board. Fired only when ownership actually landed: a later claim on an
      // already-owned contact never steals, and that contact is already past
      // this stage anyway.
      await applyLifecycleStage(supabase, run.business_id, leadPhone, "claimed", {
        sourceFlowId: run.flow_id,
        dedupeSuffix: run.id
      });
    }
  } catch (e) {
    console.error("assignContactOwnerOnClaim", e);
  }
}

/**
 * Pick the next team member to offer the lead to, excluding `tried`.
 *
 * Selection is deterministic when the business has an `ai_flow_team_members`
 * roster: active members in `last_offered_at` order (nulls first), narrowed
 * by lead-type tag on an unpinned rotation (explicit `teamTag` or inferred
 * from the lead), and the picked row's cursor is stamped so rotation stays
 * fair ACROSS runs, the "least recently received a lead" rule computed
 * instead of remembered.
 *
 * Only when no roster rows exist does the legacy path ask the tenant's
 * Rowboat agent (memory-grounded LLM pick). Returns null when the roster is
 * exhausted, the reply is unparseable, or Rowboat isn't configured (→ owner
 * fallback). THROWS on a roster query / Rowboat transport error so the run
 * retries rather than prematurely escalating.
 */
async function pickNextAgent(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  tried: string[],
  pinnedAgentName?: string,
  teamTag?: string
): Promise<RoutedAgent | null> {
  // --- Deterministic roster path -------------------------------------------
  const { data: rosterRows, error: rosterErr } = await supabase
    .from("ai_flow_team_members")
    .select(ROSTER_SELECTION_COLUMNS)
    .eq("business_id", run.business_id)
    .eq("active", true)
    .order("last_offered_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true });
  if (rosterErr) {
    throw new Error(`route_to_team: roster query failed: ${rosterErr.message}`);
  }
  let roster = asRosterRows(rosterRows);
  // Pinned routing (step.agentName): this lead type goes to ONE named member
  // (e.g. every seller lead straight to the broker). Restrict the roster to
  // that member; if they're missing/renamed, or there is no roster at all,
  // the offer falls through to the owner fallback, never to the legacy
  // Rowboat picker, which could offer the lead to a different teammate.
  if (pinnedAgentName) {
    const want = pinnedAgentName.trim().toLowerCase();
    roster = roster.filter((r) => r.name.trim().toLowerCase() === want);
    if (roster.length === 0) {
      console.error(`route_to_team: pinned agent "${pinnedAgentName}" not on the active roster`);
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_pinned_agent_missing",
        message: `route_to_team: pinned agent "${pinnedAgentName}" is not on the active roster; falling back to the owner`,
        payload: { run_id: run.id, flow_id: run.flow_id, agent_name: pinnedAgentName }
      });
      return null;
    }
  }
  if (roster.length > 0) {
    // Working-info rules (each member evaluated in their own zone): time off covering today
    // and out-of-schedule members are hard skips, applied AFTER the pin
    // filter so time off supersedes pinned routing too. Preferred windows
    // only reorder. When every roster member is unavailable the offer falls
    // through to the owner fallback (null), never to the legacy Rowboat
    // picker, the owner curated this roster; don't let the model improvise.
    const [tzRes, offRes] = await Promise.all([
      supabase.from("businesses").select("timezone").eq("id", run.business_id).maybeSingle(),
      supabase
        .from("employee_time_off")
        .select("member_id, starts_on, ends_on")
        .eq("business_id", run.business_id)
    ]);
    if (offRes.error) {
      throw new Error(`route_to_team: time-off query failed: ${offRes.error.message}`);
    }
    const tz = (tzRes.data as { timezone?: string | null } | null)?.timezone ?? null;
    const now = new Date();
    const clock = localClock(now, tz);
    // Each member's schedule and time off are evaluated in their own zone
    // (team member, then business); the roster rows carry their clock.
    const clockedRoster = attachMemberClocks(roster, now, tz);
    const offIds = memberOffIds(
      ((offRes.data ?? []) as { member_id: string; starts_on: string; ends_on: string }[]),
      clockedRoster,
      clock
    );
    // A pin is the flow NAMING someone, which is a different permission from
    // taking leads off the rotation: an owner who wants no rotation leads can
    // still be the person a flow asks for by name.
    const mode: AvailabilityMode = pinnedAgentName ? "named_routing" : "rotation";
    const availableRoster = filterRosterByAvailability(clockedRoster, offIds, clock, mode);
    if (availableRoster.length === 0) {
      // Two different causes end up here and the owner fixes them in
      // different places, so name the one that applies: a standing opt-out is
      // a switch on the Employees page, while time off and schedules resolve
      // themselves. Report the switch for the mode actually being tried, or a
      // pinned member would be told to check "lead rotation" when the setting
      // that skipped them was "leads named to them".
      const switchLabel = mode === "named_routing" ? "named leads" : "lead rotation";
      const optedOut = roster.filter(
        (r) => (mode === "named_routing" ? r.named_routing_enabled : r.routing_enabled) === false
      ).length;
      const allOptedOut = optedOut === roster.length;
      const reason = pinnedAgentName
        ? allOptedOut
          ? `pinned agent "${pinnedAgentName}" has ${switchLabel} turned off`
          : `pinned agent "${pinnedAgentName}" is on time off, outside their schedule, or has ${switchLabel} turned off`
        : allOptedOut
          ? `every roster member has ${switchLabel} turned off`
          : `every roster member is on time off, outside their schedule, or has ${switchLabel} turned off`;
      await systemLog(supabase, {
        businessId: run.business_id,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_no_agent_available",
        message: `route_to_team: ${reason}; falling back to the owner`,
        payload: {
          run_id: run.id,
          flow_id: run.flow_id,
          roster_size: roster.length,
          mode,
          opted_out: optedOut,
          ...(pinnedAgentName ? { agent_name: pinnedAgentName } : {})
        }
      });
      return null;
    }
    // Lead-type narrowing for UNPINNED rotation only. A pin already named
    // the person; preferContactOwner is handled at the call site and never
    // reaches this filter. Unlike broadcastAll, this does not read
    // team_broadcast_enabled (rotation's opt-out is routing_enabled, already
    // applied above). Fail-safe is decided against the FULL active roster, the
    // same order unowned alerts use: a typo matching nobody still offers
    // whoever is available, but a tag that matches people who are merely out
    // today returns empty and falls to the owner rather than whoever is left.
    let rotationRoster = availableRoster;
    if (!pinnedAgentName) {
      const tag = await resolveRotationLeadTag(
        supabase,
        run.business_id,
        leadContactPhone(scope),
        teamTag,
        { vars: scope.vars, trigger: scope.trigger }
      );
      rotationRoster = filterRosterByLeadTag(availableRoster, tag, clockedRoster);
      if (rotationRoster.length === 0) {
        await systemLog(supabase, {
          businessId: run.business_id,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_no_agent_available",
          message:
            "route_to_team: tagged teammates are on time off, outside their schedule, or have lead rotation turned off; falling back to the owner",
          payload: {
            run_id: run.id,
            flow_id: run.flow_id,
            roster_size: roster.length,
            available: availableRoster.length,
            mode,
            ...(tag ? { team_tag: tag } : {})
          }
        });
        return null;
      }
    }
    const pick = pickRosterAgent(
      rotationRoster.map((r) => ({
        name: r.name,
        phone: r.phone_e164,
        ...(typeof r.timezone === "string" && r.timezone.trim()
          ? { timezone: r.timezone.trim() }
          : {})
      })),
      tried,
      leadPhoneE164(scope)
    );
    if (!pick) return null;
    // Stamp the rotation cursor at pick time (not claim time) so concurrent
    // runs don't all offer to the same member. A failed offer simply rotates
    // that member to the back, which is acceptable.
    const { error: stampErr } = await supabase
      .from("ai_flow_team_members")
      .update({ last_offered_at: new Date().toISOString() })
      .eq("id", rotationRoster[pick.index].id);
    if (stampErr) {
      console.error(`route_to_team: rotation stamp failed: ${stampErr.message}`);
    }
    return pick.agent;
  }

  // --- Legacy Rowboat memory path ------------------------------------------
  const template =
    Deno.env.get("ROWBOAT_CHAT_URL_TEMPLATE") ??
    "https://{businessId}.newcoworker.com/api/v1/{projectId}/chat";
  // Rowboat-facing bearer: a re-keyed VPS rejects the shared env token, so
  // resolve the tenant's confirmed per-tenant token (env fallback inside).
  const bearer = await resolveRowboatBearerForBusiness(supabase, run.business_id);
  const defaultProjectId = Deno.env.get("ROWBOAT_DEFAULT_PROJECT_ID") ?? "";
  const { data: cfgRow } = await supabase
    .from("business_configs")
    .select("rowboat_project_id")
    .eq("business_id", run.business_id)
    .maybeSingle();
  const cfg = cfgRow as { rowboat_project_id?: string | null } | null;
  const projectId =
    cfg?.rowboat_project_id && String(cfg.rowboat_project_id).length > 0
      ? String(cfg.rowboat_project_id)
      : defaultProjectId;
  let rowboatLabel: string | null = null;
  let rowboatProject: string | null = null;
  try {
    rowboatLabel = tenantHostLabel(run.business_id);
    rowboatProject = rowboatProjectLabel(projectId);
  } catch {
    // An id that cannot go in a URL is the same as Rowboat not configured:
    // the legacy path falls back to the owner below.
  }
  if (!projectId || !bearer || !rowboatLabel || !rowboatProject) {
    console.error("route_to_team: Rowboat not configured; falling back to owner");
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_rowboat_not_configured",
      message: "route_to_team: Rowboat not configured; falling back to owner",
      payload: { run_id: run.id, flow_id: run.flow_id }
    });
    return null;
  }
  const chatUrl = template
    .replace(/\{businessId\}/g, rowboatLabel)
    .replace(/\{projectId\}/g, rowboatProject);

  const lead = {
    name: typeof scope.vars.lead_name === "string" ? scope.vars.lead_name : "",
    phone: typeof scope.vars.lead_phone === "string" ? scope.vars.lead_phone : "",
    location: typeof scope.vars.location === "string" ? scope.vars.location : "",
    price: typeof scope.vars.price === "string" ? scope.vars.price : "",
    type: typeof scope.vars.lead_type === "string" ? scope.vars.lead_type : ""
  };
  // NOTE: a pinned step never reaches this legacy path, the pin guard above
  // either restricted the roster or already returned the owner fallback, so
  // the model can never be asked to (mis)pick a pinned lead's agent.
  // Real-estate / mortgage tenants keep the original "real-estate lead" wording
  // (no behavior change for existing prod businesses); every other industry
  // gets the neutral phrasing.
  const { data: bizTypeRow } = await supabase
    .from("businesses")
    .select("business_type")
    .eq("id", run.business_id)
    .maybeSingle();
  const businessType = (bizTypeRow as { business_type?: string | null } | null)?.business_type ?? null;
  const isHousingBusiness =
    businessType === "real_estate" || businessType === "mortgage_brokerage";
  const leadDescriptor = isHousingBusiness ? "new real-estate lead" : "new lead";
  const preamble = [
    `You are routing a ${leadDescriptor} to your team.`,
    "Pick the single NEXT team agent to offer this lead to, using the team",
    "roster and rotation rules in your memory.",
    "Do NOT pick any agent whose phone is in the alreadyTried list.",
    "Reply with ONLY a compact JSON object and nothing else: either",
    '{"name":"<agent name>","phone":"<E.164 phone>"} for the next agent, or',
    '{"none":true} if every eligible agent has already been tried.'
  ].join(" ");
  const userText = JSON.stringify({ lead, alreadyTried: tried });

  try {
    const res = await callRowboatChatOnce({
      chatUrl,
      bearer,
      userText,
      conversationId: null,
      state: null,
      timeoutMs: ROWBOAT_ROUTE_TIMEOUT_MS,
      customerPreamble: preamble
    });
    // The legacy agent-pick is a billed Gemini turn on the tenant's Rowboat,
    // meter it into the shared pool (not gated: routing a live lead must not
    // be blocked by the fuse; it just counts toward it).
    await meterAiFlowSpend(
      supabase,
      run,
      "route_pick",
      preamble.length + userText.length,
      res.reply.length
    );
    return parseRoutedAgent(res.reply);
  } catch (e) {
    throw new Error(
      `route_to_team: Rowboat next-agent call failed: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
}

/**
 * Send an agent-offer SMS. Unlike send_sms this never silently skips: the caller
 * has already screened opt-out, and a quota/Telnyx failure THROWS so the run
 * retries instead of stranding the lead. Reserves a quota slot and releases it
 * on failure.
 */
async function sendOfferSms(
  supabase: Supabase,
  run: RunRow,
  to: string,
  text: string,
  idempotencyKey: string,
  mediaUrls?: string[]
): Promise<void> {
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!cfg) throw new Error("route_to_team: Telnyx messaging is not configured");
  const body = prepareSmsBody(
    applyLeadAlertCategoryHeader(run.business_id, text, { idempotencyKey })
  );
  // An international teammate is reachable only through the text-only P2P
  // gateway, so an attached screenshot is dropped (the offer TEXT is the
  // actionable part; the screenshot is auxiliary context). Domestic
  // teammates keep the MMS.
  const effectiveMediaUrls = isInternationalSmsDestination(smsDestinationCountry(to))
    ? undefined
    : mediaUrls;
  // Units for the exact body/media Telnyx bills; the release below refunds
  // the same number.
  const reserveUnits =
    smsTextUnits(body, { mediaCount: effectiveMediaUrls?.length ?? 0 }) *
    smsDestinationMultiplier(smsDestinationCountry(to));
  const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
    "try_reserve_sms_outbound_slot",
    { p_business_id: run.business_id, p_text_units: reserveUnits, p_destination_e164: to }
  );
  if (reserveErr) throw new Error(`reserve slot: ${reserveErr.message}`);
  let reserve = reserveRaw as {
    ok?: boolean;
    reason?: string;
    source?: string;
    window_start?: string | null;
    charge_id?: string | null;
  } | null;
  if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
    const recovered = await recoverSmsReserve(supabase, run.business_id, reserveUnits, to);
    if (recovered?.ok) reserve = recovered;
  }
  if (!reserve?.ok) {
    if (reserve?.reason === "monthly_sms_limit") {
      await alertSmsCapOnce(
        supabase,
        run.business_id,
        "ai_flow_route_to_team",
        reserve?.window_start
      );
    }
    throw new Error(`route_to_team: outbound quota unavailable (${reserve?.reason ?? "quota"})`);
  }
  try {
    const send = await telnyxSendSms({
      apiKey: cfg.apiKey,
      messagingProfileId: cfg.profile,
      fromE164: cfg.from,
      toE164: to,
      text: body,
      mediaUrls: effectiveMediaUrls,
      idempotencyKey
    });
    if (!send.ok) {
      throw new Error(
        `route_to_team: ${telnyxSmsRejectedOperatorCopy({
          target: `the offer text to ${to}`,
          status: send.status,
          body: send.body
        })}`
      );
    }
    await logOutboundSms(supabase, run, {
      to,
      from: cfg.from || null,
      body,
      source: "agent_offer",
      telnyxMessageId: telnyxMessageIdFromBody(send.body)
    });
  } catch (e) {
    const { error } = await supabase.rpc("release_sms_outbound_slot", {
      p_business_id: run.business_id,
      p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
      p_text_units: reserveUnits,
      ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
    });
    if (error) console.error("release_sms_outbound_slot", error);
    throw e;
  }
}

/**
 * One-shot (per business per quota window) urgent owner alert when the SMS
 * cap blocks a send. `windowStart` is the window the reserve RPC refused in,
 * so the guard and the meter always agree on which window this is.
 */
/**
 * One synchronous SMS pack purchase, then a fresh reserve.
 *
 * Returns the new reserve when the pack (or one already in flight) unblocked
 * the send. Null means auto-reload cannot help, and the caller should alert
 * and stop the way it always has.
 */
async function recoverSmsReserve(
  supabase: Supabase,
  businessId: string,
  textUnits: number,
  destinationE164: string
): Promise<{ ok?: boolean; reason?: string; source?: string; window_start?: string | null } | null> {
  return retrySmsReserveAfterAutoReload({
    businessId,
    textUnits,
    destinationE164,
    rpc: (fn, args) => supabase.rpc(fn, args),
    appUrl: Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "",
    bearer: Deno.env.get("INTERNAL_CRON_SECRET") ?? ""
  });
}

async function alertSmsCapOnce(
  supabase: Supabase,
  businessId: string,
  surface: string,
  windowStart?: string | null
): Promise<void> {
  await sendCapAlertOnce(supabase, {
    businessId,
    kind: "sms_monthly",
    periodKey: smsCapPeriodKey(windowStart),
    notifyUrl: `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/notifications`,
    bearer: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    payload: { surface }
  });
}

/**
 * Explanation appended to a cap-fallback email, mirroring the
 * owner_notify_fallback note in the notifications function.
 */
const MONTHLY_SMS_LIMIT_FALLBACK_NOTE =
  "This came by email because your monthly SMS limit has been reached. Buy an SMS pack from Billing to resume text alerts.";

/**
 * Email one alert text to a teammate whose SMS was refused at the monthly
 * cap. Best-effort via Resend; false means no mail went out and the caller
 * should fall back to the owner-notify route instead.
 */
async function emailTeammateAlert(args: { toEmail: string; text: string }): Promise<boolean> {
  const resendKey = Deno.env.get("RESEND_API_KEY") ?? "";
  if (!resendKey) return false;
  const from = Deno.env.get("MAILER_EMAIL")?.trim() || "New Coworker <contact@newcoworker.com>";
  const result = await sendAdminAlertEmail(
    fetch,
    { to: args.toEmail, from, resendKey },
    { subject: "New Coworker alert", text: args.text }
  );
  return result === "sent";
}

/**
 * Stable per-send fallback step index for `sendOwnerNotifyFallback` dedupe
 * in sends that carry no step index (route_to_team owner SMS, warm-call
 * failure notices). The idempotency key already uniquely identifies the
 * send within the run, so its hash keeps per-send dedupe without threading
 * an index through a dozen call sites. FNV-1a, non-negative.
 */
function fallbackStepIndexFor(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return Math.abs(hash);
}

/**
 * Route an owner SMS that the monthly cap refused through the email
 * fallback. Returns true when the content reached the owner by email.
 * Never throws: callers decide whether a failed post fails the run.
 */
async function emailOwnerSmsFallback(
  supabase: Supabase,
  run: RunRow,
  stepIndex: number,
  message: string,
  phone: string | null
): Promise<boolean> {
  const result = await sendOwnerNotifyFallback(supabase, {
    businessId: run.business_id,
    runId: run.id,
    stepIndex,
    message,
    reason: "monthly_sms_limit",
    phone,
    detail: null,
    notifyUrl: `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/notifications`,
    bearer: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  });
  return result !== "post_failed";
}

/**
 * Send an owner-facing SMS (claim notice / roster-exhausted fallback) to the
 * configured forward number. No-op when the owner has no forward number set,
 * there is nowhere to route, so we log rather than throw and stall the run.
 */
/** Owner-direct nudge cadence: first reminder at 10 min, final at 30 min. */
const OWNER_DIRECT_NUDGE_1_MINUTES = 10;
const OWNER_DIRECT_NUDGE_2_MINUTES = 30;

/** The owner's SMS forward number (business_telnyx_settings), or null. */
async function ownerForwardE164(supabase: Supabase, businessId: string): Promise<string | null> {
  const { data } = await supabase
    .from("business_telnyx_settings")
    .select("forward_to_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const forward = (data as { forward_to_e164?: string | null } | null)?.forward_to_e164 ?? "";
  return forward.trim() || null;
}

/**
 * Resume an owner-direct nudge park (routing.owner_direct): the ONLY events
 * that can arrive are the owner's reply ("1" ack via the claim path, "2" via
 * the reject path) or a nudge timeout from the escalation sweep. A reply,
 * any reply, acknowledges the alert and stops the reminders; claimed_agent
 * stays "none" throughout (the owner acking is NOT a teammate claim, so
 * claim-gated later steps still skip). Timeouts send the 10-minute reminder
 * (re-park for 20 more) and then the 30-minute final reminder, after which
 * the flow simply continues.
 */
async function ownerDirectResume(
  supabase: Supabase,
  run: RunRow,
  scope: Scope,
  action: Extract<StepAction, { kind: "route_to_team" }>,
  routing: OfferRouting
): Promise<StepOutcome> {
  const event = routing.last_event;
  const isLate = routing.late_claim === true;
  const forward = typeof routing.offered === "string" ? routing.offered : "";
  delete routing.last_event;
  delete routing.reply_from;
  delete routing.pass_reason;
  delete routing.claim_timeframe;
  delete routing.late_claim;

  const finalize = (): void => {
    delete routing.offered;
    delete routing.offered_name;
    // Without step_index the late-claim matcher skips this run entirely, so
    // a stray owner "1" hours later can never re-open it as a "claim".
    delete routing.step_index;
    routing.owner_direct_done = true;
  };

  if (event === "claim" || event === "reject") {
    finalize();
    appendActionTaken(scope, "owner acknowledged the high-value alert, reminders stopped");
    await telemetryRecord(supabase, "ai_flow_owner_direct_ack", {
      run_id: run.id,
      business_id: run.business_id,
      via: event
    });
    return {
      kind: "ok",
      result: { routed: "owner_direct", acked: true },
      // A "1" that arrives AFTER the park finished re-opens the run via the
      // late-claim rewind; ack it without replaying the steps after the
      // route step (they already ran).
      ...(isLate ? { endRun: true } : {})
    };
  }

  // Timeout: send the next reminder, or finish after the final one.
  const alertBody = action.ownerDirectTemplate
    ? nameLiveHandoffTeammate(
        renderTemplate(action.ownerDirectTemplate, scope, { collapseEmpty: true }),
        scope.vars,
        action.ownerDirectTemplate
      )
    : "";
  const nudges = typeof routing.owner_nudges === "number" ? routing.owner_nudges : 0;
  if (nudges === 0 && forward) {
    routing.owner_nudges = 1;
    routing.offered = forward; // keep the reply match key across the re-park
    return {
      kind: "pause_agent",
      e164: forward,
      respondByMs: (OWNER_DIRECT_NUDGE_2_MINUTES - OWNER_DIRECT_NUDGE_1_MINUTES) * 60_000,
      offerText: ownerDirectNudgeText(alertBody, OWNER_DIRECT_NUDGE_1_MINUTES, false),
      idempotencyKey: `aiflow-owner-nudge-1:${run.id}`,
      operational: true
    };
  }
  finalize();
  if (forward) {
    await sendOwnerSms(
      supabase,
      run,
      ownerDirectNudgeText(alertBody, OWNER_DIRECT_NUDGE_2_MINUTES, true),
      `aiflow-owner-nudge-2:${run.id}`
    );
  }
  appendActionTaken(scope, "owner did not acknowledge the high-value alert after two reminders");
  await telemetryRecord(supabase, "ai_flow_owner_direct_nudges_exhausted", {
    run_id: run.id,
    business_id: run.business_id
  });
  return { kind: "ok", result: { routed: "owner_direct", nudges: 2 } };
}

async function sendOwnerSms(
  supabase: Supabase,
  run: RunRow,
  text: string,
  idempotencyKey: string,
  mediaUrls?: string[]
): Promise<void> {
  const { data: settingsRow } = await supabase
    .from("business_telnyx_settings")
    .select("forward_to_e164")
    .eq("business_id", run.business_id)
    .maybeSingle();
  const forward = (settingsRow as { forward_to_e164?: string | null } | null)?.forward_to_e164 ?? "";
  const cfg = await messagingConfig(supabase, run.business_id);
  if (!forward || !cfg) {
    console.error("route_to_team: owner forward not configured; cannot notify owner");
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_owner_forward_missing",
      message: "Owner SMS skipped: no forward number / Telnyx messaging configured",
      payload: { run_id: run.id, flow_id: run.flow_id }
    });
    return;
  }
  const alertText = await decorateOwnerAlertText(supabase, run, text);
  const body = prepareSmsBody(
    applyLeadAlertCategoryHeader(run.business_id, `[AiFlow] ${alertText}`, { idempotencyKey })
  );
  // Quota-reserved owner traffic: refused at the monthly cap, with the
  // content falling back to email. The idempotency key already uniquely
  // identifies this send within the run, so its hash is the fallback
  // step index (this helper carries no step index of its own).
  // Media only when a caller opted in (ownerDirectAttachScreenshots);
  // every other owner text stays text-only. International forward numbers
  // drop the images, same rule as the other screenshot sends.
  const ownerMedia = mediaUrls ? domesticMmsUrls(forward, mediaUrls) : undefined;
  const send = await sendQuotaReservedSms(supabase, run.business_id, {
    apiKey: cfg.apiKey,
    messagingProfileId: cfg.profile,
    fromE164: cfg.from,
    toE164: forward,
    text: body,
    idempotencyKey,
    ...(ownerMedia ? { mediaUrls: ownerMedia } : {})
  }, { surface: "route_to_team_owner" });
  if (send.capped) {
    const emailed = await emailOwnerSmsFallback(
      supabase,
      run,
      fallbackStepIndexFor(idempotencyKey),
      body,
      forward
    );
    if (!emailed) throw new Error("route_to_team owner email fallback post failed (monthly_sms_limit)");
    return;
  }
  if (!send.ok) throw new Error(`route_to_team owner sms telnyx ${send.status}`);
  await logOutboundSms(supabase, run, {
    to: forward,
    from: cfg.from || null,
    body,
    source: "owner_notify",
    telnyxMessageId: telnyxMessageIdFromBody(send.body)
  });
}

/**
 * Claim-outcome email (route_to_team.claimedNotifyEmail): the email twin of
 * the claimed/unclaimed owner SMS, sent at CLAIM FINALIZATION so it also
 * covers LATE claims ("1" up to 24h after the offer lapsed) and "86"
 * releases, which never replay post-route steps and therefore can never be
 * reported by a flow-authored send_email step. Best-effort by design: the
 * claim/release is already durable, so a transport hiccup logs a warning
 * instead of failing (and replaying) the finalization.
 */
const standingFieldsByRun = new WeakMap<
  RunRow,
  Promise<Awaited<ReturnType<typeof readStandingAlertFields>>>
>();

function liveRunVars(run: RunRow): Record<string, unknown> {
  const vars = run.context?.vars;
  if (vars && typeof vars === "object") return vars as Record<string, unknown>;
  const created: Record<string, unknown> = {};
  run.context.vars = created;
  return created;
}

/** Lead type and address on every owner alert. Preferences add the extra lines. */
async function decorateOwnerAlertText(
  supabase: Supabase,
  run: RunRow,
  text: string,
  opts?: { stamp?: boolean }
): Promise<string> {
  let pending = standingFieldsByRun.get(run);
  if (!pending) {
    pending = readStandingAlertFields(supabase, run.business_id).catch(() => []);
    standingFieldsByRun.set(run, pending);
  }
  const fields = await pending;
  const vars = liveRunVars(run);
  // omitUnknownLeadType: a batch run with no lead context at all (a weekly
  // portal sweep) must not gain a "Lead type: Unknown" line it never asked
  // for; a real lead run still has a lead var and keeps it.
  const body = guardOwnerFacingAlertText(
    applyStandardLeadHeader(text, vars, {
      extraFields: fields,
      omitUnknownLeadType: true
    })
  );
  if (opts?.stamp !== false) stampOwnerAlert(vars, body);
  return body;
}

/**
 * Substitute a call summary for `customer_called` before any channel sends,
 * and wait when the voice pipeline has not written it yet. Other owner
 * strings (claim mail, route offers) go through decorateOwnerAlertText,
 * which still rewrites a leftover reason code to a plain sentence.
 */
async function renderOwnerAlert(
  supabase: Supabase,
  run: RunRow,
  message: string,
  opts?: { stamp?: boolean; phone?: string }
): Promise<{ kind: "text"; text: string } | { kind: "wait"; wait: StepOutcome }> {
  const trigger = asRecord(run.context?.trigger);
  const prepared = await prepareOwnerAlertMessage(supabase, {
    businessId: run.business_id,
    vars: liveRunVars(run),
    phone: opts?.phone,
    from: trigger.from,
    message,
    skipLookup: isTestModeTrigger(trigger)
  });
  if (prepared.kind === "wait") {
    return {
      kind: "wait",
      wait: {
        kind: "defer",
        resumeAtMs: prepared.resumeAtMs,
        reason: "call_summary_pending",
        event: "ai_flow_owner_alert_awaiting_call_summary"
      }
    };
  }
  return {
    kind: "text",
    text: await decorateOwnerAlertText(supabase, run, prepared.text, opts)
  };
}

async function maybeSendStreetAddressFollowUp(
  supabase: Supabase,
  run: RunRow,
  scope: Scope
): Promise<void> {
  if (scope.testMode) return;
  if (!shouldSendStreetAddressFollowUp(scope.vars)) return;
  const street = readLeadAddress(scope.vars);
  const shownBefore = scope.vars.__owner_alert_address;
  try {
    await sendOwnerSms(
      supabase,
      run,
      streetAddressFollowUpText(scope.vars),
      streetFollowUpIdempotencyKey(run.id, street)
    );
    scope.vars.__owner_street_followup_sent = street;
  } catch (err) {
    restoreShownOwnerAddress(scope.vars, shownBefore);
    console.error("ai-flow street address follow-up failed", err);
  }
}

async function sendClaimOutcomeEmail(
  supabase: Supabase,
  run: RunRow,
  args: { to: string; subject: string; body: string; idempotencyKey: string }
): Promise<void> {
  args = {
    ...args,
    body: await decorateOwnerAlertText(supabase, run, args.body)
  };
  try {
    const apiKey = Deno.env.get("RESEND_API_KEY") ?? "";
    if (!apiKey) {
      console.error("route_to_team claim email skipped: RESEND_API_KEY is not configured");
      return;
    }
    // Same identity rule as flow send_email: always FROM the tenant's own AI
    // mailbox, never the platform identity.
    const mailbox = await ensureMailboxIdentity(supabase, run.business_id);
    const res = await fetch(`${resendApiBase()}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        // Mirrors the Telnyx idempotency keys so a retried finalization never
        // double-emails.
        "Idempotency-Key": args.idempotencyKey
      },
      body: JSON.stringify({
        from: mailbox.from,
        to: args.to,
        reply_to: mailbox.address,
        subject: args.subject,
        text: args.body
      })
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`resend ${res.status}: ${body.slice(0, 200)}`);
    }
    let emailId: string | null = null;
    try {
      emailId = ((await res.json()) as { id?: string })?.id ?? null;
    } catch {
      emailId = null;
    }
    await logFlowEmail(supabase, run, {
      to: args.to,
      from: mailbox.from,
      subject: args.subject,
      body: args.body,
      source: "tenant_mailbox_outbound",
      providerMessageId: emailId
    });
  } catch (e) {
    console.error("route_to_team claim email failed", e);
    await systemLog(supabase, {
      businessId: run.business_id,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_claim_email_failed",
      message: `claim-outcome email failed: ${e instanceof Error ? e.message : String(e)}`,
      payload: { run_id: run.id, flow_id: run.flow_id, to: args.to }
    });
  }
}

/**
 * Best-effort lead label for claim-email subjects: the flows' extraction
 * vars when they resolved ("none" is an extraction miss, not a name), else
 * the generic "this lead".
 */
function claimEmailLeadLabel(scope: Scope): string {
  for (const key of ["lead_name", "lead_first_name"]) {
    const v = scope.vars[key];
    if (typeof v === "string") {
      const t = v.trim();
      if (t && t.toLowerCase() !== "none") return t;
    }
  }
  return "this lead";
}

// --- persistence helpers -----------------------------------------------------

/**
 * Persist one step transition to `ai_flow_run_steps` and mirror it to
 * `system_logs`.
 *
 * `terminal` only matters when `status` is "failed", and it is what keeps the
 * fleet-wide error panel honest. Most step failures are TRANSIENT: the worker
 * re-queues the run and the next attempt succeeds, so logging them at `error`
 * filled the admin dashboard with 15 rows about runs that finished fine. A
 * failure earns `error` only when it actually ends the run: either the planner
 * returned a hard fail (`outcome.kind === "fail"`, with failRun on the next
 * line) or the transient-retry budget is spent. Everything else is `warn`,
 * which the fleet panel filters out (`listSystemLogErrorsAll` selects
 * level="error") while the per-business admin page still shows it (it fetches
 * minLevel "warn"). Same shape the sms-inbound-worker already uses, and it
 * makes this consistent with `ai_flow_run_retry`, which was already `warn`.
 */
async function recordStep(
  supabase: Supabase,
  run: RunRow,
  index: number,
  step: FlowStep,
  status: string,
  result?: Record<string, unknown>,
  error?: string,
  terminal = true,
  logLevel?: SystemLogLevel
): Promise<void> {
  const { error: upErr } = await supabase.from("ai_flow_run_steps").upsert(
    {
      run_id: run.id,
      business_id: run.business_id,
      step_index: index,
      step_type: step.type,
      status,
      result: result ?? null,
      error: error ?? null,
      updated_at: new Date().toISOString()
    },
    { onConflict: "run_id,step_index" }
  );
  if (upErr) console.error("ai_flow_run_steps upsert", upErr);
  if (status === "done") {
    const to = step.type === "send_sms" ? step.to : undefined;
    const trigger = run.context.trigger;
    const mark = clinicSheetMarkTarget(
      trigger && typeof trigger === "object" ? (trigger as Record<string, unknown>) : {},
      { type: step.type, ...(typeof to === "string" ? { to } : {}) }
    );
    if (mark) {
      const base = (
        Deno.env.get("AIFLOW_PLATFORM_URL") ??
        Deno.env.get("NEXT_PUBLIC_APP_URL") ??
        ""
      );
      void postClinicSheetMark({
        baseUrl: base,
        secret: Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
        body: mark
      });
    }
  }
  // Every step transition lands in system_logs so the admin view can replay a
  // run without joining tables: run-ending failures are errors, retryable ones
  // warnings, parked steps info, everything else debug-level trace. If the
  // durable ai_flow_run_steps upsert failed, escalate to error regardless (that
  // is a persistence bug, not a flow outcome) and carry the upsert failure in
  // the payload so the trace can't silently diverge from what the run table
  // actually shows.
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: upErr
      ? "error"
      : (logLevel ?? stepLogLevel(status, { terminal, persistFailed: false })),
    event: `ai_flow_step_${status}`,
    message: error ?? `${step.type} step ${status}`,
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      step_index: index,
      step_type: step.type,
      attempt: run.attempt_count,
      // Only meaningful on a failure, and the field the panel's absence of a
      // row should be readable against: false = the worker is re-queueing.
      ...(status === "failed" ? { terminal } : {}),
      ...(result ? { result } : {}),
      ...(upErr ? { step_row_persist_error: upErr.message } : {})
    }
  });
}

/**
 * Persist a run-state patch. THROWS on failure so the caller (executeRun) does
 * not march on assuming a current_step/context/status write landed, a swallowed
 * error here desyncs the run from its real progress and fights stale-run reclaim.
 * A thrown error propagates to handleRunThrow, which re-queues for retry. The
 * terminal/recovery callers (failRun, handleRunThrow) wrap this best-effort so a
 * persistence failure there can never crash the worker loop.
 */
async function updateRun(
  supabase: Supabase,
  id: string,
  patch: Record<string, unknown>
): Promise<boolean> {
  // `.neq(status, canceled)`: an owner "Stop this run" is terminal the moment
  // it lands. A worker mid-execution (or a late park/retry/terminal persist)
  // must never resurrect or overwrite a canceled run. Returns whether a row
  // actually matched, FALSE means the run was canceled underneath us, and a
  // caller about to perform post-persist side effects (the approval-prompt /
  // agent-offer sends) must bail instead of messaging on a stopped run.
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .neq("status", "canceled")
    .select("id");
  if (error) throw new Error(`ai_flow_runs update: ${error.message}`);
  return ((data as unknown[] | null)?.length ?? 0) > 0;
}

async function failRun(
  supabase: Supabase,
  run: RunRow,
  error: string,
  scope?: Scope,
  approval?: Record<string, unknown>,
  routing?: Record<string, unknown>,
  logLevel: SystemLogLevel = "error",
  skipGenericAlert = false
): Promise<void> {
  // Best-effort terminal write; if it fails, stale-run reclaim recovers the run.
  try {
    await updateRun(supabase, run.id, {
      status: "failed",
      last_error: error.slice(0, 2000),
      claimed_at: null,
      ...(scope && approval ? { context: buildContext(scope, approval, routing) } : {})
    });
  } catch (e) {
    console.error("failRun updateRun", e);
  }
  await telemetryRecord(supabase, "ai_flow_run_failed", {
    run_id: run.id,
    business_id: run.business_id,
    error: error.slice(0, 300)
  });
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: logLevel,
    event: "ai_flow_run_failed",
    message: error,
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      step_index: run.current_step,
      attempt: run.attempt_count
    }
  });
  // Opt-in owner alert (aiflow_failure_alerts, default OFF): a dead-lettered
  // lead-intake run is a lead that arrived and got silence, tell the owner
  // when they've asked to hear about it. Best-effort; scope (when the caller
  // had one) carries fresher vars than the persisted context.
  // A claim-by-hand page already told the owner what to do. The generic
  // opt-in alert would be a second text about the same dead run.
  if (logLevel !== "error" || skipGenericAlert) return;
  const ctx = run.context ?? {};
  await sendAiflowFailureAlert(supabase, {
    businessId: run.business_id,
    runId: run.id,
    flowId: run.flow_id,
    trigger: (scope?.trigger ?? (ctx as { trigger?: Record<string, unknown> }).trigger) ?? null,
    vars: (scope?.vars ?? (ctx as { vars?: Record<string, unknown> }).vars) ?? null,
    error,
    notifyUrl: `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/notifications`,
    bearer: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  });
}

/**
 * Transient throw → re-queue until the ERROR retry budget is exhausted, then
 * dead-letter. Keyed off error_retry_count, NOT attempt_count: attempt_count
 * is bumped on every claim, including benign re-claims (route_to_team offer
 * escalations, approval resumes, quiet-hour deferrals), so using it here let a
 * healthy multi-agent routing run eat the whole retry budget without a single
 * error.
 */
async function handleRunThrow(supabase: Supabase, run: RunRow, e: unknown): Promise<void> {
  const message = e instanceof Error ? e.message : String(e);
  const retries = run.error_retry_count ?? 0;
  if (retries >= MAX_ATTEMPTS) {
    const claimAlertSent =
      e instanceof Error && (e as Error & { claimAlertSent?: boolean }).claimAlertSent === true;
    await failRun(
      supabase,
      run,
      `max retries: ${message}`,
      undefined,
      undefined,
      undefined,
      "error",
      claimAlertSent
    );
    return;
  }
  // Best-effort re-queue; if it fails, stale-run reclaim recovers the run.
  try {
    await updateRun(supabase, run.id, {
      status: "queued",
      last_error: message.slice(0, 2000),
      error_retry_count: retries + 1,
      claimed_at: null
    });
  } catch (e) {
    console.error("handleRunThrow updateRun", e);
  }
  await telemetryRecord(supabase, "ai_flow_run_retry", {
    run_id: run.id,
    business_id: run.business_id,
    retry: retries + 1,
    error: message.slice(0, 300)
  });
  await systemLog(supabase, {
    businessId: run.business_id,
    source: "aiflow",
    level: "warn",
    event: "ai_flow_run_retry",
    message,
    payload: {
      run_id: run.id,
      flow_id: run.flow_id,
      step_index: run.current_step,
      retry: retries + 1,
      max_retries: MAX_ATTEMPTS
    }
  });
}

// --- non-SMS trigger sources ---------------------------------------------------

/**
 * Schedule sweep: enqueue a run for every enabled schedule-triggered flow that
 * is due this tick. Exactly-once per occurrence via dedupe_key (the unique
 * (flow_id, dedupe_key) index turns repeat ticks inside the due window into
 * benign 23505s). Never throws, a bad flow just logs and is skipped.
 */
async function enqueueDueScheduledRuns(supabase: Supabase): Promise<void> {
  try {
    // Paged listing so a fleet with many scheduled flows never silently
    // skips the ones past an arbitrary limit.
    const PAGE = 200;
    const rows: { id: string; business_id: string; definition: unknown }[] = [];
    for (let offset = 0; ; offset += PAGE) {
      // Primary schedule trigger OR any flow carrying an additional-triggers
      // array (rare; the code below picks out its schedule members).
      const { data, error } = await supabase
        .from("ai_flows")
        .select("id, business_id, definition")
        .eq("enabled", true)
        .is("deleted_at", null)
        .or("definition->trigger->>channel.eq.schedule,definition->triggers.not.is.null")
        .order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) {
        console.error("schedule sweep list", error);
        // A later page failing must not discard the flows already listed,
        // sweep those now; the next tick retries the full listing (dedupe
        // keys make any overlap benign).
        if (rows.length === 0) return;
        break;
      }
      const batch = (data ?? []) as typeof rows;
      rows.push(...batch);
      if (batch.length < PAGE) break;
    }
    const nowMs = Date.now();
    for (const row of rows) {
      if (!isExecutableDefinition(row.definition)) continue;
      const triggers = flowTriggers(row.definition);
      for (let ti = 0; ti < triggers.length; ti++) {
        const trig = triggers[ti];
        if (trig.channel !== "schedule") continue;
        const due = scheduleDue(nowMs, trig);
        if (!due) continue;
        // Extra triggers suffix their index into the dedupe key so two
        // schedules in one flow due the same minute both enqueue; the primary
        // keeps the legacy key so pre-multi-trigger occurrences stay deduped.
        const dedupeKey = ti === 0 ? `sched:${due.key}` : `sched:${due.key}:t${ti}`;
        const { error: insErr } = await supabase.from("ai_flow_runs").insert({
          flow_id: row.id,
          business_id: row.business_id,
          status: "queued",
          context: {
            trigger: {
              channel: "schedule",
              scheduled_for: due.scheduledForIso,
              url: null,
              windowText: "",
              from: ""
            }
          },
          current_step: 0,
          dedupe_key: dedupeKey
        });
        // 23505 = this occurrence is already enqueued (earlier tick), expected.
        if (insErr && (insErr as { code?: string }).code !== "23505") {
          console.error("schedule enqueue", insErr);
          continue;
        }
        if (!insErr) {
          await telemetryRecord(supabase, "ai_flow_run_enqueued_schedule", {
            business_id: row.business_id,
            flow_id: row.id,
            scheduled_for: due.scheduledForIso
          });
          await systemLog(supabase, {
            businessId: row.business_id,
            source: "aiflow",
            level: "info",
            event: "ai_flow_run_enqueued_schedule",
            message: `Scheduled run enqueued (${due.scheduledForIso})`,
            payload: { flow_id: row.id, dedupe_key: dedupeKey }
          });
        }
      }
    }
  } catch (e) {
    console.error("enqueueDueScheduledRuns", e);
  }
}

/**
 * Birthday-trigger sweep: for every enabled flow with a `birthday` trigger,
 * fire once per contact per year when the local date (trigger timezone,
 * default business timezone) matches the contact's stored birthday and the
 * local time has reached the trigger's send time. Exactly-once via the
 * `bday:<contactId>:<year>` dedupe key. Failure-isolated like the schedule
 * sweep, never throws.
 */
async function enqueueDueBirthdayRuns(supabase: Supabase): Promise<void> {
  try {
    const PAGE = 200;
    const rows: Array<{ id: string; business_id: string; definition: unknown }> = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await supabase
        .from("ai_flows")
        .select("id, business_id, definition")
        .eq("enabled", true)
        .is("deleted_at", null)
        .or("definition->trigger->>channel.eq.birthday,definition->triggers.not.is.null")
        .order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) {
        console.error("birthday sweep flow listing", error);
        if (rows.length === 0) return;
        break;
      }
      const batch = (data ?? []) as typeof rows;
      rows.push(...batch);
      if (batch.length < PAGE) break;
    }
    type BirthdayFlow = {
      id: string;
      business_id: string;
      ti: number;
      time?: string;
      timezone?: string;
      conditions: import("../_shared/ai_flows/types.ts").TriggerCondition[];
      /** definition.drip stagger, when configured. */
      dripIntervalMinutes?: number;
      timeWindow?: import("../_shared/ai_flows/types.ts").FlowTimeWindow;
    };
    const flows: BirthdayFlow[] = [];
    for (const row of rows) {
      if (!isExecutableDefinition(row.definition)) continue;
      const triggers = flowTriggers(row.definition);
      for (let ti = 0; ti < triggers.length; ti++) {
        const trig = triggers[ti];
        if (trig.channel !== "birthday") continue;
        flows.push({
          id: row.id,
          business_id: row.business_id,
          ti,
          time: trig.time,
          timezone: trig.timezone,
          conditions: Array.isArray(trig.conditions) ? trig.conditions : [],
          ...(typeof row.definition.drip?.intervalMinutes === "number" &&
          row.definition.drip.intervalMinutes >= 1
            ? { dripIntervalMinutes: row.definition.drip.intervalMinutes }
            : {}),
          ...(row.definition.timeWindow ? { timeWindow: row.definition.timeWindow } : {})
        });
      }
    }
    if (flows.length === 0) return;

    const byBusiness = new Map<string, BirthdayFlow[]>();
    for (const f of flows) {
      byBusiness.set(f.business_id, [...(byBusiness.get(f.business_id) ?? []), f]);
    }
    const nowMs = Date.now();
    for (const [businessId, group] of byBusiness) {
      try {
        const { data: bizRow } = await supabase
          .from("businesses")
          .select("timezone")
          .eq("id", businessId)
          .maybeSingle();
        const businessTz =
          (bizRow as { timezone?: string | null } | null)?.timezone || "UTC";
        // Paged so a directory with many birthdays never silently stops at
        // one page; a later page failing keeps the contacts already listed.
        type BirthdayContact = {
          id: string;
          customer_e164: string;
          display_name: string | null;
          email: string | null;
          tags: string[] | null;
          birthday: string | null;
        };
        const CONTACT_PAGE = 500;
        const contacts: BirthdayContact[] = [];
        let contactListingFailed = false;
        for (let offset = 0; ; offset += CONTACT_PAGE) {
          const { data: contactData, error: contactErr } = await supabase
            .from("contacts")
            .select("id, customer_e164, display_name, email, tags, birthday")
            .eq("business_id", businessId)
            .not("birthday", "is", null)
            .order("id", { ascending: true })
            .range(offset, offset + CONTACT_PAGE - 1);
          if (contactErr) {
            console.error("birthday sweep contacts", contactErr);
            contactListingFailed = contacts.length === 0;
            break;
          }
          const batch = (contactData ?? []) as BirthdayContact[];
          contacts.push(...batch);
          if (batch.length < CONTACT_PAGE) break;
        }
        if (contactListingFailed || contacts.length === 0) continue;

        for (const flow of group) {
          const tz = flow.timezone || businessTz;
          // from_matches saved-person refs resolve ONCE per flow (not per
          // contact) to live identity values; a resolution failure fails
          // CLOSED for this flow only, mirrors the calendar poller.
          let refValues: ReadonlyMap<string, string[]> | undefined;
          if (flow.conditions.some((c) => c.type === "from_matches" && c.ref)) {
            try {
              refValues = await resolveFromMatchesRefValues(
                supabase,
                businessId,
                flow.conditions
              );
            } catch (e) {
              console.error("birthday sweep ref resolution", e);
              continue;
            }
          }
          // Drip pacing: same anchor as contact events and enqueueAiFlowRun
          // (queued step-0 drip markers only). Read once, then step forward
          // locally for each contact this pass. A read failure paces from
          // now and does not stamp a marker.
          let nextDripMs: number | null = null;
          let dripAnchorFailed = false;
          if (flow.dripIntervalMinutes !== undefined) {
            nextDripMs = nowMs;
            try {
              const anchor = await readDripAnchor(supabase, flow.id, businessId);
              nextDripMs = nextDripSlotMs({
                nowMs,
                intervalMs: flow.dripIntervalMinutes * 60_000,
                anchorMs: anchor.anchorMs,
                queuedCount: anchor.queuedCount,
                window: flow.timeWindow ?? null
              });
            } catch (e) {
              dripAnchorFailed = true;
              nextDripMs = null;
              console.error("birthday sweep drip", e);
            }
          }
          for (const contact of contacts) {
            if (!birthdayDue(contact.birthday, nowMs, tz, flow.time)) continue;
            const localYear = localYearIn(nowMs, tz);
            const age = contactAge(contact.birthday, localYear);
            const dedupeKey =
              flow.ti === 0
                ? birthdayDedupeKey(contact.id, localYear)
                : `${birthdayDedupeKey(contact.id, localYear)}:t${flow.ti}`;
            const windowText = [
              `event: birthday`,
              contact.display_name ? `name: ${contact.display_name}` : "",
              `phone: ${contact.customer_e164}`,
              contact.email ? `email: ${contact.email}` : "",
              (contact.tags ?? []).length > 0 ? `tags: ${(contact.tags ?? []).join(", ")}` : "",
              age !== null ? `age: ${age}` : ""
            ]
              .filter((l) => l.length > 0)
              .join("\n");
            // Trigger conditions run over the contact text (from = the
            // contact's phone); an empty list matches every birthday.
            if (flow.conditions.length > 0) {
              const res = evaluateSmsTrigger(
                { channel: "sms", conditions: flow.conditions },
                { messages: [{ text: windowText, from: contact.customer_e164, atMs: nowMs }] },
                refValues
              );
              if (!res.matched) continue;
            }
            const slotIso =
              nextDripMs !== null && !dripAnchorFailed
                ? new Date(nextDripMs).toISOString()
                : null;
            const { error: insErr } = await supabase.from("ai_flow_runs").insert({
              flow_id: flow.id,
              business_id: businessId,
              status: "queued",
              context: {
                trigger: {
                  channel: "birthday",
                  windowText,
                  url: null,
                  from: contact.customer_e164,
                  contact_name: contact.display_name ?? "",
                  ...(age !== null ? { age: String(age) } : {})
                },
                ...(slotIso ? { drip_slot_at: slotIso } : {})
              },
              current_step: 0,
              dedupe_key: dedupeKey,
              ...(slotIso ? { earliest_claim_at: slotIso } : {})
            });
            // 23505 = this year's firing already enqueued, expected.
            if (insErr && (insErr as { code?: string }).code !== "23505") {
              console.error("birthday enqueue", insErr);
              continue;
            }
            if (!insErr) {
              if (nextDripMs !== null && flow.dripIntervalMinutes !== undefined) {
                nextDripMs += flow.dripIntervalMinutes * 60_000;
              }
              await systemLog(supabase, {
                businessId,
                source: "aiflow",
                level: "info",
                event: "ai_flow_run_enqueued_birthday",
                message: `Birthday run enqueued for ${contact.display_name || contact.customer_e164}`,
                payload: { flow_id: flow.id, contact_id: contact.id, dedupe_key: dedupeKey }
              });
            }
          }
        }
      } catch (e) {
        console.error("birthday sweep business", e);
      }
    }
  } catch (e) {
    console.error("enqueueDueBirthdayRuns", e);
  }
}

/**
 * Place one outbound call via the telnyx-voice-originate Edge fn (same metering
 * as the manual "Place call"). Returns a normalized result. Never throws.
 * `blocked` distinguishes a budget refusal (200 { ok:false, error:"budget" })
 * from a hard failure so the ledger can record the right status.
 */
async function placeOutboundCall(
  supabaseUrl: string,
  bearer: string,
  body: {
    businessId: string;
    flowId: string;
    /** place_ai_call: fully-resolved per-call payload (see parsePlaceCallPayload). */
    call?: {
      toE164: string;
      persona?: string;
      contextNote?: string;
      voicemailScript?: string;
      noAnswerSummaryNote?: string;
      captureFields?: string[];
      notifyE164: string;
      transfer?: { toE164: string; preSmsBody?: string; agentName?: string };
      flowRun?: { runId: string; saveAs: string; marker: string; stepIndex: number };
    };
    /** warm_call: dial the owner, then the lead, and bridge. See parseWarmCallDialRequest. */
    warmCall?: {
      ownerE164: string;
      leadE164: string;
      leadFirst: string;
      ownerFirst: string;
      businessName: string;
      bookingUrl: string;
      followUpBody: string;
      runId: string;
      saveAs: string;
      marker: string;
      stepIndex: number;
    };
  }
): Promise<{
  ok: boolean;
  callControlId?: string;
  reason?: string;
  // Whether this occurrence is safe to dial again. True ONLY when originate
  // explicitly reports it never rang the callee (`dialed === false`: any
  // auth/validation/config refusal, the pre-dial budget block, or Telnyx
  // rejecting POST /v2/calls so no leg was created). Anything that already rang
  // the callee (post-dial budget refusal, session_persist_failed, lost call id)
  // or a no-response timeout is NOT retryable, or the same occurrence would
  // dial the callee again.
  retryable: boolean;
  /** originate's machine error code (e.g. "budget"), for caller branching. */
  errorCode?: string;
}> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), OUTBOUND_ORIGINATE_TIMEOUT_MS);
  try {
    const res = await fetch(
      `${supabaseUrl.replace(/\/$/, "")}/functions/v1/telnyx-voice-originate`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal
      }
    );
    const out = (await res.json().catch(() => null)) as
      | { ok?: boolean; error?: string; reason?: string; callControlId?: string; dialed?: boolean }
      | null;
    if (res.ok && out?.ok) return { ok: true, callControlId: out.callControlId, retryable: false };
    // Retry ONLY when originate explicitly reports it never dialed the callee,
    // and the refusal is not a permanent bad number (10010).
    return {
      ok: false,
      reason: out?.reason ?? out?.error ?? `http_${res.status}`,
      errorCode: out?.error,
      retryable: originateAttemptRetryable(out)
    };
  } catch (e) {
    // No response: a dial MAY have gone through, never retry (could double-dial).
    console.error("placeOutboundCall", e);
    return { ok: false, reason: "originate_unreachable", errorCode: "originate_unreachable", retryable: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Outbound-voice schedule sweep: place a call for every enabled OUTBOUND voice
 * flow whose trigger carries a schedule and is due this tick. Outbound voice
 * flows never enqueue an ai_flow_run (the batch engine has no outbound_call
 * processor), so exactly-once is enforced by the voice_outbound_dial_log ledger
 * (unique flow_id, dedupe_key): insert the occurrence row FIRST (a 23505 means
 * "already dialed this occurrence" → skip), then call telnyx-voice-originate,
 * which runs the same pre-dial probe + post-dial reserve metering as the manual
 * "Place call". Never throws, a bad flow logs and is skipped.
 */
async function enqueueDueOutboundCalls(
  supabase: Supabase,
  supabaseUrl: string,
  bearer: string
): Promise<void> {
  try {
    const PAGE = 200;
    const rows: { id: string; business_id: string; definition: unknown }[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await supabase
        .from("ai_flows")
        .select("id, business_id, definition")
        .eq("enabled", true)
        .is("deleted_at", null)
        .eq("definition->trigger->>channel", "voice")
        .eq("definition->trigger->>direction", "outbound")
        .order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) {
        console.error("outbound sweep list", error);
        if (rows.length === 0) return;
        break;
      }
      const batch = (data ?? []) as typeof rows;
      rows.push(...batch);
      if (batch.length < PAGE) break;
    }
    const nowMs = Date.now();
    for (const row of rows) {
      const def = row.definition as { trigger?: Record<string, unknown> } | null;
      const trig = def?.trigger;
      if (!trig || trig.channel !== "voice" || trig.direction !== "outbound") continue;
      // Only SCHEDULED outbound flows participate; manual-only flows carry no
      // schedule fields and are placed via the "Place call" button.
      const hasSchedule =
        typeof trig.everyMinutes === "number" ||
        (typeof trig.time === "string" && typeof trig.timezone === "string");
      if (!hasSchedule) continue;
      const due = scheduleDue(nowMs, trig as ScheduleConfig);
      if (!due) continue;

      // Standard+ gate before the dial ledger (same as place_ai_call).
      const { data: bizRow, error: bizErr } = await supabase
        .from("businesses")
        .select("tier")
        .eq("id", row.business_id)
        .maybeSingle();
      if (bizErr) {
        console.error("outbound sweep tier lookup", bizErr);
        continue;
      }
      if (!outboundAiCallsAllowedForTier((bizRow as { tier?: string } | null)?.tier)) {
        continue;
      }

      const dedupeKey = `osched:${due.key}`;
      const { error: insErr } = await supabase.from("voice_outbound_dial_log").insert({
        flow_id: row.id,
        business_id: row.business_id,
        dedupe_key: dedupeKey,
        status: "placed"
      });
      if (insErr) {
        // 23505 = this occurrence was already dialed on an earlier tick, expected.
        if ((insErr as { code?: string }).code !== "23505") {
          console.error("outbound sweep ledger insert", insErr);
        }
        continue;
      }

      const result = await placeOutboundCall(supabaseUrl, bearer, {
        businessId: row.business_id,
        flowId: row.id
      });

      // The pre-inserted row is a dedupe LOCK that prevents overlapping ticks
      // from double-dialing. Resolve it by outcome:
      //   - placed (ok): keep the row terminal (at-most-once for a real call).
      //   - failed AFTER a dial / ambiguous no-response: keep it terminal, the
      //     callee was (or may have been) rung, so retrying would dial again.
      //   - failed BEFORE any dial (originate reports dialed:false, a config/
      //     validation refusal, the pre-dial budget block, or Telnyx rejecting
      //     the dial so no leg exists): RELEASE the lock (delete the row) so a
      //     later tick retries this occurrence within its window. Budget blocks
      //     re-probe cheaply (the pre-dial check refuses without dialing), so
      //     this never rings the callee until budget frees; post-dial failures
      //     keep the lock and are not retried.
      const retryable = !result.ok && result.retryable;
      const unreachable = result.errorCode === NUMBER_NOT_REACHABLE_ERROR;
      if (retryable) {
        const { error: delErr } = await supabase
          .from("voice_outbound_dial_log")
          .delete()
          .eq("flow_id", row.id)
          .eq("dedupe_key", dedupeKey);
        if (delErr) console.error("outbound sweep ledger release", delErr);
      } else {
        const finalStatus = result.ok ? "placed" : unreachable ? "blocked" : "failed";
        const { error: updErr } = await supabase
          .from("voice_outbound_dial_log")
          .update({
            status: finalStatus,
            call_control_id: result.callControlId ?? null,
            reason: result.ok ? null : result.reason ?? null
          })
          .eq("flow_id", row.id)
          .eq("dedupe_key", dedupeKey);
        if (updErr) console.error("outbound sweep ledger update", updErr);
      }

      await telemetryRecord(supabase, "ai_flow_outbound_call_swept", {
        business_id: row.business_id,
        flow_id: row.id,
        scheduled_for: due.scheduledForIso,
        status: result.ok
          ? "placed"
          : unreachable
            ? "blocked"
            : retryable
              ? "retryable"
              : "failed",
        reason: result.ok ? null : result.reason ?? null
      });
      await systemLog(supabase, {
        businessId: row.business_id,
        source: "voice",
        level: result.ok || unreachable ? "info" : "warn",
        event: "ai_flow_outbound_call_swept",
        message: result.ok
          ? `Scheduled outbound call placed (${due.scheduledForIso})`
          : unreachable
            ? `Scheduled outbound call not placed: ${NUMBER_NOT_REACHABLE_PHRASE}`
            : retryable
              ? `Scheduled outbound call not placed (will retry): ${result.reason ?? "error"}`
              : `Scheduled outbound call not placed: ${result.reason ?? "error"}`,
        payload: { flow_id: row.id, dedupe_key: dedupeKey }
      });
    }
  } catch (e) {
    console.error("enqueueDueOutboundCalls", e);
  }
}

/**
 * Email + calendar triggers: the mailbox/calendar polling needs the app's
 * mailbox tokens, so the actual work lives in the Next.js
 * /api/internal/aiflow-email-poll and /api/internal/aiflow-calendar-poll
 * routes (cron-secret authed, same contract as this worker's own auth); this
 * just kicks one of them once per tick. The routes are cheap no-ops when no
 * enabled flow uses their channel. Failures only log, mailbox/calendar
 * trouble must never stall SMS or scheduled runs.
 */
async function kickTriggerPoll(routePath: string): Promise<void> {
  const base = Deno.env.get("AIFLOW_PLATFORM_URL") ?? "";
  const secret = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (!base || !secret) return;
  const ctl = new AbortController();
  // The poll routes legitimately run up to their 60s maxDuration on a busy
  // mailbox/calendar; aborting sooner can cut the work short on some hosts
  // and logs spurious failures, so wait past that ceiling (the caller
  // overlaps this wait with run processing rather than blocking on it).
  const timer = setTimeout(() => ctl.abort(), EMAIL_POLL_KICK_TIMEOUT_MS);
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}${routePath}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: "{}",
      signal: ctl.signal
    });
    if (!res.ok) {
      console.error(routePath, res.status, (await res.text()).slice(0, 200));
    } else {
      await res.body?.cancel();
    }
  } catch (e) {
    console.error(`kickTriggerPoll ${routePath}`, e);
  } finally {
    clearTimeout(timer);
  }
}

// --- misc helpers ------------------------------------------------------------

type Messaging = { apiKey: string; profile: string; from?: string };

async function messagingConfig(supabase: Supabase, businessId: string): Promise<Messaging | null> {
  const apiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
  let profile = Deno.env.get("TELNYX_MESSAGING_PROFILE_ID") ?? "";
  const { data } = await supabase
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const row = data as
    | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
    | null;
  if (row?.telnyx_messaging_profile_id) profile = row.telnyx_messaging_profile_id;
  // Same shared resolver the recovery script prints from, so the number the
  // admin sees and the number the worker sends from cannot drift apart.
  const sender = resolveSmsSender({
    tenantFromE164: row?.telnyx_sms_from_e164 ?? null,
    envFromE164: Deno.env.get("TELNYX_SMS_FROM_E164") ?? ""
  });
  const from = sender.from ?? "";
  if (!apiKey || !profile) return null;
  return { apiKey, profile, from };
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? { ...(v as Record<string, unknown>) } : {};
}

function buildContext(
  scope: Scope,
  approval: Record<string, unknown>,
  routing?: Record<string, unknown>
): Record<string, unknown> {
  const ctx: Record<string, unknown> = { vars: scope.vars, trigger: scope.trigger };
  if (typeof scope.debugCaptureBytes === "number" && scope.debugCaptureBytes > 0) {
    ctx.debugCaptureBytes = scope.debugCaptureBytes;
  }
  if (typeof scope.debugAttemptSeq === "number") {
    ctx.debugAttemptSeq = scope.debugAttemptSeq;
  }
  // A full replace of context still cannot move these two keys backwards:
  // trg_ai_flow_runs_keep_debug_counters keeps greatest(old, new).
  if (Object.keys(approval).length > 0) ctx.approval = approval;
  if (routing && Object.keys(routing).length > 0) ctx.routing = routing;
  return ctx;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}
