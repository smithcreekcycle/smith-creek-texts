import { useEffect, useState } from "preact/hooks";
import { api } from "./api.js";
import { Thread } from "./Thread.jsx";

// Looks up the customer's phone number in Shopify, then shows the thread.
// On an order screen the thread also offers to text that order's receipt.
export function CustomerThread({ customerId, orderId = null }) {
  const [customer, setCustomer] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!customerId) {
      setError("There's no customer on this order. Add one, then try again.");
      return;
    }
    api
      .customer(customerId)
      .then((c) =>
        c.phone
          ? setCustomer(c)
          : setError(`${c.name || "This customer"} has no phone number in Shopify. Add one to their profile first.`),
      )
      .catch((err) => setError(err.message));
  }, [customerId]);

  if (customer) return <Thread phone={customer.phone} name={customer.name} orderId={orderId} />;
  return (
    <s-page heading="Text customer">
      <s-box padding="base">{error ? <s-banner heading={error} tone="warning" /> : <s-spinner />}</s-box>
    </s-page>
  );
}
