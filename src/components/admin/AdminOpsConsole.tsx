"use client";

/**
 * Start an admin ops job and watch its log.
 *
 * Fleet and per-tenant pages both use this. Destructive runs ask for a
 * confirm click. A fleet run also asks the operator to type FLEET. vps-exec
 * asks them to type the command a second time. The API enforces the same
 * checks, so the buttons are not the only gate.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { FLEET_ACK } from "@/lib/admin/ops-catalog";

type Scope = "tenant" | "fleet";

type PublicJob = {
  id: string;
  kind: string;
  scope: Scope;
  businessId: string | null;
  dryRun: boolean;
  params: Record<string, unknown>;
  status: string;
  actorEmail: string;
  log: string;
  stepIndex: number;
  stepTotal: number;
  error: string | null;
  createdAt: string;
};

const SIZES = ["kvm1", "kvm2", "kvm4", "kvm8"] as const;

type EmailWorkerStatus = {
  scriptName: string;
  versionId: string | null;
  deployedAt: string | null;
  missingEnv: string[];
  error: string | null;
};

function jobIsOpen(status: string): boolean {
  return status === "queued" || status === "running" || status === "pending";
}

function jobTouchesTenant(job: PublicJob, businessId: string): boolean {
  if (job.scope === "fleet" || job.businessId === businessId) return true;
  const other = job.params.otherBusinessId;
  return typeof other === "string" && other.toLowerCase() === businessId.toLowerCase();
}

async function readJson(res: Response): Promise<{ ok: boolean; data?: { job?: PublicJob; jobs?: PublicJob[]; workerNote?: string | null }; error?: { message?: string } }> {
  return res.json();
}

export function AdminOpsConsole({
  scope,
  businessId,
  businessName
}: {
  scope: Scope;
  businessId?: string;
  businessName?: string;
}) {
  const [jobs, setJobs] = useState<PublicJob[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dryRun, setDryRun] = useState(true);
  const [size, setSize] = useState<(typeof SIZES)[number]>("kvm2");
  const [command, setCommand] = useState("");
  const [commandEcho, setCommandEcho] = useState("");
  const [timeoutSec, setTimeoutSec] = useState(120);
  const [fleetAck, setFleetAck] = useState("");
  const [otherBusinessId, setOtherBusinessId] = useState("");
  const [swapAck, setSwapAck] = useState("");
  const [pendingKind, setPendingKind] = useState<string | null>(null);
  const [emailStatus, setEmailStatus] = useState<EmailWorkerStatus | null>(null);

  const active = jobs.find((job) => job.id === activeId) ?? null;

  async function refreshList() {
    const params = new URLSearchParams({ limit: "20" });
    const res = await fetch(`/api/admin/ops/jobs?${params}`);
    const json = await readJson(res);
    if (!res.ok) throw new Error(json.error?.message ?? "Could not load jobs");
    const rows = json.data?.jobs ?? [];
    const mine =
      scope === "tenant" && businessId
        ? rows.filter((job) => jobTouchesTenant(job, businessId))
        : rows.filter((job) => job.scope === "fleet");
    setJobs(mine);
  }

  useEffect(() => {
    // The job list lives on the server. Load it once after mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshList().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Could not load jobs");
    });
    // The list is loaded once per page. Later refreshes are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, businessId]);

  useEffect(() => {
    if (scope !== "fleet") return;
    let cancelled = false;
    // The last deploy lives on Cloudflare. Load it after mount and after a job finishes.
    fetch("/api/admin/ops/email-worker")
      .then((res) => res.json().then((json) => ({ res, json })))
      .then(({ res, json }) => {
        if (cancelled) return;
        if (!res.ok || !json.data) {
          setEmailStatus({
            scriptName: "",
            versionId: null,
            deployedAt: null,
            missingEnv: [],
            error: json.error?.message ?? "Could not read the email worker"
          });
          return;
        }
        setEmailStatus(json.data as EmailWorkerStatus);
      })
      .catch(() => {
        if (cancelled) return;
        setEmailStatus({
          scriptName: "",
          versionId: null,
          deployedAt: null,
          missingEnv: [],
          error: "Could not read the email worker"
        });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, active?.id, active?.status]);

  useEffect(() => {
    if (!active || !jobIsOpen(active.status)) return;
    const timer = setInterval(() => {
      fetch(`/api/admin/ops/jobs/${active.id}`)
        .then((res) => res.json())
        .then((json) => {
          const job = json.data?.job as PublicJob | undefined;
          if (!job) return;
          setJobs((current) => current.map((row) => (row.id === job.id ? job : row)));
        })
        .catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [active]);

  async function start(kind: string, confirmed: boolean) {
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        kind,
        scope,
        dryRun: kind === "vps_exec" || kind === "vps_posture_check" || kind === "box_verify" ? false : dryRun,
        confirm: confirmed
      };
      if (scope === "tenant") payload.businessId = businessId;
      if (kind === "migrate_vps_size") payload.size = size;
      if (kind === "vps_exec") {
        payload.command = command;
        payload.commandEcho = commandEcho;
        payload.timeoutSec = timeoutSec;
      }
      if (scope === "fleet") payload.fleetAck = fleetAck;
      if (kind === "swap_vps") {
        payload.otherBusinessId = otherBusinessId;
        payload.swapAck = swapAck;
      }
      const res = await fetch("/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      const json = await readJson(res);
      if (!res.ok) throw new Error(json.error?.message ?? "Could not start the job");
      const job = json.data?.job;
      if (!job) throw new Error("The server did not return a job");
      setJobs((current) => [job, ...current.filter((row) => row.id !== job.id)]);
      setActiveId(job.id);
      setPendingKind(null);
      setCommandEcho("");
      setFleetAck("");
      setSwapAck("");
      if (json.data?.workerNote) setError(json.data.workerNote);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the job");
    } finally {
      setBusy(false);
    }
  }

  function ask(kind: string) {
    const readOnly = kind === "vps_posture_check" || kind === "box_verify";
    const harmless = readOnly || (dryRun && kind !== "vps_exec");
    if (harmless) {
      void start(kind, false);
      return;
    }
    setPendingKind(kind);
    setError(null);
  }

  async function resume(id: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/ops/jobs/${id}/resume`, { method: "POST" });
      const json = await readJson(res);
      if (!res.ok) throw new Error(json.error?.message ?? "Could not resume");
      if (json.data?.workerNote) setError(json.data.workerNote);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resume");
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/ops/jobs/${id}/cancel`, { method: "POST" });
      const json = await readJson(res);
      if (!res.ok) throw new Error(json.error?.message ?? "Could not cancel");
      const job = json.data?.job;
      if (job) setJobs((current) => current.map((row) => (row.id === job.id ? job : row)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not cancel");
    } finally {
      setBusy(false);
    }
  }

  const who = scope === "tenant" ? businessName ?? "this tenant" : "every tenant box";

  return (
    <div className="space-y-4">
      <p className="text-xs text-parchment/50">
        Runs on the server, one box at a time. Logs stay on this page. Secrets are not sent to the browser.
      </p>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={dryRun} onChange={(event) => setDryRun(event.target.checked)} />
        Dry-run when the action supports one (chat-worker update, full redeploy, hardware move, VPS swap, email worker)
      </label>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => ask("update_chat_worker")} loading={busy}>
          Update chat worker
        </Button>
        <Button size="sm" variant="secondary" onClick={() => ask("redeploy_deploy_client")} loading={busy}>
          Full client redeploy
        </Button>
        <Button size="sm" variant="secondary" onClick={() => ask("box_verify")} loading={busy}>
          Verify box
        </Button>
        <Button size="sm" variant="secondary" onClick={() => ask("vps_posture_check")} loading={busy}>
          Billing posture
        </Button>
      </div>
      {scope === "fleet" && (
        <div className="space-y-2 rounded-md border border-parchment/15 p-3">
          <p className="text-xs font-semibold">Email worker</p>
          <p className="text-xs text-parchment/70">
            nc-email-inbound receives every tenant mailbox. Deploy sends the code in this deployment to Cloudflare. Secrets already on the worker stay. Vars come from wrangler.toml.
          </p>
          {emailStatus === null ? (
            <p className="text-xs text-parchment/50">Checking the last deploy...</p>
          ) : emailStatus.missingEnv.length > 0 ? (
            <p className="text-xs text-spark-orange">
              Set {emailStatus.missingEnv.join(" and ")} on this deployment. The token needs Workers Scripts Read and Write.
            </p>
          ) : emailStatus.error ? (
            <p className="text-xs text-spark-orange">{emailStatus.error}</p>
          ) : emailStatus.versionId ? (
            <p className="text-xs text-parchment/80">
              Last deployed version {emailStatus.versionId}
              {emailStatus.deployedAt ? ` at ${emailStatus.deployedAt}` : ""}.
            </p>
          ) : (
            <p className="text-xs text-parchment/80">
              No deployment recorded for {emailStatus.scriptName || "the email worker"}.
            </p>
          )}
          <Button size="sm" variant="secondary" onClick={() => ask("deploy_email_worker")} loading={busy}>
            Deploy email worker
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5"
          value={size}
          onChange={(event) => setSize(event.target.value as (typeof SIZES)[number])}
        >
          {SIZES.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
        <Button size="sm" variant="secondary" onClick={() => ask("migrate_vps_size")} loading={busy}>
          Move hardware
        </Button>
      </div>
      {scope === "tenant" && (
        <div className="space-y-2">
          <p className="text-xs text-parchment/70">
            Swap {who} onto another tenant&apos;s VM, and that tenant onto this VM. A box that
            answers is backed up first. A box that does not answer keeps that tenant&apos;s latest
            stored backup and is installed when it answers. Both VMs keep running. Renewal stays
            as it is.
          </p>
          <input
            className="w-full rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5 font-mono"
            placeholder="other tenant business id"
            value={otherBusinessId}
            onChange={(event) => setOtherBusinessId(event.target.value)}
          />
          <Button size="sm" variant="danger" onClick={() => ask("swap_vps")} loading={busy}>
            Swap VPS with another tenant
          </Button>
        </div>
      )}
      <div className="space-y-2">
        <p className="text-xs text-spark-orange">
          Root shell on {who}. This is the extra confirm: type the command twice
          {scope === "fleet" ? `, then type ${FLEET_ACK}` : ""}.
        </p>
        <input
          className="w-full rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5 font-mono"
          placeholder="command, for example docker ps"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
        />
        <input
          className="w-full rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5 font-mono"
          placeholder="type the command again"
          value={commandEcho}
          onChange={(event) => setCommandEcho(event.target.value)}
        />
        <label className="flex items-center gap-2 text-xs">
          Timeout seconds
          <input
            type="number"
            min={10}
            max={540}
            className="w-20 rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1"
            value={timeoutSec}
            onChange={(event) => setTimeoutSec(Number(event.target.value))}
          />
        </label>
        <Button size="sm" variant="danger" onClick={() => ask("vps_exec")} loading={busy}>
          Run command
        </Button>
      </div>
      {pendingKind && (
        <div className="space-y-2 rounded-md border border-spark-orange/40 p-3">
          {pendingKind === "deploy_email_worker" ? (
            <p className="text-xs text-spark-orange">
              Deploy nc-email-inbound from this deployment. Secrets already on the worker stay. Vars are replaced from wrangler.toml. Type {FLEET_ACK} to confirm.
            </p>
          ) : pendingKind === "swap_vps" ? (
            <p className="text-xs text-spark-orange">
              Swap {who} with {otherBusinessId || "the other tenant"}. A box that answers is backed
              up first. A box that does not answer is restored from its latest stored backup when
              it answers. Both VMs keep running. Renewal stays as it is. Type the other tenant&apos;s
              business id to confirm.
            </p>
          ) : (
            <p className="text-xs text-spark-orange">
              {pendingKind} on {who}
              {dryRun && pendingKind !== "vps_exec" ? " (dry-run)" : ""}. This changes live boxes.
            </p>
          )}
          {pendingKind === "swap_vps" && (
            <input
              className="w-full rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5 font-mono"
              placeholder="type the other tenant business id"
              value={swapAck}
              onChange={(event) => setSwapAck(event.target.value)}
            />
          )}
          {scope === "fleet" && (
            <input
              className="rounded-md bg-deep-ink/80 border border-parchment/20 text-parchment text-sm px-2 py-1.5 font-mono"
              placeholder={`Type ${FLEET_ACK}`}
              value={fleetAck}
              onChange={(event) => setFleetAck(event.target.value)}
            />
          )}
          <div className="flex gap-2">
            <Button size="sm" variant="danger" loading={busy} onClick={() => start(pendingKind, true)}>
              Confirm
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setPendingKind(null)}>
              Back
            </Button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-spark-orange">{error}</p>}
      <div className="space-y-2">
        {jobs.length === 0 && <p className="text-xs text-parchment/40">No jobs yet.</p>}
        {jobs.map((job) => (
          <button
            key={job.id}
            type="button"
            className="block w-full text-left text-xs font-mono text-parchment/80 hover:text-parchment"
            onClick={() => setActiveId(job.id)}
          >
            {job.status} {job.kind} {job.scope}
            {job.dryRun ? " dry-run" : ""}
            {job.kind === "deploy_email_worker" && typeof job.params.versionId === "string" && job.params.versionId
              ? ` version ${job.params.versionId}`
              : ""}{" "}
            {job.createdAt.slice(0, 16)}
          </button>
        ))}
      </div>
      {active && (
        <div className="space-y-2">
          <div className="flex gap-2">
            {jobIsOpen(active.status) && (
              <>
                <Button size="sm" variant="secondary" onClick={() => resume(active.id)} loading={busy}>
                  Resume
                </Button>
                <Button size="sm" variant="danger" onClick={() => cancel(active.id)} loading={busy}>
                  Cancel
                </Button>
              </>
            )}
          </div>
          <p className="text-xs text-parchment/50">
            {active.status} step {active.stepIndex}/{active.stepTotal}
            {active.error ? ` ${active.error}` : ""}
          </p>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-deep-ink/80 p-3 text-xs text-parchment">
            {active.log || "(no log yet)"}
          </pre>
        </div>
      )}
    </div>
  );
}
