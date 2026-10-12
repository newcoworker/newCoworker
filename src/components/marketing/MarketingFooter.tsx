"use client";

import Image from "next/image";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { SiteChatWidget } from "@/components/marketing/SiteChatWidget";
import type { AppLocale } from "@/i18n/routing";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";
import { LEGAL_ENTITY_ADDRESS, LEGAL_ENTITY_NAME } from "@/lib/legal/entity";

// Product name on the copyright line. The registered legal name is printed under it.
const COPYRIGHT_HOLDER = "New Coworker"; // pragma: allowlist secret

type FooterLink = { href: string; labelKey: string; external?: boolean };

const PRODUCT_LINKS: FooterLink[] = [
  { href: "/features", labelKey: "features" },
  { href: "/pricing", labelKey: "pricing" },
  { href: "/integrations", labelKey: "integrations" },
  { href: "/industries", labelKey: "industries" },
  { href: "/compare", labelKey: "compare" },
  // SEO pillar landings. Visible labels stay coworker-voiced; the slugs
  // match how buyers search. Pages may land in a parallel PR.
  { href: "/ai-receptionist", labelKey: "callAnswering" },
  { href: "/ai-answering-service", labelKey: "allDayAnswering" },
  { href: "/after-hours-answering", labelKey: "afterHoursAnswering" },
  { href: "/docs/api", labelKey: "developers" },
  { href: "/docs/push-notifications", labelKey: "mobileApp" },
  { href: "/onboard", labelKey: "getStarted" },
  { href: "/login", labelKey: "signIn" }
];

const COMPANY_LINKS: FooterLink[] = [
  { href: "/about", labelKey: "about" },
  { href: "/blog", labelKey: "blog" },
  { href: "/contact", labelKey: "contact" },
  { href: "/faq", labelKey: "faq" }
];

const LEGAL_LINKS: FooterLink[] = [
  { href: "/privacy", labelKey: "privacy" },
  { href: "/terms", labelKey: "terms" },
  { href: "/security", labelKey: "security" }
];

function FooterColumn({
  title,
  links,
  tNav,
  tone = "dark"
}: {
  title: string;
  links: FooterLink[];
  tNav: ReturnType<typeof useTranslations>;
  tone?: "dark" | "light";
}) {
  const light = tone === "light";
  const locale = useLocale() as AppLocale;
  return (
    <div>
      <p className={`text-xs font-semibold uppercase tracking-[0.16em] ${light ? "text-parchment/50" : "text-parchment/40"}`}>
        {title}
      </p>
      <ul className="mt-3 space-y-2">
        {links.map((l) => (
          <li key={l.labelKey}>
            {l.external ? (
              <a
                href={l.href}
                className={`text-sm transition-colors ${light ? "text-parchment/70 hover:text-parchment" : "text-parchment/60 hover:text-parchment"}`}
              >
                {tNav(l.labelKey)}
              </a>
            ) : (
              <Link
                href={localizedMarketingHref(l.href, locale)}
                className={`text-sm transition-colors ${light ? "text-parchment/70 hover:text-parchment" : "text-parchment/60 hover:text-parchment"}`}
              >
                {tNav(l.labelKey)}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MarketingFooter({ tone = "dark" }: { tone?: "dark" | "light" } = {}) {
  const light = tone === "light";
  const t = useTranslations("marketing.footer");
  const tNav = useTranslations("marketing.nav");
  const locale = useLocale() as AppLocale;

  return (
    <footer className={`border-t ${light ? "border-parchment/10" : "border-parchment/10"}`}>
      <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <div className="grid grid-cols-2 gap-8 md:grid-cols-4">
          <div className="col-span-2 md:col-span-1">
            <div className="flex items-center gap-3">
              <Image src="/logo.png" alt={tNav("brand")} width={32} height={32} className="rounded-full" />
              <span className={`font-bold tracking-tight ${light ? "text-parchment" : "text-parchment"}`}>
                {tNav("brand")}
              </span>
            </div>
            <p className={`mt-3 max-w-xs text-sm leading-relaxed ${light ? "text-parchment/65" : "text-parchment/45"}`}>
              {t("tagline")}
            </p>
          </div>
          <FooterColumn title={t("product")} links={PRODUCT_LINKS} tNav={tNav} tone={tone} />
          <FooterColumn title={t("company")} links={COMPANY_LINKS} tNav={tNav} tone={tone} />
          <FooterColumn title={t("legal")} links={LEGAL_LINKS} tNav={tNav} tone={tone} />
        </div>
        <div
          className={`mt-10 flex flex-col gap-3 border-t pt-6 sm:flex-row sm:items-center sm:justify-between ${light ? "border-parchment/10" : "border-parchment/10"}`}
        >
          <div className={`space-y-1 text-xs ${light ? "text-parchment/50" : "text-parchment/30"}`}>
            <p>
              &copy; {new Date().getFullYear()} {COPYRIGHT_HOLDER}. {t("copyright")}
            </p>
            <address className="not-italic">
              <p>{LEGAL_ENTITY_NAME}</p>
              <p>{LEGAL_ENTITY_ADDRESS}</p>
            </address>
          </div>
          <a
            href={localizedMarketingHref("/llms.txt", locale)}
            className={`text-xs transition-colors ${light ? "text-parchment/50 hover:text-parchment" : "text-parchment/30 hover:text-parchment/60"}`}
          >
            {t("forAi")}
          </a>
        </div>
      </div>
      <SiteChatWidget />
    </footer>
  );
}
