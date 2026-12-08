/**
 * Shopping cart: a tiny external store persisted in localStorage.
 * Pure helpers (validateCart, cartTotals) are exported for tests and pages.
 */
import { useSyncExternalStore } from "react";
import type { CartLine, SkuSummary } from "../types";

/** Limits of POST /reservations (app/api/schemas.py). */
export const MAX_LINES = 50;
export const MAX_QTY = 100;

const STORAGE = "omni.cart.v1";
const listeners = new Set<() => void>();

function load(): CartLine[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE);
    const parsed = raw ? (JSON.parse(raw) as CartLine[]) : [];
    return Array.isArray(parsed) ? parsed.filter((l) => typeof l.sku_id === "string" && Number.isInteger(l.qty)) : [];
  } catch {
    return [];
  }
}

let lines: CartLine[] = load();

function set(next: CartLine[]) {
  lines = next;
  try {
    globalThis.localStorage?.setItem(STORAGE, JSON.stringify(lines));
  } catch {
    /* private mode: cart lives for this tab only */
  }
  listeners.forEach((l) => l());
}

const clamp = (q: number) => Math.max(1, Math.min(MAX_QTY, Math.floor(q) || 1));

export const cart = {
  get: () => lines,
  add(sku: string, qty = 1) {
    const existing = lines.find((l) => l.sku_id === sku);
    if (existing) set(lines.map((l) => (l.sku_id === sku ? { ...l, qty: clamp(l.qty + qty) } : l)));
    else if (lines.length < MAX_LINES) set([...lines, { sku_id: sku, qty: clamp(qty) }]);
  },
  setQty(sku: string, qty: number) {
    set(lines.map((l) => (l.sku_id === sku ? { ...l, qty: clamp(qty) } : l)));
  },
  remove(sku: string) {
    set(lines.filter((l) => l.sku_id !== sku));
  },
  clear() {
    set([]);
  },
  /** Re-read storage (tests, other tabs). */
  reload() {
    set(load());
  },
};

export function useCart(): CartLine[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => lines,
  );
}

export interface CartTotals {
  units: number;
  subtotalCents: number;
}

export function cartTotals(cartLines: CartLine[], skus: SkuSummary[]): CartTotals {
  const price = new Map(skus.map((s) => [s.sku_id, s.price_cents]));
  return cartLines.reduce(
    (t, l) => ({ units: t.units + l.qty, subtotalCents: t.subtotalCents + l.qty * (price.get(l.sku_id) ?? 0) }),
    { units: 0, subtotalCents: 0 },
  );
}

export interface CartProblem {
  sku_id?: string;
  message: string;
}

/** Everything the backend would reject, plus stock we can already see is short.
 * Stock shown is a snapshot: the reservation is still the only real check. */
export function validateCart(cartLines: CartLine[], skus: SkuSummary[]): CartProblem[] {
  const problems: CartProblem[] = [];
  if (cartLines.length === 0) problems.push({ message: "Your cart is empty." });
  if (cartLines.length > MAX_LINES) problems.push({ message: `At most ${MAX_LINES} different products per order.` });
  const bySku = new Map(skus.map((s) => [s.sku_id, s]));
  for (const l of cartLines) {
    const s = bySku.get(l.sku_id);
    if (!s) problems.push({ sku_id: l.sku_id, message: `${l.sku_id} is no longer in the catalogue.` });
    else if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_QTY)
      problems.push({ sku_id: l.sku_id, message: `Quantity of ${s.name} must be 1–${MAX_QTY}.` });
    else if (s.available_online === 0) problems.push({ sku_id: l.sku_id, message: `${s.name} is out of stock.` });
    else if (l.qty > s.available_online)
      problems.push({ sku_id: l.sku_id, message: `Only ${s.available_online} of ${s.name} available online.` });
  }
  return problems;
}
