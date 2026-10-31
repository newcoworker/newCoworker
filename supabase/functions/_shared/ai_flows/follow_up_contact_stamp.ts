/**
 * Record the filed contact on the run, then let the tag write continue.
 *
 * A lost revision race re-reads the row and retries once with that revision,
 * merging only __lead_contact_id into the fresh context. A second miss, or a
 * re-read that fails, is a structured error. The contact row still exists,
 * so the caller still writes the follow-up tag.
 */

// deno-lint-ignore no-explicit-any
type AnyClient = any;

const LEAD_CONTACT_ID_VAR = "__lead_contact_id";

export type FollowUpStampArgs = {
  businessId: string;
  runId: string;
  revision: number;
  context: Record<string, unknown>;
  contactId: string;
};

export async function stampFollowUpContactId(
  supabase: AnyClient,
  args: FollowUpStampArgs
): Promise<void> {
  let revision = args.revision;
  let context = args.context;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .update({ context, updated_at: new Date().toISOString() })
      .eq("id", args.runId)
      .eq("business_id", args.businessId)
      .eq("revision", revision)
      .select("id");
    if (!error && Array.isArray(data) && data.length > 0) return;
    console.error(
      JSON.stringify({
        event: "follow_up_contact_id_stamp_failed",
        business_id: args.businessId,
        run_id: args.runId,
        contact_id: args.contactId,
        revision,
        attempt,
        message: error ? String((error as { message?: string }).message ?? error) : "revision moved"
      })
    );
    if (attempt === 2) return;
    const { data: fresh, error: readErr } = await supabase
      .from("ai_flow_runs")
      .select("revision, context")
      .eq("id", args.runId)
      .eq("business_id", args.businessId)
      .maybeSingle();
    if (readErr || !fresh || typeof fresh.revision !== "number") {
      console.error(
        JSON.stringify({
          event: "follow_up_contact_id_stamp_reread_failed",
          business_id: args.businessId,
          run_id: args.runId,
          contact_id: args.contactId,
          message: readErr ? String((readErr as { message?: string }).message ?? readErr) : "run missing"
        })
      );
      return;
    }
    revision = fresh.revision;
    const freshContext =
      fresh.context && typeof fresh.context === "object"
        ? { ...(fresh.context as Record<string, unknown>) }
        : {};
    const vars =
      freshContext.vars && typeof freshContext.vars === "object"
        ? { ...(freshContext.vars as Record<string, unknown>) }
        : {};
    vars[LEAD_CONTACT_ID_VAR] = args.contactId;
    freshContext.vars = vars;
    context = freshContext;
  }
}

/**
 * Stamp the contact id, then write the tag. A failed stamp does not cancel
 * the tag: the contact row was already filed.
 */
export async function followUpStampThenTag<T>(
  supabase: AnyClient,
  args: FollowUpStampArgs,
  writeTag: () => Promise<T>
): Promise<T> {
  await stampFollowUpContactId(supabase, args);
  return await writeTag();
}
