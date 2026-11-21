/**
 * Who made a flow edit, in words the History panel can show.
 *
 * Dashboard save, restore and chat stamp the auth user id on every edit,
 * and the panel renders `by {actor}` verbatim, so a raw uuid showed up
 * where an email used to. Keep stamping the id (it is the stable key),
 * and resolve it here, at read time, before display.
 *
 * Resolution order, both existing paths, nothing invented:
 *   1. team membership (`listBusinessMembers`): the member row binds the
 *      auth user id on first login, so a teammate resolves to their email;
 *   2. the auth lookup (`findAuthUserEmailById`): the business owner never
 *      has a membership row, and an invited member's row has no user id
 *      until they first log in, so both fall through to here.
 *
 * A failed membership read falls through to the auth lookup instead of
 * failing the history GET. An id that resolves to the New Coworker admin
 * email (admin and white-glove edits run as the admin user) renders as
 * "the New Coworker team", never the admin's email.
 *
 * Only values shaped like a user id are resolved. Phones and labels the
 * writers stamp (`white_glove`, and any email an older row already
 * carries) are not user ids and pass through untouched. A user id with
 * no match anywhere renders as "a team member" rather than the raw id.
 */
import { findAuthUserEmailById } from "@/lib/auth";
import { isAdminEmail } from "@/lib/auth/admin-aal";
import { listBusinessMembers } from "@/lib/db/business-members";

/** What an unresolvable user id renders as in the History panel. */
export const UNKNOWN_ACTOR_LABEL = "a team member";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `actor` is shaped like a stamped auth user id. */
export function isUserIdActor(actor: string | null): boolean {
  return actor !== null && UUID_RE.test(actor);
}

export type ActorDisplayDeps = {
  listMembers?: typeof listBusinessMembers;
  findEmailById?: typeof findAuthUserEmailById;
  /** True when an email belongs to a New Coworker admin. Defaults to the
   * configured admin-email check; tests inject a stub. */
  isAdminEmail?: (email: string | null | undefined) => boolean;
};

/**
 * Display label for every user id in `actors`, keyed by the raw actor
 * value. Non-id actors (phones, labels, null) get no entry and render
 * exactly as stamped. One membership read covers the whole page, and
 * each distinct unresolved id costs one auth lookup.
 *
 * A failed membership read never fails the history GET: it falls through
 * to the auth lookup for every id, and an id that still does not resolve
 * renders as "a team member". A resolved email that belongs to a New
 * Coworker admin (an admin or white-glove edit runs as the admin user)
 * renders as "the New Coworker team", never the admin's email.
 */
export async function resolveActorDisplayLabels(
  businessId: string,
  actors: Array<string | null>,
  deps: ActorDisplayDeps = {}
): Promise<Map<string, string>> {
  /* c8 ignore start -- production defaults; tests inject */
  const listMembers = deps.listMembers ?? listBusinessMembers;
  const findEmailById = deps.findEmailById ?? findAuthUserEmailById;
  const isAdmin = deps.isAdminEmail ?? isAdminEmail;
  /* c8 ignore stop */
  const labels = new Map<string, string>();
  const userIds = [...new Set(actors.filter(isUserIdActor) as string[])];
  if (userIds.length === 0) return labels;

  let members: Awaited<ReturnType<typeof listMembers>> = [];
  try {
    members = await listMembers(businessId);
  } catch {
    // A failed membership read must not 500 the history GET. Fall through
    // with no members, so every id gets its auth lookup below.
    members = [];
  }
  const emailByUserId = new Map(
    members
      .filter((m) => m.user_id !== null)
      .map((m) => [m.user_id as string, m.email])
  );
  const unresolved: string[] = [];
  for (const id of userIds) {
    const email = emailByUserId.get(id);
    if (email) labels.set(id, email);
    else unresolved.push(id);
  }
  for (const id of unresolved) {
    let email: string | null = null;
    try {
      email = await findEmailById(id);
    } catch {
      // A failed auth lookup degrades to the fallback label, never a 500.
      email = null;
    }
    if (email && isAdmin(email)) labels.set(id, "the New Coworker team");
    else labels.set(id, email ?? UNKNOWN_ACTOR_LABEL);
  }
  return labels;
}
