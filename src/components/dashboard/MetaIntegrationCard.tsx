"use client";

/**
 * Direct Meta (Facebook) Lead Ads connection card for
 * /dashboard/integrations.
 *
 * The two-click alternative to the Zapier/Make/Privyr bridges: "Connect
 * Facebook" runs our platform Meta app's OAuth (via
 * /api/integrations/meta/connect), then the owner picks which Page to
 * watch, we subscribe it to leadgen webhooks and every new ad lead starts
 * their webhook AiFlows within seconds (source "facebook_lead_ads").
 *
 * One row per connected Page, oldest first. Each row keeps its own
 * Facebook login, its own settings, and its own label; every write sends
 * that row's connectionId. "Add another Page" is Enterprise-only and
 * starts a fresh Facebook login (mode=add). A downgrade pauses the extra
 * Pages instead of removing them, and the paused rows stay listed.
 *
 * API contract (/api/integrations/meta):
 *   GET    ?businessId=…       (state + Page options while pending, plus
 *                               the full `connections` list)
 *   POST   {businessId, pageId, connectionId} (finish setup: subscribe +
 *                               activate one row)
 *   PATCH  {businessId, isActive, connectionId}
 *   PATCH  {businessId, dmAutoReply, connectionId}
 *   PATCH  {businessId, datasetId, connectionId}
 *   PATCH  {businessId, label, connectionId} (blank stores null)
 *   DELETE {businessId, connectionId}
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

/** Keep in sync with MAX_META_CONNECTIONS_ENTERPRISE in src/lib/meta/tier-cap.ts. */
const ENTERPRISE_PAGE_CAP = 10;

type MetaConnection = {
  id: string;
  business_id: string;
  status: "pending" | "active";
  page_id: string | null;
  page_name: string | null;
  account_name: string | null;
  /** Owner-facing label, shown next to the Page name. Null until set. */
  label?: string | null;
  dataset_id: string | null;
  capi_enabled: boolean;
  /**
   * AI replies to Messenger and Instagram DMs. Missing means ON, the
   * column default, so a row from before the field shipped does not flip
   * the switch off.
   */
  dm_auto_reply_enabled?: boolean;
  is_active: boolean;
  /** Meta is refusing the token; the owner must reconnect. */
  needs_reconnect?: boolean;
  has_page_token: boolean;
  created_at: string;
  updated_at: string;
};

type PageOption = { id: string; name: string };

type Props = {
  businessId: string;
  /** Every connection row, oldest first. */
  initialConnections: MetaConnection[];
  /** The business's plan tier ("enterprise" gates add-another). */
  tier: string | null;
};

const secondaryLinkClass =
  "inline-flex items-center justify-center gap-2 px-3 py-1.5 text-sm rounded-md " +
  "bg-signal-teal text-deep-ink hover:bg-signal-teal/90 focus:ring-signal-teal font-semibold " +
  "focus:outline-none focus:ring-2";

function connectHref(businessId: string, params?: Record<string, string>): string {
  const qs = new URLSearchParams({ businessId, ...(params ?? {}) });
  return `/api/integrations/meta/connect?${qs.toString()}`;
}

function MetaConnectionRow({
  businessId,
  connection,
  onUpdate,
  onRemove,
  onBanner
}: {
  businessId: string;
  connection: MetaConnection;
  onUpdate: (next: MetaConnection) => void;
  onRemove: (connectionId: string) => void;
  onBanner: (message: string | null) => void;
}) {
  const [pages, setPages] = useState<PageOption[]>([]);
  const [selectedPage, setSelectedPage] = useState("");
  const [loadingPages, setLoadingPages] = useState(false);
  const [savingPage, setSavingPage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [datasetInput, setDatasetInput] = useState(connection.dataset_id ?? "");
  const [savingDataset, setSavingDataset] = useState(false);
  const [datasetMessage, setDatasetMessage] = useState<string | null>(null);
  const [labelInput, setLabelInput] = useState(connection.label ?? "");
  const [savingLabel, setSavingLabel] = useState(false);
  const [labelMessage, setLabelMessage] = useState<string | null>(null);
  const [savingAutoReply, setSavingAutoReply] = useState(false);

  const pending = connection.status === "pending";
  const paused = !pending && !connection.is_active;
  const needsReconnect = Boolean(connection.needs_reconnect);
  const dmAutoReply = connection.dm_auto_reply_enabled !== false;
  const pageName = connection.page_name ?? connection.page_id ?? "Unnamed Page";

  // A dataset and a label belong to ONE Page: when the row itself changes
  // (a reconnect re-picks the Page, or the list refresh lands), re-seed
  // the inputs from it instead of letting a stale value attach to the
  // new Page (Bugbot 4cc8f6c4). Adjusted during render, the React-blessed
  // way to re-seed state from props, so no effect is involved.
  const savedDatasetId = connection.dataset_id ?? "";
  const [prevDatasetId, setPrevDatasetId] = useState(savedDatasetId);
  if (savedDatasetId !== prevDatasetId) {
    setPrevDatasetId(savedDatasetId);
    setDatasetInput(savedDatasetId);
  }
  const savedLabel = connection.label ?? "";
  const [prevLabel, setPrevLabel] = useState(savedLabel);
  if (savedLabel !== prevLabel) {
    setPrevLabel(savedLabel);
    setLabelInput(savedLabel);
  }

  // A pending row needs its Page options (server-side Graph call), scoped
  // to this row: the list GET never offers Pages, only a GET carrying this
  // row's connectionId does.
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (cancelled) return;
      setLoadingPages(true);
      try {
        const res = await fetch(
          `/api/integrations/meta?businessId=${encodeURIComponent(businessId)}` +
            `&connectionId=${encodeURIComponent(connection.id)}`
        );
        const json = (await res.json()) as {
          data?: { pages?: PageOption[] };
        };
        if (cancelled) return;
        setPages(json.data?.pages ?? []);
      } finally {
        if (!cancelled) setLoadingPages(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pending, businessId, connection.id]);

  async function patchRow(
    intent: Record<string, unknown>
  ): Promise<MetaConnection | null> {
    const res = await fetch("/api/integrations/meta", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ businessId, connectionId: connection.id, ...intent })
    });
    const json = (await res.json()) as {
      data?: MetaConnection;
      error?: { message?: string };
    };
    if (!res.ok || !json.data) {
      onBanner(json.error?.message ?? "Could not update that Page");
      return null;
    }
    onUpdate(json.data);
    return json.data;
  }

  async function selectPage() {
    if (!selectedPage) return;
    onBanner(null);
    setSavingPage(true);
    try {
      const res = await fetch("/api/integrations/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          pageId: selectedPage,
          connectionId: connection.id
        })
      });
      const json = (await res.json()) as {
        data?: MetaConnection;
        error?: { message?: string };
      };
      if (!res.ok || !json.data) {
        onBanner(json.error?.message ?? "Could not connect the Page");
        return;
      }
      onUpdate(json.data);
    } finally {
      setSavingPage(false);
    }
  }

  async function saveDataset() {
    setDatasetMessage(null);
    setSavingDataset(true);
    try {
      const saved = await patchRow({ datasetId: datasetInput.trim() });
      if (!saved) {
        setDatasetMessage(
          "Could not save that dataset ID. It should be the numeric ID from Events Manager."
        );
        return;
      }
      setDatasetMessage(
        saved.dataset_id ? "Saved. Stage changes now report to Meta." : "Dataset cleared."
      );
    } catch {
      setDatasetMessage("Network error");
    } finally {
      setSavingDataset(false);
    }
  }

  async function saveLabel() {
    setLabelMessage(null);
    setSavingLabel(true);
    try {
      const saved = await patchRow({ label: labelInput });
      if (!saved) {
        setLabelMessage("Could not save that label.");
        return;
      }
      setLabelMessage(saved.label ? "Label saved." : "Label cleared.");
    } catch {
      setLabelMessage("Network error");
    } finally {
      setSavingLabel(false);
    }
  }

  async function setDmAutoReply(enabled: boolean) {
    onBanner(null);
    setSavingAutoReply(true);
    try {
      await patchRow({ dmAutoReply: enabled });
    } catch {
      onBanner("Network error");
    } finally {
      setSavingAutoReply(false);
    }
  }

  async function setActive(isActive: boolean) {
    onBanner(null);
    setBusy(true);
    try {
      await patchRow({ isActive });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    onBanner(null);
    setBusy(true);
    try {
      const res = await fetch("/api/integrations/meta", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, connectionId: connection.id })
      });
      if (res.ok) {
        onRemove(connection.id);
      } else {
        const json = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        onBanner(json?.error?.message ?? "Could not disconnect");
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * Reconnect runs through fetch, not a plain link, so a refusal lands in
   * the card banner the same way "Turn back on" does instead of leaving
   * the page. A JSON client gets the Facebook login URL back (see the
   * connect route); a document navigation would get the redirect instead.
   */
  async function reconnect() {
    onBanner(null);
    setBusy(true);
    try {
      const res = await fetch(
        connectHref(businessId, { connectionId: connection.id }),
        { headers: { Accept: "application/json" } }
      );
      const json = (await res.json().catch(() => null)) as {
        data?: { loginUrl?: string };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.data?.loginUrl) {
        onBanner(json?.error?.message ?? "Could not reconnect that Page");
        return;
      }
      window.location.assign(json.data.loginUrl);
    } catch {
      onBanner("Network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      data-testid={`meta-connection-${connection.id}`}
      className={`rounded-md border p-3 space-y-4 ${
        paused ? "border-spark-orange/40 bg-spark-orange/5" : "border-parchment/10 bg-deep-ink/20"
      }`}
    >
      {pending ? (
        <div className="space-y-3">
          <p className="text-xs text-parchment/60">
            Facebook connected
            {connection.account_name ? (
              <>
                {" "}as <span className="text-parchment/90">{connection.account_name}</span>
              </>
            ) : null}
            . Pick the Page that runs your lead ads:
          </p>
          {loadingPages ? (
            <p className="text-xs text-parchment/40">Loading your Pages…</p>
          ) : pages.length === 0 ? (
            <p className="text-xs text-spark-orange">
              No Pages found on that Facebook account. Make sure you&apos;re an admin
              of the Page that runs your ads, then reconnect.
            </p>
          ) : (
            <select
              className="w-full rounded-md bg-ink-black/40 border border-parchment/15 px-3 py-2 text-sm text-parchment focus:outline-none focus:border-signal-teal/60"
              value={selectedPage}
              onChange={(e) => setSelectedPage(e.target.value)}
              aria-label="Choose a Page to watch for leads"
            >
              <option value="">Choose a Page…</option>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void selectPage()}
              loading={savingPage}
              disabled={!selectedPage}
            >
              Watch this Page for leads
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => void disconnect()} loading={busy}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="text-xs text-parchment/60">
            Watching{" "}
            <span className="text-parchment/90">{pageName}</span>
            {connection.label ? (
              <span className="text-parchment/90"> · {connection.label}</span>
            ) : null}
            {" "}for new leads
            {connection.account_name ? (
              <span className="text-parchment/40"> · connected by {connection.account_name}</span>
            ) : null}
            {paused ? (
              <span className="text-spark-orange"> · Paused</span>
            ) : null}
            {needsReconnect ? (
              <span className="text-spark-orange"> · Needs reconnect</span>
            ) : null}
          </div>

          {needsReconnect ? (
            <p className="text-xs text-spark-orange">
              Facebook stopped accepting our requests for this account, so leads, replies, and
              scheduled posts are paused. This usually means the Facebook password changed, the
              Page role was removed, or the app was removed. Reconnect below to resume; nothing
              is lost.
            </p>
          ) : null}

          {paused ? (
            <p className="text-xs text-spark-orange">
              Paused. New leads and replies for this Page are held until you turn it back on.
            </p>
          ) : null}

          <div>
            <label
              className="block text-xs text-parchment/50 mb-1"
              htmlFor={`meta-label-${connection.id}`}
            >
              Label
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id={`meta-label-${connection.id}`}
                type="text"
                className="min-w-[12rem] flex-1 rounded-md bg-ink-black/40 border border-parchment/15 px-3 py-1.5 text-xs text-parchment focus:outline-none focus:border-signal-teal/60"
                placeholder="Label, e.g. Main Page"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                aria-label={`Label for ${pageName}`}
                disabled={savingLabel}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void saveLabel()}
                loading={savingLabel}
                disabled={labelInput === (connection.label ?? "")}
              >
                Save label
              </Button>
            </div>
            {labelMessage ? (
              <p className="mt-1 text-[11px] text-parchment/70" role="status">
                {labelMessage}
              </p>
            ) : null}
          </div>

          <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-parchment">
                  Auto-reply to Messenger &amp; Instagram DMs
                </p>
                <p className="text-[11px] text-parchment/40 mt-0.5">
                  Off keeps the Page connected and saves new DMs for you to answer by
                  hand, with no automatic reply.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={dmAutoReply}
                aria-label={`Auto-reply to Messenger and Instagram DMs for ${pageName}`}
                disabled={savingAutoReply}
                onClick={() => void setDmAutoReply(!dmAutoReply)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  dmAutoReply ? "bg-claw-green" : "bg-parchment/20"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-deep-ink transition-transform ${
                    dmAutoReply ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>
          </div>

          <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
            <p className="text-[11px] text-parchment/40">
              Ads feedback:{" "}
              {connection.dataset_id && connection.capi_enabled && connection.is_active ? (
                <span className="text-claw-green">
                  on, booked and stage changes are reported back to Meta so your ads
                  optimize for lead quality
                </span>
              ) : connection.dataset_id && connection.capi_enabled ? (
                <span>
                  paused with the connection, stage changes are held and report to
                  Meta once the connection is re-enabled.
                </span>
              ) : (
                <span>
                  off. Add your Conversions API dataset below and moving a lead to
                  Booked (or any pipeline stage) starts training your ads on lead
                  quality.
                </span>
              )}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                type="text"
                inputMode="numeric"
                className="min-w-[12rem] flex-1 rounded-md bg-ink-black/40 border border-parchment/15 px-3 py-1.5 font-mono text-xs text-parchment focus:outline-none focus:border-signal-teal/60"
                placeholder="Dataset ID, e.g. 1234567890123456"
                value={datasetInput}
                onChange={(e) => setDatasetInput(e.target.value)}
                aria-label="Conversions API dataset ID"
                disabled={savingDataset}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void saveDataset()}
                loading={savingDataset}
                disabled={datasetInput.trim() === (connection.dataset_id ?? "")}
              >
                Save
              </Button>
            </div>
            <p className="mt-2 text-[11px] text-parchment/40">
              In{" "}
              <a
                href="https://business.facebook.com/events_manager2"
                target="_blank"
                rel="noreferrer"
                className="text-signal-teal hover:underline"
              >
                Meta Events Manager
              </a>
              , open <strong>Connect data sources → CRM</strong>, create the dataset,
              then paste its ID here. Meta requires the advertiser to create it, so we
              cannot do this step for you. Leave blank to turn the feedback loop off.
            </p>
            {datasetMessage ? (
              <p className="mt-2 text-[11px] text-parchment/70" role="status">
                {datasetMessage}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void setActive(!connection.is_active)}
              loading={busy}
            >
              {connection.is_active ? "Pause" : "Turn back on"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void reconnect()}
              loading={busy}
            >
              Reconnect / change Page
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => void disconnect()} loading={busy}>
              Disconnect
            </Button>
          </div>
        </>
      )}
    </li>
  );
}

export function MetaIntegrationCard({ businessId, initialConnections, tier }: Props) {
  const [connections, setConnections] = useState<MetaConnection[]>(initialConnections);
  const [banner, setBanner] = useState<string | null>(null);

  // Generation of the list: every local edit bumps it, so a mount refresh
  // that was already in flight when the edit landed is ignored instead of
  // wiping the newer state (a pause, disconnect, label save, or Page pick
  // that finished first, or a removed Page reappearing as connected).
  const listGenerationRef = useRef(0);

  // Refresh the list once on mount: the OAuth callback lands back on this
  // page, and the server-rendered list predates the new row until then.
  // A failed refresh keeps the server-rendered list.
  useEffect(() => {
    let cancelled = false;
    const generation = listGenerationRef.current;
    void (async () => {
      try {
        const res = await fetch(
          `/api/integrations/meta?businessId=${encodeURIComponent(businessId)}`
        );
        const json = (await res.json()) as {
          data?: { connections?: MetaConnection[] };
        };
        if (
          !cancelled &&
          generation === listGenerationRef.current &&
          res.ok &&
          Array.isArray(json.data?.connections)
        ) {
          setConnections(json.data.connections);
        }
      } catch {
        // Keep the server-rendered list.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  function updateConnection(next: MetaConnection) {
    listGenerationRef.current += 1;
    setConnections((current) =>
      current.map((c) => (c.id === next.id ? next : c))
    );
  }

  function removeConnection(connectionId: string) {
    listGenerationRef.current += 1;
    setConnections((current) => current.filter((c) => c.id !== connectionId));
  }

  const isEnterprise = tier === "enterprise";
  const connectedCount = connections.filter(
    (c) => c.page_id !== null && c.page_id !== ""
  ).length;
  const anyPausedConnected = connections.some(
    (c) => c.page_id !== null && c.page_id !== "" && c.is_active === false
  );
  const anyNeedsReconnect = connections.some((c) => c.needs_reconnect);
  const anyActive = connections.some((c) => c.status === "active");
  const anyPending = connections.some((c) => c.status === "pending");
  const statusLabel =
    connections.length === 0
      ? "Not connected"
      : anyNeedsReconnect
        ? "Needs reconnect"
        : anyActive
          ? connectedCount === 1
            ? "Connected"
            : `${connectedCount} Pages connected`
          : anyPending
            ? "Almost there"
            : "Not connected";

  const firstDmAutoReply = connections[0]?.dm_auto_reply_enabled !== false;

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-parchment">
            Meta Lead Ads (Facebook &amp; Instagram)
          </h3>
          <p className="text-xs text-parchment/50 mt-1">
            Connect your Facebook Page and every new ad lead starts your webhook
            AiFlows within seconds, no Zapier or Make account needed.
          </p>
        </div>
        <Badge
          className="whitespace-nowrap"
          variant={
            anyNeedsReconnect
              ? "high_load"
              : anyActive
                ? "success"
                : anyPending
                  ? "pending"
                  : "neutral"
          }
        >
          {statusLabel}
        </Badge>
      </div>

      {banner ? <p className="text-xs text-spark-orange mt-3">{banner}</p> : null}

      {/*
        Downgrade copy only: a paused connected Page plus at least one
        other connected Page, the leftover after a downgrade (extras
        paused, one kept). Owners can pause on every plan, so a single
        paused Page is a manual pause, not a downgrade, and its row's own
        "Turn back on" is the way back.
      */}
      {!isEnterprise && anyPausedConnected && connectedCount >= 2 ? (
        <p className="text-xs text-spark-orange mt-3">
          These Pages were paused because this business is no longer on Enterprise.
          They were not removed. Upgrade to Enterprise to turn them back on, up to{" "}
          {ENTERPRISE_PAGE_CAP} Pages.
        </p>
      ) : null}

      {connections.length === 0 ? (
        <div className="space-y-3 mt-4">
          <a href={connectHref(businessId)} className={secondaryLinkClass}>
            Connect Facebook
          </a>
          <p className="text-[11px] text-parchment/40">
            You&apos;ll log into Facebook and grant access to the Page that runs your
            ads. Prefer a bridge instead? The{" "}
            <Link
              href="/dashboard/aiflows/guides/meta-leads"
              className="text-signal-teal hover:underline"
            >
              bridge setup guide
            </Link>{" "}
            (Make.com / Zapier / Privyr) works too.
          </p>
        </div>
      ) : (
        <>
          <ul className="space-y-3 mt-4">
            {connections.map((connection) => (
              <MetaConnectionRow
                key={connection.id}
                businessId={businessId}
                connection={connection}
                onUpdate={updateConnection}
                onRemove={removeConnection}
                onBanner={setBanner}
              />
            ))}
          </ul>

          <div className="mt-4">
            {isEnterprise ? (
              connectedCount < ENTERPRISE_PAGE_CAP ? (
                <div className="space-y-2">
                  <a
                    href={connectHref(businessId, { mode: "add" })}
                    className={secondaryLinkClass}
                  >
                    Add another Page
                  </a>
                  <p className="text-[11px] text-parchment/40">
                    Each Page signs in with its own Facebook login.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <Button type="button" variant="secondary" size="sm" disabled>
                    Add another Page
                  </Button>
                  <p className="text-[11px] text-parchment/40">
                    You already have {ENTERPRISE_PAGE_CAP} connected Pages, the
                    Enterprise limit. Disconnect a Page first to add another.
                  </p>
                </div>
              )
            ) : (
              <p className="text-[11px] text-parchment/40">
                Enterprise connects up to {ENTERPRISE_PAGE_CAP} Facebook Pages.
                Upgrade to Enterprise to add another Page.
              </p>
            )}
          </div>

          <p className="text-[11px] text-parchment/40 mt-4">
            New leads start your{" "}
            <Link
              href="/dashboard/aiflows/guides/meta-leads"
              className="text-signal-teal hover:underline"
            >
              webhook AiFlows
            </Link>{" "}
            with source <code className="text-parchment/60">facebook_lead_ads</code>,
            the same shape as the bridge path, so existing flows keep working.{" "}
            {firstDmAutoReply ? (
              <>
                On Standard and above, Messenger and Instagram DMs are answered
                automatically and appear under{" "}
                <Link href="/dashboard/messenger" className="text-signal-teal hover:underline">
                  Messenger
                </Link>
                .
              </>
            ) : (
              <>
                Messenger and Instagram DMs are saved under{" "}
                <Link href="/dashboard/messenger" className="text-signal-teal hover:underline">
                  Messenger
                </Link>{" "}
                for you to answer by hand. Your coworker does not reply to them.
              </>
            )}
          </p>
        </>
      )}
    </Card>
  );
}
