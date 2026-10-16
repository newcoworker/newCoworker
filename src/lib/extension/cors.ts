/**
 * The side panel fetches the API from chrome-extension://<id>.
 * Extension ids are 32 characters from a-p. Any other origin gets
 * no allow header, so a website cannot read the response.
 */

const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

function extensionCorsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !EXTENSION_ORIGIN.test(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "600"
  };
}

export function applyExtensionCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extensionCorsHeaders(request.headers.get("origin")))) {
    headers.set(key, value);
  }
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
