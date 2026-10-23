import Image from "next/image";
import { CalendarCheck, Check, Mail, Phone, Users, type LucideIcon } from "lucide-react";
import type { ComponentType, ReactNode, SVGProps } from "react";
import { TrackedCtaLink } from "./TrackedCtaLink";

type ChipIcon = LucideIcon | ComponentType<SVGProps<SVGSVGElement>>;

/** Camera glyph. This lucide version does not export an Instagram icon. */
function InstagramMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden {...props}>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Homepage hero only. The photo is a generated stand-in (public/marketing/
 * hero-coworker.webp). Swap the file when a photo we own is ready. Chips are
 * HTML so the labels can be translated. On a phone they wrap in a two-column
 * grid under the photo. From xl up they sit on the right of the photo.
 */

export type HeroChip = { label: string; status: string };

const CHIP_ICONS: ChipIcon[] = [Phone, Users, InstagramMark, Mail, CalendarCheck];

function Chip({ chip, icon: Icon }: { chip: HeroChip; icon: ChipIcon }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-xl border border-parchment/10 bg-surface-card px-3 py-2.5 shadow-sm">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-claw-green text-deep-ink">
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <span className="min-w-0 text-left">
        <span className="block truncate text-xs font-semibold text-parchment">{chip.label}</span>
        <span className="block truncate text-[11px] text-parchment/60">{chip.status}</span>
      </span>
    </li>
  );
}

export function HomeHero({
  eyebrow,
  title,
  subtitle,
  seeItLabel,
  callLabel,
  imageAlt,
  trust,
  chips
}: {
  eyebrow: string;
  title: ReactNode;
  subtitle: string;
  seeItLabel: string;
  callLabel: string;
  imageAlt: string;
  trust: string[];
  chips: HeroChip[];
}) {
  const chipItems = (suffix: string) =>
    chips.map((chip, index) => (
      <Chip key={`${suffix}-${chip.label}`} chip={chip} icon={CHIP_ICONS[index] ?? Phone} />
    ));

  return (
    <section className="relative isolate mx-auto max-w-6xl px-4 pb-6 pt-8 sm:px-6 sm:pt-14 lg:pb-8 lg:pt-16">
      <div className="grid items-center gap-8 lg:grid-cols-2 lg:gap-10">
        <div className="min-w-0">
          <p className="animate-fade-slide-up mb-4 text-xs font-semibold uppercase tracking-[0.22em] text-parchment/55">
            {eyebrow}
          </p>
          <h1 className="animate-fade-slide-up stagger-1 font-display text-[2rem] font-bold leading-[1.12] tracking-tight text-parchment text-balance sm:text-5xl">
            {title}
          </h1>
          <p className="animate-fade-slide-up stagger-2 mt-5 max-w-xl text-base leading-relaxed text-parchment/70 sm:text-lg">
            {subtitle}
          </p>
          <div className="animate-fade-slide-up stagger-3 mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
            <TrackedCtaLink
              href="#watch"
              asAnchor
              event="cta_see_in_action"
              eventProps={{ source: "hero" }}
              className="w-full text-center sm:w-auto"
            >
              {seeItLabel}
            </TrackedCtaLink>
            <TrackedCtaLink
              href="/onboard"
              variant="outline"
              event="demo_call_click"
              eventProps={{ source: "hero" }}
              metaEvent="Contact"
              className="w-full text-center sm:w-auto"
            >
              <Phone className="mr-2 inline h-4 w-4 align-text-bottom" aria-hidden />
              {callLabel}
            </TrackedCtaLink>
          </div>
          <ul className="mt-6 flex flex-col gap-2 text-sm text-parchment/75 sm:flex-row sm:flex-wrap sm:gap-x-5 sm:gap-y-2">
            {trust.map((item) => (
              <li key={item} className="flex items-center gap-2">
                <Check className="h-4 w-4 shrink-0 text-parchment" aria-hidden />
                {item}
              </li>
            ))}
          </ul>
        </div>

        <div className="relative mx-auto w-full min-w-0 max-w-xl lg:max-w-none">
          <div className="relative aspect-[4/3] overflow-hidden rounded-2xl border border-parchment/10">
            <Image
              src="/marketing/hero-coworker.webp"
              alt={imageAlt}
              fill
              priority
              sizes="(min-width: 1024px) 36rem, 100vw"
              className="object-cover object-[center_20%]"
            />
          </div>
          <ul className="absolute inset-y-3 right-3 hidden w-52 flex-col justify-center gap-2.5 xl:flex">
            {chipItems("desk")}
          </ul>
          <ul className="mt-3 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 xl:hidden">
            {chipItems("phone")}
          </ul>
        </div>
      </div>
    </section>
  );
}
