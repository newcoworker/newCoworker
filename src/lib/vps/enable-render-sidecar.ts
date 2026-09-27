/**
 * Install the AiFlow render sidecar on a box we are keeping.
 *
 * A Starter image on kvm2 or larger has no Chromium because the Starter
 * deploy tears the sidecar down. Moving that customer to Standard or
 * Enterprise does not need a new VM: the machine already holds the stack.
 * kvm1 does not. This path never buys hardware and never runs on kvm1.
 *
 * The repo already on the box is the source. We do not fetch origin.
 * A missing `/opt/aiflow-render/.env` is seeded from the platform token and
 * the tenant's existing gateway token. We do not mint a new gateway token,
 * because that would rotate auth out from under the live box.
 *
 * The tunnel hostname is added before any SSH. If that step cannot run,
 * the container is not started: a sidecar with no hostname is unreachable
 * and looks installed.
 */

import { cloudflareTunnelProvisionerFromEnv } from "@/lib/cloudflare/tunnel";
import { getActiveGatewayTokenForBusiness } from "@/lib/db/vps-gateway-tokens";
import { getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "@/lib/hostinger/client";
import { sshExecPinned } from "@/lib/hostinger/ssh-pinned";
import { logger } from "@/lib/logger";

export type EnableRenderSidecarResult =
  | { ok: true }
  | { ok: false; reason: string };

function bashSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Remote script: find the checkout already on the box, seed the render env
 * only when it is missing, rsync the sidecar, and rebuild that container.
 * Secrets are single-quoted. The script does not print them.
 */
export function buildRenderSidecarRemoteScript(input: {
  renderToken: string;
  platformUrl: string;
  gatewayToken: string;
}): string {
  const renderToken = bashSingleQuote(input.renderToken);
  const platformUrl = bashSingleQuote(input.platformUrl);
  const gatewayToken = bashSingleQuote(input.gatewayToken);
  return `
set -euo pipefail
DEST=/opt/aiflow-render
REPO=""
for candidate in /opt/*-repo; do
  if [ -d "$candidate/vps/aiflow-render" ]; then
    REPO="$candidate"
    break
  fi
done
if [ -z "$REPO" ]; then
  echo "ERROR: no /opt/*-repo checkout contains vps/aiflow-render" >&2
  exit 1
fi
mkdir -p "$DEST"
if [ ! -f "$DEST/.env" ]; then
  printf 'PORT=8080\\nAIFLOW_RENDER_TOKEN=%s\\nAIFLOW_PLATFORM_URL=%s\\nAIFLOW_GATEWAY_TOKEN=%s\\n' \\
    ${renderToken} ${platformUrl} ${gatewayToken} > "$DEST/.env"
  chmod 600 "$DEST/.env"
fi
rsync -a --delete --exclude .env --exclude node_modules "$REPO/vps/aiflow-render/" "$DEST/"
cd "$DEST" && docker compose up -d --build --force-recreate
`.trim();
}

function platformUrlFromEnv(): string {
  const app = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (app) return app;
  return process.env.APP_BASE_URL?.trim() ?? "";
}

/**
 * Turn the render sidecar on for a kept box. Failures are reasons, not
 * throws: the plan change has already been paid for and must still flip
 * the tier.
 */
export async function enableRenderSidecarForUpgrade(input: {
  businessId: string;
  vmId: number;
  servingSize: string | null;
}): Promise<EnableRenderSidecarResult> {
  if (input.servingSize === "kvm1") {
    return { ok: false, reason: "kvm1" };
  }

  const renderToken = process.env.AIFLOW_RENDER_TOKEN?.trim() ?? "";
  if (!renderToken) {
    return { ok: false, reason: "no_render_token" };
  }

  let gatewayToken: string | null;
  try {
    gatewayToken = await getActiveGatewayTokenForBusiness(input.businessId);
  } catch (err) {
    logger.warn("render sidecar: gateway token lookup failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, reason: "no_gateway_token" };
  }
  if (!gatewayToken) {
    return { ok: false, reason: "no_gateway_token" };
  }

  const provisioner = cloudflareTunnelProvisionerFromEnv();
  if (!provisioner) {
    return { ok: false, reason: "no_tunnel_provisioner" };
  }
  try {
    await provisioner({ businessId: input.businessId, renderEnabled: true });
  } catch (err) {
    logger.warn("render sidecar: tunnel update failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, reason: "tunnel_failed" };
  }

  let key: Awaited<ReturnType<typeof getActiveVpsSshKeyForBusiness>>;
  try {
    key = await getActiveVpsSshKeyForBusiness(input.businessId);
  } catch (err) {
    logger.warn("render sidecar: ssh key lookup failed", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, reason: "no_ssh_key" };
  }
  if (!key) {
    return { ok: false, reason: "no_ssh_key" };
  }

  let ip: string | null = null;
  try {
    const client = new HostingerClient({
      baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
      token: process.env.HOSTINGER_API_TOKEN ?? ""
    });
    const vm = await client.getVirtualMachine(input.vmId);
    ip = vm.ipv4?.find((addr) => addr?.address)?.address ?? null;
  } catch (err) {
    logger.warn("render sidecar: VM address lookup failed", {
      businessId: input.businessId,
      vmId: input.vmId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, reason: "no_ip" };
  }
  if (!ip) {
    return { ok: false, reason: "no_ip" };
  }

  const script = buildRenderSidecarRemoteScript({
    renderToken,
    platformUrl: platformUrlFromEnv(),
    gatewayToken
  });

  let result: Awaited<ReturnType<typeof sshExecPinned>>;
  try {
    result = await sshExecPinned(key, {
      host: ip,
      username: key.ssh_username || "root",
      privateKeyPem: key.private_key_pem,
      command: "bash -s",
      stdin: script,
      timeoutMs: 15 * 60 * 1000
    });
  } catch (err) {
    logger.warn("render sidecar: ssh failed", {
      businessId: input.businessId,
      vmId: input.vmId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, reason: "ssh_failed" };
  }
  if (result.exitCode !== 0) {
    logger.warn("render sidecar: remote command failed", {
      businessId: input.businessId,
      vmId: input.vmId,
      exitCode: result.exitCode
    });
    return { ok: false, reason: "remote_failed" };
  }
  return { ok: true };
}
