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

## Redeploying

Needs Node 20+ and the Shopify CLI, signed in to the Shopify organisation
that owns the app.

```
cd pos-app
shopify app config link --client-id <SHOPIFY_CLIENT_ID>   # once; pulls the app's live settings into shopify.app.toml
cd extensions/texts && npm install && cd ../..
shopify app deploy
```

`config link` must run first so `shopify.app.toml` matches the app's live
settings (scopes, URLs). Deploying a hand-written toml could change them.

## After deploying

1. In Shopify admin, make sure each staff account that uses POS has access
   to the app (Settings > Users > the person > Apps). Without it POS gives
   the extension no token and Texts says so.
2. On the tablet: POS home screen > Edit (or Add tile) > Apps > Texts.
