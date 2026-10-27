import Link from "next/link";
import { ArrowUpRight, Phone } from "lucide-react";
import type { ComponentType, ReactNode, SVGProps } from "react";
import { DemoCallLink, TrackedCtaLink } from "./TrackedCtaLink";

/**
 * Shared section primitives for the public marketing pages, so every page
 * shares the same rhythm: hero → stat band → feature grids → CTA banner.
 * All server-renderable (no client JS).
 */

export function PageHero({
  eyebrow,
  title,
  subtitle,
  children,
  glow = false
}: {
  eyebrow?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
  /** Faint radial brand glow behind the hero (the homepage turns this on). */
  glow?: boolean;
}) {
  return (
    <section className="relative isolate mx-auto max-w-4xl px-6 pb-16 pt-16 text-center sm:pt-20">
      {glow && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 -top-16 -z-10 h-[26rem] bg-[radial-gradient(60%_60%_at_50%_0%,color-mix(in_srgb,var(--claw-green)_9%,transparent),transparent_70%)]"
        />
      )}
      {eyebrow && (
        <p className="animate-fade-slide-up mb-4 text-xs font-semibold uppercase tracking-[0.22em] text-signal-teal">{eyebrow}</p>
      )}
      <h1 className="animate-fade-slide-up stagger-1 font-display text-4xl font-bold leading-tight tracking-tight text-parchment text-balance sm:text-5xl">{title}</h1>
      {subtitle && (
        <p className="animate-fade-slide-up stagger-2 mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-parchment/60">{subtitle}</p>
      )}
      {children && <div className="animate-fade-slide-up stagger-3 mt-9">{children}</div>}
    </section>
  );
}

export type Stat = { value: string; label: string };

export function StatBand({
  stats,
  tone = "dark",
  className
}: {
  stats: Stat[];
  /** Light bands use white cards and ink figures. Bright green text disappears on parchment. */
  tone?: "dark" | "light";
  className?: string;
}) {
  const light = tone === "light";
  return (
    <section className={["mx-auto max-w-6xl px-4 pb-16 sm:px-6", className].filter(Boolean).join(" ")}>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stats.map((s) => (
          <div
            key={s.label}
            className={
              light
                ? "rounded-xl border border-parchment/10 bg-surface-card px-4 py-5 text-center sm:px-5 sm:py-6"
                : "rounded-xl border border-parchment/10 bg-parchment/[0.03] px-5 py-6 text-center"
            }
          >
            {light && <div aria-hidden className="mx-auto mb-3 h-1 w-8 rounded-full bg-claw-green" />}
            <p className={`text-2xl font-bold sm:text-3xl ${light ? "text-parchment" : "text-claw-green"}`}>
              {s.value}
            </p>
            <p
              className={`mt-2 text-xs leading-snug sm:text-sm ${light ? "text-parchment/65" : "text-parchment/55"}`}
            >
              {s.label}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

export type Feature = {
  title: string;
  description: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** When set, the whole card links there (a detail page or the docs). */
  href?: string;
};

export function FeatureCard({
  feature,
  tone = "dark"
}: {
  feature: Feature;
  tone?: "dark" | "light";
}) {
  const light = tone === "light";
  const card = (
    <div
      className={
        light
          ? "marketing-reveal h-full rounded-xl border border-parchment/10 bg-surface-card p-6 transition-[border-color,background-color,transform,box-shadow] duration-200 hover:border-parchment/20 hover:shadow-[0_8px_30px_rgba(13,34,53,0.08)] motion-safe:hover:-translate-y-0.5"
          : "marketing-reveal h-full rounded-xl border border-parchment/10 bg-parchment/[0.02] p-6 transition-[border-color,background-color,transform,box-shadow] duration-200 hover:border-signal-teal/40 hover:bg-parchment/[0.04] hover:shadow-[0_8px_30px_rgba(0,0,0,0.35)] motion-safe:hover:-translate-y-0.5"
      }
    >
      {light && <div aria-hidden className="mb-3 h-1 w-8 rounded-full bg-claw-green" />}
      <div className="mb-2 flex items-center gap-2">
        <feature.Icon className="h-5 w-5 shrink-0 text-claw-green" />
        <h3 className={`font-semibold ${light ? "text-parchment" : "text-parchment"}`}>{feature.title}</h3>
        {feature.href && (
          <ArrowUpRight
            aria-hidden
            className={`ml-auto h-4 w-4 shrink-0 ${light ? "text-parchment/35" : "text-parchment/35"}`}
          />
        )}
      </div>
      <p className={`text-sm leading-relaxed ${light ? "text-parchment/65" : "text-parchment/50"}`}>
        {feature.description}
      </p>
    </div>
  );

  if (feature.href) {
    return (
      <Link
        href={feature.href}
        className={`block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-claw-green/60 focus-visible:ring-offset-2 ${light ? "focus-visible:ring-offset-parchment" : "focus-visible:ring-offset-deep-ink"}`}
      >
        {card}
      </Link>
    );
  }
  return card;
}

export function FeatureGrid({
  features,
  columns = 3,
  centerLastRow = false,
  tone = "dark"
}: {
  features: Feature[];
  columns?: 2 | 3;
  /** Centers a short final row instead of stranding it bottom-left (the features page turns this on). */
  centerLastRow?: boolean;
  tone?: "dark" | "light";
}) {
  if (!centerLastRow) {
    const cols = columns === 3 ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-2";
    return (
      <div className={`grid grid-cols-1 gap-6 ${cols}`}>
        {features.map((f) => (
          <FeatureCard key={f.title} feature={f} tone={tone} />
        ))}
      </div>
    );
  }

  // Half-width tracks (4 = two visual columns at sm, 6 = three at lg) so a
  // leftover card can start mid-grid; two tracks plus the inner gap equal one
  // plain-grid column, so card sizes match the un-centered variant exactly.
  const n = features.length;
  const cols = columns === 3 ? "sm:grid-cols-4 lg:grid-cols-6" : "sm:grid-cols-4";
  const lastCard = [
    n % 2 === 1 ? "sm:col-start-2" : "",
    columns === 3 && n % 3 === 1 ? "lg:col-start-3" : "",
    // The sm offset bleeds into lg (min-width media), so reset it when the lg
    // rows already divide evenly.
    columns === 3 && n % 3 !== 1 && n % 2 === 1 ? "lg:col-start-auto" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const secondToLastCard = columns === 3 && n % 3 === 2 ? "lg:col-start-2" : "";
  const placement = (index: number) =>
    index === n - 1 ? lastCard : index === n - 2 ? secondToLastCard : "";

  return (
    <div className={`grid grid-cols-1 gap-6 ${cols}`}>
      {features.map((f, index) => (
        <div key={f.title} className={`sm:col-span-2 ${placement(index)}`.trim()}>
          <FeatureCard feature={f} tone={tone} />
        </div>
      ))}
    </div>
  );
}

export function SectionHeading({
  eyebrow,
  title,
  subtitle,
  tone = "dark"
}: {
  eyebrow?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  tone?: "dark" | "light";
}) {
  const light = tone === "light";
  return (
    <div className="mb-10 text-center">
      {eyebrow && (
        <p
          className={`mb-3 text-xs font-semibold uppercase tracking-[0.22em] ${light ? "text-parchment/60" : "text-signal-teal"}`}
        >
          {eyebrow}
        </p>
      )}
      <h2
        className={`font-display text-2xl font-bold text-balance sm:text-3xl ${light ? "text-parchment" : "text-parchment"}`}
      >
        {title}
      </h2>
      {subtitle && (
        <p className={`mx-auto mt-4 max-w-2xl ${light ? "text-parchment/65" : "text-parchment/55"}`}>
          {subtitle}
        </p>
      )}
    </div>
  );
}

export function CtaBanner({
  title,
  subtitle,
  ctaLabel = "Get Started",
  ctaHref = "/onboard",
  secondaryLabel,
  secondaryHref,
  secondaryMetaEvent,
  secondaryDial = false,
  className,
  tone = "dark"
}: {
  title: string;
  subtitle?: string;
  ctaLabel?: string;
  ctaHref?: string;
  /** Optional second action. A path, or a tel: link when it should dial. */
  secondaryLabel?: string;
  secondaryHref?: string;
  /** Sent on the second action when the base pixel is already loaded. */
  secondaryMetaEvent?: "Contact";
  /**
   * Homepage call button: dial the demo line, then open Get Started.
   * Takes the place of secondaryHref.
   */
  secondaryDial?: boolean;
  className?: string;
  tone?: "dark" | "light";
}) {
  const light = tone === "light";
  return (
    <section className={["mx-auto max-w-3xl px-4 pb-24 text-center sm:px-6", className].filter(Boolean).join(" ")}>
      <div
        className={
          light
            ? "rounded-2xl border border-parchment/10 bg-surface-card p-6 sm:p-10"
            : "rounded-2xl border border-claw-green/20 bg-claw-green/5 p-10"
        }
      >
        <h2 className={`mb-3 font-display text-2xl font-bold ${light ? "text-parchment" : "text-parchment"}`}>
          {title}
        </h2>
        {subtitle && (
          <p className={`mb-8 ${light ? "text-parchment/65" : "text-parchment/50"}`}>{subtitle}</p>
        )}
        <div className="flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
          <TrackedCtaLink
            href={ctaHref}
            event="cta_get_started"
            eventProps={{ source: "banner" }}
            className="w-full text-center sm:w-auto"
          >
            {ctaLabel}
          </TrackedCtaLink>
          {secondaryLabel && secondaryDial && (
            <DemoCallLink
              source="banner"
              variant={light ? "outline" : "secondary"}
              className="w-full text-center sm:w-auto"
            >
              <Phone className="mr-2 inline h-4 w-4 align-text-bottom" aria-hidden />
              {secondaryLabel}
            </DemoCallLink>
          )}
          {secondaryLabel && secondaryHref && !secondaryDial && (
            <TrackedCtaLink
              href={secondaryHref}
              asAnchor={!secondaryHref.startsWith("/") || secondaryHref.startsWith("//")}
              variant={light ? "outline" : "secondary"}
              event="demo_call_click"
              eventProps={{ source: "banner" }}
              metaEvent={secondaryMetaEvent}
              className="w-full text-center sm:w-auto"
            >
              <Phone className="mr-2 inline h-4 w-4 align-text-bottom" aria-hidden />
              {secondaryLabel}
            </TrackedCtaLink>
          )}
        </div>
      </div>
    </section>
  );
}

export type FaqItem = { question: string; answer: ReactNode };

/**
 * Server-rendered accordion via native details/summary, no client JS, and
 * the answers stay in the HTML for SEO.
 */
export function FaqAccordion({
  items,
  tone = "dark",
  columns = 1
}: {
  items: FaqItem[];
  tone?: "dark" | "light";
  columns?: 1 | 2;
}) {
  const light = tone === "light";
  return (
    <div className={columns === 2 ? "grid grid-cols-1 items-start gap-3 lg:grid-cols-2" : "space-y-3"}>
      {items.map((item) => (
        <details
          key={item.question}
          className={
            light
              ? "group rounded-xl border border-parchment/10 bg-surface-card open:border-parchment/25"
              : "group rounded-xl border border-parchment/10 bg-parchment/[0.02] open:border-signal-teal/30"
          }
        >
          <summary
            className={`flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-left text-sm font-semibold [&::-webkit-details-marker]:hidden ${light ? "text-parchment" : "text-parchment"}`}
          >
            {item.question}
            <span
              aria-hidden
              className={`transition-transform group-open:rotate-45 ${light ? "text-parchment/40" : "text-parchment/40"}`}
            >
              +
            </span>
          </summary>
          <div className={`px-5 pb-5 text-sm leading-relaxed ${light ? "text-parchment/70" : "text-parchment/60"}`}>
            {item.answer}
          </div>
        </details>
      ))}
    </div>
  );
}
