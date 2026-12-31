import { render } from "preact";
import { ReceiptSender } from "./ReceiptSender.jsx";

export default async () => {
  render(<ReceiptSender orderId={shopify.order.id} />, document.body);
};
