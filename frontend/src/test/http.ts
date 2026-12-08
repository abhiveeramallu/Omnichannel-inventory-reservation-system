/** Fake backend for component tests: route table over a stubbed global fetch. */
import { vi } from "vitest";

export interface Call {
  method: string;
  url: string;
  key: string | null;
  body: unknown;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string | undefined> } | "network-error" | "hang";
type Handler = (call: Call) => Reply | Promise<Reply>;

export function fakeBackend(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = { method, url, key: headers["Idempotency-Key"] ?? null,
      body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const path = url.replace(/^\/api\/api[12]|^\/pay/, "");
    const routeKey = Object.keys(routes).find((k) => {
      const [m, p] = k.split(" ");
      return m === method && new RegExp(`^${p}$`).test(path.split("?")[0]);
    });
    const reply: Reply = routeKey ? await routes[routeKey](call) : { status: 404, body: { error: "NOT_FOUND", message: url } };
    if (reply === "network-error") throw new TypeError("Failed to fetch");
    if (reply === "hang") {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    const replica = url.startsWith("/api/api2") ? "api2" : "api1";
    // 502/504 come from the proxy in front of a dead replica: no replica header.
    const fromProxy = reply.status === 502 || reply.status === 504 || url.startsWith("/pay");
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json", ...(fromProxy ? {} : { "X-Replica-Id": replica }), ...Object.fromEntries(Object.entries(reply.headers ?? {}).filter((e): e is [string, string] => e[1] !== undefined)) },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

export const SKUS = [
  { sku_id: "SKU-001", name: "Item 1", price_cents: 1000, on_hand: 10, reserved: 0, available_online: 8, nodes_with_stock: 2 },
  { sku_id: "SKU-002", name: "Item 2", price_cents: 2500, on_hand: 3, reserved: 0, available_online: 2, nodes_with_stock: 1 },
  { sku_id: "SKU-003", name: "Item 3", price_cents: 500, on_hand: 0, reserved: 0, available_online: 0, nodes_with_stock: 0 },
];

export const LOCATIONS = [
  { id: "W1", kind: "WAREHOUSE" as const, name: "Warehouse 1", x_km: 100, y_km: 100 },
  { id: "S7", kind: "STORE" as const, name: "Store 7", x_km: 500, y_km: 500 },
];

export function reservation(overrides: Record<string, unknown> = {}) {
  return {
    reservation_id: "11111111-1111-1111-1111-111111111111",
    status: "ACTIVE",
    customer_id: "cust-1",
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    ship_to: { x: 500, y: 500 },
    lines: [{ sku_id: "SKU-001", qty: 2 }],
    holds: [{ sku_id: "SKU-001", location_id: "S7", qty: 2 }],
    allocation: {
      strategy: "branch_and_bound", shipments: 1, total_distance_km: 0, search_complete: true, expansions: 3,
      nodes: [{ location_id: "S7", distance_km: 0, skus: { "SKU-001": 2 } }],
      greedy_baseline: { shipments: 1, total_distance_km: 0, nodes: ["S7"] },
    },
    ...overrides,
  };
}

export function order(overrides: Record<string, unknown> = {}) {
  return {
    order_id: "22222222-2222-2222-2222-222222222222",
    reservation_id: "11111111-1111-1111-1111-111111111111",
    customer_id: "cust-1",
    status: "CONFIRMED",
    payment_status: "APPROVED",
    amount_cents: 2000,
    shipments: [{ location_id: "S7", distance_km: 0, lines: [{ sku_id: "SKU-001", qty: 2 }] }],
    ...overrides,
  };
}
