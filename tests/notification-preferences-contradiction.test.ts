// @vitest-environment happy-dom
/**
 * The contradiction-alerts toggle on the notifications settings page.
 * Off is saved through the same preferences POST as the other toggles.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NotificationPreferences } from "@/components/dashboard/NotificationPreferences";
import { defaultNotificationPreferencesRow } from "@/lib/db/notification-preferences";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; // pragma: allowlist secret

const BIZ = "11111111-1111-4111-8111-111111111111";

describe("contradiction alerts toggle", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    vi.unstubAllGlobals();
  });

  it("renders on by default and saves the off state", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true, // pragma: allowlist secret
      json: async () => ({
        ok: true, // pragma: allowlist secret
        data: { ...defaultNotificationPreferencesRow(BIZ), knowledge_contradiction_alerts: false }
      })
    }));
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.appendChild(container);
    const initial = defaultNotificationPreferencesRow(BIZ);
    expect(initial.knowledge_contradiction_alerts).toBe(true); // pragma: allowlist secret
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(NotificationPreferences, {
          businessId: BIZ,
          initial,
          whatsappConnected: false
        })
      );
    });
    expect(container.textContent).toContain("Contradiction alerts");
    expect(container.textContent).toContain(
      "Get a message when your AI finds facts that disagree (like two different prices)."
    );
    const label = [...container.querySelectorAll("label")].find((node) =>
      node.textContent?.includes("Contradiction alerts")
    );
    const box = label?.querySelector("input[type=checkbox]") as HTMLInputElement | null;
    expect(box?.checked).toBe(true); // pragma: allowlist secret
    await act(async () => {
      box?.click();
    });
    const save = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Save")
    );
    await act(async () => {
      save?.dispatchEvent(new MouseEvent("click", { bubbles: true })); // pragma: allowlist secret
    });
    const call = fetchMock.mock.calls[0] as unknown as [string, { body?: string }] | undefined;
    const body = JSON.parse(String(call?.[1]?.body ?? "{}")) as {
      knowledge_contradiction_alerts?: boolean;
    };
    expect(body.knowledge_contradiction_alerts).toBe(false);
  });
});
