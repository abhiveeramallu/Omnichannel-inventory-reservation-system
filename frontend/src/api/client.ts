/**
 * HTTP transport for the two API replicas and the mock payment provider.
 * Nothing else in the app calls fetch(): pages use the typed functions in
 * ./services.ts, which use this module.
 *
 * - Base URLs are configured in one place (`configure`, or VITE_* env vars).
 * - Routing: pin every call to api1 or api2, or alternate between them.
 * - Timeout: every request is aborted after `timeoutMs`.
 * - Failover: when the chosen replica is unreachable (network error, timeout,
 *   or a proxy/overload answer 502/503/504), retry once on the other replica
 *   with the SAME Idempotency-Key. A write is never re-sent with a new key.
 * - 409 IDEMPOTENCY_IN_PROGRESS (same key still running elsewhere) is retried
 *   after Retry-After with the same key, a bounded number of times.
 * - Every call is recorded in a small in-memory log the operations UI shows.
 */
import { useSyncExternalStore } from "react";
import type { ApiError, Replica } from "../types";

export type RoutingMode = Replica | "round-robin";

export interface ClientConfig {
  /** Where each replica is reachable from the browser (via the dev proxy or nginx). */
  bases: Record<Replica, string>;
  /** Payment provider (test controls and ledger only). */
  payBase: string;
  timeoutMs: number;
  /** How many times to re-send a keyed write that got 409 IDEMPOTENCY_IN_PROGRESS. */
  inProgressRetries: number;
}

const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};

let config: ClientConfig = {
  bases: { api1: env.VITE_API1_BASE ?? "/api/api1", api2: env.VITE_API2_BASE ?? "/api/api2" },
  payBase: env.VITE_PAY_BASE ?? "/pay",
  timeoutMs: Number(env.VITE_API_TIMEOUT_MS ?? 10_000),
  inProgressRetries: 3,
};

export function configure(patch: Partial<ClientConfig>): void {
  config = { ...config, ...patch, bases: { ...config.bases, ...(patch.bases ?? {}) } };
}

export function getConfig(): ClientConfig {
  return config;
}

interface ResultMeta {
  status: number;
  /** Replica that answered (X-Replica-Id), or the one we tried. */
  servedBy: string | null;
  /** Idempotent-Replayed: true — a stored answer to an earlier identical request. */
  replayed: boolean;
  ms: number;
  /** Answered by the second replica after the first was unreachable. */
  failedOver: boolean;
  key?: string;
  /** Parsed body as received (e.g. the Order inside a 402). */
  raw: unknown;
}

export type ApiResult<T> = (ResultMeta & { ok: true; body: T }) | (ResultMeta & { ok: false; body: ApiError });

export interface LogEntry {
  id: number;
  at: Date;
  method: string;
  path: string;
  target: string;
  status: number;
  ms: number;
  servedBy: string | null;
  replayed: boolean;
  failedOver: boolean;
  key?: string;
  error?: string;
}

// ------------------------------------------------------------------ tiny store

interface State {
  mode: RoutingMode;
  failover: boolean;
  log: LogEntry[];
}

let state: State = { mode: "round-robin", failover: true, log: [] };
const listeners = new Set<() => void>();
let rr = 0;
let seq = 0;

function setState(patch: Partial<State>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function useClientState(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export const setRouting = (mode: RoutingMode) => setState({ mode });
export const setFailover = (failover: boolean) => setState({ failover });
export const clearLog = () => setState({ log: [] });
export const getLog = () => state.log;

function record(entry: Omit<LogEntry, "id" | "at">) {
  setState({ log: [{ ...entry, id: ++seq, at: new Date() }, ...state.log].slice(0, 200) });
}

// ------------------------------------------------------------------ helpers

/** A fresh Idempotency-Key. One key per logical request; reuse it for retries. */
export function newKey(prefix = "ui"): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function otherReplica(r: Replica): Replica {
  return r === "api1" ? "api2" : "api1";
}

export function pickReplica(mode: RoutingMode): Replica {
  if (mode !== "round-robin") return mode;
  rr += 1;
  return rr % 2 === 1 ? "api1" : "api2";
}

/** A failure that says nothing about the request itself: the replica is down,
 * timed out, or is shedding load. Safe to retry elsewhere with the same key. */
export function isUnreachable(status: number): boolean {
  return status === 0 || status === 502 || status === 503 || status === 504;
}

export function errorOf(body: unknown, status: number): ApiError {
  const b = body as Partial<ApiError> | null;
  if (b && typeof b === "object" && typeof b.error === "string") {
    return { error: b.error, message: b.message ?? "", details: b.details };
  }
  return { error: `HTTP_${status}`, message: typeof body === "string" ? body : "" };
}

async function parse(resp: Response): Promise<unknown> {
  const text = await resp.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { error: `HTTP_${resp.status}`, message: text.slice(0, 300) };
  }
}

interface Raw {
  status: number;
  body: unknown;
  servedBy: string | null;
  replayed: boolean;
  retryAfter: number | null;
  ms: number;
  error?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function send(url: string, method: string, body: unknown, key: string | undefined): Promise<Raw> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.timeoutMs);
  const t0 = performance.now();
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const parsed = await parse(resp);
    const ra = resp.headers.get("Retry-After");
    return {
      status: resp.status,
      body: parsed,
      servedBy: resp.headers.get("X-Replica-Id"),
      replayed: resp.headers.get("Idempotent-Replayed") === "true",
      retryAfter: ra === null ? null : Number(ra),
      ms: Math.round(performance.now() - t0),
    };
  } catch (err) {
    const timedOut = ctrl.signal.aborted;
    const message = timedOut ? `no answer within ${config.timeoutMs} ms` : String(err);
    return {
      status: 0,
      body: { error: timedOut ? "TIMEOUT" : "NETWORK_ERROR", message },
      servedBy: null,
      replayed: false,
      retryAfter: null,
      ms: Math.round(performance.now() - t0),
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The replica's own header if present. A 502/504 without it came from the proxy, not the replica. */
function answeredBy(r: Raw, target: string): string | null {
  if (r.servedBy) return r.servedBy;
  return r.status === 0 || r.status === 502 || r.status === 504 ? null : target;
}

function result<T>(r: Raw, target: string, failedOver: boolean, key?: string): ApiResult<T> {
  const common = { status: r.status, servedBy: answeredBy(r, target), replayed: r.replayed, ms: r.ms,
    failedOver, key, raw: r.body };
  return r.status >= 200 && r.status < 300
    ? { ok: true, body: r.body as T, ...common }
    : { ok: false, body: errorOf(r.body, r.status), ...common };
}

// ------------------------------------------------------------------ public API

export interface CallOptions {
  body?: unknown;
  /** Idempotency-Key for writes. Required by the backend on POST/PUT. */
  key?: string;
  /** Pin this call to one replica (overrides the global routing). */
  replica?: Replica;
  /** Don't record this call in the request log (background polling). */
  quiet?: boolean;
}

/** Call an API replica, with failover and bounded in-progress retries. */
export async function request<T>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResult<T>> {
  const first = opts.replica ?? pickReplica(state.mode);
  const targets: Replica[] = state.failover ? [first, otherReplica(first)] : [first];
  let inProgressLeft = opts.key ? config.inProgressRetries : 0;
  let last: ApiResult<T> | null = null;
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    let r = await send(`${config.bases[target]}${path}`, method, opts.body, opts.key);
    // Same key still executing (e.g. our own earlier attempt that timed out): wait, then ask again.
    while (r.status === 409 && errorOf(r.body, 409).error === "IDEMPOTENCY_IN_PROGRESS" && inProgressLeft > 0) {
      log(method, path, target, r, i > 0, opts);
      inProgressLeft -= 1;
      await sleep(1000 * (r.retryAfter ?? 1));
      r = await send(`${config.bases[target]}${path}`, method, opts.body, opts.key);
    }
    log(method, path, target, r, i > 0, opts);
    last = result<T>(r, target, i > 0, opts.key);
    if (!isUnreachable(r.status)) return last;
  }
  return last!;
}

function log(method: string, path: string, target: string, r: Raw, failedOver: boolean, opts: CallOptions) {
  if (opts.quiet) return;
  record({
    method, path, target, status: r.status, ms: r.ms, servedBy: answeredBy(r, target),
    replayed: r.replayed, failedOver, key: opts.key, error: r.error,
  });
}

/** Payment provider (mock bank, test controls only). No failover: there is one. */
export async function providerRequest<T>(method: string, path: string, body?: unknown, quiet = false): Promise<ApiResult<T>> {
  const r = await send(`${config.payBase}${path}`, method, body, undefined);
  if (!quiet) {
    record({ method, path, target: "provider", status: r.status, ms: r.ms, servedBy: "provider",
      replayed: false, failedOver: false, error: r.error });
  }
  return result<T>({ ...r, servedBy: "provider" }, "provider", false);
}

/** Health of one service, bypassing routing and failover. */
export async function probe(target: Replica | "provider"): Promise<{ up: boolean; ms: number; replica?: string }> {
  const base = target === "provider" ? config.payBase : config.bases[target];
  const r = await send(`${base}/health`, "GET", undefined, undefined);
  const body = r.body as { replica?: string } | null;
  return { up: r.status === 200, ms: r.ms, replica: body?.replica };
}
