import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { StaticDataProvider } from "../data";
import { cart } from "../store/cart";
import { SKUS } from "../test/http";
import { CartPage } from "./CartPage";
import { CataloguePage } from "./CataloguePage";

const names = () => screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"));

beforeEach(() => cart.clear());

describe("catalogue", () => {
  it("lists real catalogue fields and availability", () => {
    render(<StaticDataProvider skus={SKUS}><CataloguePage /></StaticDataProvider>);
    expect(names()).toEqual(["Item 1", "Item 2", "Item 3"]);
    expect(screen.getByText("$10.00")).toBeTruthy();
    expect(screen.getByText("In stock · 8 available")).toBeTruthy();
    expect(screen.getByText("Only 2 left online")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Out of stock" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("searches and sorts by price", () => {
    render(<StaticDataProvider skus={SKUS}><CataloguePage /></StaticDataProvider>);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort" }), { target: { value: "price-desc" } });
    expect(names()).toEqual(["Item 2", "Item 1", "Item 3"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search products" }), { target: { value: "sku-002" } });
    expect(names()).toEqual(["Item 2"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search products" }), { target: { value: "zzz" } });
    expect(screen.getByText("No products match your search.")).toBeTruthy();
  });

  it("adds to cart with feedback", () => {
    render(<StaticDataProvider skus={SKUS}><CataloguePage /></StaticDataProvider>);
    fireEvent.click(screen.getAllByRole("button", { name: "Add to cart" })[0]);
    expect(cart.get()).toEqual([{ sku_id: "SKU-001", qty: 1 }]);
    expect(screen.getByRole("status").textContent).toContain("Added Item 1 to your cart");
    expect(screen.getByRole("button", { name: "Add another (1 in cart)" })).toBeTruthy();
  });

  it("has loading, error and empty states", () => {
    const { unmount } = render(<StaticDataProvider loaded={false}><CataloguePage /></StaticDataProvider>);
    expect(screen.getByText(/Loading products/)).toBeTruthy();
    unmount();
    const e = render(<StaticDataProvider error="Could not load the catalogue (NETWORK_ERROR)."><CataloguePage /></StaticDataProvider>);
    expect(screen.getByRole("alert").textContent).toContain("NETWORK_ERROR");
    e.unmount();
    render(<StaticDataProvider skus={[]}><CataloguePage /></StaticDataProvider>);
    expect(screen.getByText("The catalogue is empty.")).toBeTruthy();
  });
});

describe("cart page", () => {
  it("shows lines, totals and blocks invalid quantities", () => {
    cart.add("SKU-001", 2);
    cart.add("SKU-002", 1);
    render(<StaticDataProvider skus={SKUS}><CartPage /></StaticDataProvider>);
    expect(screen.getAllByText("$45.00")).toHaveLength(2); // subtotal and total
    const next = () => screen.getByRole("button", { name: "Continue to shipping" }) as HTMLButtonElement;
    expect(next().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Quantity of Item 2"), { target: { value: "5" } });
    expect(screen.getByText("Only 2 of Item 2 available online.")).toBeTruthy();
    expect(next().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove Item 2" }));
    expect(next().disabled).toBe(false);
    expect(cart.get()).toEqual([{ sku_id: "SKU-001", qty: 2 }]);
  });

  it("has an empty state", () => {
    render(<StaticDataProvider skus={SKUS}><CartPage /></StaticDataProvider>);
    expect(screen.getByText(/Your cart is empty/)).toBeTruthy();
  });
});
