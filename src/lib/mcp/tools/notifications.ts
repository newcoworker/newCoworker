/**
 * Claude-connector notification tools (KYP, Jul 20 2026: "let me know when
 * clients text back" had no tool behind it).
 *
 * Both tools are manage_settings-gated, the SAME permission matrix as the
 * dashboard notifications page (manager+), so a staff-role connector user
 * can neither read nor mutate alert settings. Boolean toggles go through
 * the shared whitelist core. Email lists (alert, daily digest, weekly
 * digest) are accepted here as an array or a single address string. The
 * alert phone and unsubscribe stay dashboard-only.
 */

import { z } from "zod";
import { McpToolError, requireMcpBusinessRole, resolveMcpBusinessId } from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import {
  applyNotificationPreferenceToggles,
  NOTIFICATION_TOGGLE_KEYS,
  notificationToggleMap
} from "@/lib/notifications/preferences-tool";
import {
  defaultNotificationPreferencesRow,
  getNotificationPreferences,
  updateNotificationPreferences,
  type NotificationPreferencesUpdate
} from "@/lib/db/notification-preferences";
import {
  notificationEmailInputError,
  notificationEmailsFromStored,
  parseNotificationEmailInput
} from "@/lib/notifications/email-list";

const TOGGLE_SCHEMA = Object.fromEntries(
  NOTIFICATION_TOGGLE_KEYS.map((key) => [
    key,
    z
      .boolean()
      .optional()
      .describe(`Set the ${key.replace(/_/g, " ")} toggle.`)
  ])
) as Record<string, z.ZodOptional<z.ZodBoolean>>;

const emailListField = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .describe(
    "Email addresses for this field. Pass an array, or a single address string. An empty string clears the list."
  );

const EMAIL_LIST_KEYS = ["alert_email", "digest_email_daily", "digest_email_weekly"] as const;

type EmailListKey = (typeof EMAIL_LIST_KEYS)[number];

function emailListsFromRow(row: {
  alert_email: unknown;
  digest_email_daily: unknown;
  digest_email_weekly: unknown;
}): Record<EmailListKey, string[]> {
  return {
    alert_email: notificationEmailsFromStored(row.alert_email),
    digest_email_daily: notificationEmailsFromStored(row.digest_email_daily),
    digest_email_weekly: notificationEmailsFromStored(row.digest_email_weekly)
  };
}

export const updateNotificationPreferencesTool = defineMcpTool({
  name: "update_notification_preferences",
  title: "Update alert settings",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.looseObject({
    // Exactly what this call changed (a Partial of the toggle map), not a
    // list of key names.
    updated: z.record(z.string(), z.boolean()),
    settings: z.record(z.string(), z.boolean()),
    alert_email: z.array(z.string()),
    digest_email_daily: z.array(z.string()),
    digest_email_weekly: z.array(z.string())
  }),
  description:
    "Turn the business's notification toggles on or off, and set the alert, daily digest, or weekly digest email lists. Managers and owners only. Each email field accepts an array of addresses or a single address string. The alert phone cannot be changed here (dashboard Settings, Notifications). Pass only the fields the user asked to change.",
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to update. Optional when the account has exactly one business."),
    ...TOGGLE_SCHEMA,
    alert_email: emailListField,
    digest_email_daily: emailListField,
    digest_email_weekly: emailListField
  },
  handler: async (args, auth) => {
    const raw = args as Record<string, unknown>;
    const businessId = await resolveMcpBusinessId(auth, raw.business_id as string | undefined);
    await requireMcpBusinessRole(auth, businessId, "manage_settings");

    const emailPatch: Pick<
      NotificationPreferencesUpdate,
      "alert_email" | "digest_email_daily" | "digest_email_weekly"
    > = {};
    for (const key of EMAIL_LIST_KEYS) {
      if (raw[key] === undefined) continue;
      const parsed = parseNotificationEmailInput(raw[key]);
      if (!parsed.ok) {
        throw new McpToolError(notificationEmailInputError(parsed.code));
      }
      emailPatch[key] = parsed.emails;
    }

    const toggles: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === "business_id" || (EMAIL_LIST_KEYS as readonly string[]).includes(key)) continue;
      toggles[key] = value;
    }
    const hasToggles = Object.keys(toggles).length > 0;
    const hasEmails = Object.keys(emailPatch).length > 0;
    if (!hasToggles && !hasEmails) {
      throw new McpToolError(
        "Pass at least one toggle (true/false) or an email list: alert_email, digest_email_daily, digest_email_weekly."
      );
    }

    let updated: Record<string, boolean> = {};
    let settings: Record<string, boolean> | null = null;
    if (hasToggles) {
      const result = await applyNotificationPreferenceToggles(businessId, toggles);
      if (!result.ok) {
        throw new McpToolError((result.message ?? result.detail).slice(0, 300));
      }
      updated = result.data.updated;
      settings = result.data.settings;
    }
    if (hasEmails) {
      await updateNotificationPreferences(businessId, emailPatch);
    }

    const row =
      (await getNotificationPreferences(businessId)) ??
      defaultNotificationPreferencesRow(businessId);
    return {
      updated,
      settings: settings ?? notificationToggleMap(row),
      ...emailListsFromRow(row)
    };
  }
});

export const getNotificationPreferencesTool = defineMcpTool({
  name: "get_notification_preferences",
  title: "Get alert settings",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    settings: z.record(z.string(), z.boolean()),
    alert_phone_configured: z.boolean(),
    alert_email_configured: z.boolean(),
    alert_email: z.array(z.string()),
    digest_email_daily: z.array(z.string()),
    digest_email_weekly: z.array(z.string()),
    unsubscribed: z.boolean()
  }),
  description:
    "Read the business's notification settings: which alerts are on or off, and the alert, daily digest, and weekly digest email lists. Managers and owners only.",
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to read. Optional when the account has exactly one business.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_settings");

    // Read-only: a business that never opened the notifications page answers
    // the registry defaults instead of creating a row as a side effect.
    const row =
      (await getNotificationPreferences(businessId)) ??
      defaultNotificationPreferencesRow(businessId);
    const lists = emailListsFromRow(row);
    return {
      settings: notificationToggleMap(row),
      alert_phone_configured: Boolean(row.phone_number?.trim()),
      alert_email_configured: lists.alert_email.length > 0,
      ...lists,
      unsubscribed: Boolean(row.unsubscribed_at)
    };
  }
});

export const notificationTools = [
  updateNotificationPreferencesTool,
  getNotificationPreferencesTool
];
