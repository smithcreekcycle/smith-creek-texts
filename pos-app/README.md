# Texts for Shopify POS

The POS side of Smith Creek Texts. It is an extension of the same Shopify app
whose client ID and secret are set on Render (`SHOPIFY_CLIENT_ID`,
`SHOPIFY_CLIENT_SECRET`), so POS signs requests with that secret and the
server (`src/routes/pos.js`) can check them.

What it adds to POS:

- **Home screen tile "Texts"** showing how many conversations need a reply.
  Tap it for the inbox: Needs reply / All, search, New text.
- **"Text customer"** in the action menu of a customer and of an order.

Replies go through the same server rules as the web inbox (STOP, consent,
Shopify NO note). Photos, pay links, team notes and settings stay in the web
app.

## Deploying

GitHub deploys it: `.github/workflows/deploy-pos.yml` runs whenever
something under `pos-app/` changes on `main`, or by hand from the Actions
tab ("Deploy POS extension" > Run workflow).

It needs one repository secret, `SHOPIFY_SERVICE_ACCOUNT_TOKEN`: a Shopify
service account with the **App development** permission (Shopify admin >
Settings > Users > Security > Service accounts). Without it the workflow
says so and deploys nothing.

`shopify.app.production.toml` mirrors the app's live settings in the Dev
Dashboard (name, URL, scopes). A deploy applies whatever is in that file, so
change scopes there deliberately, never by accident. A new scope does
nothing until it's approved on the store (Settings > Apps > Smith Creek
Texts).

## After deploying

1. In Shopify admin, make sure each staff account that uses POS has access
   to the app (Settings > Users > the person > Apps). Without it POS gives
   the extension no token and Texts says so.
2. On the tablet: POS home screen > Edit (or Add tile) > Apps > Texts.
