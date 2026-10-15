/**
 * Exchanges a sign-in code, or a refresh token, for an extension session.
 *
 * The code is single-use: the first successful read of its id consumes
 * it. A second exchange of the same code fails even inside the 90-second
 * window. PKCE binds the code to the extension that started sign-in.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { applyExtensionCors } from "@/lib/extension/cors";
import {
  codeVerifierMatches,
  issueSessionTokens,
  readAuthorizationCode,
  readRefreshToken
} from "@/lib/extension/tokens";
import { rateLimit, rateLimitDurable, rateLimitIdentifierFromRequest } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const AUTH_RATE = { interval: 15 * 60 * 1000, maxRequests: 20 };

const bodySchema = z.object({
  grant_type: z.enum(["authorization_code", "refresh_token"]),
  code: z.string().optional(),
  code_verifier: z.string().optional(),
  redirect_uri: z.string().optional(),
  refresh_token: z.string().optional()
});

function json(request: Request, response: Response): Response {
  return applyExtensionCors(request, response);
}

export function OPTIONS(request: Request) {
  return json(request, new NextResponse(null, { status: 204 }));
}

export async function POST(request: Request) {
  try {
    const ip = rateLimitIdentifierFromRequest(request);
    const limiter = rateLimit(`extension-auth:${ip}`, AUTH_RATE);
    if (!limiter.success) {
      return json(
        request,
        errorResponse("CONFLICT", "Too many sign-in attempts. Wait a few minutes and try again.", 429)
      );
    }

    const body = bodySchema.parse(await request.json());
    if (body.grant_type === "refresh_token") {
      const claims = readRefreshToken(body.refresh_token ?? "");
      if (!claims) {
        return json(request, errorResponse("UNAUTHORIZED", "Sign-in expired. Sign in again."));
      }
      const tokens = issueSessionTokens(claims);
      if (!tokens) {
        return json(request, errorResponse("INTERNAL_SERVER_ERROR", "Sign-in is not configured"));
      }
      return json(
        request,
        successResponse({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresIn: tokens.expiresIn,
          user: { id: claims.userId, email: claims.email }
        })
      );
    }

    const code = readAuthorizationCode(body.code ?? "");
    if (!code || code.redirectUri !== (body.redirect_uri ?? "")) {
      return json(request, errorResponse("UNAUTHORIZED", "Sign-in code expired or does not match this extension."));
    }
    // Consume before checking the verifier so a wrong verifier cannot be
    // retried, and a stolen code cannot be exchanged twice.
    const consumed = await rateLimitDurable(`extension-code:${code.jti}`, {
      interval: 120_000,
      maxRequests: 1
    });
    if (!consumed.success) {
      return json(request, errorResponse("UNAUTHORIZED", "Sign-in code was already used."));
    }
    if (!codeVerifierMatches(body.code_verifier ?? "", code.codeChallenge)) {
      return json(request, errorResponse("UNAUTHORIZED", "Sign-in code does not match this extension."));
    }

    const tokens = issueSessionTokens({ userId: code.userId, email: code.email });
    if (!tokens) {
      return json(request, errorResponse("INTERNAL_SERVER_ERROR", "Sign-in is not configured"));
    }
    return json(
      request,
      successResponse({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        user: { id: code.userId, email: code.email }
      })
    );
  } catch (err) {
    return json(request, handleRouteError(err));
  }
}
