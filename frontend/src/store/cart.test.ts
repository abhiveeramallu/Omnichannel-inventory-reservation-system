import { beforeEach, describe, expect, it } from "vitest";
import { SKUS } from "../test/http";
import { cart, cartTotals, MAX_QTY, validateCart } from "./cart";
import { fingerprint, keyFor } from "./session";

beforeEach(() => cart.clear());

describe("cart", () => {
  it("adds, merges, clamps and removes lines", () => {
    cart.add("SKU-001");
    cart.add("SKU-001", 2);
    cart.add("SKU-002");
    expect(cart.get()).toEqual([{ sku_id: "SKU-001", qty: 3 }, { sku_id: "SKU-002", qty: 1 }]);
    cart.setQty("SKU-001", 500);
    expect(cart.get()[0].qty).toBe(MAX_QTY);
    cart.setQty("SKU-001", 0);
    expect(cart.get()[0].qty).toBe(1);
    cart.remove("SKU-001");
    expect(cart.get()).toEqual([{ sku_id: "SKU-002", qty: 1 }]);
  });

  it("persists to localStorage", () => {
    cart.add("SKU-002", 2);
    expect(JSON.parse(localStorage.getItem("omni.cart.v1")!)).toEqual([{ sku_id: "SKU-002", qty: 2 }]);
  });

  it("totals units and subtotal from catalogue prices", () => {
    expect(cartTotals([{ sku_id: "SKU-001", qty: 2 }, { sku_id: "SKU-002", qty: 1 }], SKUS))
      .toEqual({ units: 3, subtotalCents: 4500 });
  });

  it("validates before reservation", () => {
    expect(validateCart([], SKUS)[0].message).toMatch(/empty/);
    expect(validateCart([{ sku_id: "SKU-001", qty: 2 }], SKUS)).toEqual([]);
    expect(validateCart([{ sku_id: "SKU-002", qty: 3 }], SKUS)[0].message).toMatch(/Only 2 of Item 2/);
    expect(validateCart([{ sku_id: "SKU-003", qty: 1 }], SKUS)[0].message).toMatch(/out of stock/);
    expect(validateCart([{ sku_id: "GONE", qty: 1 }], SKUS)[0].message).toMatch(/no longer/);
  });
});

describe("idempotency keys for logical requests", () => {
  it("reuses the pending key only for the identical request", () => {
    let n = 0;
    const make = () => `k${++n}`;
    const body = { customer_id: "c", ship_to: { x: 1, y: 2 }, lines: [{ sku_id: "A", qty: 1 }] };
    const first = keyFor(null, body, make);
    expect(keyFor(first, { lines: [{ qty: 1, sku_id: "A" }], ship_to: { y: 2, x: 1 }, customer_id: "c" }, make)).toBe(first);
    expect(keyFor(first, { ...body, lines: [{ sku_id: "A", qty: 2 }] }, make).key).toBe("k2");
    expect(fingerprint({ b: 1, a: 2 })).toBe(fingerprint({ a: 2, b: 1 }));
  });
});
