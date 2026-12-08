import { Fragment, useMemo, useState } from "react";
import { api, newKey } from "../api";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { Button, Card, Empty, ErrorBox, HttpBadge, Stat } from "../components/ui";
import { useData } from "../data";
import { int, money } from "../format";
import { go, usePoll } from "../hooks";
import type { ApiError, InventoryRow, SkuInventory } from "../types";

function StockEditor({ sku, row, locationId, onSaved }: {
  sku: string; row?: InventoryRow; locationId: string; onSaved: () => void;
}) {
  const [onHand, setOnHand] = useState(row?.on_hand ?? 0);
  const [safety, setSafety] = useState(row?.safety_stock ?? 0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ status: number; body: unknown } | null>(null);

  const save = async () => {
    setBusy(true);
    const r = await api<InventoryRow | ApiError>("PUT", `/inventory/${sku}/${locationId}`, {
      body: { on_hand: onHand, safety_stock: safety }, key: newKey("stock"),
    });
    setResult({ status: r.status, body: r.body });
    setBusy(false);
    if (r.ok) onSaved();
  };

  return (
    <div className="editor">
      <label>On hand <input type="number" min={0} value={onHand} onChange={(e) => setOnHand(Number(e.target.value))} /></label>
      <label>Safety stock <input type="number" min={0} value={safety} onChange={(e) => setSafety(Number(e.target.value))} /></label>
      <Button onClick={save} busy={busy}>Save</Button>
      {result && (result.status < 300
        ? <span className="good-text"><HttpBadge status={result.status} /> saved</span>
        : <ErrorBox status={result.status} body={result.body} />)}
    </div>
  );
}

function SkuDetail({ sku }: { sku: string }) {
  const { locations, refreshSkus } = useData();
  const inv = usePoll(async () => api<SkuInventory | ApiError>("GET", `/inventory/${sku}`, { quiet: true }), 3000, [sku]);
  const [editing, setEditing] = useState<string | null>(null);
  const [newLoc, setNewLoc] = useState("");
  const data = inv.data?.ok ? (inv.data.body as SkuInventory) : null;

  const highlights = useMemo(() => {
    const h: Record<string, MapHighlight[]> = {};
    if (!data) return h;
    const max = Math.max(1, ...data.locations.map((l) => l.on_hand));
    for (const l of data.locations) {
      h[l.location_id] = [{ role: "stock", weight: l.on_hand / max,
        label: `on hand ${l.on_hand} · reserved ${l.reserved} · safety ${l.safety_stock} · online ${l.available_online}` }];
    }
    return h;
  }, [data]);

  if (inv.data && !inv.data.ok) return <ErrorBox status={inv.data.status} body={inv.data.body} />;
  if (!data) return <Empty>Loading…</Empty>;
  const saved = () => { inv.refresh(); refreshSkus(); };
  const stocked = new Set(data.locations.map((l) => l.location_id));

  return (
    <div className="stack">
      <div className="stats">
        <Stat label="Price" value={money(data.price_cents)} />
        <Stat label="On hand" value={int(data.totals.on_hand)} />
        <Stat label="Reserved" value={int(data.totals.reserved)} tone="info" />
        <Stat label="Available" value={int(data.totals.available)} hint="on hand − reserved" />
        <Stat label="Available online" value={int(data.totals.available_online)} tone="good" hint="also minus safety stock" />
      </div>
      <div className="grid-2">
        <Card title="Stock by node" actions={<span className="muted small">writes use PUT with an Idempotency-Key</span>}>
          <table className="table">
            <thead><tr><th>Node</th><th className="num">On hand</th><th className="num">Reserved</th>
              <th className="num">Safety</th><th className="num">Online</th><th /></tr></thead>
            <tbody>
              {data.locations.map((l) => (
                <Fragment key={l.location_id}>
                  <tr>
                    <td>{l.location_id}</td>
                    <td className="num">{l.on_hand}</td>
                    <td className="num">{l.reserved}</td>
                    <td className="num">{l.safety_stock}</td>
                    <td className="num"><strong>{l.available_online}</strong></td>
                    <td><button className="link" onClick={() => setEditing(editing === l.location_id ? null : l.location_id)}>
                      {editing === l.location_id ? "close" : "edit"}</button></td>
                  </tr>
                  {editing === l.location_id && (
                    <tr className="edit-row"><td colSpan={6}>
                      <StockEditor sku={sku} row={l} locationId={l.location_id} onSaved={saved} />
                      <div className="muted small">Lowering on hand below what is reserved, or into safety stock that a
                        hold depends on, is rejected with 409 INVENTORY_CONFLICT.</div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          <h3>Stock this SKU at another node</h3>
          <div className="row">
            <select aria-label="Node to stock" value={newLoc} onChange={(e) => setNewLoc(e.target.value)}>
              <option value="">Choose a node…</option>
              {locations.filter((l) => !stocked.has(l.id)).map((l) => (
                <option key={l.id} value={l.id}>{l.id} · {l.name}</option>
              ))}
            </select>
          </div>
          {newLoc && <StockEditor key={newLoc} sku={sku} locationId={newLoc} onSaved={() => { setNewLoc(""); saved(); }} />}
        </Card>
        <Card title="Where it is">
          <NetworkMap locations={locations} highlights={highlights} height={460}
            onNodeClick={(id) => stocked.has(id) && setEditing(id)} />
        </Card>
      </div>
    </div>
  );
}

export function InventoryPage({ sku }: { sku?: string }) {
  const { skus } = useData();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"sku" | "low">("sku");
  const rows = skus
    .filter((s) => `${s.sku_id} ${s.name}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (sort === "low" ? a.available_online - b.available_online : a.sku_id.localeCompare(b.sku_id)));

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{sku ? <><a href="#/inventory">Inventory</a> / {sku}</> : "Inventory"}</h1>
        {!sku && <p className="muted">Online availability = on hand − reserved − safety stock. Safety stock is kept for
          in-store shoppers and is never sold online.</p>}
      </div>
      {sku ? <SkuDetail sku={sku} /> : (
        <Card title={`${skus.length} SKUs`} actions={
          <div className="row">
            <input placeholder="Search SKUs" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="seg">
              <button className={sort === "sku" ? "on" : ""} onClick={() => setSort("sku")}>by id</button>
              <button className={sort === "low" ? "on" : ""} onClick={() => setSort("low")}>lowest stock</button>
            </div>
          </div>}>
          <table className="table clickable">
            <thead><tr><th>SKU</th><th>Name</th><th className="num">Price</th><th className="num">On hand</th>
              <th className="num">Reserved</th><th className="num">Available online</th><th className="num">Nodes</th></tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.sku_id} onClick={() => go(`inventory/${s.sku_id}`)}>
                  <td className="mono">{s.sku_id}</td>
                  <td>{s.name}</td>
                  <td className="num">{money(s.price_cents)}</td>
                  <td className="num">{s.on_hand}</td>
                  <td className="num">{s.reserved}</td>
                  <td className="num"><span className={s.available_online === 0 ? "bad-text" : s.available_online < 5 ? "warn-text" : ""}>
                    {s.available_online}</span></td>
                  <td className="num">{s.nodes_with_stock}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
