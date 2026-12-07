import { describe, expect, it } from "vitest";
import { generateRequestDetails, generateVAPIDKeys, sendNotification, WebPushError } from "web-push";

/**
 * The delivery tests mock "web-push", which is why they stayed green when v4
 * removed the default export and the production build did not. This file
 * imports the real package and pins the slice of the v4 API send.ts uses.
 */
describe("web-push 4 module", () => {
  it("exports sendNotification and WebPushError as named bindings", () => {
    expect(typeof sendNotification).toBe("function");
    const err = new WebPushError(
      "gone",
      410,
      {},
      "",
      "https://fcm.googleapis.com/fcm/send/example"
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(WebPushError);
    expect(err.statusCode).toBe(410);
    expect(err.name).toBe("WebPushError");
  });

  it("signs from per-request vapidDetails and still rejects a short public key", () => {
    const keys = generateVAPIDKeys();
    const details = generateRequestDetails(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/example",
        keys: { p256dh: "unused", auth: "unused" }
      },
      null,
      {
        vapidDetails: {
          subject: "mailto:alerts@example.com",
          publicKey: keys.publicKey,
          privateKey: keys.privateKey
        }
      }
    );
    expect(details.method).toBe("POST");
    expect(details.headers.Authorization).toMatch(/^vapid t=/);
    expect(details.headers.Authorization).toContain(keys.publicKey);

    expect(() =>
      generateRequestDetails(
        {
          endpoint: "https://fcm.googleapis.com/fcm/send/example",
          keys: { p256dh: "unused", auth: "unused" }
        },
        null,
        {
          vapidDetails: {
            subject: "mailto:alerts@example.com",
            publicKey: "not-a-key",
            privateKey: keys.privateKey
          }
        }
      )
    ).toThrow(/public key/i);
  });
});
