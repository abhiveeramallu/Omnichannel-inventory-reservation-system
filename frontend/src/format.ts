export function money(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function km(v: number): string {
  return `${v.toLocaleString("en-US", { maximumFractionDigits: 1 })} km`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function int(v: number): string {
  return v.toLocaleString("en-US");
}

/** "4m 05s" / "12s" / "expired" for a deadline relative to now. */
export function remaining(deadlineIso: string, now: number = Date.now()): string {
  const ms = new Date(deadlineIso).getTime() - now;
  if (ms <= 0) return "expired";
  const s = Math.ceil(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function ago(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function time(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour12: false });
}

export const TERMINAL_ORDER = new Set(["CONFIRMED", "PAYMENT_DECLINED"]);
