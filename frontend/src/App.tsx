import { health, setFailover, setRouting, useClientState, type RoutingMode } from "./api";
import { RequestLog } from "./components/RequestLog";
import { useData } from "./data";
import { usePoll, useRoute } from "./hooks";
import { InventoryPage } from "./pages/Inventory";
import { LabPage } from "./pages/Lab";
import { OrdersPage } from "./pages/Orders";
import { OverviewPage } from "./pages/Overview";
import { PaymentsPage } from "./pages/Payments";
import { ReservationsPage } from "./pages/Reservations";
import { ShopPage } from "./pages/Shop";

const NAV: { id: string; label: string; icon: string }[] = [
  { id: "overview", label: "Overview", icon: "◎" },
  { id: "shop", label: "Shop & reserve", icon: "🛒" },
  { id: "reservations", label: "Reservations", icon: "⏱" },
  { id: "orders", label: "Orders", icon: "📦" },
  { id: "inventory", label: "Inventory", icon: "▦" },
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

export function App() {
  const route = useRoute();
  const page = route[0] ?? "overview";
  const { mode, failover } = useClientState();
  const { error, loaded } = useData();

  let body;
  switch (page) {
    case "shop": body = <ShopPage />; break;
    case "reservations": body = <ReservationsPage id={route[1]} />; break;
    case "orders": body = <OrdersPage id={route[1]} />; break;
    case "inventory": body = <InventoryPage sku={route[1]} />; break;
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
            <div className="brand-name">Inventory Console</div>
            <div className="brand-sub">reservations · checkout · allocation</div>
          </div>
        </div>
        <nav>
          {NAV.map((n) => (
            <a key={n.id} href={`#/${n.id}`} className={page === n.id || (page === "" && n.id === "overview") ? "active" : ""}>
              <span className="nav-icon" aria-hidden>{n.icon}</span>{n.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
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
