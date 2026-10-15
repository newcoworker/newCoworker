/**
 * Extension API paths are authenticated by a bearer token or a one-time
 * sign-in code, never by the website session cookie. CSRF would reject
 * them: the side panel's origin is chrome-extension://, which will never
 * match the site origin.
 */
export function isExtensionBearerApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/extension/");
}
