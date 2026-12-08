import { useState } from "react";
import { api, newKey, pay } from "../api";
import { useData } from "../data";
import { km, money, remaining } from "../format";
import { go, useNow } from "../hooks";
import type { ApiError, Order, PaymentOutcome, Reservation } from "../types";
import { NetworkMap, type MapHighlight } from "./NetworkMap";
import { Badge, Button, Card, Copy, ErrorBox, KV } from "./ui";

export const OUTCOMES: { value: "" | PaymentOutcome; label: string }[] = [
  { value: "", label: "Provider default (80% approve · 15% decline · 5% timeout)" },
  { value: "APPROVE", label: "Force: approve" },
  { value: "DECLINE", label: "Force: decline" },
  { value: "TIMEOUT_CHARGED", label: "Force: timeout — card WAS charged" },
  { value: "TIMEOUT_LOST", label: "Force: timeout — request lost (never charged)" },
];

export function allocationHighlights(r: Reservation): Record<string, MapHighlight[]> {
  const h: Record<string, MapHighlight[]> = {};
  for (const n of r.allocation.nodes) {
    const skus = Object.entries(n.skus).map(([s, q]) => `${q}× ${s}`).join(", ");
    (h[n.location_id] ??= []).push({ role: "chosen", label: `optimiser: ${skus} · ${km(n.distance_km)}` });
  }
  for (const id of r.allocation.greedy_baseline?.nodes ?? []) {
    (h[id] ??= []).push({ role: "baseline", label: "greedy baseline would ship from here" });
  }
  return h;
}

export function ReservationView({ reservation: r, onCheckedOut }: {
  reservation: Reservation; onCheckedOut?: (o: Order) => void;
}) {
  const now = useNow();
  const { locations, skus, refreshSkus } = useData();
  const [outcome, setOutcome] = useState<"" | PaymentOutcome>("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ status: number; body: ApiError } | null>(null);

  const price = (sku: string) => skus.find((s) => s.sku_id === sku)?.price_cents ?? 0;
  const total = r.lines.reduce((sum, l) => sum + l.qty * price(l.sku_id), 0);
  const a = r.allocation;
  const g = a.greedy_baseline;
  const left = remaining(r.expires_at, now);
  const active = r.status === "ACTIVE";

  const checkout = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (outcome) {
        const f = await pay("POST", "/_control", { force: [outcome] });
        if (!f.ok) {
          setErr({ status: f.status, body: f.body as ApiError });
          return;
        }
      }
      const res = await api<Order | ApiError>("POST", "/checkout", {
        body: { reservation_id: r.reservation_id }, key: newKey("checkout"),
      });
      refreshSkus();
      if ("order_id" in (res.body as Order)) {
        onCheckedOut?.(res.body as Order);
        go(`orders/${(res.body as Order).order_id}`);
      } else {
        setErr({ status: res.status, body: res.body as ApiError });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid-2">
      <Card title={<>Reservation <Badge value={r.status} /></>}
        actions={active ? <span className={`countdown ${left === "expired" ? "bad" : ""}`}>holds expire in {left}</span> : null}>
        <KV items={[
          ["Reservation id", <Copy text={r.reservation_id} />],
          ["Customer", r.customer_id],
          ["Ship to", `(${r.ship_to.x}, ${r.ship_to.y}) km`],
          ["Expires at", new Date(r.expires_at).toLocaleString()],
          ["Cart value", money(total)],
        ]} />
        <h3>Holds <span className="muted small">(units reserved at exactly these nodes)</span></h3>
        <table className="table">
          <thead><tr><th>SKU</th><th>Node</th><th className="num">Qty</th></tr></thead>
          <tbody>
            {r.holds.map((h) => (
              <tr key={`${h.sku_id}-${h.location_id}`}>
                <td><a href={`#/inventory/${h.sku_id}`}>{h.sku_id}</a></td>
                <td>{h.location_id}</td>
                <td className="num">{h.qty}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h3>Why these nodes</h3>
        <div className="compare">
          <div className="compare-col good">
            <div className="compare-title">Optimiser <span className="muted small">{a.strategy}</span></div>
            <div className="compare-big">{a.shipments} shipment{a.shipments === 1 ? "" : "s"}</div>
            <div>{km(a.total_distance_km)} total</div>
            <div className="muted small">
              {a.search_complete ? "proved optimal" : "best found within budget"} · {a.expansions} expansions
            </div>
          </div>
          {g && (
            <div className="compare-col">
              <div className="compare-title">Greedy nearest-per-line</div>
              <div className="compare-big">{g.shipments} shipment{g.shipments === 1 ? "" : "s"}</div>
              <div>{km(g.total_distance_km)} total</div>
              <div className="muted small">{g.nodes.join(", ")}</div>
            </div>
          )}
        </div>
        {g && g.shipments > a.shipments && (
          <p className="good-text">Saves {g.shipments - a.shipments} split shipment{g.shipments - a.shipments === 1 ? "" : "s"} versus greedy.</p>
        )}

        {active && (
          <div className="checkout-box">
            <h3>Checkout</h3>
            <label htmlFor="outcome">Payment outcome</label>
            <select id="outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as "" | PaymentOutcome)}>
              {OUTCOMES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <Button onClick={checkout} busy={busy}>Check out · {money(total)}</Button>
          </div>
        )}
        {!active && (
          <p className="muted">This reservation is {r.status.toLowerCase()}; it can no longer be checked out
            {r.status === "CONFIRMED" || r.status === "CONSUMED" ? " again (a repeat checkout returns the same order)" : ""}.</p>
        )}
        {err && <ErrorBox status={err.status} body={err.body} />}
      </Card>
      <Card title="Allocation on the network">
        <NetworkMap locations={locations} highlights={allocationHighlights(r)} shipTo={r.ship_to} height={460} />
      </Card>
    </div>
  );
}
