export type Replica = "api1" | "api2";

export interface Location {
  id: string;
  kind: "WAREHOUSE" | "STORE";
  name: string;
  x_km: number;
  y_km: number;
}

export interface SkuSummary {
  sku_id: string;
  name: string;
  price_cents: number;
  on_hand: number;
  reserved: number;
  available_online: number;
  nodes_with_stock: number;
}

export interface InventoryRow {
  sku_id: string;
  location_id: string;
  on_hand: number;
  reserved: number;
  safety_stock: number;
  available: number;
  available_online: number;
}

export interface SkuInventory {
  sku_id: string;
  price_cents: number;
  totals: { on_hand: number; reserved: number; available: number; available_online: number };
  locations: InventoryRow[];
}

export interface AllocationNode {
  location_id: string;
  distance_km: number;
  skus: Record<string, number>;
}

export interface AllocationExplanation {
  strategy: string;
  shipments: number;
  total_distance_km: number;
  search_complete: boolean;
  expansions: number;
  nodes: AllocationNode[];
  greedy_baseline: { shipments: number; total_distance_km: number; nodes: string[] } | null;
}

export interface CartLine {
  sku_id: string;
  qty: number;
}

export interface ReservationRequest {
  customer_id: string;
  ship_to: { x: number; y: number };
  lines: CartLine[];
}

export interface Reservation {
  reservation_id: string;
  status: string;
  customer_id: string;
  expires_at: string;
  ship_to: { x: number; y: number };
  lines: { sku_id: string; qty: number }[];
  holds: { sku_id: string; location_id: string; qty: number }[];
  allocation: AllocationExplanation;
}

export interface ReservationSummary {
  reservation_id: string;
  customer_id: string;
  status: string;
  units: number;
  shipments: number | null;
  created_at: string;
  expires_at: string;
}

export interface Order {
  order_id: string;
  reservation_id: string;
  customer_id: string;
  status: string;
  payment_status: string;
  amount_cents: number;
  shipments: { location_id: string; distance_km: number; lines: { sku_id: string; qty: number }[] }[];
}

export interface OrderSummary {
  order_id: string;
  reservation_id: string;
  customer_id: string;
  status: string;
  payment_status: string;
  amount_cents: number;
  created_at: string;
  updated_at: string;
}

export interface OrderEvent {
  from: string | null;
  to: string;
  actor: string;
  detail: Record<string, unknown> | null;
  at: string;
}

export interface Stats {
  inventory: { on_hand: number; reserved: number; safety_stock: number; available_online: number };
  orders_by_status: Record<string, number>;
  reservations_by_status: Record<string, number>;
  payments_by_status: Record<string, number>;
  confirmed_revenue_cents: number;
}

export interface ApiError {
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

/** details of a 409 OUT_OF_STOCK */
export type Shortfall = Record<string, { requested: number; available: number }>;

export type PaymentOutcome = "APPROVE" | "DECLINE" | "TIMEOUT_CHARGED" | "TIMEOUT_LOST";

export interface ProviderState {
  approve_rate: number;
  decline_rate: number;
  forced: PaymentOutcome[];
  timeout_delay_seconds: number;
}

export type Ledger = Record<string, { status: string; amount_cents: number }>;
