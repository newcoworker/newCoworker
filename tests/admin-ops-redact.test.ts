import { describe, expect, it } from "vitest";
import { redactSecrets, secretValuesFromEnv } from "@/lib/admin/ops-redact";

describe("ops log redaction", () => {
  it("keeps short env values and drops long secrets and PEM blocks", () => {
    const env = {
      HOSTINGER_API_TOKEN: " short ",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-secret-value",
      INTERNAL_CRON_SECRET: "cron-secret-value-longer",
      VOICE_BRIDGE_SMS_RELOAD_SECRET: "bridge-reload-secret-value",
      TELNYX_API_KEY: "",
      CLOUDFLARE_API_TOKEN: "cloudflare-api-token-value",
      UNRELATED: "not-a-listed-key-at-all"
    } as unknown as NodeJS.ProcessEnv;
    const secrets = secretValuesFromEnv(env);
    expect(secrets).toContain("service-role-secret-value");
    expect(secrets).toContain("bridge-reload-secret-value");
    expect(secrets).not.toContain("short");
    expect(secrets).not.toContain("not-a-listed-key-at-all");

    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
    const text = `token service-role-secret-value and cron-secret-value-longer and bridge-reload-secret-value and cloudflare-api-token-value then ${pem} and service-role-secret-value`;
    const redacted = redactSecrets(text, secrets);
    expect(redacted).not.toContain("service-role-secret-value");
    expect(redacted).not.toContain("cloudflare-api-token-value");
    expect(redacted).not.toContain("cron-secret-value-longer");
    expect(redacted).not.toContain("bridge-reload-secret-value");
    expect(redacted).not.toContain("BEGIN OPENSSH");
    expect(redacted).toContain("[redacted]");
  });

  it("redacts the longer secret first so a prefix cannot survive", () => {
    const redacted = redactSecrets("aa-secret-value-extra", ["aa-secret-value", "aa-secret-value-extra"]);
    expect(redacted).toBe("[redacted]");
  });

  it("leaves text alone when nothing matches", () => {
    expect(redactSecrets("hello", ["nope"])).toBe("hello");
    expect(redactSecrets("hello", ["tiny"])).toBe("hello");
  });
});
