import { useEffect } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary";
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
  // A new page starts at the top. Braces matter: recent Chromium returns a Promise from
  // scrollTo, and React would call any returned value as this effect's cleanup.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [path]);
  let page;
  if (route[0] === "ops") page = <OpsConsole route={route.slice(1)} />;
  else if ((OPS_PAGES as readonly string[]).includes(route[0])) page = <OpsConsole route={route} />;
  else page = <Storefront route={route[0] === "shop" ? route.slice(1) : []} />;
  return <ErrorBoundary key={path}>{page}</ErrorBoundary>;
}
