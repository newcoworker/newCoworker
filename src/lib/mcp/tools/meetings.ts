/**
 * Meetings: the bookable meeting types on the Bookings page
 * (MeetingTypesCard, table booking_meeting_types).
 *
 * A Meeting is "Discovery call, 30 min" with its own public link. It is not
 * an appointment somebody already booked. Those stay on the calendar tools.
 *
 * Writes call the same cores as /api/dashboard/booking-page/meeting-types
 * (listMeetingTypes, createMeetingType, updateMeetingType, deleteMeetingType)
 * at the same manage_settings bar. Payment and Square fields are returned
 * on reads and are not accepted on writes: the Bookings page still edits them.
 */

import { z } from "zod";
import { BookingPageValidationError, listBookingPages } from "@/lib/booking-page/db";
import { parseBookingPageSlug } from "@/lib/booking-page/keys";
import { parseIntakeQuestions } from "@/lib/booking-page/intake";
import {
  MAX_MEETING_DURATION_MINUTES,
  MAX_MEETING_TYPES,
  MIN_MEETING_DURATION_MINUTES,
  createMeetingType,
  deleteMeetingType,
  listMeetingTypes,
  updateMeetingType,
  type BookingMeetingTypeRow,
  type MeetingTypePatch
} from "@/lib/booking-page/meeting-types";
import { logger } from "@/lib/logger";
import { McpToolError, requireMcpBusinessRole, resolveMcpBusinessId, type McpAuthUser } from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import { siteUrl } from "@/lib/marketing/site-url";

const YES = true as const; // pragma: allowlist secret
const SLUG_TAKEN = "That meeting link is already taken";
const SLUG_RULE = "Meeting link must be 3 to 60 lowercase letters, digits, or hyphens";
const NOT_FOUND = "That meeting no longer exists";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe(
    "Business these Meetings belong to. Optional when the account has exactly one business; otherwise call list_businesses first."
  );

const nameField = z
  .string()
  .max(200)
  .describe("Visitor-facing name, for example Discovery call.");

const durationField = z
  .number()
  .int()
  .describe(
    `Length of the Meeting in minutes, ${MIN_MEETING_DURATION_MINUTES} to ${MAX_MEETING_DURATION_MINUTES}.`
  );

const slugField = z
  .string()
  .max(80)
  .optional()
  .describe(
    "Public link segment (/book/<page>/<slug>). Omit to derive one from the name. 3 to 60 lowercase letters, digits, or hyphens."
  );

const descriptionField = z
  .string()
  .max(1000)
  .nullable()
  .optional()
  .describe("Short description on the booking page. Null restores an empty description.");

const intakeField = z
  .array(z.unknown())
  .max(20)
  .nullable()
  .optional()
  .describe(
    "Questions the visitor answers before booking. Each item has id, label, type (choice, multi, text, or textarea), required, enabled, and options for choice or multi. Null on update restores the booking page's questions. Omit on create to ask nothing."
  );

const assignmentField = z
  .enum(["any", "round_robin", "fixed"])
  .nullable()
  .optional()
  .describe(
    "Who takes the booking: any, round_robin, or fixed. Null restores the booking page's assignment. fixed requires employeeId."
  );

const employeeField = z
  .string()
  .uuid()
  .nullable()
  .optional()
  .describe("The teammate a fixed Meeting books. Null clears it. Required when assignmentMode is fixed.");

const enabledField = z.boolean().optional().describe("When false, the public link says the Meeting is not available.");

const hiddenField = z
  .boolean()
  .optional()
  .describe("When on, the Meeting stays off the page menu and is reachable only by its direct link.");

const sortOrderField = z
  .number()
  .int()
  .optional()
  .describe("Display order on the Bookings page. Lower numbers come first. 0 to 999.");

const questionSchema = z.object({
  id: z.string(),
  label: z.string(),
  help: z.string().optional(),
  type: z.enum(["choice", "multi", "text", "textarea"]),
  options: z.array(z.string()).optional(),
  required: z.boolean(),
  enabled: z.boolean()
});

const meetingSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  durationMinutes: z.number(),
  enabled: z.boolean(),
  hidden: z.boolean(),
  assignmentMode: z.string().nullable(),
  employeeId: z.string().nullable(),
  intakeQuestions: z.array(questionSchema).nullable(),
  sortOrder: z.number(),
  pageId: z.string().nullable(),
  shareUrl: z.string().nullable(),
  paymentRequired: z.boolean(),
  paymentAmountCents: z.number().nullable(),
  paymentCurrency: z.string(),
  paymentKind: z.enum(["full", "deposit"]),
  squareCatalogObjectId: z.string().nullable(),
  squareCatalogObjectName: z.string().nullable()
});

type PageRef = {
  id: string;
  slug: string | null;
  token: string;
  is_primary?: boolean;
};

/** "Discovery call" -> "discovery-call", or null when the rules reject it. */
function slugFromName(name: string): string | null {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const clipped = cleaned.slice(0, 60).replace(/-+$/g, "");
  return parseBookingPageSlug(clipped);
}

/** Next free-looking link when `base` is taken. Stays inside the 60 character rule. */
function suffixSlug(base: string, n: number): string {
  const suffix = `-${n}`;
  const head = base.slice(0, 60 - suffix.length).replace(/-+$/g, "");
  return `${head}${suffix}`;
}

async function chooseSlug(
  businessId: string,
  name: string,
  requested: string | undefined
): Promise<{ slug: string; derived: boolean }> {
  if (requested !== undefined) {
    const parsed = parseBookingPageSlug(requested);
    if (!parsed) throw new McpToolError(SLUG_RULE);
    return { slug: parsed, derived: false };
  }
  const base = slugFromName(name);
  if (!base) {
    throw new McpToolError(`Could not make a meeting link from that name. Pass slug. ${SLUG_RULE}.`);
  }
  const taken = new Set((await listMeetingTypes(businessId)).map((row) => row.slug));
  if (!taken.has(base)) return { slug: base, derived: YES };
  for (let n = 2; n <= 12; n += 1) {
    const candidate = suffixSlug(base, n);
    if (!taken.has(candidate)) return { slug: candidate, derived: YES };
  }
  throw new McpToolError(SLUG_TAKEN);
}

function asToolError(err: unknown): never {
  if (err instanceof BookingPageValidationError) throw new McpToolError(err.message);
  throw err;
}

/**
 * A link that was free in the list can still collide if two creates race.
 * One retry with a numeric suffix, then the core's message.
 */
async function insertMeeting(
  businessId: string,
  patch: MeetingTypePatch & { slug: string },
  derived: boolean
): Promise<BookingMeetingTypeRow> {
  try {
    return await createMeetingType(businessId, patch);
  } catch (err) {
    if (derived && err instanceof BookingPageValidationError && err.message === SLUG_TAKEN) {
      try {
        return await createMeetingType(businessId, { ...patch, slug: suffixSlug(patch.slug, 2) });
      } catch (again) {
        asToolError(again);
      }
    }
    asToolError(err);
  }
}

function pageRefFor(pages: readonly PageRef[], pageId: string | null): string | null {
  const named = pageId ? pages.find((page) => page.id === pageId) : undefined;
  const page = named ?? pages.find((candidate) => candidate.is_primary !== false) ?? pages[0];
  if (!page) return null;
  const slug = page.slug?.trim() ?? "";
  if (slug) return slug;
  const token = page.token.trim();
  return token || null;
}

function shareUrl(pages: readonly PageRef[], meeting: BookingMeetingTypeRow): string | null {
  const ref = pageRefFor(pages, meeting.page_id ?? null);
  if (!ref) return null;
  return siteUrl(`/book/${ref}/${meeting.slug}`);
}

async function pagesOrEmpty(businessId: string): Promise<PageRef[]> {
  try {
    return await listBookingPages(businessId);
  } catch (err) {
    logger.warn("meeting tools: booking page lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

function toMeeting(row: BookingMeetingTypeRow, pages: readonly PageRef[]) {
  const questions =
    row.intake_questions === null || row.intake_questions === undefined
      ? null
      : parseIntakeQuestions(row.intake_questions);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    durationMinutes: row.duration_minutes,
    enabled: row.enabled,
    hidden: row.hidden,
    assignmentMode: row.assignment_mode,
    employeeId: row.employee_id,
    intakeQuestions: questions,
    sortOrder: row.sort_order,
    pageId: row.page_id ?? null,
    shareUrl: shareUrl(pages, row),
    paymentRequired: row.payment_required,
    paymentAmountCents: row.payment_amount_cents,
    paymentCurrency: row.payment_currency,
    paymentKind: row.payment_kind === "deposit" ? ("deposit" as const) : ("full" as const),
    squareCatalogObjectId: row.square_catalog_object_id,
    squareCatalogObjectName: row.square_catalog_object_name
  };
}

async function scoped(auth: McpAuthUser, businessId: string | undefined): Promise<string> {
  const id = await resolveMcpBusinessId(auth, businessId);
  await requireMcpBusinessRole(auth, id, "manage_settings");
  return id;
}

function patchFrom(args: {
  name?: string;
  slug?: string;
  description?: string | null;
  durationMinutes?: number;
  intakeQuestions?: unknown;
  assignmentMode?: "any" | "round_robin" | "fixed" | null;
  employeeId?: string | null;
  enabled?: boolean;
  hidden?: boolean;
  sortOrder?: number;
}): MeetingTypePatch {
  return {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.slug !== undefined ? { slug: args.slug } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(args.durationMinutes !== undefined ? { durationMinutes: args.durationMinutes } : {}),
    ...(args.intakeQuestions !== undefined ? { intakeQuestions: args.intakeQuestions } : {}),
    ...(args.assignmentMode !== undefined ? { assignmentMode: args.assignmentMode } : {}),
    ...(args.employeeId !== undefined ? { employeeId: args.employeeId } : {}),
    ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
    ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
    ...(args.sortOrder !== undefined ? { sortOrder: args.sortOrder } : {})
  };
}

const PAYMENT_NOTE =
  "Payment and Square catalog settings are included as read-only. Change those on the Bookings page.";

const listMeetingsTool = defineMcpTool({
  name: "list_meetings",
  title: "List Meetings",
  annotations: TOOL_BEHAVIOR.readLocal,
  description:
    "List this business's Meetings: the bookable meeting types on the Bookings page, such as a 30 minute Discovery call, each with its own public link. Includes disabled and hidden Meetings. These are not appointments someone has already booked. Use the calendar tools for those. " +
    PAYMENT_NOTE,
  schema: { business_id: businessIdField },
  outputSchema: z.object({ meetings: z.array(meetingSchema) }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id);
    const [rows, pages] = await Promise.all([
      listMeetingTypes(businessId),
      pagesOrEmpty(businessId)
    ]);
    return { meetings: rows.map((row) => toMeeting(row, pages)) };
  }
});

const getMeetingTool = defineMcpTool({
  name: "get_meeting",
  title: "Get a Meeting",
  annotations: TOOL_BEHAVIOR.readLocal,
  description:
    "Get one Meeting by id. A Meeting is a bookable type on the Bookings page (name, duration, public link, questions, assignment), not an appointment someone already booked. " +
    PAYMENT_NOTE,
  schema: {
    business_id: businessIdField,
    id: z.string().uuid().describe("Meeting id from list_meetings.")
  },
  outputSchema: z.object({ meeting: meetingSchema }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id);
    const [rows, pages] = await Promise.all([
      listMeetingTypes(businessId),
      pagesOrEmpty(businessId)
    ]);
    const row = rows.find((candidate) => candidate.id === args.id);
    if (!row) throw new McpToolError(NOT_FOUND);
    return { meeting: toMeeting(row, pages) };
  }
});

const createMeetingTool = defineMcpTool({
  name: "create_meeting",
  title: "Create a Meeting",
  // Publishes a public booking link that anyone on the internet can open, and
  // the Meeting can be tied to a Square catalog item and a payment, so the
  // effect leaves our own data.
  annotations: TOOL_BEHAVIOR.writeExternal,
  description:
    `Create a bookable Meeting on the Bookings page, such as a 30 minute Discovery call, with its own public link. This does not book an appointment for anyone. Name and duration are required (${MIN_MEETING_DURATION_MINUTES} to ${MAX_MEETING_DURATION_MINUTES} minutes). A link is derived from the name unless slug is passed. A business can have at most ${MAX_MEETING_TYPES} Meetings. Payment and Square settings cannot be set here; use the Bookings page.`,
  schema: {
    business_id: businessIdField,
    name: nameField,
    durationMinutes: durationField,
    slug: slugField,
    description: descriptionField,
    intakeQuestions: intakeField,
    assignmentMode: assignmentField,
    employeeId: employeeField,
    enabled: enabledField,
    hidden: hiddenField,
    sortOrder: sortOrderField
  },
  outputSchema: z.object({ meeting: meetingSchema }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id);
    const { slug, derived } = await chooseSlug(businessId, args.name, args.slug);
    const created = await insertMeeting(
      businessId,
      {
        ...patchFrom(args),
        slug,
        intakeQuestions: args.intakeQuestions === undefined ? [] : args.intakeQuestions
      },
      derived
    );
    return { meeting: toMeeting(created, await pagesOrEmpty(businessId)) };
  }
});

const updateMeetingTool = defineMcpTool({
  name: "update_meeting",
  title: "Update a Meeting",
  // Changes what the public booking link offers to outside visitors.
  annotations: TOOL_BEHAVIOR.mutateExternal,
  description:
    "Change one bookable Meeting on the Bookings page: name, duration, description, link, questions, assignment, enabled, hidden, or sort order. Pass only the fields that should change. Null for description, intakeQuestions, assignmentMode, or employeeId restores the booking page's shared setting. This does not move an appointment someone already booked. Payment and Square settings are read-only; change those on the Bookings page.",
  schema: {
    business_id: businessIdField,
    id: z.string().uuid().describe("Meeting id from list_meetings."),
    name: nameField.optional(),
    durationMinutes: durationField.optional(),
    slug: slugField,
    description: descriptionField,
    intakeQuestions: intakeField,
    assignmentMode: assignmentField,
    employeeId: employeeField,
    enabled: enabledField,
    hidden: hiddenField,
    sortOrder: sortOrderField
  },
  outputSchema: z.object({ meeting: meetingSchema }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id);
    try {
      const updated = await updateMeetingType(businessId, args.id, patchFrom(args));
      return { meeting: toMeeting(updated, await pagesOrEmpty(businessId)) };
    } catch (err) {
      asToolError(err);
    }
  }
});

const deleteMeetingTool = defineMcpTool({
  name: "delete_meeting",
  title: "Delete a Meeting",
  // Takes the public booking link away from outside visitors.
  annotations: TOOL_BEHAVIOR.mutateExternal,
  description:
    "Remove a bookable Meeting from the Bookings page so new visitors cannot book it. Ask the person to confirm before calling this. Appointments already booked under it stay on the calendar. This does not cancel those appointments.",
  schema: {
    business_id: businessIdField,
    id: z.string().uuid().describe("Meeting id from list_meetings.")
  },
  outputSchema: z.object({
    deleted: z.literal(YES),
    id: z.string(),
    note: z.string()
  }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id);
    const rows = await listMeetingTypes(businessId);
    if (!rows.some((row) => row.id === args.id)) throw new McpToolError(NOT_FOUND);
    await deleteMeetingType(businessId, args.id);
    return {
      deleted: YES,
      id: args.id,
      note: "Appointments already booked under this Meeting stay on the calendar."
    };
  }
});

export const meetingTools = [
  listMeetingsTool,
  getMeetingTool,
  createMeetingTool,
  updateMeetingTool,
  deleteMeetingTool
];
