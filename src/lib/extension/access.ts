/**
 * Same chat permission the dashboard uses: operate_messages.
 * Staff, managers, and owners all hold it. A login with no role on
 * the business does not. Platform admins pass, matching dashboard chat.
 */

import type { AuthUser } from "@/lib/auth";
import * as policy from "@/lib/authz/policy";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";

export async function assertCanOperateMessages(user: AuthUser, businessId: string): Promise<void> {
  if (user.isAdmin) return;
  if (!user.email) {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  }
  const role = await getBusinessRoleForEmail(businessId, user.email);
  if (!role || !policy.can(role, "operate_messages")) {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  }
}
