/**
 * Customer details and the in-progress checkout, kept in localStorage so a
 * page reload does not lose an active reservation or its idempotency keys.
 */
import { useSyncExternalStore } from "react";

export interface Shipping {
  customer_id: string;
  x: number;
  y: number;
}

export interface PendingWrite {
  /** Idempotency-Key of the logical request. */
  key: string;
  /** Fingerprint of the request body the key belongs to. */
  fingerprint: string;
}

interface Session {
  shipping: Shipping;
  /** Reservation the customer is checking out. */
  reservationId: string | null;
  /** Unanswered reserve request: retried with the same key while the cart is unchanged. */
  pendingReserve: PendingWrite | null;
  /** Checkout key, one per reservation. */
  checkoutKey: PendingWrite | null;
  /** Orders placed from this browser (newest first). */
  orders: string[];
}

const STORAGE = "omni.session.v1";
const listeners = new Set<() => void>();

const fresh = (): Session => ({
  shipping: { customer_id: "", x: 500, y: 500 },
  reservationId: null,
  pendingReserve: null,
  checkoutKey: null,
  orders: [],
});

function load(): Session {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE);
    return raw ? { ...fresh(), ...(JSON.parse(raw) as Partial<Session>) } : fresh();
  } catch {
    return fresh();
  }
}

let state: Session = load();

function set(patch: Partial<Session>) {
  state = { ...state, ...patch };
  try {
    globalThis.localStorage?.setItem(STORAGE, JSON.stringify(state));
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

export const session = {
  get: () => state,
  setShipping: (shipping: Shipping) => set({ shipping }),
  setReservation: (reservationId: string | null) => set({ reservationId, checkoutKey: null }),
  setPendingReserve: (pendingReserve: PendingWrite | null) => set({ pendingReserve }),
  setCheckoutKey: (checkoutKey: PendingWrite | null) => set({ checkoutKey }),
  addOrder: (id: string) => set({ orders: [id, ...state.orders.filter((o) => o !== id)].slice(0, 50) }),
  reset: () => set(fresh()),
  reload: () => {
    state = load();
    listeners.forEach((l) => l());
  },
};

export function useSession(): Session {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Stable fingerprint of a request body (key order independent). */
export function fingerprint(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(norm(value));
}

/**
 * Idempotency-Key for a logical write: the stored key if `body` is the same
 * request that is still pending, else a new one (which becomes pending).
 */
export function keyFor(pending: PendingWrite | null, body: unknown, make: () => string): PendingWrite {
  const fp = fingerprint(body);
  return pending && pending.fingerprint === fp ? pending : { key: make(), fingerprint: fp };
}
