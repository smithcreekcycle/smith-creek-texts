import { render } from "preact";

export default async () => {
  render(<ReceiptMenuItem />, document.body);
};

// "Text receipt" on the screen that comes up after a sale. Sends the receipt
// from the shop's own number, unlike POS's built-in Text option.
function ReceiptMenuItem() {
  return <s-button onClick={() => shopify.action.presentModal()}>Text receipt</s-button>;
}
