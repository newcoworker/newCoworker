/**
 * Typed client for the real Hostinger Developer API.
 *
 * Docs: https://developers.hostinger.com/
 * SDKs consulted to pin endpoint shapes: `hostinger/api-php-sdk`,
 *                                       `hostinger/api-python-sdk`.
 *
 * Everything here is *primitive*, a thin, composable wrapper around the REST
 * endpoints. Orchestration (keypair generation, post-install script content,
 * retry + polling, SSH exec) lives in sibling modules so this file stays
 * strictly Hostinger-contract-shaped and easy to mock in tests.
 *
 * Hostinger does NOT expose a `POST /exec` endpoint, any command execution
 * happens via SSH against the public IP with a private key we minted
 * ourselves. See `./ssh.ts`.
 */

type FetchLike = typeof fetch;

export const DEFAULT_HOSTINGER_BASE_URL = "https://developers.hostinger.com";

/**
 * Timeout for the one call that charges the card. Deliberately far above the
 * 30s default: Hostinger has been observed materializing the VM and its
 * billing subscription ~58s after returning (Amy Laidlaw, Jul 28 2026), and an
 * abort at 30s is indistinguishable to us from a real failure, so it sends the
 * orchestrator down the fail-but-charge recovery path for a purchase that
 * actually succeeded. Three minutes buys ~3x headroom over the worst observed
 * materialization.
 */
export const PURCHASE_TIMEOUT_MS = 180_000;

export type HostingerClientOptions = {
  baseUrl?: string;
  token: string;
  fetchImpl?: FetchLike;
  /** Per-request timeout in ms. Default: 30s. Hostinger's provisioning endpoints routinely need 10–20s; tighter timeouts cause spurious failures. */
  timeoutMs?: number;
  /** Optional User-Agent tag used on every outgoing request. */
  userAgent?: string;
};

export type CatalogPrice = {
  id: string;
  name: string;
  currency: string;
  /** Amount in the smallest currency subunit (cents for USD). */
  price: number;
  first_period_price?: number;
  period: number;
  period_unit: "month" | "year" | string;
};

export type CatalogItem = {
  id: string;
  name: string;
  category: string;
  prices: CatalogPrice[];
};

export type PaymentMethod = {
  id: number;
  name: string;
  identifier: string;
  payment_method: string;
  is_default: boolean;
  is_expired: boolean;
  is_suspended: boolean;
};

export type DataCenter = {
  id: number;
  name: string;
  location: string;
  city: string;
  continent: string;
};

export type VpsTemplate = {
  id: number;
  name: string;
  description?: string;
};

export type PublicKey = {
  id: number;
  name: string;
  key: string;
};

export type Snapshot = {
  id?: number;
  virtual_machine_id?: number;
  state?: "available" | "creating" | "deleting" | "restoring" | "error" | string;
  created_at?: string;
};

export type BillingSubscription = {
  id: string;
  /** e.g. `active`, `non_renewing`, `cancelled` (live API, Jul 2026). */
  status: string;
  /** Plan label, e.g. "KVM 2" (live API, Jul 2026). */
  name?: string;
  /**
   * Billing-cycle length + unit (live API, Jul 2026): a monthly box is
   * `billing_period: 1, billing_period_unit: "month"`; a 2-year term box is
   * `billing_period: 2, billing_period_unit: "year"`.
   */
  billing_period?: number;
  billing_period_unit?: string;
  currency_code?: string;
  /** Cents. `renewal_price` is what the next cycle costs. */
  total_price?: number;
  renewal_price?: number;
  is_auto_renewed?: boolean;
  expires_at?: string | null;
  next_billing_at?: string | null;
  created_at?: string;
  /**
   * Legacy fields, the live list API stopped returning these (verified Jul
   * 2026; VM↔billing mapping now comes from the VM detail's
   * `subscription_id`). Kept optional for older API surfaces + fallbacks.
   */
  resource_id?: string;
  category?: string;
  period_unit?: string;
  period?: number;
  item_id?: string;
};

export type PostInstallScript = {
  id: number;
  name: string;
  content: string;
  created_at?: string;
  updated_at?: string;
};

export type VpsSetupRequest = {
  data_center_id: number;
  template_id: number;
  password?: string;
  hostname?: string;
  /** Array of public-key resource IDs previously returned by {@link HostingerClient.createPublicKey}. */
  public_key_ids?: number[];
  post_install_script_id?: number;
  install_monarx?: boolean;
  enable_backups?: boolean;
  ns1?: string;
  ns2?: string;
};

export type VpsPurchaseRequest = {
  /** Price item id from {@link HostingerClient.listCatalog} (e.g. `hostingercom-vps-kvm2-usd-1m`). */
  item_id: string;
  /** Optional, Hostinger uses the account default when omitted. */
  payment_method_id?: number;
  setup: VpsSetupRequest;
  coupons?: string[];
};

export type VirtualMachineState =
  | "initial"
  | "installing"
  | "running"
  | "stopped"
  | "suspended"
  | "error"
  | string;

export type VirtualMachine = {
  id: number;
  firewall_group_id?: number | null;
  subscription_id?: string;
  plan?: string;
  hostname?: string;
  state: VirtualMachineState;
  actions_lock?: "locked" | "unlocked" | string;
  cpus?: number;
  memory?: number;
  disk?: number;
  bandwidth?: number;
  ns1?: string;
  ns2?: string;
  ipv4?: Array<{ id: number; address: string; ptr?: string }>;
  ipv6?: Array<{ id: number; address: string; ptr?: string }>;
  template?: VpsTemplate;
  data_center?: DataCenter;
  created_at?: string;
};

/**
 * Raw wire shape of a purchase response, both spellings we have to accept.
 *
 * Hostinger's live (and OpenAPI-documented) response is
 * `BillingV1OrderVirtualMachineOrderResource`: an `order` object plus a
 * SINGULAR `virtual_machine`. This client was originally written against a
 * `{ order_id, virtual_machines: [] }` shape that the API does not send, so
 * every purchase threw on a reply that had actually succeeded (KIN
 * Integrated Child Health, 2026-08-28: VM 1936826 bought, charged, and
 * declared a failure). Both spellings are read here so the fix cannot be
 * undone by Hostinger moving back.
 */
type VirtualMachineOrderWire = {
  /** Live shape. */
  order?: { id?: number | string | null; subscription_id?: string | null } | null;
  virtual_machine?: VirtualMachine | null;
  /** Legacy shape this client was first written against. */
  order_id?: string | null;
  virtual_machines?: VirtualMachine[] | null;
  /**
   * Pending-order shape: the purchase call can return 200 with an order id
   * and no VM yet, e.g. `{ id, subscription_id: null,
   * status: "payment_initiated" }`. The VM and subscription appear after
   * payment settles; the caller polls for them instead of throwing.
   */
  id?: number | string | null;
  subscription_id?: string | null;
  status?: string | null;
};

/**
 * Normalized purchase result. `virtualMachines` is empty while the order is
 * pending (`status === "payment_initiated"`); once the order completes it
 * holds the VM the order created. {@link purchaseVirtualMachine} throws on
 * any other unreadable body instead of returning an empty order.
 */
export type VirtualMachineOrder = {
  /** Order id as a string, or null when Hostinger sent the VM without one. */
  orderId: string | null;
  /** One entry per VM the order created. We always buy one at a time. */
  virtualMachines: VirtualMachine[];
  /** `"completed"` once a VM is attached, `"payment_initiated"` while the order is still pending. */
  status: "completed" | "payment_initiated";
  /** Billing subscription id once Hostinger assigns one, null while pending or when omitted. */
  subscriptionId: string | null;
};

/** A wire VM is usable only if it carries the numeric id every later call keys on. */
function isUsableVirtualMachine(vm: unknown): vm is VirtualMachine {
  return typeof vm === "object" && vm !== null && typeof (vm as VirtualMachine).id === "number";
}

/**
 * Read a purchase response in either wire shape. Returns a pending order when
 * the reply carries `status: "payment_initiated"` and no VM yet; the money
 * is moving and the VM appears after payment settles. Returns null when
 * neither spelling yields a VM nor a pending order, which is the only case
 * the caller must treat as a failure (the money may still have moved, see
 * {@link purchaseVirtualMachine}).
 */
function normalizeVirtualMachineOrder(body: unknown): VirtualMachineOrder | null {
  if (typeof body !== "object" || body === null) return null;
  const wire = body as VirtualMachineOrderWire;
  const virtualMachines = Array.isArray(wire.virtual_machines)
    ? wire.virtual_machines.filter(isUsableVirtualMachine)
    : isUsableVirtualMachine(wire.virtual_machine)
      ? [wire.virtual_machine]
      : [];
  const rawOrderId = wire.order_id ?? wire.order?.id ?? wire.id ?? null;
  const rawSubscriptionId = wire.subscription_id ?? wire.order?.subscription_id ?? null;
  if (virtualMachines.length === 0) {
    // Exactly this status is a pending order. Any other status without a VM
    // (e.g. "queued") is still unreadable and must throw at the caller.
    if (wire.status !== "payment_initiated") return null;
    return {
      orderId: rawOrderId === null ? null : String(rawOrderId),
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: rawSubscriptionId === null ? null : String(rawSubscriptionId)
    };
  }
  return {
    orderId: rawOrderId === null ? null : String(rawOrderId),
    virtualMachines,
    status: "completed",
    subscriptionId: rawSubscriptionId === null ? null : String(rawSubscriptionId)
  };
}

export type Action = {
  id: number;
  name: string;
  state: "initiated" | "running" | "success" | "error" | string;
  progress?: number;
  error?: string | null;
  created_at?: string;
  finished_at?: string | null;
};

export type MonarxMetrics = {
  last_scan_at?: string | null;
  total_files?: number;
  threats?: number;
};

export type DockerProjectCreateRequest = {
  project_name?: string;
  /** `content` is the docker-compose.yml body OR a `https://github.com/user/repo` URL. */
  content: string;
  environment?: Record<string, string>;
};

export type DockerProjectResource = {
  name: string;
  url?: string;
  status?: string;
  created_at?: string;
};

export type Paginated<T> = {
  data: T[];
  meta?: {
    current_page?: number;
    last_page?: number;
    total?: number;
  };
};

export class HostingerApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly endpoint: string;

  constructor(endpoint: string, status: number, body: unknown, message?: string) {
    /* c8 ignore next -- default message is a fallback; all call sites currently pass a message */
    super(message ?? `Hostinger API ${endpoint} → HTTP ${status}`);
    this.name = "HostingerApiError";
    this.endpoint = endpoint;
    this.status = status;
    this.body = body;
  }
}

export class HostingerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: HostingerClientOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_HOSTINGER_BASE_URL).replace(/\/$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.userAgent = options.userAgent ?? "newcoworker-orchestrator/1.0";
  }

  // -------------------- Billing --------------------

  async listCatalog(category?: string): Promise<CatalogItem[]> {
    const qs = category ? `?category=${encodeURIComponent(category)}` : "";
    const res = await this.request<CatalogItem[]>("GET", `/api/billing/v1/catalog${qs}`);
    // Catalog is returned as a bare array, not a paginated envelope.
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  async listPaymentMethods(): Promise<PaymentMethod[]> {
    const res = await this.request<PaymentMethod[]>("GET", "/api/billing/v1/payment-methods");
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  // -------------------- VPS metadata --------------------

  async listDataCenters(): Promise<DataCenter[]> {
    const res = await this.request<DataCenter[]>("GET", "/api/vps/v1/data-centers");
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  async listTemplates(): Promise<VpsTemplate[]> {
    const res = await this.request<VpsTemplate[]>("GET", "/api/vps/v1/templates");
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  // -------------------- Public keys --------------------

  async listPublicKeys(page = 1): Promise<PublicKey[]> {
    const res = await this.request<PublicKey[] | Paginated<PublicKey>>(
      "GET",
      `/api/vps/v1/public-keys?page=${page}`
    );
    return normalizeList<PublicKey>(res);
  }

  async createPublicKey(name: string, key: string): Promise<PublicKey> {
    return this.request<PublicKey>("POST", "/api/vps/v1/public-keys", { name, key });
  }

  async deletePublicKey(publicKeyId: number): Promise<void> {
    await this.request<unknown>("DELETE", `/api/vps/v1/public-keys/${publicKeyId}`);
  }

  /**
   * Attach one or more already-uploaded public keys to a running VPS.
   * Hostinger also accepts `public_key_ids` via the setup payload at purchase
   * time, use this method only when retro-adding keys to an existing VPS.
   */
  async attachPublicKey(virtualMachineId: number, ids: number[]): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/public-keys/attach/${virtualMachineId}`,
      { ids }
    );
  }

  // -------------------- Post-install scripts --------------------

  async listPostInstallScripts(page = 1): Promise<PostInstallScript[]> {
    const res = await this.request<PostInstallScript[] | Paginated<PostInstallScript>>(
      "GET",
      `/api/vps/v1/post-install-scripts?page=${page}`
    );
    return normalizeList<PostInstallScript>(res);
  }

  async createPostInstallScript(name: string, content: string): Promise<PostInstallScript> {
    if (byteLength(content) > 48 * 1024) {
      throw new Error(
        `Post-install script '${name}' exceeds Hostinger's 48KB limit (${byteLength(content)} bytes)`
      );
    }
    return this.request<PostInstallScript>("POST", "/api/vps/v1/post-install-scripts", {
      name,
      content
    });
  }

  async updatePostInstallScript(
    postInstallScriptId: number,
    name: string,
    content: string
  ): Promise<PostInstallScript> {
    if (byteLength(content) > 48 * 1024) {
      throw new Error(
        `Post-install script '${name}' exceeds Hostinger's 48KB limit (${byteLength(content)} bytes)`
      );
    }
    return this.request<PostInstallScript>(
      "PUT",
      `/api/vps/v1/post-install-scripts/${postInstallScriptId}`,
      { name, content }
    );
  }

  async deletePostInstallScript(postInstallScriptId: number): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/vps/v1/post-install-scripts/${postInstallScriptId}`
    );
  }

  // -------------------- Virtual machines --------------------

  async listVirtualMachines(): Promise<VirtualMachine[]> {
    const res = await this.request<VirtualMachine[]>("GET", "/api/vps/v1/virtual-machines");
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  async getVirtualMachine(virtualMachineId: number): Promise<VirtualMachine> {
    return this.request<VirtualMachine>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}`
    );
  }

  /**
   * ⚠️ This *purchases* a new VPS subscription and starts setup. Only invoke
   * after explicit operator / orchestrator intent. The Hostinger default
   * payment method is charged unless {@link VpsPurchaseRequest.payment_method_id} is set.
   *
   * Uses a longer timeout than every other call, because this is the one
   * request where OUR abort costs money. Hostinger has been observed creating
   * the VM and an active billing subscription ~58s AFTER responding (Amy
   * Laidlaw, Jul 28 2026), so a client timeout shorter than that turns a slow
   * success into a fail-but-charge orphan we then have to reconcile. Every
   * other endpoint keeps the fail-fast default.
   *
   * An unreadable 200 throws `HostingerApiError` carrying the raw body, for
   * two reasons. The body is the only evidence of what Hostinger actually
   * sent (the shape bug this guards was invisible for weeks because we threw
   * a bare Error and kept nothing), and the orchestrator's fail-but-charge
   * reconciler keys on `HostingerApiError` at this endpoint, so a bare Error
   * would skip the very recovery that finds the box we just paid for.
   *
   * A 200 with `status: "payment_initiated"` and no VM yet is NOT unreadable:
   * it returns a pending order (`status: "payment_initiated"`,
   * `virtualMachines: []`) and the caller polls until the VM and
   * subscription appear.
   */
  async purchaseVirtualMachine(req: VpsPurchaseRequest): Promise<VirtualMachineOrder> {
    const endpoint = "/api/vps/v1/virtual-machines";
    const body = await this.request<unknown>("POST", endpoint, req, {
      timeoutMs: PURCHASE_TIMEOUT_MS
    });
    const order = normalizeVirtualMachineOrder(body);
    if (!order) {
      throw new HostingerApiError(
        endpoint,
        200,
        body,
        "Hostinger purchase returned 200 with no readable virtual machine. " +
          "The charge may still have gone through; reconcile before retrying."
      );
    }
    return order;
  }

  async setupVirtualMachine(
    virtualMachineId: number,
    setup: VpsSetupRequest
  ): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/setup`,
      setup
    );
  }

  async recreateVirtualMachine(
    virtualMachineId: number,
    setup: VpsSetupRequest
  ): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/recreate`,
      setup
    );
  }

  async restartVirtualMachine(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/restart`
    );
  }

  async stopVirtualMachine(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/stop`
    );
  }

  async startVirtualMachine(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/start`
    );
  }

  // -------------------- Snapshots --------------------
  //
  // Hostinger supports exactly ONE snapshot per VM, `createSnapshotV1` on an
  // existing snapshot overwrites it. We rely on that behaviour in the
  // lifecycle engine (cancel-grace always calls `createSnapshot` fresh).
  //
  // Snapshots are stored against the VM, so if the VM is destroyed (manual
  // hPanel deletion or billing lapse) the snapshot goes with it. This is why
  // the SSH-tarball backup in `data-migration.ts` is the durable artefact
  // for grace and change-plan flows; the Hostinger snapshot is a fast path
  // while the box is still alive.

  async createSnapshot(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/snapshot`
    );
  }

  async getSnapshot(virtualMachineId: number): Promise<Snapshot> {
    return this.request<Snapshot>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/snapshot`
    );
  }

  async deleteSnapshot(virtualMachineId: number): Promise<Action | void> {
    return this.request<Action | void>(
      "DELETE",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/snapshot`
    );
  }

  async restoreSnapshot(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/snapshot/restore`
    );
  }

  // -------------------- Billing subscriptions (Hostinger side) --------------------
  //
  // A VPS purchase creates TWO resources: a virtual machine AND a billing
  // subscription. `stopVirtualMachine` powers off the VM but keeps the
  // subscription billing. Hostinger REMOVED the public cancel-subscription
  // endpoint (DELETE /api/billing/v1/subscriptions/{id} → 404, verified
  // Jul 2026), so the strongest automated stop-payment is
  // `disableBillingAutoRenewal`; the VM lapses at the end of the paid
  // period, and early deletion is a manual hPanel action (the lifecycle
  // engine emails ops the deletion request).

  async listBillingSubscriptions(): Promise<BillingSubscription[]> {
    const res = await this.request<BillingSubscription[] | Paginated<BillingSubscription>>(
      "GET",
      "/api/billing/v1/subscriptions"
    );
    return normalizeList<BillingSubscription>(res);
  }

  async disableBillingAutoRenewal(subscriptionId: string): Promise<unknown> {
    return this.request<unknown>(
      "DELETE",
      `/api/billing/v1/subscriptions/${encodeURIComponent(subscriptionId)}/auto-renewal/disable`
    );
  }

  async enableBillingAutoRenewal(subscriptionId: string): Promise<unknown> {
    return this.request<unknown>(
      "PATCH",
      `/api/billing/v1/subscriptions/${encodeURIComponent(subscriptionId)}/auto-renewal/enable`
    );
  }

  // -------------------- Actions --------------------

  async listActions(virtualMachineId: number, page = 1): Promise<Action[]> {
    const res = await this.request<Action[] | Paginated<Action>>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/actions?page=${page}`
    );
    return normalizeList<Action>(res);
  }

  async getAction(virtualMachineId: number, actionId: number): Promise<Action> {
    return this.request<Action>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/actions/${actionId}`
    );
  }

  // -------------------- Malware scanner (Monarx) --------------------

  async installMonarx(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/monarx`
    );
  }

  async uninstallMonarx(virtualMachineId: number): Promise<Action> {
    return this.request<Action>(
      "DELETE",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/monarx`
    );
  }

  async getMonarxMetrics(virtualMachineId: number): Promise<MonarxMetrics> {
    return this.request<MonarxMetrics>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/monarx`
    );
  }

  // -------------------- Docker Manager --------------------

  async listDockerProjects(virtualMachineId: number): Promise<DockerProjectResource[]> {
    const res = await this.request<DockerProjectResource[]>(
      "GET",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/docker`
    );
    /* c8 ignore next -- defensive against Hostinger returning a non-array */
    return Array.isArray(res) ? res : [];
  }

  async createDockerProject(
    virtualMachineId: number,
    req: DockerProjectCreateRequest
  ): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/docker`,
      req
    );
  }

  async deleteDockerProject(virtualMachineId: number, projectName: string): Promise<Action> {
    return this.request<Action>(
      "DELETE",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/docker/${encodeURIComponent(
        projectName
      )}/down`
    );
  }

  async restartDockerProject(virtualMachineId: number, projectName: string): Promise<Action> {
    return this.request<Action>(
      "POST",
      `/api/vps/v1/virtual-machines/${virtualMachineId}/docker/${encodeURIComponent(
        projectName
      )}/restart`
    );
  }

  // -------------------- Request plumbing --------------------

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      "User-Agent": this.userAgent
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    // AbortController gives us per-request timeouts without bolting on a
    // dependency. Hostinger is slow on some endpoints (the catalog routinely
    // takes 10–15s at wall-clock time) so we default generously, and the
    // purchase call overrides higher still (see purchaseVirtualMachine).
    const ac = new AbortController();
    init.signal = ac.signal;
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (err) {
      // fetch throws on network errors OR AbortError; distinguish for ops.
      /* c8 ignore next -- `fetch` always rejects with Error; non-Error is defensive */
      const msg = err instanceof Error ? err.message : String(err);
      // DOMException name check avoids importing node:util.types; both node
      // and edge runtimes set .name === "AbortError" on timeout aborts.
      const isAbort =
        typeof err === "object" && err !== null && "name" in err && (err as { name?: string }).name === "AbortError";
      throw new HostingerApiError(
        path,
        0,
        null,
        isAbort ? `Hostinger API ${path} timed out after ${timeoutMs}ms` : `Hostinger API ${path} network error: ${msg}`
      );
    } finally {
      clearTimeout(timer);
    }

    // 204 No Content is legal for DELETEs; short-circuit before JSON parse.
    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // Non-JSON error bodies (rare, but Hostinger 502s return plain HTML).
        parsed = { raw: text };
      }
    }

    if (!response.ok) {
      throw new HostingerApiError(path, response.status, parsed, hostingerErrorMessage(parsed, response.status));
    }

    // Hostinger occasionally wraps single-resource responses in `{ data: ... }`.
    // Normalise that here so callers always see the resource directly.
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "data" in (parsed as Record<string, unknown>) &&
      !("meta" in (parsed as Record<string, unknown>))
    ) {
      return (parsed as { data: T }).data;
    }
    return parsed as T;
  }
}

/**
 * Hostinger list endpoints mix two shapes: a bare array (e.g. catalog) and a
 * `{ data: T[], meta: {...} }` envelope (e.g. public keys under pagination).
 * This normaliser returns `T[]` in both cases so callers don't branch.
 */
function normalizeList<T>(res: T[] | Paginated<T>): T[] {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray((res as Paginated<T>).data)) return (res as Paginated<T>).data;
  return [];
}

function byteLength(s: string): number {
  // `Buffer.byteLength` would be Node-only; `TextEncoder` works in both Node
  // and edge runtimes (this file is imported from both).
  return new TextEncoder().encode(s).length;
}

function hostingerErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    const m = typeof b.message === "string" ? b.message : null;
    if (m) return `Hostinger API HTTP ${status}: ${m}`;
    if (b.errors && typeof b.errors === "object") {
      // Laravel-style `{ errors: { field: ["…"] } }`
      try {
        return `Hostinger API HTTP ${status}: ${JSON.stringify(b.errors)}`;
      } catch {
        /* fall through */
      }
    }
  }
  return `Hostinger API HTTP ${status}`;
}
