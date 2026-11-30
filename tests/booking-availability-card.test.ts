/**
 * @vitest-environment happy-dom
 *
 * The Edit availability card is two plain links: business hours and
 * employee availability. It renders nothing else, saves nothing, and
 * navigates nowhere on its own.
 */
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AbstractIntlMessages } from "next-intl";
import en from "../messages/en.json";
import { BookingAvailabilityCard } from "@/components/dashboard/BookingAvailabilityCard";
import { mount, unmount, withIntl } from "./dashboard-client-render";
import type { Root } from "react-dom/client";

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: (props: { href: string; children?: ReactNode; className?: string }) =>
      React.createElement("a", { href: props.href, className: props.className }, props.children)
  };
});

let root: Root | null = null;

afterEach(async () => {
  if (root) await unmount(root);
  root = null;
});

describe("BookingAvailabilityCard", () => {
  it("renders both links with their exact hrefs", async () => {
    const messages = en as unknown as AbstractIntlMessages;
    root = await mount(withIntl("en", messages, createElement(BookingAvailabilityCard)));
    const links = [...document.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/dashboard/settings/business#business-hours",
      "/dashboard/employees"
    ]);
    expect(links.map((a) => a.textContent)).toEqual([
      "Edit Business Hours",
      "Edit Employee Availability"
    ]);
    expect(document.body.textContent).toContain("Edit availability");
    expect(document.body.textContent).toContain("Booking links use your business hours");
  });
});
