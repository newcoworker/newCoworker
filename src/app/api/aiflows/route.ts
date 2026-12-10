/**
 * Owner-facing CRUD for AiFlows (list + create).
 *
 * Auth: owner-only (Supabase session); RLS on `ai_flows` enforces the same
 * boundary. The `definition` is validated by `parseAiFlowDefinition` inside the
 * db layer, so an invalid automation 400s instead of being persisted.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { createAiFlow, listAiFlows } from "@/lib/ai-flows/db";
import { senderIdentityWarningsForBusiness } from "@/lib/ai-flows/sender-identity";
import { AiFlowValidationError, parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { validateShareDocumentSteps } from "@/lib/ai-flows/document-steps";
import { validateRunAgentSteps } from "@/lib/ai-flows/agent-steps";
import { validateMailboxConnectionSteps } from "@/lib/ai-flows/mailbox-steps";
import { validateBrowseActionSteps } from "@/lib/ai-flows/browse-action-steps";
import { readBrowserSessionAal } from "@/lib/mcp/browser-session";
import { withoutDebugMax } from "../../../../supabase/functions/_shared/ai_flows/debug_capture";

const businessIdSchema = z.string().uuid();

const createSchema = z.object({
  businessId: z.string().uuid(),
  name: z.string().min(1).max(120),
  enabled: z.boolean().optional(),
  definition: z.unknown(),
  /** Duplicate. Debug max is never copied onto the new flow. */
  copy: z.boolean().optional()
});

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const url = new URL(request.url);
    const businessId = url.searchParams.get("businessId");
    const parsed = businessIdSchema.safeParse(businessId);
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "businessId is required");
    if (!user.isAdmin) await requireBusinessRole(parsed.data, "manage_aiflows");
    const rows = await listAiFlows(parsed.data);
    return successResponse(rows);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user?.email) return errorResponse("UNAUTHORIZED", "Authentication required");
    const body = createSchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_aiflows");
    // share_document steps must reference a real, ready, client-audience,
    // non-expired document, run_agent steps a real, enabled agent, and
    // mailbox bindings a connected email mailbox (shape validation alone
    // can't know any of these).
    const sourceDefinition =
      body.copy && body.definition && typeof body.definition === "object" && !Array.isArray(body.definition)
        ? withoutDebugMax(body.definition as { options?: Record<string, unknown> })
        : body.definition;
    const parsedDefinition = parseAiFlowDefinition(sourceDefinition);
    const documentIssues = await validateShareDocumentSteps(body.businessId, parsedDefinition);
    const agentIssues = await validateRunAgentSteps(body.businessId, parsedDefinition);
    const mailboxIssues = await validateMailboxConnectionSteps(body.businessId, parsedDefinition);
    const browseIssues = await validateBrowseActionSteps(body.businessId, parsedDefinition);
    const bindingIssues = [...documentIssues, ...agentIssues, ...mailboxIssues, ...browseIssues];
    if (bindingIssues.length > 0) {
      return errorResponse("VALIDATION_ERROR", bindingIssues.join("; "));
    }
    const row = await createAiFlow({
      businessId: body.businessId,
      name: body.name,
      enabled: body.enabled,
      definition: sourceDefinition,
      createdBy: user.userId ?? null,
      ...(body.copy
        ? {}
        : {
            debugActor: {
              email: user.email,
              aal: await readBrowserSessionAal(),
              isAdminFlag: user.isAdmin
            }
          })
    });
    // Advisory only, same as the PATCH route: the flow saves either way.
    const warnings = await senderIdentityWarningsForBusiness(body.businessId, row.definition);
    return successResponse({ ...row, warnings }, 201);
  } catch (err) {
    if (err instanceof AiFlowValidationError) {
      return errorResponse("VALIDATION_ERROR", `${err.message}: ${err.issues.join("; ")}`);
    }
    return handleRouteError(err);
  }
}
