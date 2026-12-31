# Smith Creek Texts

Smith Creek Cycle's own customer texting app: a staff-only tool tied into
Twilio (texts and voicemail), Shopify (customers and orders), Hubtiger
(workshop job cards) and Helcim (card payments).

## What it does today

- **Inbox** - every customer conversation on the shop number, read live
  from Twilio and named from Shopify. Filters for needs reply, unread and
  assigned to me; search by name or number. Open a conversation to see the
  whole thread (texts, photos, voicemails, team notes, payment links) and a
  customer panel with their Shopify orders. Reply with saved replies, a
  photo, a pay link, send later, or leave a team note the customer never
  sees. Assign a conversation, mark it done, start a new text. Works on a
  phone. Texts can't go to anyone who replied STOP, and a number with no
  consent on file needs staff to record it first (a confirmation text goes
  out before the message).
- **Shopify POS** - a "Texts" tile on the POS home screen (with how many
  conversations need a reply) and "Text customer" on customer and order
  screens. Staff reply right in POS without logging in to the web app. The
  extension lives in `pos-app/`; see `pos-app/README.md` to redeploy it.
- **Text receipt** - on the screen that comes up after a sale (More actions >
  Text receipt) and inside "Text customer" on an order. Sends the order's
  receipt link from the shop number, so the customer's reply lands in the
  Inbox. It goes to the mobile number on the order's customer in Shopify and
  follows the same consent and STOP rules as any other text. POS's own
  "Text" receipt option is Shopify's and always sends from Shopify's number;
  no app can change that.
- **Settings** - saved replies, the team names staff send as, and the
  switch that points incoming texts at this app.
- **Purchase feedback** - two automations, one for in-store orders and
  one for online orders, each with its own switch. After a paid order over
  $300 the customer gets one text asking how happy they were, 1 to 10: the
  next day in store, 21 days after the purchase online.
  A 10 is thanked and sent the Google review link. A 1 to 9 is asked what
  would have made it a 10, and the conversation sits under Needs reply,
  tagged with the score, until someone marks it done. Each is off until
  it's switched on from the Automatic texts page, which also shows each
  one's numbers.
  Only customers with a text opt-in on file are texted; see
  [Purchase feedback](#purchase-feedback) below.
- **Workshop** - shown as not connected: Hubtiger has no API this app can
  use yet.
- **Text a payment link** - staff enter a phone number and an amount; the
  customer gets a text with a link to a hosted invoice page.
- **Deposits on the customer's account** - a deposit is held as Shopify
  store credit, which staff see on the customer's profile in Shopify admin
  and POS and the customer spends at pickup. It gets there two ways:
  - a text payment link is paid in full (recorded as a Shopify order for
    the Customer Deposit item, then credited), or
  - staff ring up the **Customer Deposit** item (SKU `DEPOSIT`) in Shopify
    POS with the customer attached.

  Refunding the deposit order in Shopify takes the credit back off. The
  payments page lists every deposit and anything that needs a person.
- **Relay to Hubtiger** - every incoming text is forwarded so job cards stay
  in sync.

## How the code is laid out

| File | What it's for |
| --- | --- |
| `src/server.js` | Entry point: config checks, wiring, middleware order |
| `src/deposits.js` | The payment-link workflow and the "is it really paid?" rules |
| `src/storeCredit.js` | Deposits held as store credit: the one rule, and the function that applies it |
| `src/shopifyStoreCredit.js` | The two Shopify calls that move store credit |
| `src/shopifyWebhooks.js`, `src/routes/shopifyWebhooks.js` | Shopify webhook verification, subscriptions and `/webhooks/shopify` |
| `src/money.js` | Exact cents <-> decimal strings |
| `src/helcimPayments.js` | Payment processor API client and webhook verification |
| `src/routes/paymentWebhooks.js` | `/webhooks/payments` (and the dormant Stripe webhook) |
| `src/routes/twilioWebhooks.js` | Incoming texts, status callbacks, voicemail |
| `src/routes/login.js` | Passwordless staff login |
| `src/inbox.js` | The inbox: conversations, sending rules (consent, STOP), send later, photos, notes |
| `src/twilioMessages.js` | Reading and sending texts through Twilio, photo and voicemail fetches, incoming-text routing |
| `src/shopifyCustomers.js` | Customer names, the customer panel and customer search from Shopify |
| `src/routes/inbox.js` | Inbox, Workshop, Automatic texts and Settings pages, `/api/inbox/*`, public `/m/<token>` photos |
| `src/feedback.js` | The purchase feedback loop: which orders earn a question, who may be texted and when, and what each answer triggers |
| `src/shopifyFeedbackOrders.js` | The order details the feedback loop reads from Shopify |
| `src/appViews.js`, `public/` | The app frame and pages; the inbox screen is drawn in the browser by `public/inbox.js` |
| `src/routes/pos.js`, `src/posAuth.js` | The API behind the POS extension and its token check |
| `pos-app/extensions/texts/` | The Shopify POS extension (tile, inbox, Text customer) |
| `src/routes/staff.js` | Payment pages |
| `src/views.js` | Login and payment page HTML |
| `src/db.js` | Schema and every SQL query |
| `src/security.js`, `src/auth.js` | Headers, rate limits, signatures, CSRF, sessions, geo check |
| `src/validation.js`, `src/phone.js` | Form validation, phone number normalization |
| `src/shopify.js`, `src/shopifyOrders.js`, `src/sms.js` | Shopify and Twilio clients |
| `src/stripePayments.js` | Dormant: the previous payment processor, kept as a fallback |

`SECURITY.md` explains what protects the app and what is still open.

## Configuration

Set in the Render dashboard, never committed. Required to start:
`DATABASE_URL`. Everything else is needed only by the feature that uses it.

| Variable | Used for |
| --- | --- |
| `APP_SECRET` | Signing session cookies (generated by Render) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Emailing login links |
| `ALLOWED_LOGIN_EMAIL` | The one address allowed to log in (default `info@smithcreekcycle.ca`) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | Texting, and verifying Twilio's webhooks |
| `HELCIM_API_TOKEN` | Creating invoices and confirming payments |
| `HELCIM_SUBDOMAIN` | The part before `.myhelcim.com` in the account's invoice links |
| `HELCIM_WEBHOOK_VERIFIER_TOKEN` | Verifying payment webhooks |
| `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | Shopify Admin API, and verifying Shopify's webhooks |
| `APP_BASE_URL` | This app's public address (default `https://smith-creek-texts.onrender.com`); login links and Shopify webhooks point here |
| `DEPOSIT_SKU` | SKU of the Customer Deposit item (default `DEPOSIT`) |
| `DEPOSITS_LIVE_FROM` | Sales before this date are never treated as deposits (default 26 Nov 2026). Set it to a future date to switch store credit off |
| `HUBTIGER_INCOMING_SMS_WEBHOOK_URL` | Where incoming texts are relayed |
| `PHONE_MODULE_ENABLED` | `true` turns on the voicemail greeting |
| `GEO_RESTRICT_ENABLED` | `false` turns off the country check |

### Payment webhook setup

In the Helcim dashboard: All Tools > Integrations > Webhooks. Turn webhooks
on, turn on the card transaction event, and set the Deliver URL to

    https://smith-creek-texts.onrender.com/webhooks/payments

Copy the Verifier Token shown there into `HELCIM_WEBHOOK_VERIFIER_TOKEN`.
The API token needs access to invoices and card transactions.

### Deposits and store credit setup

1. **App permissions** (Shopify Dev Dashboard > Smith Creek Texts >
   Versions): the app needs `read_orders`, `write_orders`, `read_all_orders`,
   `read_customers`, `write_customers` and
   `write_store_credit_account_transactions`. Release the version and
   approve the new permissions on the store.
2. **The deposit item** (Shopify admin > Products): a product called
   "Customer Deposit" whose variants all have SKU `DEPOSIT`, are not
   taxable, don't track inventory and aren't physical products. A $1.00
   variant lets staff enter any amount as a quantity (300 = $300); add
   fixed variants ($50, $100, $250, $500) for one-tap amounts. Publish it
   to Point of Sale only - not the Online Store.
3. **Store credit at the till** (Shopify admin > Point of Sale > Settings):
   turn on store credit as a payment method, and give the right staff the
   "Redeem store credit" permission.
4. Nothing to set up for webhooks: the app subscribes itself at boot
   (`orders/paid`, `orders/updated`, `orders/cancelled`, `refunds/create`
   to `/webhooks/shopify`) and re-checks every 30 minutes.

Day to day:

- **Take a deposit in store**: add the customer to the cart, add Customer
  Deposit for the amount, take payment. The store credit appears on their
  profile within a few seconds.
- **Take a deposit by text**: Send a payment link. When it's paid, the
  order and the store credit are created automatically.
- **At pickup**: ring up the bike at full price and choose Store credit as
  a payment method. Tax is charged on the full price, as it should be.
- **Cancel a deposit**: refund the deposit order in Shopify (and, for a
  text-link deposit, refund the card in Helcim - Shopify only records it).
  The store credit comes off by itself.
- **Something looks wrong**: the payments page shows every deposit, flags
  anything waiting on a person, and has a box to re-check any order number.

## Development

    npm install
    npm test

Tests use Node's built-in runner. `test/deposits.test.js`,
`test/storeCredit.test.js`, `test/shopify.test.js` and
`test/helcimPayments.test.js` cover the money path with no network or
database.

## Purchase feedback

The rules live in `src/feedback.js`; this is what they add up to.

**Which orders.** Paid, fully fulfilled, over $300 on what the customer
ended up paying (after refunds), placed at the till, on the website or as a
paid draft order. Left out: anything tagged `lightspeed-import` (the sales
history import), orders created by other apps, test and cancelled orders,
and any order with the Customer Deposit item on it. A pre-order isn't asked
about until it ships.

**Who is texted.** Only a customer with a text opt-in on record: a
`SMS consent: YES` note on their Shopify profile, or consent recorded in
this app. A customer who only texted the shop first has not opted in to
this. A `NO` on the note, or a STOP, always wins. No one is asked more than
once every 90 days.

**When.** Two automations, by where the order was placed:

- *In store* (the till, and quotes paid as draft orders): the day after the
  order is handed over. A till sale that was shipped waits a week after
  shipping.
- *Online* (the website): 21 days after the purchase. A pre-order that
  ships late waits until a week after it ships.

Always between 10am and 6pm shop time.

**Answers.** A reply that is plainly a number from 1 to 10 is the score.
Anything else is left in the Inbox for a person. Each score is written into
the conversation as a team note.

**Safety catches.** Switching an automation on only counts orders completed
from that moment, so it can never reach back through old orders. Switching
one off also drops any of its texts still waiting to go. At most 25 questions
go out in any 24 hours. A text that may or may not have been sent is never
sent again.

Settings that can be changed with environment variables (all optional):

| Variable | Default | What it does |
| --- | --- | --- |
| `FEEDBACK_MIN_TOTAL_CENTS` | `30000` | Orders must be over this |
| `FEEDBACK_DELAY_HOURS_PICKUP` | `24` | Wait after an in-store order |
| `FEEDBACK_DELAY_HOURS_SHIPPED` | `168` | Least wait after any order ships |
| `FEEDBACK_DELAY_DAYS_ONLINE` | `21` | Wait after an online purchase |
| `FEEDBACK_ONLINE_SOURCES` | `web` | Which order sources count as online |
| `FEEDBACK_SEND_FROM_HOUR` / `FEEDBACK_SEND_UNTIL_HOUR` | `10` / `18` | Sending hours, shop time |
| `FEEDBACK_COOLDOWN_DAYS` | `90` | Minimum gap between questions to one customer |
| `FEEDBACK_DAILY_CAP` | `25` | Most questions sent in 24 hours |
| `FEEDBACK_SOURCES` | `pos,web,shopify_draft_order` | Where an order must have been placed |
| `FEEDBACK_EXCLUDE_TAGS` | `lightspeed-import,lightspeed-manual-entry` | Order tags that rule an order out |
| `GOOGLE_REVIEW_URL` | the shop's Google review link | Where a 10 is sent |
