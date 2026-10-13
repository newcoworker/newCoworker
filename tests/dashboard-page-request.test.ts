import { describe, expect, it } from "vitest";
import { dropInFlightPageFetch } from "@/lib/dashboard/page-request";

describe("dropInFlightPageFetch", () => {
  it("drops a fetch that is still running once the visible key is already applied", () => {
    const request = { current: 3 };
    expect(dropInFlightPageFetch(request, "at|desc||", "at|desc||")).toBe(true);
    expect(request.current).toBe(4);
  });

  it("leaves the request id alone when the visible key still needs a fetch", () => {
    const request = { current: 3 };
    expect(dropInFlightPageFetch(request, "at|desc|ada|", "at|desc||")).toBe(false);
    expect(request.current).toBe(3);
  });
});
