import { useState } from "react";
import { listOrders } from "../api/services";
import { Badge, Button, Card, PageState } from "../components/ui";
import { ago, money, shortId } from "../format";
import { go, useApi, useNow } from "../hooks";
import { session, useSession } from "../store/session";

export function MyOrdersPage() {
  const now = useNow(10_000);
  const { shipping } = useSession();
  const [customer, setCustomer] = useState(shipping.customer_id);
  const [lookup, setLookup] = useState("");
  const active = shipping.customer_id.trim();
  const orders = useApi(() => listOrders({ customer_id: active, limit: 100 }, { quiet: true }), [active],
    { enabled: !!active, pollMs: 5000 });

  return (
    <div className="stack">
      <div className="store-hero"><h1>My orders</h1></div>
      <Card title="Find your orders">
        <div className="row">
          <form className="row" onSubmit={(e) => { e.preventDefault(); session.setShipping({ ...shipping, customer_id: customer.trim() }); }}>
            <label htmlFor="mo-customer">Customer ID</label>
            <input id="mo-customer" value={customer} maxLength={64} onChange={(e) => setCustomer(e.target.value)} />
            <Button type="submit" kind="secondary" disabled={!customer.trim()}>Show orders</Button>
          </form>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) go(`shop/orders/${lookup.trim()}`); }}>
            <label htmlFor="mo-order">or order ID</label>
            <input id="mo-order" value={lookup} onChange={(e) => setLookup(e.target.value)} placeholder="paste an order ID" />
            <Button type="submit" kind="ghost" disabled={!lookup.trim()}>Track</Button>
          </form>
        </div>
      </Card>
      {active && (
        <Card title={`Orders for ${active}`}>
          <PageState data={orders.data} loading={orders.loading} error={orders.error} onRetry={orders.refresh}
            empty={(d) => d.length === 0} emptyText={<>No orders yet. <a href="#/shop">Start shopping</a></>}>
            {(rows) => (
              <table className="table clickable">
                <thead><tr><th>Order</th><th>Status</th><th>Payment</th><th className="num">Amount</th><th>Placed</th></tr></thead>
                <tbody>
                  {rows.map((o) => (
                    <tr key={o.order_id} onClick={() => go(`shop/orders/${o.order_id}`)}>
                      <td className="mono">{shortId(o.order_id)}</td>
                      <td><Badge value={o.status} /></td>
                      <td><Badge value={o.payment_status} /></td>
                      <td className="num">{money(o.amount_cents)}</td>
                      <td className="muted">{ago(o.created_at, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </PageState>
        </Card>
      )}
    </div>
  );
}
