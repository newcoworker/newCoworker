import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/db/email-log", () => ({
  getEmailBody: vi.fn(),
  softDeleteEmailLogEntry: vi.fn()
}));
vi.mock("@/lib/email/organize", () => ({ organizeMessage: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(() => ({ success: true, limit: 30, remaining: 29, reset: 0 }))
}));

import { GET } from "@/app/api/dashboard/emails/[id]/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getEmailBody } from "@/lib/db/email-log";

const BIZ = "11111111-1111-4111-8111-111111111111";
const MAIL = "33333333-3333-4333-8333-333333333333";

function req(): Request {
  return new Request(`http://localhost/api/dashboard/emails/${MAIL}?businessId=${BIZ}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({
    userId: "u-1",
    email: "owner@example.com",
    isAdmin: false
  } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
});

describe("GET /api/dashboard/emails/[id]", () => {
  it("lists a metadata-only attachment with a null url, signing only stored bytes", async () => {
    const createSignedUrl = vi.fn(async () => ({
      data: { signedUrl: "https://example.com/signed" },
      error: null
    }));
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      storage: { from: vi.fn(() => ({ createSignedUrl })) }
    } as never);
    vi.mocked(getEmailBody).mockResolvedValue({
      body_preview: "Your receipt",
      body_full: "Amount paid: $42.00",
      body_html: "<p>Amount paid: $42.00</p>",
      attachments: [
        {
          filename: "Invoice-1001.pdf",
          mime_type: "application/octet-stream",
          size_bytes: 1234,
          storage_path: null
        },
        {
          filename: "stored.pdf",
          mime_type: "application/pdf",
          size_bytes: 99,
          storage_path: "inbound/m/0-stored.pdf"
        }
      ]
    } as never);
    const res = await GET(req(), { params: Promise.resolve({ id: MAIL }) });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { attachments: Array<{ filename: string; url: string | null }> };
    };
    expect(json.data.attachments).toEqual([
      {
        filename: "Invoice-1001.pdf",
        mime_type: "application/octet-stream",
        size_bytes: 1234,
        url: null
      },
      {
        filename: "stored.pdf",
        mime_type: "application/pdf",
        size_bytes: 99,
        url: "https://example.com/signed"
      }
    ]);
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
    expect(createSignedUrl).toHaveBeenCalledWith(
      "inbound/m/0-stored.pdf",
      300,
      { download: "stored.pdf" }
    );
  });
});
