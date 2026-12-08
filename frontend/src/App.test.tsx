import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { setRouting } from "./api/client";
import { StaticDataProvider } from "./data";
import { cart } from "./store/cart";
import { fakeBackend, LOCATIONS, order, reservation, SKUS } from "./test/http";

const OID = "22222222-2222-2222-2222-222222222222";
const RID = "11111111-1111-1111-1111-111111111111";

const STATS = {
  inventory: { on_hand: 30, reserved: 2, safety_stock: 5, available_online: 23 },
  orders_by_status: { CONFIRMED: 1 }, reservations_by_status: { CONSUMED: 1 },
  payments_by_status: { APPROVED: 1 }, confirmed_revenue_cents: 1000,
};

function backend() {
  return fakeBackend({
    "GET /health": () => ({ status: 200, body: { status: "ok", replica: "api1" } }),
    "GET /skus": () => ({ status: 200, body: SKUS }),
    "GET /locations": () => ({ status: 200, body: LOCATIONS }),
    "GET /stats": () => ({ status: 200, body: STATS }),
    "GET /orders": () => ({ status: 200, body: [] }),
    "GET /reservations": () => ({ status: 200, body: [] }),
    [`GET /orders/${OID}`]: () => ({ status: 200, body: order() }),
    [`GET /orders/${OID}/events`]: () => ({ status: 200, body: [] }),
    [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation({ status: "CONSUMED" }) }),
    "GET /inventory/SKU-001": () => ({ status: 200, body: { sku_id: "SKU-001", price_cents: 1000, locations: [],
      totals: { on_hand: 0, reserved: 0, available: 0, available_online: 0 } } }),
    "GET /_control": () => ({ status: 200, body: { approve_rate: 0.8, decline_rate: 0.15, forced: [], timeout_delay_seconds: 3 } }),
    "GET /_ledger": () => ({ status: 200, body: {} }),
  });
}

async function go(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

beforeEach(() => {
  setRouting("api1");
  cart.clear();
  // Recent Chromium returns a Promise from scrollTo. An effect that returned it
  // used to crash every navigation after the first page.
  vi.spyOn(window, "scrollTo").mockImplementation((() => Promise.resolve()) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("navigation", () => {
  it("every storefront and console route renders, in sequence, without crashing", async () => {
    backend();
    cart.add("SKU-001", 1);
    await go("#/shop");
    render(<StaticDataProvider skus={SKUS} locations={LOCATIONS}><App /></StaticDataProvider>);

    const pages: [string, RegExp][] = [
      ["#/shop", /^Shop$/],
      ["#/shop/cart", /^Your cart$/],
      ["#/shop/checkout", /^Checkout$/],
      ["#/shop/orders", /^My orders$/],
      [`#/shop/orders/${OID}`, /^Order tracking$/],
      ["#/ops/overview", /^Overview$/],
      ["#/ops/inventory", /^Inventory$/],
      ["#/ops/inventory/SKU-001", /Inventory/],
      ["#/ops/reservations", /^Reservations$/],
      [`#/ops/reservations/${RID}`, /Reservations/],
      ["#/ops/orders", /^Orders$/],
      [`#/ops/orders/${OID}`, /Orders/],
      ["#/ops/payments", /^Payments$/],
      ["#/ops/lab", /^Concurrency lab$/],
      ["#/orders", /^Orders$/], // legacy console link
      ["#/shop", /^Shop$/], // and back to the store
    ];
    for (const [hash, heading] of pages) {
      await go(hash);
      expect(screen.queryByText("This page could not be shown"), hash).toBeNull();
      expect(screen.getByRole("heading", { level: 1, name: heading }), hash).toBeTruthy();
    }
    expect(window.scrollTo).toHaveBeenCalled();
  });

  it("shows a recoverable message instead of a blank page when a page throws", async () => {
    backend();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await go("#/shop");
    const Broken = () => { throw new Error("boom"); };
    const { ErrorBoundary } = await import("./components/ErrorBoundary");
    render(<ErrorBoundary><Broken /></ErrorBoundary>);
    expect(screen.getByRole("alert").textContent).toContain("boom");
    expect(screen.getByRole("link", { name: "Go to the shop" })).toBeTruthy();
  });
});
