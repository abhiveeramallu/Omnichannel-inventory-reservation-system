import { ProductImage } from "../components/ProductImage";
import { Button, Card, Empty } from "../components/ui";
import { useData } from "../data";
import { money } from "../format";
import { go } from "../hooks";
import { cart, cartTotals, MAX_QTY, useCart, validateCart } from "../store/cart";
import { useSession } from "../store/session";
import { Availability } from "./Availability";

export function CartPage() {
  const { skus, skuById, loaded } = useData();
  const lines = useCart();
  const { reservationId } = useSession();
  const totals = cartTotals(lines, skus);
  const problems = loaded ? validateCart(lines, skus) : [];
  const problemFor = (sku: string) => problems.find((p) => p.sku_id === sku)?.message;

  return (
    <div className="stack">
      <div className="store-hero"><h1>Your cart</h1></div>
      {reservationId && (
        <div className="alert alert-info">
          You have a reservation in progress. <a href="#/shop/checkout">Continue to checkout →</a>
        </div>
      )}
      {!lines.length ? (
        <Empty>Your cart is empty. <a href="#/shop">Browse products</a></Empty>
      ) : (
        <div className="cart-layout">
          <Card title={`${lines.length} product${lines.length === 1 ? "" : "s"}`}>
            <ul className="cart-lines">
              {lines.map((l) => {
                const s = skuById.get(l.sku_id);
                const issue = problemFor(l.sku_id);
                return (
                  <li key={l.sku_id} className={`cart-line ${issue ? "has-issue" : ""}`}>
                    <ProductImage sku={l.sku_id} name={s?.name ?? l.sku_id} size="sm" />
                    <div className="cart-line-info">
                      <div className="product-name">{s?.name ?? l.sku_id}</div>
                      <div className="muted small mono">{l.sku_id}</div>
                      {s && <Availability available={s.available_online} />}
                      {issue && <div className="bad-text small" role="alert">{issue}</div>}
                    </div>
                    <div className="cart-line-qty">
                      <label className="sr-only" htmlFor={`qty-${l.sku_id}`}>Quantity of {s?.name ?? l.sku_id}</label>
                      <button className="icon-btn" aria-label={`Decrease ${s?.name ?? l.sku_id}`}
                        onClick={() => cart.setQty(l.sku_id, l.qty - 1)} disabled={l.qty <= 1}>−</button>
                      <input id={`qty-${l.sku_id}`} type="number" min={1} max={MAX_QTY} value={l.qty}
                        onChange={(e) => cart.setQty(l.sku_id, Number(e.target.value))} />
                      <button className="icon-btn" aria-label={`Increase ${s?.name ?? l.sku_id}`}
                        onClick={() => cart.setQty(l.sku_id, l.qty + 1)} disabled={l.qty >= MAX_QTY}>+</button>
                    </div>
                    <div className="cart-line-price">
                      <div>{s ? money(s.price_cents * l.qty) : "—"}</div>
                      <div className="muted small">{s ? `${money(s.price_cents)} each` : ""}</div>
                    </div>
                    <button className="link" onClick={() => cart.remove(l.sku_id)} aria-label={`Remove ${s?.name ?? l.sku_id}`}>Remove</button>
                  </li>
                );
              })}
            </ul>
          </Card>
          <Card title="Summary" className="cart-summary">
            <dl className="summary">
              <div><dt>Items</dt><dd>{totals.units}</dd></div>
              <div><dt>Subtotal</dt><dd>{money(totals.subtotalCents)}</dd></div>
              <div className="summary-total"><dt>Total</dt><dd>{money(totals.subtotalCents)}</dd></div>
            </dl>
            {problems.length > 0 && <p className="bad-text small">Fix the highlighted items to continue.</p>}
            <Button onClick={() => go("shop/checkout")} disabled={problems.length > 0 || !!reservationId}>
              Continue to shipping
            </Button>
            <p className="muted small">Prices and availability are confirmed when you reserve.</p>
          </Card>
        </div>
      )}
    </div>
  );
}
