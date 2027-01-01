// Whether everything a deposit needs is actually connected, for the Deposits
// page. A deposit that quietly can't reach a customer's account is the worst
// kind of broken, so the page says so at the top instead of leaving it to be
// found one payment at a time.

const CACHE_MS = 60 * 1000;
const WEBHOOK_SETTING = "last_payment_webhook_at";

// What the app needs Shopify to allow, in words. A write permission includes
// reading the same thing.
const NEEDED = [
  { scope: "write_orders", label: "create orders" },
  { scope: "write_customers", label: "create customers" },
  { scope: "write_store_credit_account_transactions", label: "add store credit" },
];

function createDepositSetup({ db, shopify, payments, logger = console, now = () => Date.now() }) {
  let cache = null;
  let lastNoted = 0;

  async function read() {
    const [scopes, processor, webhook] = await Promise.all([
      shopify
        .adminGraphQL(`query GrantedScopes { currentAppInstallation { accessScopes { handle } } }`)
        .then((d) => new Set(d.currentAppInstallation.accessScopes.map((s) => s.handle)))
        .catch((err) => {
          logger.warn("[setup] couldn't read Shopify permissions", { error: err.message });
          return null;
        }),
      payments.getConfig()
        ? payments.checkConnection().catch((err) => {
            logger.warn("[setup] card processor check failed", { error: err.message });
            return false;
          })
        : Promise.resolve(false),
      db.getSetting(WEBHOOK_SETTING).catch(() => null),
    ]);
    return {
      shopifyChecked: scopes !== null,
      missing: scopes ? NEEDED.filter((n) => !scopes.has(n.scope)).map((n) => n.label) : [],
      processorOk: processor,
      lastWebhookAt: webhook ? webhook.value : null,
    };
  }

  async function status() {
    if (cache && now() - cache.at < CACHE_MS) return cache.value;
    const value = await read();
    cache = { at: now(), value };
    return value;
  }

  // Called for every genuine notification from the processor. Written at
  // most once a minute; it only has to say "these are arriving".
  function noteWebhook() {
    if (now() - lastNoted < CACHE_MS) return;
    lastNoted = now();
    db.setSetting(WEBHOOK_SETTING, new Date(now()).toISOString()).catch((err) =>
      logger.warn("[setup] couldn't note a payment webhook", { error: err.message }),
    );
  }

  return { status, noteWebhook };
}

module.exports = { createDepositSetup, NEEDED };
