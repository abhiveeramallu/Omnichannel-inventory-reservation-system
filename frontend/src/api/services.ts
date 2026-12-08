/**
 * One typed function per REST endpoint (see docs/API.md). Pages and hooks call
 * these; they never build URLs or call fetch themselves.
 */
import type {
  InventoryRow,
  Ledger,
  Location,
  Order,
  OrderEvent,
  OrderSummary,
  PaymentOutcome,
  ProviderState,
  Reservation,
  ReservationRequest,
  ReservationSummary,
  SkuInventory,
  SkuSummary,
  Stats,
} from "../types";
import { probe, providerRequest, request, type ApiResult, type CallOptions } from "./client";

type Opts = Pick<CallOptions, "replica" | "quiet">;

const qs = (params: Record<string, string | number | undefined>) => {
  const p = Object.entries(params).filter(([, v]) => v !== undefined && v !== "");
  return p.length ? `?${p.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&")}` : "";
};
const seg = encodeURIComponent;

// ------------------------------------------------------------------ catalogue / inventory

export const listSkus = (o: Opts = {}) => request<SkuSummary[]>("GET", "/skus", o);
export const listLocations = (o: Opts = {}) => request<Location[]>("GET", "/locations", o);
export const getSkuInventory = (sku: string, o: Opts = {}) => request<SkuInventory>("GET", `/inventory/${seg(sku)}`, o);

/** Operator stock update (absolute values). `key` identifies this one change. */
export const setStock = (sku: string, location: string, body: { on_hand: number; safety_stock: number }, key: string,
  o: Opts = {}) => request<InventoryRow>("PUT", `/inventory/${seg(sku)}/${seg(location)}`, { ...o, body, key });

// ------------------------------------------------------------------ reservations

/** Reserve a cart. Reuse the same `key` when retrying the same cart. */
export const createReservation = (body: ReservationRequest, key: string, o: Opts = {}) =>
  request<Reservation>("POST", "/reservations", { ...o, body, key });
export const getReservation = (id: string, o: Opts = {}) => request<Reservation>("GET", `/reservations/${seg(id)}`, o);
export const listReservations = (q: { limit?: number; customer_id?: string; status?: string } = {}, o: Opts = {}) =>
  request<ReservationSummary[]>("GET", `/reservations${qs(q)}`, o);

// ------------------------------------------------------------------ checkout / orders

/** 201 CONFIRMED · 202 still running (e.g. PAYMENT_UNKNOWN) · 402 declined. */
export const checkout = (reservationId: string, key: string, o: Opts = {}) =>
  request<Order>("POST", "/checkout", { ...o, body: { reservation_id: reservationId }, key });
export const getOrder = (id: string, o: Opts = {}) => request<Order>("GET", `/orders/${seg(id)}`, o);
export const getOrderEvents = (id: string, o: Opts = {}) => request<OrderEvent[]>("GET", `/orders/${seg(id)}/events`, o);
export const listOrders = (q: { limit?: number; customer_id?: string; status?: string } = {}, o: Opts = {}) =>
  request<OrderSummary[]>("GET", `/orders${qs(q)}`, o);

// ------------------------------------------------------------------ operations

export const getStats = (o: Opts = {}) => request<Stats>("GET", "/stats", o);
export const health = probe;

// ------------------------------------------------------------------ payment provider (simulation / testing only)

export const getProviderState = (quiet = true) => providerRequest<ProviderState>("GET", "/_control", undefined, quiet);
export const getLedger = (quiet = true) => providerRequest<Ledger>("GET", "/_ledger", undefined, quiet);
export const setProviderRates = (approve_rate: number, decline_rate: number) =>
  providerRequest<ProviderState>("POST", "/_control", { approve_rate, decline_rate });
export const forceNextOutcomes = (outcomes: PaymentOutcome[]) =>
  providerRequest<ProviderState>("POST", "/_control", { force: outcomes });

export type { ApiResult };
