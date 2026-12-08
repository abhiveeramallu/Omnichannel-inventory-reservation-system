import { useState } from "react";
import { api } from "../api";
import { ReservationView } from "../components/ReservationView";
import { Badge, Card, Empty, ErrorBox } from "../components/ui";
import { ago, remaining, shortId } from "../format";
import { go, useNow, usePoll } from "../hooks";
import type { ApiError, Reservation, ReservationSummary } from "../types";

const FILTERS = ["ALL", "ACTIVE", "CONFIRMED", "CONSUMED", "RELEASED", "EXPIRED"];

function Detail({ id }: { id: string }) {
  const r = usePoll(async () => api<Reservation | ApiError>("GET", `/reservations/${id}`, { quiet: true }), 3000, [id]);
  if (!r.data) return <Empty>Loading reservation…</Empty>;
  if (!r.data.ok) return <ErrorBox status={r.data.status} body={r.data.body} />;
  return <ReservationView reservation={r.data.body as Reservation} onCheckedOut={() => r.refresh()} />;
}

export function ReservationsPage({ id }: { id?: string }) {
  const now = useNow();
  const [filter, setFilter] = useState("ALL");
  const [lookup, setLookup] = useState("");
  const list = usePoll(
    async () => (await api<ReservationSummary[]>("GET", "/reservations?limit=200", { quiet: true })).body ?? [], 3000);
  const rows = (list.data ?? []).filter((r) => filter === "ALL" || r.status === filter);

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{id ? <><a href="#/reservations">Reservations</a> / <span className="mono">{shortId(id)}</span></> : "Reservations"}</h1>
        {!id && <p className="muted">ACTIVE holds expire on their own after 5 minutes: a background worker on each replica
          releases them (SELECT … FOR UPDATE SKIP LOCKED), with no API call needed.</p>}
      </div>
      {id ? <Detail id={id} /> : (
        <Card title="Recent reservations" actions={
          <div className="row">
            <form className="row" onSubmit={(e) => { e.preventDefault(); if (lookup.trim()) go(`reservations/${lookup.trim()}`); }}>
              <input placeholder="Look up reservation id" value={lookup} onChange={(e) => setLookup(e.target.value)} />
            </form>
            <div className="seg">
              {FILTERS.map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>{f.toLowerCase()}</button>
              ))}
            </div>
          </div>}>
          {!rows.length ? <Empty>No reservations{filter !== "ALL" ? ` with status ${filter}` : ""}.</Empty> : (
            <table className="table clickable">
              <thead><tr><th>Reservation</th><th>Customer</th><th>Status</th><th className="num">Units</th>
                <th className="num">Shipments</th><th>Created</th><th>Expires</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.reservation_id} onClick={() => go(`reservations/${r.reservation_id}`)}>
                    <td className="mono">{shortId(r.reservation_id)}</td>
                    <td>{r.customer_id}</td>
                    <td><Badge value={r.status} /></td>
                    <td className="num">{r.units}</td>
                    <td className="num">{r.shipments ?? "—"}</td>
                    <td className="muted">{ago(r.created_at, now)}</td>
                    <td className={r.status === "ACTIVE" ? "" : "muted"}>
                      {r.status === "ACTIVE" ? `in ${remaining(r.expires_at, now)}` : "—"}
                    </td>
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
