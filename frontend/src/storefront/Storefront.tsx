import { CartPage } from "./CartPage";
import { CataloguePage } from "./CataloguePage";
import { CheckoutPage } from "./CheckoutPage";
import { MyOrdersPage } from "./MyOrdersPage";
import { OrderTrackingPage } from "./OrderTrackingPage";
import { StoreLayout } from "./StoreLayout";

/** Customer storefront: #/shop, #/shop/cart, #/shop/checkout, #/shop/orders[/id] */
export function Storefront({ route }: { route: string[] }) {
  const [page, id] = route;
  let section = "catalogue";
  let body = <CataloguePage />;
  if (page === "cart") { section = "cart"; body = <CartPage />; }
  else if (page === "checkout") { section = "checkout"; body = <CheckoutPage />; }
  else if (page === "orders") { section = "orders"; body = id ? <OrderTrackingPage key={id} id={id} /> : <MyOrdersPage />; }
  return <StoreLayout section={section}>{body}</StoreLayout>;
}
