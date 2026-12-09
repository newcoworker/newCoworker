import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SignOutButton } from "@/components/auth/SignOutButton";

function markup(scope?: "local" | "global"): string {
  const element =
    scope === undefined
      ? createElement(SignOutButton, null, "Sign out")
      : createElement(SignOutButton, { scope }, "Sign out");
  return renderToStaticMarkup(element);
}

describe("SignOutButton", () => {
  it("posts an ordinary sign-out with no scope field, so the route stays local", () => {
    const html = markup();
    expect(html).toContain('action="/api/auth/signout"');
    expect(html).toContain('method="POST"');
    expect(html).not.toContain('name="scope"');
  });

  it("posts scope=global only for an explicit sign-out of every session", () => {
    const html = markup("global");
    expect(html).toContain('name="scope"');
    expect(html).toContain('value="global"');
  });

  it("does not post a scope field when local is named explicitly", () => {
    const html = markup("local");
    expect(html).not.toContain('name="scope"');
  });
});
