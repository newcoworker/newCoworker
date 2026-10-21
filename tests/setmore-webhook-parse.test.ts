import { describe, expect, it } from "vitest";
import { parseSetmoreWebhookBody } from "@/lib/setmore/webhook-parse";

describe("parseSetmoreWebhookBody", () => {
  it("rejects a non-object, an unknown event, and a missing id", () => {
    expect(parseSetmoreWebhookBody(null)).toEqual({ error: "body must be a JSON object" });
    expect(parseSetmoreWebhookBody([])).toEqual({ error: "body must be a JSON object" });
    expect(parseSetmoreWebhookBody({ id: "1" })).toEqual({
      error: "unknown event. Use created, rescheduled, or cancelled."
    });
    expect(parseSetmoreWebhookBody({ event: "created" })).toEqual({ error: "missing appointment id" });
  });

  it("reads aliases, a nested appointment, and a numeric id", () => {
    const parsed = parseSetmoreWebhookBody({
      action: "appointment.created",
      appointment_key: 42,
      start_time: "2026-06-01T15:00:00Z",
      endTime: "2026-06-01T15:30:00Z",
      customer: { full_name: "Ada", email_id: "ada@example.com", cell_phone: "+15551212" },
      service_name: "Scar care",
      provider: "Sam",
      summary: "Visit"
    });
    expect(parsed).toMatchObject({
      action: "created",
      externalId: "42",
      startsAt: "2026-06-01T15:00:00.000Z",
      endsAt: "2026-06-01T15:30:00.000Z",
      customerName: "Ada",
      customerEmail: "ada@example.com",
      customerPhone: "+15551212",
      serviceName: "Scar care",
      staffName: "Sam",
      title: "Visit"
    });
  });

  it("lets cancel win over reschedule, and accepts a data envelope", () => {
    const parsed = parseSetmoreWebhookBody({
      event: "updated",
      status: "canceled",
      data: { appointmentId: "apt-1", starts_at: "2026-06-01T15:00:00Z", ends_at: "2026-06-01T16:00:00Z" }
    });
    expect(parsed).toMatchObject({ action: "cancelled", externalId: "apt-1" });
  });

  it("rejects an end that is not after the start", () => {
    expect(
      parseSetmoreWebhookBody({
        event: "rescheduled",
        id: "1",
        start: "2026-06-01T16:00:00Z",
        end: "2026-06-01T15:00:00Z"
      })
    ).toEqual({ error: "end must be after start" });
  });

  it("clips oversized fields and ignores blank strings", () => {
    const parsed = parseSetmoreWebhookBody({
      type: "booked",
      key: "k".repeat(400),
      start: "2026-06-01T15:00:00Z",
      end: "2026-06-01T15:30:00Z",
      customer_name: " ",
      title: "t".repeat(250)
    });
    expect(parsed).toMatchObject({
      action: "created",
      externalId: "k".repeat(300),
      customerName: null,
      title: "t".repeat(200)
    });
  });

  it("drops a start that is not a real appointment time", () => {
    expect(
      parseSetmoreWebhookBody({ event: "cancelled", id: "1", start: "nope", end: "1999-01-01T00:00:00Z" })
    ).toMatchObject({ startsAt: null, endsAt: null });
    expect(
      parseSetmoreWebhookBody({ event: "cancelled", id: "1", start: "2101-01-01T00:00:00Z" })
    ).toMatchObject({ startsAt: null });
  });

  it("reads a payload envelope", () => {
    const parsed = parseSetmoreWebhookBody({
      payload: { id: "p1", status: "appointment.rescheduled", start: "2026-06-02T15:00:00Z", end: "2026-06-02T15:30:00Z" }
    });
    expect(parsed).toMatchObject({ action: "rescheduled", externalId: "p1" });
  });
});
