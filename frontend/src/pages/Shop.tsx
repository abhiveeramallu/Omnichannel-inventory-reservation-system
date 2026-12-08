import { useMemo, useState } from "react";
import { api, newKey, type ApiResult } from "../api";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { ReservationView } from "../components/ReservationView";
import { Button, Card, Copy, ErrorBox, HttpBadge } from "../components/ui";
import { useData } from "../data";
import { money } from "../format";
import { usePoll } from "../hooks";
import type { ApiError, Reservation, SkuInventory } from "../types";

interface Line { sku_id: string; qty: number }

interface Attempt {
  key: string;
  body: { customer_id: string; ship_to: { x: number; y: number }; lines: Line[] };
  first: ApiResult<Reservation | ApiError>;
  replay?: ApiResult<Reservation | ApiError>;
}

export function ShopPage() {
  const { skus, locations, refreshSkus } = useData();
  const [customer, setCustomer] = useState(() => `shopper-${Math.floor(1000 + Math.random() * 9000)}`);
  const [shipTo, setShipTo] = useState({ x: 420, y: 380 });
  const [lines, setLines] = useState<Line[]>([{ sku_id: "", qty: 1 }]);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  const inStock = useMemo(() => skus.filter((s) => s.available_online > 0), [skus]);
  const price = (id: string) => skus.find((s) => s.sku_id === id)?.price_cents ?? 0;
  const valid = lines.length > 0 && lines.every((l) => l.sku_id && l.qty >= 1 && l.qty <= 100);
  const total = lines.reduce((t, l) => t + l.qty * price(l.sku_id), 0);

  // Before reserving, show where the cart's SKUs can be sold from (marker size = available units).
  const cartSkus = [...new Set(lines.map((l) => l.sku_id).filter(Boolean))].sort();
  const stock = usePoll(async () => {
    const rows = await Promise.all(cartSkus.map(async (s) =>
      (await api<SkuInventory>("GET", `/inventory/${s}`, { quiet: true })).body));
    return rows.filter((r) => r && "locations" in r);
  }, 5000, [cartSkus.join(",")]);
  const stockHighlights = useMemo(() => {
    const h: Record<string, MapHighlight[]> = {};
    const max = Math.max(1, ...(stock.data ?? []).flatMap((r) => r.locations.map((l) => l.available_online)));
    for (const r of stock.data ?? []) {
      for (const l of r.locations) {
        if (l.available_online > 0) {
          (h[l.location_id] ??= []).push({ role: "stock", weight: l.available_online / max,
            label: `${r.sku_id}: ${l.available_online} available online` });
        }
      }
    }
    return h;
  }, [stock.data]);

  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const reserve = async () => {
    setBusy(true);
    const key = newKey("reserve");
    const body = { customer_id: customer, ship_to: shipTo, lines: lines.map((l) => ({ ...l, qty: Number(l.qty) })) };
    const first = await api<Reservation | ApiError>("POST", "/reservations", { body, key });
    setAttempt({ key, body, first });
    refreshSkus();
    setBusy(false);
  };

  const replay = async () => {
    if (!attempt) return;
    setBusy(true);
    const r = await api<Reservation | ApiError>("POST", "/reservations", { body: attempt.body, key: attempt.key });
    setAttempt({ ...attempt, replay: r });
    setBusy(false);
  };

  const surprise = () => {
    const pool = [...inStock].sort(() => Math.random() - 0.5).slice(0, 3);
    setLines(pool.map((s) => ({ sku_id: s.sku_id, qty: 1 })));
    setShipTo({ x: Math.round(Math.random() * 1000), y: Math.round(Math.random() * 1000) });
  };

  const reservation = attempt && "reservation_id" in (attempt.first.body as Reservation)
    ? (attempt.first.body as Reservation) : null;
  const same = attempt?.replay && JSON.stringify(attempt.replay.body) === JSON.stringify(attempt.first.body);

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Shop &amp; reserve</h1>
        <p className="muted">Build a cart and reserve it. The optimiser picks the nodes (fewest shipments, then shortest
          distance) and the units are held at those nodes for 5 minutes.</p>
      </div>

      <div className="grid-2">
        <Card title="Cart" actions={<Button kind="ghost" onClick={surprise}>Random cart</Button>}>
          <div className="form">
            <label htmlFor="cust">Customer</label>
            <input id="cust" value={customer} maxLength={64} onChange={(e) => setCustomer(e.target.value)} />

            <label>Lines</label>
            <div className="lines">
              {lines.map((l, i) => (
                <div className="line" key={i}>
                  <select aria-label={`SKU for line ${i + 1}`} value={l.sku_id} onChange={(e) => setLine(i, { sku_id: e.target.value })}>
                    <option value="">Choose a SKU…</option>
                    {skus.map((s) => (
                      <option key={s.sku_id} value={s.sku_id} disabled={s.available_online === 0}>
                        {s.sku_id} · {s.name} · {money(s.price_cents)} · {s.available_online} available
                      </option>
                    ))}
                  </select>
                  <input aria-label={`Quantity for line ${i + 1}`} type="number" min={1} max={100} value={l.qty}
                    onChange={(e) => setLine(i, { qty: Number(e.target.value) })} />
                  <button className="icon-btn" aria-label="Remove line" disabled={lines.length === 1}
                    onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</button>
                </div>
              ))}
              <Button kind="ghost" onClick={() => setLines([...lines, { sku_id: "", qty: 1 }])} disabled={lines.length >= 50}>
                + Add line
              </Button>
            </div>

            <label>Ship to (km)</label>
            <div className="row">
              <input aria-label="Ship to x" type="number" min={0} max={10000} value={shipTo.x}
                onChange={(e) => setShipTo({ ...shipTo, x: Number(e.target.value) })} />
              <input aria-label="Ship to y" type="number" min={0} max={10000} value={shipTo.y}
                onChange={(e) => setShipTo({ ...shipTo, y: Number(e.target.value) })} />
              <span className="muted small">or click the map</span>
            </div>
          </div>
          <div className="row spread">
            <strong>{money(total)}</strong>
            <Button onClick={reserve} disabled={!valid} busy={busy}>Reserve cart</Button>
          </div>
        </Card>
        <Card title="Ship-to location">
          <NetworkMap locations={locations} shipTo={shipTo} highlights={stockHighlights}
            onPick={(x, y) => setShipTo({ x, y })} height={400} />
        </Card>
      </div>

      {attempt && (
        <Card title={<>Response <HttpBadge status={attempt.first.status} /></>}
          actions={<span className="muted small">answered by <strong>{attempt.first.servedBy ?? "?"}</strong>
            {attempt.first.failedOver ? " (after failover)" : ""} in {attempt.first.ms} ms</span>}>
          <div className="row">
            <span className="muted small">Idempotency-Key</span> <Copy text={attempt.key} />
            <Button kind="secondary" onClick={replay} busy={busy}
              title="Send the identical request with the identical key (e.g. a client retry after a timeout)">
              Retry with the same key
            </Button>
          </div>
          {attempt.replay && (
            <div className={`alert ${same ? "alert-good" : "alert-bad"}`}>
              Retry answered by <strong>{attempt.replay.servedBy}</strong> with <HttpBadge status={attempt.replay.status} />
              {attempt.replay.replayed ? " · Idempotent-Replayed: true" : ""} —{" "}
              {same ? "byte-identical response, no new reservation was created." : "response differs!"}
            </div>
          )}
          {!reservation && <ErrorBox status={attempt.first.status} body={attempt.first.body} />}
        </Card>
      )}
      {reservation && <ReservationView reservation={reservation} />}
    </div>
  );
}
