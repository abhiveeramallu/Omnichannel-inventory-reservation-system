import { useMemo, useRef, type MouseEvent } from "react";
import type { Location } from "../types";

export interface MapHighlight {
  /** chosen: the optimiser's nodes; baseline: greedy nodes; stock: holds this SKU */
  role: "chosen" | "baseline" | "stock";
  /** 0..1, scales "stock" markers */
  weight?: number;
  label?: string;
}

interface Props {
  locations: Location[];
  highlights?: Record<string, MapHighlight[]>;
  shipTo?: { x: number; y: number } | null;
  onPick?: (x: number, y: number) => void;
  onNodeClick?: (id: string) => void;
  height?: number;
}

const SIZE = 1000;

/** Fulfilment network on the 1000 x 1000 km grid used by the data generator. */
export function NetworkMap({ locations, highlights = {}, shipTo, onPick, onNodeClick, height = 420 }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const byId = useMemo(() => Object.fromEntries(locations.map((l) => [l.id, l])), [locations]);

  const pick = (e: MouseEvent<SVGSVGElement>) => {
    if (!onPick || !svg.current) return;
    const pt = svg.current.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svg.current.getScreenCTM()!.inverse());
    const clamp = (v: number) => Math.round(Math.min(SIZE, Math.max(0, v)) * 10) / 10;
    onPick(clamp(p.x), clamp(p.y));
  };

  const lines = (role: "chosen" | "baseline") =>
    shipTo
      ? Object.entries(highlights)
          .filter(([id, hs]) => byId[id] && hs.some((h) => h.role === role))
          .map(([id]) => (
            <line key={`${role}-${id}`} x1={byId[id].x_km} y1={byId[id].y_km} x2={shipTo.x} y2={shipTo.y}
              className={`map-line map-line-${role}`} />
          ))
      : null;

  return (
    <div className="map-wrap" style={{ height }}>
      <svg ref={svg} viewBox={`-25 -25 ${SIZE + 50} ${SIZE + 50}`} className={`map ${onPick ? "pickable" : ""}`}
        onClick={pick} role="img" aria-label="Fulfilment network map">
        <rect x={0} y={0} width={SIZE} height={SIZE} className="map-bg" />
        {Array.from({ length: 11 }, (_, i) => i * 100).map((v) => (
          <g key={v}>
            <line x1={v} y1={0} x2={v} y2={SIZE} className="map-grid" />
            <line x1={0} y1={v} x2={SIZE} y2={v} className="map-grid" />
          </g>
        ))}
        {lines("baseline")}
        {lines("chosen")}
        {locations.map((l) => {
          const hs = highlights[l.id] ?? [];
          const roles = new Set(hs.map((h) => h.role));
          const stock = hs.find((h) => h.role === "stock");
          const cls = ["node", l.kind === "WAREHOUSE" ? "node-wh" : "node-store",
            roles.has("chosen") && "node-chosen", roles.has("baseline") && "node-baseline",
            stock && "node-stock", onNodeClick && "clickable"].filter(Boolean).join(" ");
          const tip = [`${l.id} · ${l.name}`, `(${l.x_km}, ${l.y_km}) km`, ...hs.map((h) => h.label).filter(Boolean)]
            .join("\n");
          const click = onNodeClick ? (e: MouseEvent) => { e.stopPropagation(); onNodeClick(l.id); } : undefined;
          if (l.kind === "WAREHOUSE") {
            const s = roles.size ? 30 : 22;
            return (
              <g key={l.id} onClick={click}>
                <rect x={l.x_km - s / 2} y={l.y_km - s / 2} width={s} height={s} rx={4} className={cls}>
                  <title>{tip}</title>
                </rect>
                <text x={l.x_km} y={l.y_km - s / 2 - 8} className="map-label">{l.id}</text>
              </g>
            );
          }
          const r = stock ? 6 + 10 * (stock.weight ?? 0.5) : roles.size ? 10 : 4.5;
          return (
            <g key={l.id} onClick={click}>
              <circle cx={l.x_km} cy={l.y_km} r={r} className={cls}><title>{tip}</title></circle>
              {(roles.has("chosen") || roles.has("baseline")) && (
                <text x={l.x_km} y={l.y_km - r - 6} className="map-label">{l.id}</text>
              )}
            </g>
          );
        })}
        {shipTo && (
          <g className="ship-to" transform={`translate(${shipTo.x} ${shipTo.y})`}>
            <circle r={16} />
            <path d="M -9 0 H 9 M 0 -9 V 9" />
            <title>{`Ship to (${shipTo.x}, ${shipTo.y}) km`}</title>
          </g>
        )}
      </svg>
      <div className="map-legend">
        <span><i className="lg lg-wh" /> warehouse</span>
        <span><i className="lg lg-store" /> store</span>
        {Object.values(highlights).some((hs) => hs.some((h) => h.role === "chosen")) && (
          <span><i className="lg lg-chosen" /> optimiser</span>
        )}
        {Object.values(highlights).some((hs) => hs.some((h) => h.role === "baseline")) && (
          <span><i className="lg lg-baseline" /> greedy baseline</span>
        )}
        {Object.values(highlights).some((hs) => hs.some((h) => h.role === "stock")) && (
          <span><i className="lg lg-stock" /> has stock (size = units)</span>
        )}
        {shipTo !== undefined && <span><i className="lg lg-ship" /> ship-to</span>}
        {onPick && <span className="muted">click the map to set ship-to</span>}
      </div>
    </div>
  );
}
