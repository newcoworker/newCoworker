import Link from "next/link";
import type { Metadata } from "next";
import {
  ArrowRight,
  BarChart3,
  Brain,
  CalendarCheck,
  CalendarClock,
  Languages,
  LayoutDashboard,
  MessagesSquare,
  MessageSquareText,
  Phone,
  PhoneForwarded,
  Rocket,
  ShieldCheck,
  Sparkles,
  Users,
  Workflow,
  Zap,
  type LucideIcon
} from "lucide-react";
import { getLocale, getTranslations } from "next-intl/server";
import { MarketingNav } from "@/components/marketing/MarketingNav";
import { MarketingFooter } from "@/components/marketing/MarketingFooter";
import { TrackedCtaLink } from "@/components/marketing/TrackedCtaLink";
import { JsonLd } from "@/components/marketing/JsonLd";
import { HomeHero } from "@/components/marketing/HomeHero";
import { DemoPlayer } from "@/components/marketing/DemoPlayer";
import { DEMO_VIDEO_POSTER_AT, DEMO_VIDEO_SRC } from "@/components/marketing/demo-video";
import { PlanCards } from "@/components/pricing/PlanCards";
import { INDUSTRIES } from "@/app/(marketing)/industries/data";
import {
  CtaBanner,
  FaqAccordion,
  FeatureGrid,
  SectionHeading,
  StatBand,
  type FaqItem,
  type Feature
} from "@/components/marketing/sections";
import type { AppLocale } from "@/i18n/routing";
import { esAlternatesForRequest } from "@/lib/i18n/es-metadata";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";
import { formatPricePerMonthLocalized } from "@/lib/i18n/format";
import { getPeriodPricing } from "@/lib/plans/tier";
import { TIER_LIMITS } from "@/lib/plans/limits";
import { SITE_URL } from "@/lib/marketing/site-url";

const FEATURE_DEFS: {
  key: string;
  Icon: Feature["Icon"];
}[] = [
  { key: "voiceCoworker", Icon: Phone },
  { key: "warmTransfer", Icon: PhoneForwarded },
  { key: "textingRcs", Icon: MessageSquareText },
  { key: "everyChannel", Icon: MessagesSquare },
  { key: "speaksTheirLanguage", Icon: Languages },
  { key: "callSummaries", Icon: Sparkles },
  { key: "analyticsAlerts", Icon: BarChart3 },
  { key: "automatedWorkflows", Icon: Workflow },
  { key: "appIntegrations", Icon: Zap },
  { key: "permanentMemory", Icon: Brain },
  { key: "appointmentBooking", Icon: CalendarCheck },
  { key: "bookingPage", Icon: CalendarClock },
  { key: "complianceGuardrails", Icon: ShieldCheck },
  { key: "yourDashboard", Icon: LayoutDashboard },
  { key: "deployMinutes", Icon: Rocket }
];

const STEP_KEYS = ["step1", "step2", "step3"] as const;
const PRIVACY_KEYS = ["dedicated", "isolated", "memory", "security"] as const;

const OUTCOME_DEFS: { title: string; body: string; points: string; Icon: LucideIcon }[] = [
  {
    title: "outcomeMissTitle",
    body: "outcomeMissBody",
    points: "outcomeMissPoints",
    Icon: Phone
  },
  {
    title: "outcomeLeadsTitle",
    body: "outcomeLeadsBody",
    points: "outcomeLeadsPoints",
    Icon: Users
  },
  {
    title: "outcomeDoneTitle",
    body: "outcomeDoneBody",
    points: "outcomeDonePoints",
    Icon: Zap
  },
  {
    title: "outcomeKnowTitle",
    body: "outcomeKnowBody",
    points: "outcomeKnowPoints",
    Icon: BarChart3
  }
];

const FAQ_KEYS = ["faqSound", "faqHuman", "faqBusiness", "faqTools", "faqNumber", "faqData"] as const;

const CHIP_KEYS = ["chipCall", "chipLead", "chipInstagram", "chipEmail", "chipBooking"] as const;

export async function generateMetadata(): Promise<Metadata> {
  const tHome = await getTranslations("marketing.home");
  const alternates = await esAlternatesForRequest("/");
  return {
    // Document title is buyer-search copy (AI receptionist / 24/7 answering).
    // Visible H1 is heroTitle + heroHighlight (the clone-your-best-employee line).
    title: tHome("metaTitle"),
    description: tHome("metaDescription"),
    alternates,
    openGraph: {
      title: tHome("ogTitle"),
      description: tHome("ogDescription"),
      url: alternates.canonical,
      images: ["/opengraph-image"]
    },
    twitter: {
      card: "summary_large_image",
      title: tHome("ogTitle"),
      description: tHome("ogDescription"),
      images: ["/twitter-image"]
    }
  };
}

export default async function HomePage() {
  const t = await getTranslations("marketing");
  const locale = (await getLocale()) as AppLocale;
  const starterFrom = formatPricePerMonthLocalized(
    getPeriodPricing("starter", "biennial").monthlyCents,
    locale
  );

  const features: Feature[] = FEATURE_DEFS.map(({ key, Icon }) => ({
    title: t(`features.${key}.title`),
    description: t(`features.${key}.description`),
    Icon
  }));

  const faq: FaqItem[] = FAQ_KEYS.map((key) => ({
    question: t(`home.${key}Q`),
    answer: t(`home.${key}A`)
  }));

  const productJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "New Coworker",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    url: SITE_URL,
    description: t("home.metaDescription"),
    offers: {
      "@type": "AggregateOffer",
      priceCurrency: "USD",
      lowPrice: (getPeriodPricing("starter", "biennial").monthlyCents / 100).toFixed(2),
      highPrice: (getPeriodPricing("standard", "monthly").monthlyCents / 100).toFixed(2),
      offerCount: 3,
      url: `${SITE_URL}/pricing`
    }
  };

  return (
    <div className="min-h-screen overflow-x-clip bg-deep-ink text-parchment">
      <JsonLd data={productJsonLd} />
      <MarketingNav tone="light" />

      <HomeHero
        eyebrow={t("home.heroEyebrow")}
        title={
          <>
            {t("home.heroTitle")}{" "}
            <span className="underline decoration-claw-green decoration-[3px] underline-offset-[6px]">
              {t("home.heroHighlight")}
            </span>
          </>
        }
        subtitle={t("home.heroSubtitle")}
        seeItLabel={t("home.seeItInAction")}
        callLabel={t("home.callAiNow")}
        imageAlt={t("home.imageAlt")}
        trust={[t("home.trustSetup"), t("home.trustGuarantee"), t("home.trustServer")]}
        chips={CHIP_KEYS.map((key) => ({
          label: t(`home.${key}`),
          status: t(`home.${key}Status`)
        }))}
      />

      <section id="try-it" className="mx-auto max-w-6xl scroll-mt-24 px-4 pb-16 sm:px-6">
        <div className="rounded-2xl border border-parchment/10 bg-surface-card p-6 text-center sm:p-10">
          <p className="mb-3 text-xs font-semibold uppercase tracking-[0.22em] text-parchment/55">
            {t("home.tryNow")}
          </p>
          <h2 className="text-2xl font-bold text-balance text-parchment sm:text-3xl">{t("home.callDemoTitle")}</h2>
          <p className="mx-auto mt-4 max-w-xl text-parchment/70">{t("home.callDemoBody")}</p>
          <TrackedCtaLink
            href="/onboard"
            event="demo_call_click"
            eventProps={{ source: "try_it" }}
            metaEvent="Contact"
            className="mt-7 w-full text-center sm:w-auto"
          >
            <Phone className="mr-2 inline h-4 w-4 align-text-bottom" aria-hidden />
            {t("home.callAiNow")}
          </TrackedCtaLink>
        </div>
      </section>

      <div>
        <div id="proof">
          <StatBand
            tone="light"
            className="pt-16"
            stats={[
              { value: t("stats.stat1Value"), label: t("stats.stat1Label") },
              {
                value: t("stats.stat2Value", {
                  calls: TIER_LIMITS.standard.maxConcurrentCalls
                }),
                label: t("stats.stat2Label")
              },
              { value: t("stats.stat3Value"), label: t("stats.stat3Label") },
              { value: t("stats.stat4Value"), label: t("stats.stat4Label") }
            ]}
          />

          <section className="mx-auto max-w-6xl px-4 sm:px-6 pb-16" aria-labelledby="industry-strip-label">
            <p
              id="industry-strip-label"
              className="mb-8 text-center text-xs font-semibold uppercase tracking-[0.22em] text-parchment/55"
            >
              {t("home.industryEyebrow")}
            </p>
            <ul className="flex flex-wrap items-start justify-center gap-x-8 gap-y-6">
              {INDUSTRIES.map((industry) => (
                <li key={industry.slug}>
                  <Link
                    href={localizedMarketingHref(`/industries/${industry.slug}`, locale)}
                    className="group flex w-28 flex-col items-center gap-2 text-center"
                  >
                    <industry.Icon
                      className="h-7 w-7 text-parchment/45 transition-colors group-hover:text-parchment"
                      aria-hidden
                    />
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-parchment/60 group-hover:text-parchment">
                      {t(`industries.${industry.i18nKey}.name`)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>

          <section id="watch" className="mx-auto max-w-6xl scroll-mt-24 px-4 pb-20 sm:px-6">
            <div className="grid items-center gap-8 lg:grid-cols-2 lg:gap-12">
              <DemoPlayer
                src={DEMO_VIDEO_SRC}
                posterAt={DEMO_VIDEO_POSTER_AT}
                overlay={t("home.demoOverlay")}
                playLabel={t("home.demoPlay")}
              />
              <div>
                <p className="mb-3 text-xs font-semibold uppercase tracking-[0.22em] text-parchment/55">
                  {t("home.demoEyebrow")}
                </p>
                <h2 className="text-3xl font-bold text-balance text-parchment sm:text-4xl">
                  {t("home.demoTitle")}
                  <span className="mt-1 block underline decoration-claw-green decoration-[3px] underline-offset-[6px]">
                    {t("home.demoHighlight")}
                  </span>
                </h2>
                <p className="mt-4 max-w-xl leading-relaxed text-parchment/70">{t("home.demoBody")}</p>
                <TrackedCtaLink
                  href="/onboard"
                  event="cta_get_started"
                  eventProps={{ source: "watch" }}
                  size="md"
                  className="mt-6 w-full text-center sm:w-auto"
                >
                  {t("home.demoCta")}
                  <ArrowRight className="ml-2 inline h-4 w-4 align-text-bottom" aria-hidden />
                </TrackedCtaLink>
              </div>
            </div>
          </section>

          <section className="mx-auto max-w-6xl px-4 sm:px-6 pb-20">
            <SectionHeading
              tone="light"
              eyebrow={t("home.outcomesEyebrow")}
              title={t("home.outcomesTitle")}
              subtitle={t("home.outcomesSubtitle")}
            />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {OUTCOME_DEFS.map(({ title, body, points, Icon }) => (
                <article
                  key={title}
                  className="row-span-4 grid grid-rows-subgrid gap-y-0 rounded-2xl border border-parchment/10 bg-surface-card p-6"
                >
                  <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-full bg-claw-green text-deep-ink">
                    <Icon className="h-5 w-5" aria-hidden />
                  </div>
                  <h3 className="text-sm font-bold uppercase leading-snug tracking-wide text-parchment">
                    {t(`home.${title}`)}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-parchment/70">{t(`home.${body}`)}</p>
                  <p className="mt-4 border-t border-parchment/10 pt-4 text-xs leading-relaxed text-parchment/55">
                    {t(`home.${points}`)}
                  </p>
                </article>
              ))}
            </div>
          </section>
        </div>

        <div id="education">
          <section className="mx-auto max-w-6xl px-4 sm:px-6 pb-20">
            <SectionHeading
              tone="light"
              title={
                <>
                  {t("home.featuresTitle")}{" "}
                  <span className="underline decoration-claw-green decoration-2 underline-offset-4">
                    {t("home.featuresHighlight")}
                  </span>
                </>
              }
              subtitle={t("home.featuresSubtitle")}
            />
            <FeatureGrid features={features} tone="light" />
          </section>

          <div className="border-y border-parchment/10 bg-surface-card">
            <section className="mx-auto max-w-6xl px-4 sm:px-6 py-20">
              <SectionHeading
                tone="light"
                eyebrow={t("home.howEyebrow")}
                title={t("home.howTitle")}
                subtitle={t("home.howSubtitle")}
              />
              <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                {STEP_KEYS.map((key, index) => (
                  <div
                    key={key}
                    className="marketing-reveal rounded-xl border border-parchment/10 bg-surface-card p-6"
                  >
                    <div className="mb-4 flex h-9 w-9 items-center justify-center rounded-full bg-claw-green text-sm font-bold text-deep-ink">
                      {index + 1}
                    </div>
                    <h3 className="font-semibold text-parchment">{t(`steps.${key}.title`)}</h3>
                    <p className="mt-2 text-sm leading-relaxed text-parchment/65">
                      {t(`steps.${key}.description`)}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <section className="mx-auto max-w-6xl px-4 sm:px-6 py-20">
            <div className="rounded-2xl border border-parchment/10 bg-surface-card p-8 sm:p-10">
              <div className="grid grid-cols-1 items-center gap-8 lg:grid-cols-2">
                <div>
                  <p className="mb-3 text-xs font-semibold uppercase tracking-[0.22em] text-parchment/55">
                    {t("home.privacyEyebrow")}
                  </p>
                  <h2 className="text-2xl font-bold text-parchment sm:text-3xl">{t("home.privacyTitle")}</h2>
                  <p className="mt-4 leading-relaxed text-parchment/70">{t("home.privacyBody")}</p>
                </div>
                <ul className="space-y-3">
                  {PRIVACY_KEYS.map((key) => (
                    <li key={key} className="flex items-start gap-3 text-sm text-parchment/75">
                      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-parchment" />
                      {t(`privacyBullets.${key}`)}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </section>
        </div>
      </div>

      <section id="pricing" className="mx-auto max-w-6xl scroll-mt-24 px-4 py-16 sm:px-6 sm:py-20">
        <SectionHeading
          tone="light"
          eyebrow={t("home.pricingEyebrow")}
          title={t("home.pricingTitle")}
          subtitle={
            <>
              {t("home.plansFrom")}{" "}
              <span className="underline decoration-claw-green decoration-2 underline-offset-4">
                {starterFrom}
              </span>
              . {t("home.plansTeaser")}
            </>
          }
        />
        <PlanCards tone="light" />
        <p className="mt-8 text-center">
          <Link
            href={localizedMarketingHref("/pricing", locale)}
            className="inline-block w-full rounded-lg border border-parchment/20 px-8 py-3 text-center text-sm font-semibold text-parchment transition-colors hover:bg-parchment/5 sm:w-auto"
          >
            {t("home.comparePlans")}
          </Link>
        </p>
      </section>

      <div id="faq" className="scroll-mt-24">
        <section className="mx-auto max-w-6xl px-4 sm:px-6 py-20">
          <SectionHeading
            tone="light"
            eyebrow={t("home.faqEyebrow")}
            title={t("home.faqTitle")}
          />
          <FaqAccordion items={faq} tone="light" columns={2} />
          <p className="mt-8 text-center">
            <Link
              href={localizedMarketingHref("/faq", locale)}
              className="text-sm font-semibold text-parchment underline decoration-claw-green decoration-2 underline-offset-4"
            >
              {t("home.faqAll")}
            </Link>
          </p>
        </section>
      </div>

      <CtaBanner
        tone="light"
        className="pt-16 sm:pt-20"
        title={t("home.ctaTitle")}
        subtitle={t("home.ctaSubtitle")}
        ctaLabel={t("home.ctaLabel")}
        ctaHref="/onboard"
        secondaryLabel={t("home.callAiNow")}
        secondaryHref="/onboard"
        secondaryMetaEvent="Contact"
      />

      <MarketingFooter tone="light" />
    </div>
  );
}
