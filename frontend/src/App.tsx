import { useEffect } from "react";
import { useRoute } from "./hooks";
import { OPS_PAGES, OpsConsole } from "./ops/OpsConsole";
import { Storefront } from "./storefront/Storefront";

/**
 * Two separate experiences over the same REST API:
 *   #/shop/...  customer storefront (default)
 *   #/ops/...   operations console
 * Old console links (#/orders/<id>, #/inventory, ...) still open in the console.
 */
export function App() {
  const route = useRoute();
  const path = route.join("/");
  useEffect(() => window.scrollTo(0, 0), [path]); // a new page starts at the top
  if (route[0] === "ops") return <OpsConsole route={route.slice(1)} />;
  if ((OPS_PAGES as readonly string[]).includes(route[0])) return <OpsConsole route={route} />;
  return <Storefront route={route[0] === "shop" ? route.slice(1) : []} />;
}
