import { render } from "preact";

export default async () => {
  render(<MenuItem />, document.body);
};

// "Text customer" in the customer and order action menus.
function MenuItem() {
  return <s-button onClick={() => shopify.action.presentModal()}>Text customer</s-button>;
}
