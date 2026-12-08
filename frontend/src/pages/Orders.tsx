import { useState } from "react";
import { api } from "../api";
import { OrderView } from "../components/OrderView";
import { Badge, Card, Empty } from "../components/ui";
import { ago, money, shortId } from "../format";
import { go, useNow, usePoll } from "../hooks";
import type { OrderSummary } from "../types";

const FILTERS = ["ALL", "CONFIRMED", "PAYMENT_DECLINED", "PAYMENT_UNKNOWN", "PAYMENT_PENDING", "PAID", "ALLOCATED"];

export function OrdersPage({ id }: { id?: string }) {
  const now = useNow();
  const [filter, setFilter] = useState("ALL");
  const [lookup, setLookup] = useState("");
  const list = usePoll(async () => (await api<OrderSummary[]>("GET", "/orders?limit=200", { quiet: true })).body ?? [],
    3000, [], !id);
  const rows = (list.data ?? []).filter((o) => filter === "ALL" || o.status === filter);

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{id ? <><a href="#/orders">Orders</a> / <span className="mono">{shortId(id)}</span></> : "Orders"}</h1>
        {!id && <p className="muted">Each order is a saga: PAYMENT_PENDING → PAID → ALLOCATED → CONFIRMED, with
          PAYMENT_DECLINED (holds released) and PAYMENT_UNKNOWN (reconciled later) as side branches.</p>}
      </div>
      {id ? <OrderView id={id} /> : (
        <Card title="Recent orders" actions={
          <div className="row">
            <form className="row" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) go(`orders/${lookup.trim()}`); }}>
              <input placeholder="Look up order id" value={lookup} onChange={(e) => setLookup(e.target.value)} />
            </form>
            <div className="seg">
              {FILTERS.map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                  {f === "ALL" ? "all" : f.replace("PAYMENT_", "").toLowerCase()}
                </button>
              ))}
            </div>
          </div>}>
          {!rows.length ? <Empty>No orders{filter !== "ALL" ? ` with status ${filter}` : ""}.</Empty> : (
            <table className="table clickable">
              <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Payment</th>
                <th className="num">Amount</th><th>Created</th><th>Updated</th></tr></thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.order_id} onClick={() => go(`orders/${o.order_id}`)}>
                    <td className="mono">{shortId(o.order_id)}</td>
                    <td>{o.customer_id}</td>
                    <td><Badge value={o.status} /></td>
                    <td><Badge value={o.payment_status} /></td>
                    <td className="num">{money(o.amount_cents)}</td>
                    <td className="muted">{ago(o.created_at, now)}</td>
                    <td className="muted">{ago(o.updated_at, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}
    </div>
  );
}
