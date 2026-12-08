import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBackend } from "../test/http";
import { configure, getLog, clearLog, setFailover, setRouting } from "./client";
import { checkout, createReservation, listSkus } from "./services";

const cart = { customer_id: "c", ship_to: { x: 1, y: 1 }, lines: [{ sku_id: "SKU-001", qty: 1 }] };

beforeEach(() => {
  setRouting("api1");
  setFailover(true);
  clearLog();
  configure({ timeoutMs: 10_000 });
});
afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("fails over to the other replica with the SAME idempotency key", async () => {
    const { calls } = fakeBackend({
      "POST /reservations": (c) => (c.url.startsWith("/api/api1")
        ? { status: 502, body: { error: "BAD_GATEWAY", message: "down" } }
        : { status: 201, body: { reservation_id: "r1" } }),
    });
    const r = await createReservation(cart, "key-1");
    expect(r.ok).toBe(true);
    expect(r.servedBy).toBe("api2");
    expect(r.failedOver).toBe(true);
    expect(calls.map((c) => [c.url, c.key])).toEqual([
      ["/api/api1/reservations", "key-1"],
      ["/api/api2/reservations", "key-1"],
    ]);
    // The proxy's 502 is not attributed to the replica.
    expect(getLog()[1].servedBy).toBeNull();
  });

  it("does not retry a definitive business answer", async () => {
    const { calls } = fakeBackend({
      "POST /reservations": () => ({ status: 409, body: { error: "OUT_OF_STOCK", message: "no", details: { shortfall: {} } } }),
    });
    const r = await createReservation(cart, "key-2");
    expect(r.ok).toBe(false);
    expect(r.status).toBe(409);
    expect(r.ok ? null : r.body.error).toBe("OUT_OF_STOCK");
    expect(calls).toHaveLength(1);
  });

  it("returns the outage when failover is off", async () => {
    setFailover(false);
    const { calls } = fakeBackend({ "GET /skus": () => "network-error" });
    const r = await listSkus();
    expect(r.ok).toBe(false);
    expect(r.status).toBe(0);
    expect(r.ok ? null : r.body.error).toBe("NETWORK_ERROR");
    expect(calls).toHaveLength(1);
  });

  it("times out a hung request and retries it elsewhere with the same key", async () => {
    configure({ timeoutMs: 50 });
    const { calls } = fakeBackend({
      "POST /checkout": (c) => (c.url.startsWith("/api/api1") ? "hang" : { status: 201, body: { order_id: "o1" } }),
    });
    const r = await checkout("res-1", "chk-1");
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.key)).toEqual(["chk-1", "chk-1"]);
    expect(getLog()[1].error).toMatch(/no answer within 50 ms/);
  });

  it("waits and re-asks when the same key is still in progress", async () => {
    let n = 0;
    const { calls } = fakeBackend({
      "POST /reservations": () => (++n === 1
        ? { status: 409, body: { error: "IDEMPOTENCY_IN_PROGRESS", message: "" }, headers: { "Retry-After": "0" } }
        : { status: 201, body: { reservation_id: "r1" }, headers: { "Idempotent-Replayed": "true" } }),
    });
    const r = await createReservation(cart, "key-3");
    expect(r.ok && r.replayed).toBe(true);
    expect(calls.map((c) => [c.url, c.key])).toEqual([
      ["/api/api1/reservations", "key-3"],
      ["/api/api1/reservations", "key-3"],
    ]);
  });

  it("keeps the order body of a 402 decline", async () => {
    fakeBackend({ "POST /checkout": () => ({ status: 402, body: { order_id: "o9", status: "PAYMENT_DECLINED" } }) });
    const r = await checkout("res-1", "chk-2");
    expect(r.ok).toBe(false);
    expect((r.raw as { order_id: string }).order_id).toBe("o9");
  });

  it("alternates replicas in round-robin mode", async () => {
    setRouting("round-robin");
    const { calls } = fakeBackend({ "GET /skus": () => ({ status: 200, body: [] }) });
    await listSkus();
    await listSkus();
    expect(new Set(calls.map((c) => c.url.slice(0, 9)))).toEqual(new Set(["/api/api1", "/api/api2"]));
  });
});
