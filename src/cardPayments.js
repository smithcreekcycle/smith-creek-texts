// Card payments that didn't come from a text link: which are ordinary sales,
// which are deposits, and whose.
//
// The shop's card terminal runs on the same processor as the text payment
// links, so the processor reports every sale in the store alongside the
// deposits. A terminal payment arrives as "Custom Amount" with, at best, the
// name on the card. Nothing on it says "deposit". So this module works it
// out from what Shopify knows:
//
//   1. The processor's own invoice says deposit, the contact details on it
//      belong to exactly one Shopify customer, and it was paid in the last
//      three days              -> straight onto that customer's account.
//   2. It says deposit but not clearly whose
//                               -> a person picks the customer.
//   3. A sale for the same amount was rung up around the same time
//                               -> an ordinary sale (or a deposit rung up in
//                                  POS, which storeCredit.js credits itself).
//   4. Money came in and no sale explains it
//                               -> very likely a deposit. A person is asked,
//                                  with a best guess at the customer.
//
// Nothing here moves money on a guess. Only case 1 is automatic; a name on a
// card or an order rung up at the same moment is only ever a suggestion.
//
// Everything external is passed in, so the rules can be tested with fakes.

const { formatDollars } = require("./money");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// How far from the payment a sale can be rung up and still be its sale.
const SALE_WINDOW_MS = 3 * HOUR;
// An unpaid order this close to the payment is probably what it's for. Wide
// enough to survive the processor's clock being read an hour out (its time
// zone's rules changed in 2026, and a server can have the old ones).
const SAME_MOMENT_MS = 75 * MINUTE;
// Staff often take the card first and finish the sale after. Give them time
// before asking about it.
const SALE_GRACE_MS = 45 * MINUTE;
// A payment that says it's a deposit waits a few minutes too, in case it is
// also being rung up in POS: crediting both would credit it twice.
const DEPOSIT_GRACE_MS = 10 * MINUTE;
// A flagged payment keeps being checked this long, in case the sale was
// rung in late.
const RECHECK_HOURS = 24;
// Older payments are listed for staff but don't buzz anyone's phone.
const ALERT_WITHIN_MS = 24 * HOUR;
// Money is only moved without a person while the payment is this fresh. An
// older deposit may already have been settled by hand at pickup, and putting
// it on account now would hand the customer the same money twice.
const AUTO_WITHIN_MS = 72 * HOUR;
// The normal look-back, and the one-time look-back the first time this runs.
const SWEEP_LOOKBACK_MS = 36 * HOUR;
const FIRST_LOOKBACK_MS = 45 * 24 * HOUR;
const BACKFILL_KEY = "card_payments_backfilled";
// Each new payment costs a few API calls; spread a big catch-up over passes.
const MAX_NEW_PER_PASS = 40;

class CardPaymentError extends Error {
  constructor(message) {
    super(message);
    this.name = "CardPaymentError";
    this.expose = true;
  }
}

// Whether the processor's invoice says it's for a deposit. Our own SKU, or
// the word itself in what it's for ("Deposit - Marin", "10% deposit").
function saysDeposit(invoice, sku = "DEPOSIT") {
  if (!invoice) return false;
  const lines = invoice.lines || [];
  if (lines.some((l) => l.sku.trim().toUpperCase() === sku.toUpperCase())) return true;
  return [...lines.map((l) => l.description), invoice.notes || ""].some((text) => /\bdeposits?\b/i.test(text));
}

// What the deposit is for, in the invoice's words, without the boilerplate.
function depositNote(invoice) {
  if (!invoice) return "";
  const text =
    (invoice.lines || []).map((l) => l.description).find((d) => /\bdeposits?\b/i.test(d)) || invoice.notes || "";
  return text
    .replace(/\s+/g, " ")
    .replace(/^\s*(customer\s+)?deposit\s*[-:]?\s*(for\s+)?/i, "")
    .trim()
    .slice(0, 200);
}

// Pure. Finds the Shopify payment that explains a card payment, nearest in
// time first. `taken` holds refs that already explain another one.
function findSale({ amountCents, paidAt, sales, taken = new Set(), depositsOnly = false }) {
  const at = new Date(paidAt).getTime();
  const candidates = [];
  for (const sale of sales) {
    if (depositsOnly && !sale.hasDeposit) continue;
    const distance = Math.abs(new Date(sale.at).getTime() - at);
    if (!(distance <= SALE_WINDOW_MS)) continue;
    for (const payment of sale.payments) {
      if (payment.cents === amountCents && !taken.has(payment.ref)) {
        candidates.push({ ref: payment.ref, orderName: sale.name, distance });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates[0] || null;
}

// Pure. An order rung up at the same moment and left unpaid is probably what
// a deposit is for.
function findUnpaidOrder({ amountCents, paidAt, sales }) {
  const at = new Date(paidAt).getTime();
  return (
    sales
      .filter((s) => s.owingCents >= amountCents)
      .map((s) => ({ ...s, distance: Math.abs(new Date(s.at).getTime() - at) }))
      .filter((s) => s.distance <= SAME_MOMENT_MS)
      .sort((a, b) => a.distance - b.distance)[0] || null
  );
}

function createCardPayments({
  db,
  payments,
  shopifyOrders,
  customers,
  deposits,
  depositSku = "DEPOSIT",
  liveFrom = null,
  alert = async () => {},
  logger = console,
  now = () => new Date(),
}) {
  // Someone should look: once per payment, and only while it's fresh.
  async function raise(row, { title, body }) {
    if (now().getTime() - new Date(row.paid_at).getTime() > ALERT_WITHIN_MS) return;
    if (!(await db.claimCardPaymentAlert(row.transaction_id))) return;
    await alert({ title, body, url: "/payments#card-payments", tag: `card:${row.transaction_id}` });
  }

  // A record the processor doesn't have, or won't show this app's token, is
  // the same as not knowing. Anything else (it's down) is worth a retry.
  async function unlessUnavailable(request) {
    try {
      return await request;
    } catch (err) {
      if (err && [401, 403, 404].includes(err.status)) return null;
      throw err;
    }
  }

  // The one Shopify customer these contact details belong to, or null if
  // there are none or more than one.
  async function clearCustomer(customerCode) {
    const contact = customerCode ? await unlessUnavailable(payments.getCustomerByCode(customerCode)) : null;
    if (!contact || (contact.phones.length === 0 && !contact.email)) return null;
    const found = await shopifyOrders.findCustomersByContact({ phones: contact.phones, email: contact.email });
    return found.length === 1 ? found[0] : null;
  }

  // A best guess for the person deciding. Never acted on by itself.
  async function suggestFor(row, sales) {
    const unpaid = findUnpaidOrder({ amountCents: row.amount_cents, paidAt: row.paid_at, sales });
    if (unpaid && unpaid.customer) {
      return {
        customerId: unpaid.customer.id,
        customerName: unpaid.customer.name,
        why: `on order ${unpaid.name}, rung up at the same time and not paid`,
      };
    }
    let byName = null;
    if (row.card_name) {
      try {
        byName = await customers.customerByCardName(row.card_name);
      } catch (err) {
        logger.warn("[card-payments] name lookup failed", { error: err.message });
      }
    }
    if (byName) return { customerId: byName.id, customerName: byName.name, why: "same name as on the card" };
    if (unpaid)
      return { why: `order ${unpaid.name} was rung up at the same time, isn't paid, and has no customer on it` };
    return {};
  }

  // Decides what one recorded payment is. Safe to run again at any time.
  async function evaluate(row) {
    if (row.state !== "waiting" && row.state !== "no_sale") return { outcome: "settled" };
    const age = now().getTime() - new Date(row.paid_at).getTime();
    const sales = await shopifyOrders.listSalesAround({
      at: new Date(row.paid_at),
      windowMs: SALE_WINDOW_MS,
      depositSku,
    });

    const taken = await db.getTakenSaleRefs(sales.flatMap((s) => s.payments.map((p) => p.ref)));
    const sale = findSale({
      amountCents: row.amount_cents,
      paidAt: row.paid_at,
      sales,
      taken,
      // A payment that calls itself a deposit is only explained by a deposit.
      depositsOnly: row.says_deposit,
    });
    if (sale && (await db.matchCardPaymentToSale(row.transaction_id, sale))) {
      return { outcome: "sale", orderName: sale.orderName };
    }

    if (row.says_deposit) {
      if (age < DEPOSIT_GRACE_MS) return { outcome: "waiting" };
      const txn = await payments.getCardTransaction(row.transaction_id);
      const customer = await clearCustomer(txn.customerCode);
      if (customer && age <= AUTO_WITHIN_MS) return settleAsDeposit(row, { customer, by: "automatic" });
      const suggestion = customer
        ? {
            customerId: customer.id,
            customerName: customer.name,
            why: "same phone or email as in Helcim. It's from a while ago, so check it wasn't already settled",
          }
        : await suggestFor(row, sales);
      await db.flagCardPayment(row.transaction_id, { state: "needs_customer", ...suggestion });
      await raise(row, {
        title: `${formatDollars(row.amount_cents)} deposit: whose is it?`,
        body: suggestion.customerName
          ? `Looks like ${suggestion.customerName}. Tap to put it on their account.`
          : "Tap to pick the customer and put it on their account.",
      });
      return { outcome: "needs_customer" };
    }

    if (age < SALE_GRACE_MS) return { outcome: "waiting" };
    if (row.state === "waiting") {
      const suggestion = await suggestFor(row, sales);
      await db.flagCardPayment(row.transaction_id, { state: "no_sale", ...suggestion });
      await raise(row, {
        title: `${formatDollars(row.amount_cents)} card payment with no sale`,
        body: suggestion.customerName
          ? `A deposit from ${suggestion.customerName}? Tap to put it on their account.`
          : "Was it a deposit? Tap to put it on a customer's account.",
      });
    }
    return { outcome: "no_sale" };
  }

  async function settleAsDeposit(row, { customer, by, note }) {
    const result = await deposits.putOnAccount({
      transactionId: row.transaction_id,
      invoiceNumber: row.invoice_number,
      amountCents: row.amount_cents,
      customerId: customer.id,
      customerName: customer.name,
      phone: customer.phone || null,
      note: note == null ? row.note || "" : note,
    });
    await db.settleCardPayment(row.transaction_id, { state: "deposit", by });
    return { outcome: "deposit", deposit: result.outcome, storeCredit: result.storeCredit };
  }

  // Takes on a payment the processor reported. Anything that isn't an
  // approved purchase in Canadian dollars is none of our business.
  async function consider(txn) {
    if (txn.status !== "APPROVED" || txn.type !== "purchase") return { outcome: "ignored", reason: "not_a_purchase" };
    if (!Number.isSafeInteger(txn.amountCents) || txn.amountCents <= 0 || txn.currency !== "CAD") {
      return { outcome: "ignored", reason: "amount" };
    }
    // Never in the future, whatever the processor's clock looked like.
    const paidAt = txn.paidAt && txn.paidAt < now() ? txn.paidAt : now();
    if (liveFrom && paidAt < liveFrom) return { outcome: "ignored", reason: "before_go_live" };

    const existing = await db.getCardPayment(txn.transactionId);
    if (existing) return evaluate(existing);

    const invoice = txn.invoiceNumber ? await unlessUnavailable(payments.getInvoiceByNumber(txn.invoiceNumber)) : null;
    const isDeposit = saysDeposit(invoice, depositSku);
    await db.addCardPayment({
      transactionId: txn.transactionId,
      invoiceNumber: txn.invoiceNumber,
      amountCents: txn.amountCents,
      cardName: txn.cardName,
      paidAt,
      saysDeposit: isDeposit,
      note: isDeposit ? depositNote(invoice) : null,
    });
    return evaluate(await db.getCardPayment(txn.transactionId));
  }

  async function considerById(transactionId) {
    return consider(await payments.getCardTransaction(transactionId));
  }

  let running = false;

  // The safety net, and the clock for payments waiting out their grace
  // period. Asks the processor what came in, takes on anything new, and
  // looks again at what's undecided. Never rejects.
  async function sweep() {
    const summary = { added: 0, settled: 0, flagged: 0, failed: 0 };
    if (running) return summary;
    running = true;
    const count = (r) => {
      if (r.outcome === "sale" || r.outcome === "deposit") summary.settled += 1;
      else if (r.outcome === "needs_customer" || r.outcome === "no_sale") summary.flagged += 1;
    };
    try {
      const backfilled = Boolean(await db.getSetting(BACKFILL_KEY));
      let since = new Date(now().getTime() - (backfilled ? SWEEP_LOOKBACK_MS : FIRST_LOOKBACK_MS));
      if (liveFrom && since < liveFrom) since = liveFrom;
      const listed = (await payments.listCardTransactions({ since, limit: 1000 })).filter(
        (t) => t.status === "APPROVED" && t.type === "purchase",
      );
      const known = await db.getKnownCardPaymentIds(listed.map((t) => t.transactionId));
      const fresh = listed.filter((t) => !known.has(t.transactionId));
      for (const txn of fresh.slice(0, MAX_NEW_PER_PASS)) {
        try {
          // A text link's payment belongs to deposits.js. Normally its
          // webhook has long since dealt with it.
          const link = txn.invoiceNumber ? await db.getDepositByInvoiceNumber(txn.invoiceNumber) : null;
          if (link) {
            if (link.status === "pending") {
              const fresh = !txn.paidAt || now().getTime() - txn.paidAt.getTime() <= AUTO_WITHIN_MS;
              if (fresh) await deposits.handleCardTransaction(txn.transactionId);
              else await deposits.flagLateLink(link);
            }
            continue;
          }
          const result = await consider(txn);
          if (result.outcome !== "ignored") summary.added += 1;
          count(result);
        } catch (err) {
          summary.failed += 1;
          logger.error("[card-payments] couldn't take on a payment", {
            transactionId: txn.transactionId,
            error: err.message,
          });
        }
      }
      if (!backfilled && fresh.length <= MAX_NEW_PER_PASS && summary.failed === 0) {
        await db.setSetting(BACKFILL_KEY, now().toISOString());
      }
    } catch (err) {
      summary.failed += 1;
      logger.error("[card-payments] couldn't list card payments", { error: err.message });
    }
    try {
      for (const row of await db.getCardPaymentsToCheck({ hours: RECHECK_HOURS })) {
        try {
          const before = row.state;
          const result = await evaluate(row);
          if (result.outcome !== before) count(result);
        } catch (err) {
          summary.failed += 1;
          logger.error("[card-payments] couldn't check a payment", {
            transactionId: row.transaction_id,
            error: err.message,
          });
        }
      }
    } catch (err) {
      summary.failed += 1;
      logger.error("[card-payments] couldn't read waiting payments", { error: err.message });
    } finally {
      running = false;
    }
    return summary;
  }

  // ---- What staff decide ----

  async function openRow(transactionId) {
    const row = await db.getCardPayment(transactionId);
    if (!row) throw new CardPaymentError("That card payment isn't on the list any more.");
    if (row.state === "deposit" || row.state === "sale") {
      throw new CardPaymentError("Someone already dealt with that card payment.");
    }
    return row;
  }

  // "This was a deposit from ..." - the customer is looked up again here, so
  // the request can only ever name one Shopify really has.
  async function putOnAccount({ transactionId, customerId, note, by }) {
    const row = await openRow(transactionId);
    const numeric = /^gid:\/\/shopify\/Customer\/(\d{1,20})$/.exec(String(customerId || ""));
    const customer = numeric ? await customers.customerById(numeric[1]) : null;
    if (!customer) throw new CardPaymentError("Pick the customer from the list first.");
    return settleAsDeposit(row, {
      customer: { id: customerId, name: customer.name, phone: customer.phone },
      by,
      note: String(note || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200),
    });
  }

  async function notADeposit({ transactionId, by }) {
    await openRow(transactionId);
    await db.settleCardPayment(transactionId, { state: "sale", by });
    return { outcome: "sale" };
  }

  return { consider, considerById, evaluate, sweep, putOnAccount, notADeposit };
}

module.exports = {
  createCardPayments,
  saysDeposit,
  depositNote,
  findSale,
  findUnpaidOrder,
  CardPaymentError,
  SALE_WINDOW_MS,
  SALE_GRACE_MS,
  DEPOSIT_GRACE_MS,
  AUTO_WITHIN_MS,
};
