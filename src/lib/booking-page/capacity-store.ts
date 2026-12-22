/**
 * Resource rows, what each meeting uses, and the hold claim.
 *
 * The quantity rule itself lives in `capacity.ts`. This module is the
 * database edge: owner edits, the overlapping holds a slot walk needs, and
 * the locked claim (`claim_booking_resource_holds`) two visitors race on.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { BookingPageValidationError } from "@/lib/booking-page/db";
import type {
  CapacityHold,
  CapacityKind,
  CapacityPlan,
  CapacityResource
} from "@/lib/booking-page/capacity";
import { listTeamMembers, listTimeOff } from "@/lib/db/employees";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type BookingResourceRow = {
  id: string;
  business_id: string;
  name: string;
  kind: CapacityKind;
  quantity: number;
  employee_id: string | null;
  calendar_ref: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
};

export type BookingRequirementRow = {
  id: string;
  business_id: string;
  meeting_type_id: string;
  resource_id: string;
  quantity: number;
};

const RESOURCE_COLUMNS =
  "id,business_id,name,kind,quantity,employee_id,calendar_ref,active,created_at,updated_at";

const REQUIREMENT_COLUMNS = "id,business_id,meeting_type_id,resource_id,quantity";

export type ResourceWrite = {
  name: string;
  kind: CapacityKind;
  quantity: number;
  employeeId?: string | null;
  calendarRef?: string | null;
  active?: boolean;
};

export type RequirementWrite = { resourceId: string; quantity: number };

const NAME_MAX = 80;
const REF_MAX = 200;

function parseResourceWrite(input: ResourceWrite): {
  name: string;
  kind: CapacityKind;
  quantity: number;
  employee_id: string | null;
  calendar_ref: string | null;
  active: boolean;
} {
  const name = input.name.trim();
  if (!name || name.length > NAME_MAX) {
    throw new BookingPageValidationError("Resource name must be 1 to 80 characters");
  }
  if (input.kind !== "equipment" && input.kind !== "staff") {
    throw new BookingPageValidationError("Resource kind must be equipment or staff");
  }
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 500) {
    throw new BookingPageValidationError("Quantity must be a whole number from 1 to 500");
  }
  const employeeId = input.employeeId?.trim() || null;
  if (input.kind === "equipment" && employeeId) {
    throw new BookingPageValidationError("Equipment is not a person");
  }
  if (employeeId && input.quantity !== 1) {
    throw new BookingPageValidationError("A named staff member has a quantity of 1");
  }
  const calendarRef = input.calendarRef?.trim() || null;
  if (calendarRef && calendarRef.length > REF_MAX) {
    throw new BookingPageValidationError("Calendar link is too long");
  }
  return {
    name,
    kind: input.kind,
    quantity: input.quantity,
    employee_id: employeeId,
    calendar_ref: calendarRef,
    active: input.active !== false
  };
}

function mapNameCollision(message: string, action: string): Error {
  if (message.includes("uq_booking_resources_business_name") || message.includes("23505")) {
    return new BookingPageValidationError("A resource with that name already exists");
  }
  return new Error(`${action}: ${message}`);
}

export async function listResources(
  businessId: string,
  client?: SupabaseClient
): Promise<BookingResourceRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("booking_resources")
    .select(RESOURCE_COLUMNS)
    .eq("business_id", businessId)
    .order("name", { ascending: true });
  if (error) throw new Error(`listResources: ${error.message}`);
  return (data ?? []) as BookingResourceRow[];
}

export async function listRequirements(
  businessId: string,
  client?: SupabaseClient
): Promise<BookingRequirementRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("booking_service_requirements")
    .select(REQUIREMENT_COLUMNS)
    .eq("business_id", businessId);
  if (error) throw new Error(`listRequirements: ${error.message}`);
  return (data ?? []) as BookingRequirementRow[];
}

export async function createResource(
  businessId: string,
  input: ResourceWrite,
  client?: SupabaseClient
): Promise<BookingResourceRow> {
  const row = parseResourceWrite(input);
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("booking_resources")
    .insert({ business_id: businessId, ...row })
    .select(RESOURCE_COLUMNS)
    .single();
  if (error) throw mapNameCollision(error.message, "createResource");
  return data as BookingResourceRow;
}

export async function updateResource(
  businessId: string,
  resourceId: string,
  input: ResourceWrite,
  client?: SupabaseClient
): Promise<BookingResourceRow> {
  const row = parseResourceWrite(input);
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("booking_resources")
    .update({ ...row, updated_at: new Date().toISOString() })
    .eq("id", resourceId)
    .eq("business_id", businessId)
    .select(RESOURCE_COLUMNS)
    .maybeSingle();
  if (error) throw mapNameCollision(error.message, "updateResource");
  if (!data) throw new BookingPageValidationError("That resource was not found");
  return data as BookingResourceRow;
}

export async function deleteResource(
  businessId: string,
  resourceId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error: countError } = await db
    .from("booking_resource_holds")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId)
    .eq("resource_id", resourceId)
    .gt("end_at", new Date().toISOString());
  if (countError) throw new Error(`deleteResource: ${countError.message}`);
  if ((count ?? 0) > 0) {
    throw new BookingPageValidationError(
      "This resource still has upcoming bookings. Move or cancel them first."
    );
  }
  const { error } = await db
    .from("booking_resources")
    .delete()
    .eq("id", resourceId)
    .eq("business_id", businessId);
  if (error) throw new Error(`deleteResource: ${error.message}`);
}

export async function setMeetingRequirements(
  businessId: string,
  meetingTypeId: string,
  requirements: RequirementWrite[],
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: meeting, error: meetingError } = await db
    .from("booking_meeting_types")
    .select("id")
    .eq("id", meetingTypeId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (meetingError) throw new Error(`setMeetingRequirements: ${meetingError.message}`);
  if (!meeting) throw new BookingPageValidationError("That meeting was not found");

  const resources = await listResources(businessId, db);
  const byId = new Map(resources.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const rows = requirements.map((need) => {
    if (seen.has(need.resourceId)) {
      throw new BookingPageValidationError("List each resource once");
    }
    seen.add(need.resourceId);
    const resource = byId.get(need.resourceId);
    if (!resource) throw new BookingPageValidationError("That resource was not found");
    if (!Number.isInteger(need.quantity) || need.quantity < 1 || need.quantity > resource.quantity) {
      throw new BookingPageValidationError(
        `${resource.name} only has ${resource.quantity} available`
      );
    }
    return {
      business_id: businessId,
      meeting_type_id: meetingTypeId,
      resource_id: need.resourceId,
      quantity: need.quantity
    };
  });

  const { error: deleteError } = await db
    .from("booking_service_requirements")
    .delete()
    .eq("business_id", businessId)
    .eq("meeting_type_id", meetingTypeId);
  if (deleteError) throw new Error(`setMeetingRequirements: ${deleteError.message}`);
  if (rows.length === 0) return;
  const { error: insertError } = await db.from("booking_service_requirements").insert(rows);
  if (insertError) throw new Error(`setMeetingRequirements: ${insertError.message}`);
}

function toResource(row: BookingResourceRow): CapacityResource {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    quantity: row.quantity,
    active: row.active,
    employeeId: row.employee_id
  };
}

export type LoadedCapacity = {
  plan: CapacityPlan;
  resourceRefs: { resourceId: string; calendarRef: string | null }[];
};

/**
 * The plan for one meeting, or null when it names no resources (today's
 * one-booking-per-slot rule). Holds are the ones that overlap the window.
 */
export async function loadCapacityForMeeting(
  businessId: string,
  meetingTypeId: string,
  window: { start: Date; end: Date },
  client?: SupabaseClient
): Promise<LoadedCapacity | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: requirementRows, error: requirementError } = await db
    .from("booking_service_requirements")
    .select(REQUIREMENT_COLUMNS)
    .eq("business_id", businessId)
    .eq("meeting_type_id", meetingTypeId);
  if (requirementError) throw new Error(`loadCapacityForMeeting: ${requirementError.message}`);
  const requirements = (requirementRows ?? []) as BookingRequirementRow[];
  if (requirements.length === 0) return null;

  const [resourceRows, holdResult, members, timeOff] = await Promise.all([
    listResources(businessId, db),
    db
      .from("booking_resource_holds")
      .select("resource_id,quantity,start_at,end_at,dedupe_id")
      .eq("business_id", businessId)
      .lt("start_at", window.end.toISOString())
      .gt("end_at", window.start.toISOString()),
    listTeamMembers(businessId),
    listTimeOff(businessId)
  ]);
  if (holdResult.error) throw new Error(`loadCapacityForMeeting: ${holdResult.error.message}`);

  const holds: CapacityHold[] = ((holdResult.data ?? []) as Array<{
    resource_id: string;
    quantity: number;
    start_at: string;
    end_at: string;
    dedupe_id: string;
  }>).map((h) => ({
    resourceId: h.resource_id,
    quantity: h.quantity,
    start: new Date(h.start_at),
    end: new Date(h.end_at),
    dedupeId: h.dedupe_id
  }));

  return {
    plan: {
      requirements: requirements.map((q) => ({ resourceId: q.resource_id, quantity: q.quantity })),
      resources: resourceRows.map(toResource),
      holds,
      staffBlocks: [],
      members: members.map((m) => ({
        id: m.id,
        active: m.active,
        weeklySchedule: m.weekly_schedule
      })),
      timeOff: timeOff.map((t) => ({
        memberId: t.member_id,
        startsOn: t.starts_on,
        endsOn: t.ends_on
      }))
    },
    resourceRefs: resourceRows.map((r) => ({ resourceId: r.id, calendarRef: r.calendar_ref }))
  };
}

export type CapacityClaim =
  | { ok: true; constrained: boolean }
  | { ok: false; reason: string; resource?: string };

function readClaim(data: unknown): CapacityClaim {
  const row = (data ?? {}) as { ok?: boolean; constrained?: boolean; reason?: string; resource?: string };
  if (row.ok === true) return { ok: true, constrained: row.constrained === true };
  return {
    ok: false,
    reason: row.reason ?? "capacity_check_failed",
    ...(row.resource ? { resource: row.resource } : {})
  };
}

/** Lock and insert holds. Fail closed: an RPC error is not "plenty of room". */
export async function claimCapacity(
  businessId: string,
  dedupeId: string,
  meetingTypeId: string,
  start: Date,
  end: Date,
  client?: SupabaseClient
): Promise<CapacityClaim> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("claim_booking_resource_holds", {
    p_business_id: businessId,
    p_dedupe_id: dedupeId,
    p_meeting_type_id: meetingTypeId,
    p_start: start.toISOString(),
    p_end: end.toISOString()
  });
  if (error) {
    logger.warn("booking-capacity: claim failed", { businessId, error: error.message });
    return { ok: false, reason: "capacity_check_failed" };
  }
  return readClaim(data);
}

export async function moveCapacityHolds(
  dedupeId: string,
  start: Date,
  end: Date,
  client?: SupabaseClient
): Promise<CapacityClaim> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("move_booking_resource_holds", {
    p_dedupe_id: dedupeId,
    p_start: start.toISOString(),
    p_end: end.toISOString()
  });
  if (error) {
    logger.warn("booking-capacity: move failed", { dedupeId, error: error.message });
    return { ok: false, reason: "capacity_check_failed" };
  }
  return readClaim(data);
}

export async function findDedupeIdByEvent(
  businessId: string,
  eventId: string,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("calendar_booking_dedupe")
    .select("id")
    .eq("business_id", businessId)
    .eq("event_id", eventId)
    .is("cancelled_at", null)
    .maybeSingle();
  if (error) {
    logger.warn("booking-capacity: event lookup failed", { businessId, error: error.message });
    return null;
  }
  return (data as { id?: string } | null)?.id ?? null;
}
