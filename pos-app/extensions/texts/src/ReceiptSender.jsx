import { useEffect, useState } from "preact/hooks";
import { api, formatPhone } from "./api.js";

const STAFF_KEY = "sendingAs";
// Right after a sale Shopify can take a moment to have the order ready.
const LOOKUP_TRIES = 4;
const LOOKUP_WAIT_MS = 2000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Texts an order's receipt link from the shop number. Shows who it will go
// to first; the number always comes from the order's customer in Shopify.
export function ReceiptSender({ orderId }) {
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [consentMethod, setConsentMethod] = useState(null);
  const [staff, setStaff] = useState([]);
  const [sendingAs, setSendingAs] = useState(null);

  useEffect(() => {
    let stopped = false;
    (async () => {
      for (let attempt = 1; attempt <= LOOKUP_TRIES; attempt += 1) {
        try {
          const p = await api.receiptPreview(orderId);
          if (!stopped) setPreview(p);
          return;
        } catch (err) {
          // Only "order not there yet" is worth waiting on.
          if (err.code !== "no_order" || attempt === LOOKUP_TRIES) {
            if (!stopped) setError(err.message);
            return;
          }
          await wait(LOOKUP_WAIT_MS);
          if (stopped) return;
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }, [orderId]);

  useEffect(() => {
    (async () => {
      try {
        const [s, remembered] = await Promise.all([api.staff(), shopify.storage.get(STAFF_KEY).catch(() => null)]);
        setStaff(s.staff || []);
        if (remembered && (s.staff || []).includes(remembered)) setSendingAs(remembered);
      } catch {
        // The receipt can still go out as "POS".
      }
    })();
  }, []);

  async function chooseSender(value) {
    setSendingAs(value);
    try {
      await shopify.storage.set(STAFF_KEY, value);
    } catch {
      // Remembering is a convenience; sending still works.
    }
  }

  const blocked = preview && (preview.optedOut || (preview.needsConsent && preview.saidNo));
  const needsConsent = preview && preview.needsConsent && !preview.saidNo;

  async function send() {
    if (sending || sent || !preview || blocked) return;
    if (needsConsent && !consentMethod) {
      setError("Ask the customer if they agree to texts first, then choose how they said yes.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      await api.sendReceipt({
        orderId,
        consentMethod: needsConsent ? consentMethod : null,
        staffName: sendingAs,
      });
      setSent(true);
      shopify.toast.show("Receipt texted");
      // Back to the sale screen; the next customer is waiting.
      window.close();
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <s-page heading="Text receipt">
      <s-scroll-box>
        <s-box padding="base">
          <s-stack gap="base">
            {error ? <s-banner heading={error} tone="critical" /> : null}
            {!preview && !error ? <s-spinner /> : null}

            {preview && preview.optedOut ? (
              <s-banner
                heading="This customer texted STOP. They have to text START before the shop can text them again."
                tone="warning"
              />
            ) : null}
            {preview && preview.needsConsent && preview.saidNo ? (
              <s-banner heading="The Shopify customer note says this customer said NO to texts." tone="warning" />
            ) : null}
            {sent ? <s-banner heading="Receipt texted." tone="success" /> : null}

            {preview ? (
              <s-section heading={preview.orderName ? `Order ${preview.orderName}` : "Receipt"}>
                <s-stack gap="base">
                  <s-stack gap="small-300">
                    <s-text type="strong">
                      To {preview.customerName || "the customer"}, {formatPhone(preview.phone)}
                    </s-text>
                    <s-text color="subdued">From the shop number. Their reply comes to the Texts inbox.</s-text>
                  </s-stack>
                  <s-text>{preview.message}</s-text>

                  {needsConsent ? (
                    <s-stack gap="small">
                      <s-text type="strong">This number has no texting consent on file.</s-text>
                      <s-text>
                        Ask: "Can we text you updates about your repair or order? Reply STOP any time to opt out." Only
                        send if they clearly say yes. A sign-up confirmation text goes out first.
                      </s-text>
                      <s-choice-list
                        values={consentMethod ? [consentMethod] : []}
                        onChange={(e) => setConsentMethod(e.currentTarget.values[0] || null)}
                      >
                        <s-choice value="in_store">They said yes in store</s-choice>
                        <s-choice value="phone">They said yes on the phone</s-choice>
                      </s-choice-list>
                    </s-stack>
                  ) : null}

                  {staff.length ? (
                    <s-stack gap="small">
                      <s-text type="strong">Sending as</s-text>
                      <s-choice-list
                        values={sendingAs ? [sendingAs] : []}
                        onChange={(e) => chooseSender(e.currentTarget.values[0] || null)}
                      >
                        {staff.map((s) => (
                          <s-choice key={s} value={s}>
                            {s}
                          </s-choice>
                        ))}
                      </s-choice-list>
                    </s-stack>
                  ) : null}

                  {!blocked ? (
                    <s-button
                      variant="primary"
                      loading={sending}
                      disabled={sent || (needsConsent && !consentMethod)}
                      onClick={send}
                    >
                      Send receipt
                    </s-button>
                  ) : null}
                </s-stack>
              </s-section>
            ) : null}
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}
