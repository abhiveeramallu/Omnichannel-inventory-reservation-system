import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiResult } from "./api/client";
import type { ApiError } from "./types";

/** Run `fn` now and every `ms` while mounted (and while `enabled`). */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = [], enabled = true) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const refresh = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (alive) timer = setTimeout(tick, ms);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, enabled, refresh, ...deps]);

  return { data, error, refresh, setData };
}

export interface Resource<T> {
  data: T | null;
  /** Last failed answer (kept until a later call succeeds). */
  error: (ApiError & { status: number }) | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/**
 * Load an API resource, optionally polling every `pollMs` until `stopWhen`
 * says the data is final. Keeps showing the last good data while a refresh fails.
 */
export function useApi<T>(
  fn: () => Promise<ApiResult<T>>,
  deps: unknown[],
  { pollMs, stopWhen, enabled = true }: { pollMs?: number; stopWhen?: (d: T) => boolean; enabled?: boolean } = {},
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<(ApiError & { status: number }) | null>(null);
  const [loading, setLoading] = useState(enabled);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const stopRef = useRef(stopWhen);
  stopRef.current = stopWhen;
  const doneRef = useRef(false);

  const refresh = useCallback(async () => {
    const r = await fnRef.current();
    if (r.ok) {
      setData(r.body);
      setError(null);
      doneRef.current = stopRef.current ? stopRef.current(r.body) : false;
    } else {
      setError({ ...r.body, status: r.status });
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    doneRef.current = false;
    setLoading(true);
    const tick = async () => {
      await refresh();
      if (alive && pollMs && !doneRef.current) timer = setTimeout(tick, pollMs);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollMs, enabled, refresh, ...deps]);

  return { data, error, loading, refresh };
}

/** Re-render every `ms` (for countdowns). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Hash router: "#/ops/orders/abc" -> ["ops", "orders", "abc"]. */
export function useRoute(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export function go(path: string) {
  window.location.hash = `#/${path}`;
}
