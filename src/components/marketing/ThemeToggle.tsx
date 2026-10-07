"use client";

import { useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

export type ColorTheme = "light" | "dark";

const STORAGE_KEY = "ncw-theme";

const themeListeners = new Set<() => void>();

function readTheme(): ColorTheme {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function serverTheme(): ColorTheme {
  return "light";
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function applyTheme(theme: ColorTheme) {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Private mode can refuse storage. The choice still applies this visit.
  }
  for (const listener of themeListeners) listener();
}

/** Switches the whole site between light (default) and the navy dark shell. */
export function ThemeToggle({ className = "" }: { className?: string }) {
  const t = useTranslations("common");
  // The inline script in the root layout sets data-theme before paint.
  // Reading that attribute through a store avoids setState in an effect,
  // which the lint rule rejects, and still matches the page after hydration.
  const theme = useSyncExternalStore(subscribeTheme, readTheme, serverTheme);

  const label = theme === "light" ? t("themeDark") : t("themeLight");

  return (
    <button
      type="button"
      onClick={() => {
        const next = theme === "light" ? "dark" : "light";
        applyTheme(next);
      }}
      aria-pressed={theme === "dark"}
      aria-label={label}
      title={label}
      className={`inline-flex h-9 w-9 items-center justify-center rounded-full border border-parchment/20 text-parchment transition-colors hover:bg-parchment/10 ${className}`}
    >
      {theme === "light" ? <MoonIcon /> : <SunIcon />}
    </button>
  );
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className="h-4 w-4">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className="h-4 w-4">
      <path d="M21 14.5A8.5 8.5 0 1 1 9.5 3a7 7 0 0 0 11.5 11.5z" />
    </svg>
  );
}

const CHROME_ROOTS = [
  "/",
  "/pricing",
  "/features",
  "/integrations",
  "/industries",
  "/faq",
  "/about",
  "/blog",
  "/contact",
  "/compare",
  "/security",
  "/privacy",
  "/terms",
  "/docs",
  "/ai-receptionist",
  "/ai-answering-service",
  "/after-hours-answering",
  "/dashboard"
];

function hasThemeChrome(pathname: string): boolean {
  const bare = pathname === "/es" ? "/" : pathname.startsWith("/es/") ? pathname.slice(3) : pathname;
  if (bare.startsWith("/dashboard")) return true;
  // Protected admin pages render the sidebar. Login and MFA do not.
  if (
    bare.startsWith("/admin/") &&
    !bare.startsWith("/admin/login") &&
    !bare.startsWith("/admin/mfa")
  ) {
    return true;
  }
  return CHROME_ROOTS.some((root) => bare === root || (root !== "/" && bare.startsWith(`${root}/`)));
}

/** Corner control for pages that do not already render the switch in their chrome. */
export function ThemeToggleFallback() {
  const pathname = usePathname() ?? "/";
  if (hasThemeChrome(pathname)) return null;
  return <ThemeToggle className="fixed bottom-4 left-4 z-[80] bg-deep-ink/80 shadow-lg backdrop-blur-sm" />;
}
