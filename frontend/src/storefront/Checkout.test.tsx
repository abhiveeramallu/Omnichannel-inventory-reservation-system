import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFailover, setRouting } from "../api/client";
import { StaticDataProvider } from "../data";
import { cart } from "../store/cart";
import { session } from "../store/session";
import { fakeBackend, type Call, LOCATIONS, order, reservation, SKUS } from "../test/http";
import { CheckoutPage } from "./CheckoutPage";

const RID = "11111111-1111-1111-1111-111111111111";
const page = () => render(<StaticDataProvider skus={SKUS} locations={LOCATIONS}><CheckoutPage /></StaticDataProvider>);
const posts = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === "POST" && c.url.endsWith(path));

beforeEach(() => {
  setRouting("api1");
  setFailover(true);
  cart.clear();
  cart.add("SKU-001", 2);
  session.reset();
  session.setShipping({ customer_id: "cust-1", x: 500, y: 500 });
  window.location.hash = "#/shop/checkout";
});
afterEach(() => vi.unstubAllGlobals());

describe("reserve", () => {
  it("validates shipping details before calling the API", async () => {
    session.setShipping({ customer_id: "", x: 500, y: 20000 });
    const { calls } = fakeBackend({});
    page();
    fireEvent.click(screen.getByRole("button", { name: "Reserve items" }));
    expect(await screen.findByText("Enter your customer ID.")).toBeTruthy();
    expect(screen.getByText("Must be between 0 and 10,000 km.")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("shows the confirmed reservation, its expiry and allocation", async () => {
    const { calls } = fakeBackend({
      "POST /reservations": () => ({ status: 201, body: reservation() }),
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation() }),
    });
    page();
    fireEvent.click(screen.getByRole("button", { name: "Reserve items" }));
    expect(await screen.findByText("Your reservation")).toBeTruthy();
    expect(screen.getByText(/Held for/)).toBeTruthy();
    expect(screen.getByText(/Shipment 1/)).toBeTruthy();
    expect(screen.getByText(/Store S7 · Store 7/)).toBeTruthy();
    const [post] = posts(calls, "/reservations");
    expect(post.body).toEqual({ customer_id: "cust-1", ship_to: { x: 500, y: 500 }, lines: [{ sku_id: "SKU-001", qty: 2 }] });
    expect(post.key).toMatch(/^reserve-/);
    expect(session.get().reservationId).toBe(RID);
  });

  it("explains OUT_OF_STOCK and does not retry by itself", async () => {
    const { calls } = fakeBackend({
      "POST /reservations": () => ({ status: 409, body: { error: "OUT_OF_STOCK", message: "not enough",
        details: { shortfall: { "SKU-001": { requested: 2, available: 1 } } } } }),
    });
    page();
    fireEvent.click(screen.getByRole("button", { name: "Reserve items" }));
    expect(await screen.findByText("Some items are out of stock")).toBeTruthy();
    expect(screen.getByText("Item 1: you asked for 2, 1 available online.")).toBeTruthy();
    expect(posts(calls, "/reservations")).toHaveLength(1);
    expect(session.get().reservationId).toBeNull();
    expect(session.get().pendingReserve).toBeNull(); // a definitive answer: next attempt is a new request
  });

  it("retries an unanswered reservation with the same Idempotency-Key", async () => {
    let fail = true;
    const { calls } = fakeBackend({
      "POST /reservations": () => (fail ? "network-error" : { status: 201, body: reservation() }),
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation() }),
    });
    page();
    fireEvent.click(screen.getByRole("button", { name: "Reserve items" }));
    expect(await screen.findByText("We couldn't confirm your reservation.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry reservation" }));
    expect(await screen.findByText("Your reservation")).toBeTruthy();
    const keys = posts(calls, "/reservations").map((c) => c.key);
    expect(keys.length).toBe(3); // api1, failover to api2, then the retry
    expect(new Set(keys).size).toBe(1);
  });
});

describe("checkout", () => {
  beforeEach(() => session.setReservation(RID));

  it("goes to order tracking for PAYMENT_UNKNOWN without claiming success", async () => {
    fakeBackend({
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation() }),
      "POST /checkout": () => ({ status: 202, body: order({ status: "PAYMENT_UNKNOWN", payment_status: "UNKNOWN", shipments: [] }) }),
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: /Place order/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/shop/orders/22222222-2222-2222-2222-222222222222"));
    expect(cart.get()).toEqual([]);
    expect(session.get().orders[0]).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("explains a decline with the real order and reservation state", async () => {
    let released = false;
    fakeBackend({
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation(released ? { status: "RELEASED" } : {}) }),
      "POST /checkout": () => {
        released = true;
        return { status: 402, body: order({ status: "PAYMENT_DECLINED", payment_status: "DECLINED", shipments: [] }) };
      },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: /Place order/ }));
    expect(await screen.findByText("Your payment was declined.")).toBeTruthy();
    expect(screen.getByText("PAYMENT_DECLINED")).toBeTruthy();
    expect(await screen.findByText("RELEASED")).toBeTruthy();
    expect(cart.get()).toEqual([{ sku_id: "SKU-001", qty: 2 }]); // kept for another try
  });

  it("handles an expired reservation", async () => {
    fakeBackend({
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation() }),
      "POST /checkout": () => ({ status: 409, body: { error: "RESERVATION_EXPIRED", message: "expired" } }),
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: /Place order/ }));
    expect(await screen.findByText("Your reservation expired.")).toBeTruthy();
  });

  it("does not offer payment for a reservation past its expiry", async () => {
    fakeBackend({
      [`GET /reservations/${RID}`]: () => ({ status: 200, body: reservation({ expires_at: new Date(Date.now() - 1000).toISOString() }) }),
    });
    page();
    expect(await screen.findByText(/has expired/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Place order/ })).toBeNull();
  });
});
