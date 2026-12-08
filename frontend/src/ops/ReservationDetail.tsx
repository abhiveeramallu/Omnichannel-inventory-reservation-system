import { useData } from "../data";
import { km, money, remaining } from "../format";
import { useNow } from "../hooks";
import type { Reservation } from "../types";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { Badge, Card, Copy, KV } from "../components/ui";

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

/** Operator view of one reservation: holds, allocation reasoning, expiry. Read-only. */
export function ReservationDetail({ reservation: r }: { reservation: Reservation }) {
  const now = useNow();
  const { locations, skus } = useData();

  const price = (sku: string) => skus.find((s) => s.sku_id === sku)?.price_cents ?? 0;
  const total = r.lines.reduce((sum, l) => sum + l.qty * price(l.sku_id), 0);
  const a = r.allocation;
  const g = a.greedy_baseline;
  const left = remaining(r.expires_at, now);
  const active = r.status === "ACTIVE";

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
                <td><a href={`#/ops/inventory/${h.sku_id}`}>{h.sku_id}</a></td>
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

        {!active && (
          <p className="muted">Status {r.status}: {r.status === "CONFIRMED" ? "checkout in progress"
            : r.status === "CONSUMED" ? "allocated to an order" : r.status === "RELEASED" ? "released after a declined payment"
              : "expired; its holds were returned to stock"}.</p>
        )}
      </Card>
      <Card title="Allocation on the network">
        <NetworkMap locations={locations} highlights={allocationHighlights(r)} shipTo={r.ship_to} height={460} />
      </Card>
    </div>
  );
}
