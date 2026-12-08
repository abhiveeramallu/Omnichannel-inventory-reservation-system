/**
 * HTTP client for the two API replicas and the payment provider.
 *
 * - Routing: pin every call to api1 or api2, or alternate between them.
 * - Failover: when the chosen replica is unreachable (network error, or the
 *   proxy's 502/503/504), retry once on the other replica with the SAME
 *   Idempotency-Key, exactly as the load-generator clients do.
 * - Every call is recorded in a small in-memory log the UI shows.
 */
import { useSyncExternalStore } from "react";
import type { Replica } from "./types";

export type RoutingMode = Replica | "round-robin";

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  body: T;
  /** Replica that actually answered (from X-Replica-Id), or the one we tried. */
  servedBy: string | null;
  replayed: boolean;
  ms: number;
  failedOver: boolean;
  key?: string;
}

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

function record(entry: Omit<LogEntry, "id" | "at">) {
  setState({ log: [{ ...entry, id: ++seq, at: new Date() }, ...state.log].slice(0, 200) });
}

// ------------------------------------------------------------------ helpers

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

/** A failure that says nothing about the request itself: the replica is down. */
export function isUnreachable(status: number): boolean {
  return status === 0 || status === 502 || status === 503 || status === 504;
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

async function send(
  base: string,
  method: string,
  path: string,
  body: unknown,
  key: string | undefined,
): Promise<{ status: number; body: unknown; servedBy: string | null; replayed: boolean; ms: number; error?: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const t0 = performance.now();
  try {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const parsed = await parse(resp);
    return {
      status: resp.status,
      body: parsed,
      servedBy: resp.headers.get("X-Replica-Id"),
      replayed: resp.headers.get("Idempotent-Replayed") === "true",
      ms: Math.round(performance.now() - t0),
    };
  } catch (err) {
    return {
      status: 0,
      body: { error: "NETWORK_ERROR", message: String(err) },
      servedBy: null,
      replayed: false,
      ms: Math.round(performance.now() - t0),
      error: String(err),
    };
  }
}

// ------------------------------------------------------------------ public API

export interface CallOptions {
  body?: unknown;
  /** Idempotency-Key for writes. */
  key?: string;
  /** Override the global routing for this call. */
  replica?: Replica;
  /** Don't record this call in the request log (background polling). */
  quiet?: boolean;
}

export async function api<T>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResult<T>> {
  const first = opts.replica ?? pickReplica(state.mode);
  const targets: Replica[] = state.failover ? [first, otherReplica(first)] : [first];
  let last: Awaited<ReturnType<typeof send>> | null = null;
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const r = await send(`/api/${target}`, method, path, opts.body, opts.key);
    last = r;
    if (!opts.quiet) {
      record({
        method, path, target, status: r.status, ms: r.ms, servedBy: r.servedBy ?? (r.status ? target : null),
        replayed: r.replayed, failedOver: i > 0, key: opts.key, error: r.error,
      });
    }
    if (!isUnreachable(r.status) || i === targets.length - 1) {
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        body: r.body as T,
        servedBy: r.servedBy ?? (r.status ? target : null),
        replayed: r.replayed,
        ms: r.ms,
        failedOver: i > 0,
        key: opts.key,
      };
    }
  }
  throw new Error(`unreachable: ${JSON.stringify(last)}`);
}

/** Payment provider (mock bank), proxied at /pay. */
export async function pay<T>(method: string, path: string, body?: unknown, quiet = false): Promise<ApiResult<T>> {
  const r = await send("/pay", method, path, body, undefined);
  if (!quiet) {
    record({ method, path, target: "provider", status: r.status, ms: r.ms, servedBy: "provider",
      replayed: false, failedOver: false, error: r.error });
  }
  return { ok: r.status >= 200 && r.status < 300, status: r.status, body: r.body as T, servedBy: "provider",
    replayed: false, ms: r.ms, failedOver: false };
}

/** Health of one replica, bypassing routing and failover. */
export async function health(target: Replica | "provider"): Promise<{ up: boolean; ms: number; replica?: string }> {
  const r = await send(target === "provider" ? "/pay" : `/api/${target}`, "GET", "/health", undefined, undefined);
  const body = r.body as { replica?: string } | null;
  return { up: r.status === 200, ms: r.ms, replica: body?.replica };
}
