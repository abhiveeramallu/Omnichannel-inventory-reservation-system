import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { Location, SkuSummary } from "./types";

interface Data {
  locations: Location[];
  skus: SkuSummary[];
  loaded: boolean;
  error: string | null;
  refreshSkus: () => Promise<void>;
}

const Ctx = createContext<Data | null>(null);

/** Reference data every page needs: the node network and the catalogue. */
export function DataProvider({ children }: { children: ReactNode }) {
  const [locations, setLocations] = useState<Location[]>([]);
  const [skus, setSkus] = useState<SkuSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshSkus = useCallback(async () => {
    const r = await api<SkuSummary[]>("GET", "/skus", { quiet: true });
    if (r.ok) setSkus(r.body);
  }, []);

  useEffect(() => {
    (async () => {
      const [l, s] = await Promise.all([
        api<Location[]>("GET", "/locations", { quiet: true }),
        api<SkuSummary[]>("GET", "/skus", { quiet: true }),
      ]);
      if (l.ok && s.ok) {
        setLocations(l.body);
        setSkus(s.body);
        setError(null);
      } else {
        setError(`Could not load reference data (HTTP ${l.status}/${s.status}). Is the backend running?`);
      }
      setLoaded(true);
    })();
  }, []);

  return <Ctx.Provider value={{ locations, skus, loaded, error, refreshSkus }}>{children}</Ctx.Provider>;
}

export function useData(): Data {
  const d = useContext(Ctx);
  if (!d) throw new Error("useData outside DataProvider");
  return d;
}
