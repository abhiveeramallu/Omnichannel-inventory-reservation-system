import { setFailover, setRouting, useClientState, type RoutingMode } from "../api/client";
import { health } from "../api/services";
import { RequestLog } from "../components/RequestLog";
import { useData } from "../data";
import { usePoll } from "../hooks";
import { InventoryPage } from "./Inventory";
import { LabPage } from "./Lab";
import { OrdersPage } from "./Orders";
import { OverviewPage } from "./Overview";
import { PaymentsPage } from "./Payments";
import { ReservationsPage } from "./Reservations";

export const OPS_PAGES = ["overview", "inventory", "reservations", "orders", "payments", "lab"] as const;

const NAV: { id: (typeof OPS_PAGES)[number]; label: string; icon: string }[] = [
  { id: "overview", label: "Overview", icon: "◎" },
  { id: "inventory", label: "Inventory", icon: "▦" },
  { id: "reservations", label: "Reservations", icon: "⏱" },
  { id: "orders", label: "Orders", icon: "📦" },
  { id: "payments", label: "Payments", icon: "💳" },
  { id: "lab", label: "Concurrency lab", icon: "⚡" },
];

function HealthPill({ name, target }: { name: string; target: "api1" | "api2" | "provider" }) {
  const { data } = usePoll(() => health(target), 3000);
  const state = data === null ? "pending" : data.up ? "up" : "down";
  return (
    <span className={`pill pill-${state}`} title={data ? `${data.ms} ms` : "checking"}>
      <i /> {name}
    </span>
  );
}

/** Operations console: #/ops/<page>[/<id>] */
export function OpsConsole({ route }: { route: string[] }) {
  const page = route[0] ?? "overview";
  const id = route[1];
  const { mode, failover } = useClientState();
  const { error, loaded } = useData();

  let body;
  switch (page) {
    case "reservations": body = <ReservationsPage id={id} />; break;
    case "orders": body = <OrdersPage id={id} />; break;
    case "inventory": body = <InventoryPage sku={id} />; break;
    case "payments": body = <PaymentsPage />; break;
    case "lab": body = <LabPage />; break;
    default: body = <OverviewPage />;
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">◆</span>
          <div>
            <div className="brand-name">Operations</div>
            <div className="brand-sub">inventory · orders · payments</div>
          </div>
        </div>
        <nav aria-label="Operations">
          {NAV.map((n) => (
            <a key={n.id} href={`#/ops/${n.id}`} className={page === n.id ? "active" : ""}>
              <span className="nav-icon" aria-hidden>{n.icon}</span>{n.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <a href="#/shop" className="small">← Customer storefront</a>
          <div className="muted small">Services</div>
          <div className="pills">
            <HealthPill name="api1" target="api1" />
            <HealthPill name="api2" target="api2" />
            <HealthPill name="payments" target="provider" />
          </div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="routing">
            <label htmlFor="routing">Send requests to</label>
            <select id="routing" value={mode} onChange={(e) => setRouting(e.target.value as RoutingMode)}>
              <option value="round-robin">both replicas (round-robin)</option>
              <option value="api1">api1 only</option>
              <option value="api2">api2 only</option>
            </select>
            <label className="check">
              <input type="checkbox" checked={failover} onChange={(e) => setFailover(e.target.checked)} />
              fail over to the other replica (same Idempotency-Key)
            </label>
          </div>
        </header>
        <main className="content">
          {loaded && error && <div className="alert alert-bad">{error}</div>}
          {body}
        </main>
        <RequestLog />
      </div>
    </div>
  );
}
