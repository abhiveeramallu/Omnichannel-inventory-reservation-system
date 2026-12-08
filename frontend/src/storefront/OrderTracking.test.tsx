import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRouting } from "../api/client";
import { StaticDataProvider } from "../data";
import { fakeBackend, LOCATIONS, order, reservation, SKUS } from "../test/http";
import { OrderTrackingPage, POLL_MS } from "./OrderTrackingPage";

const OID = "22222222-2222-2222-2222-222222222222";
const RID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => setRouting("api1"));
afterEach(() => vi.unstubAllGlobals());

const events = (n: number) => [
  { from: null, to: "PAYMENT_PENDING", actor: "api1", detail: null, at: "2026-12-08T10:00:00+00:00" },
  { from: "PAYMENT_PENDING", to: "PAYMENT_UNKNOWN", actor: "api1", detail: null, at: "2026-12-08T10:00:01+00:00" },
  { from: "PAYMENT_UNKNOWN", to: "PAID", actor: "api2", detail: null, at: "2026-12-08T10:00:03+00:00" },
  { from: "PAID", to: "ALLOCATED", actor: "api2", detail: null, at: "2026-12-08T10:00:03+00:00" },
  { from: "ALLOCATED", to: "CONFIRMED", actor: "api2", detail: null, at: "2026-12-08T10:00:03+00:00" },
].slice(0, n);

describe("order tracking", () => {
  it("polls an unknown payment until it settles, then stops", async () => {
    let settled = false;
    const { calls } = fakeBackend({
      [`GET /orders/${OID}`]: () => ({ status: 200, body: settled ? order()
        : order({ status: "PAYMENT_UNKNOWN", payment_status: "UNKNOWN", shipments: [] }) }),
      [`GET /orders/${OID}/events`]: () => ({ status: 200, body: events(settled ? 5 : 2) }),
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation({ status: settled ? "CONSUMED" : "CONFIRMED" }) }),
    });
    render(<StaticDataProvider skus={SKUS} locations={LOCATIONS}><OrderTrackingPage id={OID} /></StaticDataProvider>);

    const banner = () => document.querySelector(".status-banner")?.textContent ?? "";
    await waitFor(() => expect(banner()).toContain("Verifying your payment"));
    expect(screen.queryByText("Order confirmed")).toBeNull();
    expect(screen.getByText("Shipping locations are assigned once payment is confirmed.")).toBeTruthy();

    settled = true;
    await waitFor(() => expect(banner()).toContain("Order confirmed"), { timeout: POLL_MS + 2000 });
    expect(await screen.findByText("Payment approved")).toBeTruthy(); // event history
    expect(screen.getByText(/Shipment 1/)).toBeTruthy();
    expect(screen.getByText(/2 × Item 1/)).toBeTruthy();

    const polls = () => calls.filter((c) => c.url.endsWith(`/orders/${OID}`)).length;
    const before = polls();
    await new Promise((r) => setTimeout(r, POLL_MS + 500));
    expect(polls()).toBe(before); // terminal: no more polling
  }, 15_000);

  it("shows an error for an unknown order", async () => {
    fakeBackend({ [`GET /orders/${OID}`]: () => ({ status: 404, body: { error: "NOT_FOUND", message: "order not found" } }) });
    render(<StaticDataProvider skus={SKUS}><OrderTrackingPage id={OID} /></StaticDataProvider>);
    expect((await screen.findByRole("alert")).textContent).toContain("NOT_FOUND");
  });
});
