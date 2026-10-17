/**
 * Direct sender for operator notifications, for callers that don't run
 * through the lifecycle executor (e.g. the change-plan orchestrator's
 * old-box teardown). The executor has its own inline dispatch of the same
 * template so ops emails stay ordered inside lifecycle plans.
 */

import { logger } from "@/lib/logger";
import { sendOwnerEmail } from "@/lib/email/client";
import {
  buildOpsVpsDeletionEmail,
  opsNotificationEmail,
  type OpsVpsDeletionInput
} from "@/lib/email/templates/ops-vps-deletion";
import {
  buildOpsPlanChangeEmail,
  type OpsPlanChangeInput
} from "@/lib/email/templates/ops-plan-change";
import {
  buildOpsDidReleaseFailedEmail,
  type OpsDidReleaseFailedInput
} from "@/lib/email/templates/ops-did-release-failed";
import {
  buildOpsHardwareMigrationEmail,
  type OpsHardwareMigrationInput
} from "@/lib/email/templates/ops-hardware-migration";
import {
  buildOpsTermAlignmentEmail,
  type OpsTermAlignmentInput
} from "@/lib/email/templates/ops-term-alignment";
import {
  buildOpsBillingPostureEmail,
  type OpsBillingPostureInput
} from "@/lib/email/templates/ops-billing-posture";
import {
  buildOpsOrphanSweepEmail,
  type OpsOrphanSweepInput
} from "@/lib/email/templates/ops-orphan-sweep";
import {
  buildOpsMarginAlertEmail,
  type OpsMarginAlertInput
} from "@/lib/email/templates/ops-margin-alert";
import {
  buildOpsNewSignupEmail,
  type OpsNewSignupInput
} from "@/lib/email/templates/ops-new-signup";
import {
  buildOpsCronSweepHealthEmail,
  type OpsCronSweepHealthInput
} from "@/lib/email/templates/ops-cron-sweep-health";
import {
  buildOpsProvisioningStuckEmail,
  type OpsProvisioningStuckInput
} from "@/lib/email/templates/ops-provisioning-stuck";
import {
  buildOpsDeployFailedEmail,
  type OpsDeployFailedInput
} from "@/lib/email/templates/ops-deploy-failed";
import {
  buildOpsIntakeCompletedEmail,
  type OpsIntakeCompletedInput
} from "@/lib/email/templates/ops-intake-completed";
import {
  buildOpsSubscriptionCanceledEmail,
  type OpsSubscriptionCanceledInput
} from "@/lib/email/templates/ops-subscription-canceled";
import {
  buildOpsPaymentFailedEmail,
  type OpsPaymentFailedInput
} from "@/lib/email/templates/ops-payment-failed";
import {
  buildOpsAdminOpsStallEmail,
  type OpsAdminOpsStallInput
} from "@/lib/email/templates/ops-admin-ops-stall";

/**
 * Prefix ops subjects for ENTERPRISE tenants so SLA-bound incidents jump
 * the operator's inbox queue. Best-effort: a lookup hiccup returns the
 * subject untagged rather than delaying or dropping the alert.
 */
export async function tagOpsSubjectForTier(
  subject: string,
  businessId: string
): Promise<string> {
  try {
    const { getBusiness } = await import("@/lib/db/businesses");
    const business = await getBusiness(businessId);
    return business?.tier === "enterprise" ? `[ENTERPRISE] ${subject}` : subject;
  } catch {
    return subject;
  }
}

/** Fire-and-forget ops deletion request; never throws. */
export async function sendOpsVpsDeletionEmail(
  input: Omit<OpsVpsDeletionInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops VPS deletion email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId,
        virtualMachineId: input.virtualMachineId
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsVpsDeletionEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), { text, html });
    logger.info("ops VPS deletion request emailed", {
      businessId: input.businessId,
      virtualMachineId: input.virtualMachineId,
      hostingerBillingSubscriptionId: input.hostingerBillingSubscriptionId,
      toEmail
    });
  } catch (err) {
    logger.warn("ops VPS deletion email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget "hardware escalation started" ops notification; never
 * throws. Sent by the change-plan orchestrator the moment a paid tier
 * change begins its VPS migration, so the operator sees the escalation
 * when it STARTS (the deletion-request email only marks the end).
 */
export async function sendOpsPlanChangeEmail(
  input: Omit<OpsPlanChangeInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops plan-change email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsPlanChangeEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), { text, html });
    logger.info("ops plan-change (hardware escalation) start emailed", {
      businessId: input.businessId,
      fromTier: input.fromTier,
      toTier: input.toTier,
      toEmail
    });
  } catch (err) {
    logger.warn("ops plan-change email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget "contract-period switch finished" ops notification; never
 * throws. Reports whether the box was migrated onto a term-priced Hostinger
 * purchase, needed no change, or needs a manual hPanel look.
 */
export async function sendOpsTermAlignmentEmail(
  input: Omit<OpsTermAlignmentInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops term-alignment email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId,
        outcome: input.outcome
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsTermAlignmentEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), { text, html });
    logger.info("ops term-alignment email sent", {
      businessId: input.businessId,
      outcome: input.outcome,
      newBillingPeriod: input.newBillingPeriod,
      toEmail
    });
  } catch (err) {
    logger.warn("ops term-alignment email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget orphan-sweep findings email; never throws. Sent by the
 * daily sweep when the Hostinger account holds VMs with no `vps_inventory`
 * row. Not tier-tagged: an orphan belongs to no tenant by definition.
 */
export async function sendOpsOrphanSweepEmail(
  input: Omit<OpsOrphanSweepInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops orphan-sweep email skipped: RESEND_API_KEY missing", {
        findings: input.findings.length
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsOrphanSweepEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, subject, { text, html });
    logger.info("ops orphan-sweep email sent", {
      findings: input.findings.length,
      toEmail
    });
  } catch (err) {
    logger.warn("ops orphan-sweep email failed", {
      findings: input.findings.length,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget fleet billing-posture findings email; never throws. Sent
 * by the daily posture cron when any VM's Hostinger auto-renew state
 * contradicts its tenant/pool assignment. Not tier-tagged: findings span
 * multiple businesses.
 */
export async function sendOpsBillingPostureEmail(
  input: Omit<OpsBillingPostureInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops billing-posture email skipped: RESEND_API_KEY missing", {
        findings: input.findings.length
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsBillingPostureEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, subject, { text, html });
    logger.info("ops billing-posture email sent", {
      findings: input.findings.length,
      toEmail
    });
  } catch (err) {
    logger.warn("ops billing-posture email failed", {
      findings: input.findings.length,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/** Fire-and-forget margin-alert digest (daily cost-sync watchdog); never throws. */
export async function sendOpsMarginAlertEmail(
  input: Omit<OpsMarginAlertInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops margin-alert email skipped: RESEND_API_KEY missing", {
        breaches: input.breaches.length
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsMarginAlertEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, subject, { text, html });
    logger.info("ops margin-alert email sent", {
      breaches: input.breaches.length,
      toEmail
    });
  } catch (err) {
    logger.warn("ops margin-alert email failed", {
      breaches: input.breaches.length,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget admin-initiated hardware-migration progress email
 * (started / completed / failed); never throws. The migrate-size endpoint
 * answers 202 and runs unattended, so these are the operator's only
 * progress signal.
 */
export async function sendOpsHardwareMigrationEmail(
  input: Omit<OpsHardwareMigrationInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops hardware-migration email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId,
        phase: input.phase
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsHardwareMigrationEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), { text, html });
    logger.info("ops hardware-migration email sent", {
      businessId: input.businessId,
      phase: input.phase,
      fromSize: input.fromSize,
      toSize: input.toSize,
      toEmail
    });
  } catch (err) {
    logger.warn("ops hardware-migration email failed", {
      businessId: input.businessId,
      phase: input.phase,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/** Fire-and-forget new-signup-live ops alert; never throws. Returns true when sent. */
export async function sendOpsNewSignupEmail(
  input: Omit<OpsNewSignupInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops new-signup email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsNewSignupEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), {
      text,
      html
    });
    logger.info("ops new-signup email sent", {
      businessId: input.businessId,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops new-signup email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "provisioning stuck" ops alert; never throws. Returns true
 * when sent (caller owns dedupe via ops_provisioning_stuck_alert_sent).
 */
export async function sendOpsProvisioningStuckEmail(
  input: Omit<OpsProvisioningStuckInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops provisioning-stuck email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsProvisioningStuckEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), {
      text,
      html
    });
    logger.info("ops provisioning-stuck email sent", {
      businessId: input.businessId,
      phase: input.phase,
      percent: input.percent,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops provisioning-stuck email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "signup deploy failed" ops notification; never throws.
 * Sent by the orchestrator on the failed-deploy branch where the owner's
 * "you're live" notice is suppressed: without this email nothing else in
 * the system tells a human (see the template header for why each other
 * channel stays silent).
 */
export async function sendOpsDeployFailedEmail(
  input: Omit<OpsDeployFailedInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops deploy-failed email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsDeployFailedEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), {
      text,
      html
    });
    logger.info("ops deploy-failed email sent", {
      businessId: input.businessId,
      virtualMachineId: input.virtualMachineId,
      phase: input.phase,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops deploy-failed email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "DID release failed" ops alert; never throws. Sent by the
 * lifecycle executor when a terminal teardown can't release the tenant's
 * Telnyx number, the wipe stamp removes the business from every retry
 * sweep, so without this alert the number would silently rent forever.
 */
export async function sendOpsDidReleaseFailedEmail(
  input: Omit<OpsDidReleaseFailedInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops DID-release-failed email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId,
        e164: input.e164
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsDidReleaseFailedEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), { text, html });
    logger.info("ops DID-release-failed alert emailed", {
      businessId: input.businessId,
      e164: input.e164,
      toEmail
    });
  } catch (err) {
    logger.warn("ops DID-release-failed email failed", {
      businessId: input.businessId,
      e164: input.e164,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget "white-glove questionnaire completed" ops alert; never
 * throws. Sent by the public intake submit route the moment a prospect
 * finishes, the only other way the team finds out is opening the admin
 * panel. Not tier-tagged: a prospect usually has no tenant yet. Best-effort
 * by contract, a mail hiccup must never fail the prospect's submission.
 */
export async function sendOpsIntakeCompletedEmail(
  input: Omit<OpsIntakeCompletedInput, "siteUrl">
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops intake-completed email skipped: RESEND_API_KEY missing", {
        intakeId: input.intakeId
      });
      return;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsIntakeCompletedEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, subject, { text, html });
    logger.info("ops intake-completed email sent", {
      intakeId: input.intakeId,
      businessName: input.businessName,
      toEmail
    });
  } catch (err) {
    logger.warn("ops intake-completed email failed", {
      intakeId: input.intakeId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Fire-and-forget cron sweep watchdog alert; never throws. Returns true when
 * sent. Not tier-tagged: the scheduled fleet belongs to the platform, not to
 * any one tenant.
 *
 * The caller only invokes this when there are findings. A watchdog that
 * emails on a clean night trains the operator to ignore it, which costs
 * exactly the alert we built it for.
 */
export async function sendOpsCronSweepHealthEmail(
  input: Omit<OpsCronSweepHealthInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops cron-sweep-health email skipped: RESEND_API_KEY missing", {
        findings: input.findings.length
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsCronSweepHealthEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, subject, { text, html });
    logger.info("ops cron-sweep-health email sent", {
      findings: input.findings.length,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops cron-sweep-health email failed", {
      findings: input.findings.length,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "subscription canceled" ops alert; never throws. Returns
 * true when sent. Used by the Stripe deleted-webhook notify-only path for
 * rows the lifecycle planner cannot re-run (already canceled, null reason).
 * The lifecycle executor also sends this template from EmailOp.
 */
export async function sendOpsSubscriptionCanceledEmail(
  input: Omit<OpsSubscriptionCanceledInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops subscription-canceled email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "[REDACTED]").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsSubscriptionCanceledEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), {
      text,
      html
    });
    logger.info("ops subscription-canceled email sent", {
      businessId: input.businessId,
      cancelReason: input.cancelReason,
      cancelPath: input.cancelPath,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops subscription-canceled email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "invoice payment failed" ops alert; never throws.
 * Used by the Stripe `invoice.payment_failed` webhook so a decline that
 * auto-cancels is not invisible in the admin inbox.
 */
export async function sendOpsPaymentFailedEmail(
  input: Omit<OpsPaymentFailedInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops payment-failed email skipped: RESEND_API_KEY missing", {
        businessId: input.businessId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
    const toEmail = opsNotificationEmail();
    const { subject, text, html } = buildOpsPaymentFailedEmail({ ...input, siteUrl });
    await sendOwnerEmail(apiKey, toEmail, await tagOpsSubjectForTier(subject, input.businessId), {
      text,
      html
    });
    logger.info("ops payment-failed email sent", {
      businessId: input.businessId,
      invoiceId: input.invoiceId,
      willAutoCancel: input.willAutoCancel,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops payment-failed email failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Fire-and-forget "admin ops job re-kicked too many times" alert. Never
 * throws. The stall sweep owns dedupe via stall_alerted_at.
 */
export async function sendOpsAdminOpsStallEmail(
  input: Omit<OpsAdminOpsStallInput, "siteUrl">
): Promise<boolean> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      logger.warn("ops admin-ops stall email skipped: RESEND_API_KEY missing", {
        jobId: input.jobId
      });
      return false;
    }
    const siteUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, ""); // pragma: allowlist secret
    const toEmail = opsNotificationEmail();
    const built = buildOpsAdminOpsStallEmail({ ...input, siteUrl });
    const subject = input.businessId
      ? await tagOpsSubjectForTier(built.subject, input.businessId)
      : built.subject;
    await sendOwnerEmail(apiKey, toEmail, subject, { text: built.text, html: built.html });
    logger.info("ops admin-ops stall email sent", {
      jobId: input.jobId,
      stallKicks: input.stallKicks,
      toEmail
    });
    return true;
  } catch (err) {
    logger.warn("ops admin-ops stall email failed", {
      jobId: input.jobId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
