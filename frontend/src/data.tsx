import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { listLocations, listSkus } from "./api/services";
import type { Location, SkuSummary } from "./types";

interface Data {
  locations: Location[];
  skus: SkuSummary[];
  skuById: Map<string, SkuSummary>;
  locationById: Map<string, Location>;
  loaded: boolean;
  error: string | null;
  refreshSkus: () => Promise<void>;
  reload: () => Promise<void>;
}

const Ctx = createContext<Data | null>(null);

/** Reference data every page needs: the node network and the catalogue. */
export function DataProvider({ children }: { children: ReactNode }) {
  const [locations, setLocations] = useState<Location[]>([]);
  const [skus, setSkus] = useState<SkuSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshSkus = useCallback(async () => {
    const r = await listSkus({ quiet: true });
    if (r.ok) setSkus(r.body);
  }, []);

  const reload = useCallback(async () => {
    const [l, s] = await Promise.all([listLocations({ quiet: true }), listSkus({ quiet: true })]);
    if (l.ok && s.ok) {
      setLocations(l.body);
      setSkus(s.body);
      setError(null);
    } else {
      const bad = !l.ok ? l : !s.ok ? s : null;
      const why = bad && !bad.ok ? (bad.status === 0 ? bad.body.error : `HTTP ${bad.status}`) : "unknown error";
      setError(`Could not load the catalogue (${why}). Is the backend running?`);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const value = useMemo(() => ({
    locations, skus, loaded, error, refreshSkus, reload,
    skuById: new Map(skus.map((s) => [s.sku_id, s])),
    locationById: new Map(locations.map((l) => [l.id, l])),
  }), [locations, skus, loaded, error, refreshSkus, reload]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useData(): Data {
  const d = useContext(Ctx);
  if (!d) throw new Error("useData outside DataProvider");
  return d;
}

/** For tests: provide fixed reference data. */
export function StaticDataProvider({ children, skus = [], locations = [], loaded = true, error = null }: {
  children: ReactNode; skus?: SkuSummary[]; locations?: Location[]; loaded?: boolean; error?: string | null;
}) {
  const value: Data = {
    locations, skus, loaded, error,
    refreshSkus: async () => {}, reload: async () => {},
    skuById: new Map(skus.map((s) => [s.sku_id, s])),
    locationById: new Map(locations.map((l) => [l.id, l])),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
