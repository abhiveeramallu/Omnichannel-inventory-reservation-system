import { useEffect, useMemo, useState } from "react";
import { ProductImage } from "../components/ProductImage";
import { Button, Empty, Spinner } from "../components/ui";
import { useData } from "../data";
import { money } from "../format";
import { cart, MAX_QTY, useCart } from "../store/cart";
import { Availability } from "./Availability";

type Sort = "featured" | "price-asc" | "price-desc";

export function CataloguePage() {
  const { skus, loaded, error, reload, refreshSkus } = useData();
  const lines = useCart();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("featured");
  const [inStockOnly, setInStockOnly] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Stock changes as other shoppers reserve: refresh while the page is open.
  useEffect(() => {
    const t = setInterval(refreshSkus, 10_000);
    return () => clearInterval(t);
  }, [refreshSkus]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  const inCart = useMemo(() => new Map(lines.map((l) => [l.sku_id, l.qty])), [lines]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = skus.filter((s) => (!needle || `${s.name} ${s.sku_id}`.toLowerCase().includes(needle))
      && (!inStockOnly || s.available_online > 0));
    if (sort === "price-asc") return [...rows].sort((a, b) => a.price_cents - b.price_cents || a.sku_id.localeCompare(b.sku_id));
    if (sort === "price-desc") return [...rows].sort((a, b) => b.price_cents - a.price_cents || a.sku_id.localeCompare(b.sku_id));
    return rows;
  }, [skus, q, sort, inStockOnly]);

  const add = (sku: string, name: string) => {
    cart.add(sku, 1);
    setToast(`Added ${name} to your cart`);
  };

  return (
    <div className="stack">
      <div className="store-hero">
        <h1>Shop</h1>
        <p className="muted">Live availability across every warehouse and store. Online availability excludes stock
          kept for in-store shoppers.</p>
      </div>

      <div className="toolbar" role="search">
        <input type="search" aria-label="Search products" placeholder="Search by name or SKU" value={q}
          onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="featured">Sort: SKU</option>
          <option value="price-asc">Price: low to high</option>
          <option value="price-desc">Price: high to low</option>
        </select>
        <label className="check"><input type="checkbox" checked={inStockOnly} onChange={(e) => setInStockOnly(e.target.checked)} /> In stock only</label>
        <span className="muted small toolbar-count">{loaded ? `${shown.length} of ${skus.length} products` : ""}</span>
      </div>

      {!loaded ? <Spinner label="Loading products…" /> : error && !skus.length ? (
        <div className="alert alert-bad" role="alert">
          <strong>We couldn't load the catalogue.</strong> <div>{error}</div>
          <div style={{ marginTop: 8 }}><Button kind="secondary" onClick={reload}>Try again</Button></div>
        </div>
      ) : !shown.length ? (
        <Empty>{skus.length ? "No products match your search." : "The catalogue is empty."}</Empty>
      ) : (
        <div className="product-grid">
          {shown.map((s) => {
            const qty = inCart.get(s.sku_id) ?? 0;
            const maxed = qty >= Math.min(MAX_QTY, s.available_online);
            return (
              <article className="product" key={s.sku_id} aria-label={s.name}>
                <ProductImage sku={s.sku_id} name={s.name} />
                <div className="product-body">
                  <div className="product-name">{s.name}</div>
                  <div className="muted small mono">{s.sku_id}</div>
                  <div className="product-price">{money(s.price_cents)}</div>
                  <Availability available={s.available_online} />
                </div>
                <div className="product-actions">
                  <Button onClick={() => add(s.sku_id, s.name)} disabled={s.available_online === 0 || maxed}
                    kind={qty ? "secondary" : "primary"}>
                    {s.available_online === 0 ? "Out of stock" : qty ? (maxed ? `In cart (${qty}) · max` : `Add another (${qty} in cart)`) : "Add to cart"}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {toast && <div className="toast" role="status">{toast} · <a href="#/shop/cart">View cart</a></div>}
    </div>
  );
}
