import { afterEach, describe, expect, it } from "vitest";
import { notificationsWebhookBearer } from "@/lib/notifications/webhook-bearer";

const savedWebhook = process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
const savedService = process.env.SUPABASE_SERVICE_ROLE_KEY;

afterEach(() => {
  if (savedWebhook === undefined) delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
  else process.env.NOTIFICATIONS_WEBHOOK_TOKEN = savedWebhook;
  if (savedService === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = savedService;
});

describe("notificationsWebhookBearer", () => {
  it("prefers a trimmed non-empty webhook token", () => {
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "  hook-token  ";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    expect(notificationsWebhookBearer()).toBe("hook-token");
  });

  it("falls back to the service-role key when the webhook token is unset", () => {
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    expect(notificationsWebhookBearer()).toBe("svc-key");
  });

  it("falls back when the webhook token is empty or whitespace", () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "";
    expect(notificationsWebhookBearer()).toBe("svc-key");
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "   ";
    expect(notificationsWebhookBearer()).toBe("svc-key");
  });

  it("returns an empty string when neither secret is set", () => {
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(notificationsWebhookBearer()).toBe("");
  });

  it("returns an empty string when the webhook token is blank and the service key is unset", () => {
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = " ";
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(notificationsWebhookBearer()).toBe("");
  });
});
