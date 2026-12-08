// @vitest-environment node
/**
 * Live end-to-end test: the frontend's own service layer against REAL running
 * replicas, provider and database (no mocks). Customer reserves and checks out;
 * the operator view then shows the order and the stock movement.
 *
 *   E2E_API1=http://localhost:8001 E2E_API2=http://localhost:8002 E2E_PAY=http://localhost:9100 npm run test:e2e
 *
 * Defaults match scripts/run_local.sh (18101 / 18102 / 19100).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { configure, newKey, setFailover, setRouting } from "../api/client";
import {
  checkout, createReservation, forceNextOutcomes, getOrder, getOrderEvents, getReservation, getSkuInventory,
  getStats, health, listOrders, listSkus,
} from "../api/services";
import type { SkuSummary } from "../types";

configure({
  bases: { api1: process.env.E2E_API1 ?? "http://localhost:18101", api2: process.env.E2E_API2 ?? "http://localhost:18102" },
  payBase: process.env.E2E_PAY ?? "http://localhost:19100",
  timeoutMs: 15_000,
});
setRouting("round-robin");
setFailover(true);

const customer = `e2e-${Date.now()}`;
let sku: SkuSummary;

async function stock(id: string) {
  const r = await getSkuInventory(id);
  if (!r.ok) throw new Error(r.body.error);
  return r.body.totals;
}

async function reserve(qty: number) {
  const body = { customer_id: customer, ship_to: { x: 500, y: 500 }, lines: [{ sku_id: sku.sku_id, qty }] };
  const key = newKey("e2e-res");
  const r = await createReservation(body, key, { replica: "api1" });
  if (!r.ok) throw new Error(`reserve failed: ${r.status} ${r.body.error}`);
  return { r, body, key };
}

beforeAll(async () => {
  for (const t of ["api1", "api2", "provider"] as const) {
    expect((await health(t)).up, `${t} must be running`).toBe(true);
  }
  const skus = await listSkus();
  if (!skus.ok) throw new Error("catalogue unavailable");
  const candidate = skus.body.filter((s) => s.available_online >= 3).sort((a, b) => b.available_online - a.available_online)[0];
  expect(candidate, "need a SKU with >= 3 units online").toBeTruthy();
  sku = candidate;
});

describe("customer -> operator, against the live system", () => {
  it("reserves, retries idempotently on the other replica, checks out, and the operator sees it", async () => {
    const before = await stock(sku.sku_id);
    const { r, body, key } = await reserve(2);
    expect(r.status).toBe(201);
    expect(r.body.status).toBe("ACTIVE");
    expect(r.body.holds.reduce((t, h) => t + h.qty, 0)).toBe(2);
    expect((await stock(sku.sku_id)).reserved).toBe(before.reserved + 2);

    const again = await createReservation(body, key, { replica: "api2" });
    expect(again.ok && again.replayed).toBe(true);
    expect(again.servedBy).toBe("api2");
    expect(again.ok && again.body.reservation_id).toBe(r.body.reservation_id);

    expect((await forceNextOutcomes(["APPROVE"])).ok).toBe(true);
    const o = await checkout(r.body.reservation_id, newKey("e2e-chk"), { replica: "api2" });
    expect(o.status).toBe(201);
    if (!o.ok) throw new Error("checkout failed");
    expect(o.body.status).toBe("CONFIRMED");
    expect(o.body.amount_cents).toBe(2 * sku.price_cents);

    const listed = await listOrders({ customer_id: customer });
    expect(listed.ok && listed.body.map((x) => x.order_id)).toContain(o.body.order_id);
    const ev = await getOrderEvents(o.body.order_id);
    expect(ev.ok && ev.body.map((e) => e.to)).toEqual(["PAYMENT_PENDING", "PAID", "ALLOCATED", "CONFIRMED"]);
    const res = await getReservation(r.body.reservation_id);
    expect(res.ok && res.body.status).toBe("CONSUMED");
    const after = await stock(sku.sku_id);
    expect(after.on_hand).toBe(before.on_hand - 2);
    expect(after.reserved).toBe(before.reserved);
  });

  it("a declined payment releases the hold", async () => {
    const before = await stock(sku.sku_id);
    const { r } = await reserve(1);
    await forceNextOutcomes(["DECLINE"]);
    const o = await checkout(r.body.reservation_id, newKey("e2e-chk"));
    expect(o.status).toBe(402);
    expect((o.raw as { status: string }).status).toBe("PAYMENT_DECLINED");
    const res = await getReservation(r.body.reservation_id);
    expect(res.ok && res.body.status).toBe("RELEASED");
    expect(await stock(sku.sku_id)).toEqual(before);
  });

  it("a payment timeout stays unknown until reconciled, never reported as paid early", async () => {
    const s0 = await getStats();
    if (!s0.ok) throw new Error("stats unavailable");
    const revenueBefore = s0.body.confirmed_revenue_cents;
    const { r } = await reserve(1);
    await forceNextOutcomes(["TIMEOUT_CHARGED"]);
    const o = await checkout(r.body.reservation_id, newKey("e2e-chk"));
    expect(o.status).toBe(202);
    if (!o.ok) throw new Error("expected 202");
    expect(o.body.status).toBe("PAYMENT_UNKNOWN");
    expect(o.body.shipments).toEqual([]);

    let status = o.body.status;
    const deadline = Date.now() + 30_000;
    while (status !== "CONFIRMED" && status !== "PAYMENT_DECLINED" && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 1000));
      const g = await getOrder(o.body.order_id);
      if (g.ok) status = g.body.status;
    }
    expect(status).toBe("CONFIRMED"); // the provider did charge: reconciliation must find it
    const st = await getStats();
    expect(st.ok && st.body.confirmed_revenue_cents).toBe(revenueBefore + sku.price_cents);
  }, 40_000);
});
