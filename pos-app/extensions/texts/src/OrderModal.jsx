import { render } from "preact";
import { CustomerThread } from "./CustomerThread.jsx";

export default async () => {
  render(<CustomerThread customerId={shopify.order.customerId} orderId={shopify.order.id} />, document.body);
};
