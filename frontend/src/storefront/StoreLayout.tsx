import type { ReactNode } from "react";
import { useCart } from "../store/cart";

export function StoreLayout({ section, children }: { section: string; children: ReactNode }) {
  const lines = useCart();
  const units = lines.reduce((t, l) => t + l.qty, 0);
  return (
    <div className="store">
      <header className="store-head">
        <div className="store-head-inner">
          <a className="store-brand" href="#/shop"><span className="brand-mark">◆</span> Omni Market</a>
          <nav className="store-nav" aria-label="Store">
            <a href="#/shop" className={section === "catalogue" ? "active" : ""}>Shop</a>
            <a href="#/shop/orders" className={section === "orders" ? "active" : ""}>My orders</a>
            <a href="#/shop/cart" className={`cart-link ${section === "cart" || section === "checkout" ? "active" : ""}`}>
              Cart{units > 0 && <span className="cart-count" aria-label={`${units} ${units === 1 ? "item" : "items"} in cart`}>{units}</span>}
            </a>
          </nav>
          <a className="store-ops-link" href="#/ops/overview">Operations console →</a>
        </div>
      </header>
      <main className="store-main">{children}</main>
      <footer className="store-foot muted small">
        Stock is reserved at the moment you reserve, across warehouses and stores, and held for 5 minutes.
      </footer>
    </div>
  );
}
