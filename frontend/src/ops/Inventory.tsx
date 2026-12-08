import { Fragment, useMemo, useState } from "react";
import { isUnreachable, newKey } from "../api/client";
import { getSkuInventory, setStock } from "../api/services";
import { NetworkMap, type MapHighlight } from "../components/NetworkMap";
import { Button, Card, ConfirmDialog, Empty, ErrorBox, HttpBadge, KV, PageState, Stat } from "../components/ui";
import { useData } from "../data";
import { int, money } from "../format";
import { go, useApi } from "../hooks";
import type { ApiError, InventoryRow, SkuInventory } from "../types";

/** Edit one node's stock. Saving asks for confirmation; the write carries an
 * Idempotency-Key that is kept for retries until the server gives an answer. */
function StockEditor({ sku, row, locationId, onSaved }: {
  sku: string; row?: InventoryRow; locationId: string; onSaved: () => void;
}) {
  const [onHand, setOnHand] = useState(row?.on_hand ?? 0);
  const [safety, setSafety] = useState(row?.safety_stock ?? 0);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ key: string; on_hand: number; safety_stock: number } | null>(null);
  const [result, setResult] = useState<{ status: number; body: InventoryRow | ApiError; replayed: boolean } | null>(null);

  const valid = Number.isInteger(onHand) && onHand >= 0 && Number.isInteger(safety) && safety >= 0;
  const unchanged = row !== undefined && row.on_hand === onHand && row.safety_stock === safety;

  const save = async () => {
    setBusy(true);
    const body = { on_hand: onHand, safety_stock: safety };
    // Same values as an unanswered attempt -> same key (a retry); otherwise a new change.
    const key = pending && pending.on_hand === onHand && pending.safety_stock === safety ? pending.key : newKey("stock");
    setPending({ key, ...body });
    const r = await setStock(sku, locationId, body, key);
    setBusy(false);
    setConfirming(false);
    setResult({ status: r.status, body: r.body, replayed: r.replayed });
    if (!isUnreachable(r.status)) setPending(null);
    if (r.ok) onSaved();
  };

  return (
    <div className="editor">
      <label>On hand <input type="number" min={0} value={onHand} onChange={(e) => setOnHand(Number(e.target.value))} /></label>
      <label>Safety stock <input type="number" min={0} value={safety} onChange={(e) => setSafety(Number(e.target.value))} /></label>
      <Button onClick={() => setConfirming(true)} disabled={!valid || unchanged}>{pending ? "Retry save" : "Save…"}</Button>
      {!valid && <span className="bad-text small">Whole numbers ≥ 0 only.</span>}
      {result && (result.status >= 200 && result.status < 300
        ? <span className="good-text"><HttpBadge status={result.status} /> saved{result.replayed ? " (replayed)" : ""}</span>
        : <ErrorBox status={result.status} body={result.body} />)}
      {confirming && (
        <ConfirmDialog title="Confirm stock change" confirmLabel="Apply change" busy={busy}
          onCancel={() => setConfirming(false)} onConfirm={save}>
          <KV items={[
            ["SKU", <span className="mono">{sku}</span>],
            ["Node", locationId],
            ["On hand", <>{row ? row.on_hand : "—"} → <strong>{onHand}</strong></>],
            ["Safety stock", <>{row ? row.safety_stock : "—"} → <strong>{safety}</strong></>],
            ["Reserved now", row ? row.reserved : 0],
            ["Online after", <strong>{Math.max(0, onHand - (row?.reserved ?? 0) - safety)}</strong>],
          ]} />
          <p className="muted small">Sets absolute values (PUT /inventory/{sku}/{locationId}). Rejected with 409
            INVENTORY_CONFLICT if it would undercut units already reserved.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function SkuDetail({ sku }: { sku: string }) {
  const { locations, refreshSkus } = useData();
  const inv = useApi(() => getSkuInventory(sku, { quiet: true }), [sku], { pollMs: 3000 });
  const [editing, setEditing] = useState<string | null>(null);
  const [newLoc, setNewLoc] = useState("");
  const data: SkuInventory | null = inv.data;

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

  if (!data) return <PageState data={null} loading={inv.loading} error={inv.error} onRetry={inv.refresh}>{() => null}</PageState>;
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
  const { skus, loaded } = useData();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"sku" | "low">("sku");
  const rows = skus
    .filter((s) => `${s.sku_id} ${s.name}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (sort === "low" ? a.available_online - b.available_online : a.sku_id.localeCompare(b.sku_id)));

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{sku ? <><a href="#/ops/inventory">Inventory</a> / {sku}</> : "Inventory"}</h1>
        {!sku && <p className="muted">Online availability = on hand − reserved − safety stock. Safety stock is kept for
          in-store shoppers and is never sold online.</p>}
      </div>
      {sku ? <SkuDetail sku={sku} /> : !loaded ? <Empty>Loading catalogue…</Empty> : (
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
                <tr key={s.sku_id} onClick={() => go(`ops/inventory/${s.sku_id}`)}>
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
