# noa-pay

Paywall adapter for Latin America. **One client, `NoaClient`**, turns an amount into something payable on a regional rail (Mercado Pago payment links & PIX, SPEI, or your own provider), confirms it from a verified webhook, and unlocks the content it paid for — with entitlements, expiry and revocation built in. Crypto rails (Etherfuse, Koywe, Abroad) and composable SEP-1/10/24 helpers are still bundled for the corridors that need them.

**Documentation in other languages:** [Español](./readme/README.es.md) · [Português](./readme/README.pt-BR.md)

## Contents

- [Install](#install)
- [Quickstart](#quickstart)
  - [Less code: skip `noa.mercadopago!`/`noa.koywe!`](#less-code-skip-noamercadopago-noakoywe)
  - [`noa.createPaymentLink(...)`: the same process for every provider](#noacreatepaymentlink-the-same-process-for-every-provider)
- [Features](#features)
- [Configuration](#configuration)
- [Try it locally (no credentials needed)](#try-it-locally-no-credentials-needed)
- [Mercado Pago](#mercado-pago)
  - [Sandbox vs. production](#sandbox-vs-production)
  - [Multi-account: one merchant per country](#multi-account-one-merchant-per-country)
  - [Webhook verification](#webhook-verification)
- [The paywall: payments and access](#the-paywall-payments-and-access)
  - [Access, expiry and revocation](#access-expiry-and-revocation)
  - [Crypto rails](#crypto-rails)
- [Etherfuse](#etherfuse)
- [Koywe](#koywe)
- [SEP-1 / SEP-10 / SEP-24](#sep-1--sep-10--sep-24)
- [Custom providers](#custom-providers)
- [Emitting your own webhooks](#emitting-your-own-webhooks)
- [Persistence](#persistence)
- [Safety model](#safety-model)
- [Standalone PIX QR codes](#standalone-pix-qr-codes)
- [Standard identifiers: Chain, Asset, FiatCurrency, Country](#standard-identifiers-chain-asset-fiatcurrency-country)
- [Using the pieces directly](#using-the-pieces-directly)
- [Errors](#errors)
- [Examples](#examples)
- [Scripts](#scripts)
- [License](#license)

## Install

```bash
npm install noa-pay
```

Node ≥ 18, ESM and CJS both work, TypeScript types included. No SDK dependency for any provider — everything talks to the raw REST API with `fetch`.

## Quickstart

Everything in this library — Mercado Pago, the paywall engine, access control, Etherfuse, Koywe, SEP — is reachable from **one `NoaClient`**. You configure the pieces you use in a single object; the client exposes each as a property (`noa.payments`, `noa.access`, `noa.mercadopago`, `noa.etherfuse`, `noa.koywe`, `noa.sep`) instead of you importing and wiring `MercadoPagoProvider`, `NoaPay`, `AccessManager`, `EtherfuseClient` and `KoyweClient` by hand.

```ts
import { NoaClient, FiatCurrency } from "noa-pay";

const noa = new NoaClient({
  mercadopago: {
    accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", // from your Mercado Pago developer panel
    sandbox: true, // see "Sandbox vs. production" below for why this is explicit
  },
});

const charge = await noa.mercadopago!.createPaymentLink({
  amount: 5000,
  currency: FiatCurrency.ARS,
  reference: `order-${Date.now()}`,
  description: "noa-pay quickstart",
});

console.log("Pay here:", charge.link);
```

Run it:

```bash
npx tsx quickstart.ts
```

That's `charge.link`, a real Checkout Pro URL, from one `NoaClient`. Add the paywall engine, Etherfuse and Koywe to the **same client** by adding to the **same config object** — nothing above changes, you're just filling in more of it:

```ts
const noa = new NoaClient({
  mercadopago: { accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", sandbox: true },
  etherfuse: { apiKey: "YOUR_ETHERFUSE_API_KEY", environment: "sandbox" },
  koywe: { clientId: "YOUR_KOYWE_CLIENT_ID", secret: "YOUR_KOYWE_SECRET", environment: "sandbox" },
  // Access lasts 30 days by default (see "The paywall" below).
  defaults: { accessDuration: 30 * 24 * 60 * 60 * 1000 },
});

noa.payments;     // NoaPay — createPayment / handleWebhook; built once a payment provider exists
noa.access;       // AccessManager — grant / check / revoke; always available
noa.mercadopago;  // MercadoPagoProvider — createPaymentLink / createPixCharge
noa.etherfuse;    // EtherfuseClient — full PIX/SPEI ramp to Stellar/Solana/Base/Polygon/Monad
noa.koywe;        // KoyweClient — ARS/CLP/MXN/COP/PEN/BRL ramp to USDC on Stellar
noa.sep;          // SEP-1/10/24 helpers, always available even with an empty config
```

Every section below configures one more corner of this same object. Every example is copy-paste-runnable the same way: save it, set the env vars it names, `npx tsx <file>.ts`. The [`examples/`](./examples) folder has the complete, runnable version of each one, plus `npm run flow:all` to run everything in sequence.

### Less code: skip `noa.mercadopago!`/`noa.koywe!`

Every `MercadoPagoProvider`/`KoyweClient` method shown throughout this README is also callable directly on `noa` — no `.mercadopago!`/`.koywe!`, no null-check:

```ts
// Identical to `noa.mercadopago!.createPixCharge(...)` — just less to type.
const charge = await noa.createPixCharge({ amount: 50, reference: "order-1" });
```

If you've only configured one of `mercadopago`/`koywe`, that's the one used — automatically, there's nothing to pick. If you've configured **both**, and call a method both happen to implement, say which one with `provider` as the first argument (it's stripped before the real method sees the request):

```ts
await noa.getQuote({ provider: "koywe", ramp: "onramp", fiatCurrency: FiatCurrency.ARS, amount: "10000" });
```

Omitting `provider` while it's genuinely ambiguous **throws**, with both candidates named in the message — it never silently guesses which one you meant. `noa.etherfuse` isn't part of this: its API is organized into namespaces (`noa.etherfuse.quotes`, `.bankAccounts`, `.wallets`, ...) rather than flat top-level methods like `mercadopago`/`koywe`, so it stays explicit — `noa.etherfuse!.quotes.create(...)`.

This is purely a shortcut: `noa.mercadopago`/`noa.koywe` keep working exactly as shown in every other example in this README, and reach for them directly whenever you want to be explicit (or need a method not in this list, like `mercadopago.regions`/`koywe.environment`).

### `noa.createPaymentLink(...)`: the same process for every provider

Unlike the shortcut above (a 1:1 forward), `createPaymentLink` is a real, unified method: it runs the same process — including "quote, then order", which Etherfuse/Koywe need and Mercado Pago doesn't — no matter which provider ends up handling it, and always resolves to **one normalized shape with a QR code**, even when the rail itself has no native one (a Checkout Pro link, for instance — the QR is generated from the link URL).

```ts
const result = await noa.createPaymentLink({ amount: 5000, currency: FiatCurrency.ARS, reference: "order-1" });

result.provider;      // "mercadopago" | "etherfuse" | "koywe" — whichever handled it
result.link;           // hosted checkout URL, when the rail has one
result.qr;              // ALWAYS present — native QR payload, or one built from `link`/deposit instructions
result.qrImage;         // ALWAYS present — ready-to-embed `data:image/png;...`
result.synthesizedQr;   // true if `qr`/`qrImage` were generated here rather than returned by the provider
```

Auto-picks the provider the same way as everything above (sole configured one, or `{ provider: "..." }` to disambiguate). Etherfuse/Koywe need more than an amount and currency — they deliver crypto directly, so `wallet` is required, and Etherfuse additionally needs `chain` and a `bankAccountId` you've already registered (there's no safe way for a generic method to invent someone's KYC details):

```ts
import { Chain } from "noa-pay";

// Etherfuse: quote + order run for you; the target stablebond is resolved
// live (never hardcoded — see the Etherfuse section below).
await noa.createPaymentLink({
  provider: "etherfuse",
  amount: 500,
  currency: FiatCurrency.BRL,
  wallet: "USER_SOLANA_ADDRESS",
  chain: Chain.Solana,
  bankAccountId: "already-registered-account-id",
});

// Koywe: quote + createOnRampOrder run for you.
await noa.createPaymentLink({
  provider: "koywe",
  amount: 10000,
  currency: FiatCurrency.ARS,
  wallet: "USER_STELLAR_ADDRESS",
});
```

Missing a field a given provider needs throws immediately, naming exactly what's missing — this never falls back to guessing or fabricating data.

## Features

- **One client, every rail** — `NoaClient` wires Mercado Pago, the paywall engine, access control, Etherfuse, Koywe and SEP helpers from a single config object; use as many or as few as you need.
- **Charge → confirm → unlock** — build a QR or payment link; when the payment is confirmed the engine verifies it and grants access, automatically.
- **Real access control** — entitlements with expiry, early renewal that stacks, revocation, and a `check` that says *why* access was denied.
- **Never trusts a webhook body** — signature verified, payment re-read from the provider API, paid amount reconciled before anything unlocks. Duplicates are idempotent.
- **Webhooks, both ways** — consumes provider webhooks automatically and emits your own signed ones.
- **TypeScript, zero heavy deps** — works on Node ≥ 18, isomorphic, no provider SDKs.

## Configuration

**The library never reads `process.env`, a `.env` file, or any config file on its own.** Every credential and setting — `accessToken`, `sandbox`, `environment`, base URLs, everything — is a plain constructor parameter. Where the value comes from (an environment variable, a secrets manager, your own config module, hardcoded while prototyping) is entirely up to you; you read it in your own code and hand it to `NoaClient` explicitly, every time you construct one.

```ts
// You decide where this value comes from — an env var is one option among several:
new NoaClient({ mercadopago: { accessToken: process.env.MP_ACCESS_TOKEN! } });

// There is no equivalent of this — it doesn't exist and never will:
// new NoaClient(); // "just reads .env automatically" — not how this library works
```

The scripts in [`examples/`](./examples) happen to read their credentials from `.env` via `process.env.X` — that's a convenience for those specific scripts (so they're runnable without editing code), not a recommendation for how to configure the library in your own app. `.env.example` documents the variables they read:

```bash
cp .env.example .env
```

## Try it locally (no credentials needed)

The repo ships a Mercado Pago simulator so you can run every action offline, with no credentials at all:

```bash
npm run demo      # console: link → QR → signed webhook → unlock → expiry, renewal, revocation
npm run demo:ui   # a paywalled magazine at http://localhost:4000 — watch an article unlock
```

`demo` covers the paths that are awkward to test against a real account: duplicate-webhook idempotency, amount-mismatch rejection, access lapsing, and the signed webhooks this library emits (received and verified by a local server it starts itself).

`demo:ui` makes the paywall visible: three articles render locked or unlocked based on nothing but `hasAccess(reader, articleId)`, and you pay one and watch it open. Switch readers to see access is per-subject, hit "Simulate paying half" to watch reconciliation refuse to unlock, then renew and revoke from the access panel. The page is server-rendered from the real `noa-pay/react` components.

Both simulate the *payment* and never the confirmation — the webhook they build is signed with the same HMAC scheme real Mercado Pago uses, and goes through the same `handleWebhook` pipeline. Set `MP_AR_ACCESS_TOKEN` and `demo:ui` talks to the real Mercado Pago sandbox instead; the simulate buttons disappear (there's no honest way to fake someone paying a real charge) and the page falls back to polling, which unlocks only if a payment genuinely landed.

## Mercado Pago

`noa.mercadopago` is a `MercadoPagoProvider` — one merchant account (or several, one per country) with two genuinely different ways to collect money:

| | `createPaymentLink` | `createPixCharge` |
|---|---|---|
| Markets | AR, BR, MX, CL, CO, PE, UY | Brazil (BRL) only |
| Returns | `charge.link` (hosted checkout URL) | `charge.qr` (EMV "copia e cola") + `charge.qrBase64` |
| **Works in sandbox?** | **Yes** | **No — production only** |

```ts
const noa = new NoaClient({ mercadopago: { accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", sandbox: true } });

// examples/mercadopago/payment-link.ts — run: npx tsx examples/mercadopago/payment-link.ts
const linkCharge = await noa.mercadopago!.createPaymentLink({
  amount: 5000,
  currency: FiatCurrency.ARS, // or FiatCurrency.BRL, FiatCurrency.MXN, ...
  reference: "order-1",
  description: "Buy USDC",
});
linkCharge.link; // hosted checkout URL

// examples/mercadopago/pix.ts — run: npx tsx examples/mercadopago/pix.ts (needs a real production BRL account)
const pixCharge = await noa.mercadopago!.createPixCharge({ amount: 50, reference: "order-2" });
pixCharge.qr;       // EMV "copia e cola" string, scannable as-is
pixCharge.qrBase64; // ready-to-embed PNG, if you'd rather show an image
```

**PIX has no sandbox.** Mercado Pago only grants the Payments API scope PIX needs to real, production merchant accounts — a test/sandbox account gets a 401 ("Unauthorized use of live credentials") no matter what you send. `createPixCharge` checks this and throws a clear error immediately if you point it at an account resolved as sandbox, instead of letting that confusing 401 surface. Use `createPaymentLink` to exercise the BRL rail safely in sandbox; PIX itself can only be tested against your real account.

### Sandbox vs. production

`sandbox: true/false` is a plain, explicit config value — never inferred from the token. Mercado Pago issues the *same* `APP_USR-...` prefix for real merchant accounts and for every "usuario de prueba" (test user / sandbox account) you create under them, so the prefix alone can't tell the two apart. Decide it in your own code:

```ts
new NoaClient({
  mercadopago: {
    accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN",
    sandbox: true, // you know which kind of account this token belongs to — the library doesn't
  },
});
```

(A literal `TEST-...` token — the other credential format Mercado Pago issues — *is* unambiguous and defaults `sandbox` to `true` automatically if you don't set it. `APP_USR-...` never defaults to sandbox on its own.)

### Multi-account: one merchant per country

Mercado Pago issues a **separate merchant account** (and access token) per country — an Argentina token can't process a Brazil/PIX charge, and there's no such thing as a "default" account across countries. Pass every account into the same client, keyed by currency, and every call routes to the right one automatically:

```ts
const noa = new NoaClient({
  mercadopago: {
    accounts: {
      [FiatCurrency.ARS]: { accessToken: "YOUR_AR_ACCESS_TOKEN", sandbox: true },
      [FiatCurrency.BRL]: { accessToken: "YOUR_BR_ACCESS_TOKEN", sandbox: true },
    },
  },
});

await noa.mercadopago!.createPaymentLink({ amount: 5000, currency: FiatCurrency.ARS, reference: "ar-1" }); // uses the AR account
await noa.mercadopago!.createPaymentLink({ amount: 50, currency: FiatCurrency.BRL, reference: "br-1" });   // uses the BR account
```

### Webhook verification

```ts
app.post("/webhooks/mercadopago", express.json(), async (req, res) => {
  const ok = await noa.mercadopago!.verifyWebhook({ body: req.body, headers: req.headers, url: req.url });
  if (!ok) return res.sendStatus(401);
  const notification = await noa.mercadopago!.parseWebhook({ body: req.body, headers: req.headers });
  // notification.chargeId -> re-fetch it with noa.mercadopago!.getCharge(id) and trust *that*, never the webhook body
  res.sendStatus(200);
});
```

To test webhooks without exposing a public URL, build a signed notification for a sandbox payment yourself:

```ts
const request = await noa.mercadopago!.buildTestWebhook(paymentId); // signed exactly like Mercado Pago would
await noa.mercadopago!.verifyWebhook(request); // true
```

## The paywall: payments and access

Mercado Pago on its own just collects fiat — you still have to decide who that money unlocks something for. `noa.payments` is the layer above it: it builds the charge, waits for the webhook, verifies the paid amount, and grants the entitlement. `noa.hasAccess(...)` is then the only thing your route handler needs.

**See it prove itself, no credentials needed:** a real payment link only turns "approved" once a human pays it, so `npm run demo` (source: [`examples/mercadopago/paywall-demo.ts`](./examples/mercadopago/paywall-demo.ts)) runs the whole thing against a local Mercado Pago simulator instead — it fakes a payment being approved and builds a **signed webhook request using the same HMAC scheme real Mercado Pago uses**, then feeds it into `noa.payments.handleWebhook(...)`. Everything past the HTTP layer is the real pipeline: signature check, re-fetching the payment, amount matching, granting access. It also covers duplicate-webhook idempotency, amount-mismatch rejection, expiry, early renewal and revocation.

```ts
import { NoaClient, FiatCurrency } from "noa-pay";

const noa = new NoaClient({
  mercadopago: { accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", sandbox: true },
  defaults: { accessDuration: 30 * 24 * 60 * 60 * 1000 }, // 30 days, unless a payment says otherwise
});

// 1. Build the payment. `subject` is who pays, `resource` is what it unlocks.
const payment = await noa.payments!.createPayment({
  provider: "mercadopago",
  amount: 5000,                 // ARS the user will pay
  currency: FiatCurrency.ARS,
  subject: user.id,
  resource: "article-42",
  method: "link",               // or "qr" for PIX (production only, see above)
  description: "Unlock: The Full Story",
});

console.log(payment.charge.link); // send the user here to pay
```

```ts
// 2. Receive the Mercado Pago webhook. That's it — the engine verifies the
// signature, re-reads the payment, checks the amount, and unlocks access.
app.post("/webhooks/mercadopago", express.json(), async (req, res) => {
  const result = await noa.payments!.handleWebhook("mercadopago", {
    body: req.body,
    headers: req.headers,
    url: req.url,
  });
  res.sendStatus(result.status);
});
```

```ts
// 3. Guard the content.
app.get("/articles/:id", async (req, res) => {
  if (!(await noa.hasAccess(req.user.id, req.params.id))) return res.sendStatus(402);
  res.send(article);
});
```

```ts
// 4. Optional: listen to what happens.
noa.payments!.on("payment:paid", (payment) => console.log("paid", payment.id));
noa.payments!.on("access:granted", (e) => console.log("unlocked", e.resource, "for", e.subject));
```

**When the webhook doesn't arrive** (slow delivery, or a local dev server Mercado Pago can't reach), `confirmPayment` re-reads the payment from the provider and applies the same reconciliation. It's safe to call repeatedly — a payment that already unlocked access reports `duplicate` and grants nothing twice:

```ts
const result = await noa.payments!.confirmPayment(payment.id); // → { outcome: "paid" | "pending" | "duplicate", ... }
```

### Access, expiry and revocation

Entitlements live on `noa.access` and work with your own ids — a user id and an article slug, a tenant id and a plan name, whatever you already have. Nothing here needs a payment; grant access directly to comp someone, run a trial, or migrate existing customers.

```ts
// Perpetual unlock — a one-off purchase that never lapses.
await noa.access.grant({ subject: user.id, resource: "article-42" });

// Time-limited.
await noa.access.grant({ subject: user.id, resource: "pro-tier", duration: 30 * DAY });

// Renewing early STACKS onto the time already paid for rather than discarding it.
await noa.access.grant({ subject: user.id, resource: "pro-tier", duration: 30 * DAY, extend: true });

// Refund, chargeback, abuse. The record is kept with `revokedAt` set, not deleted.
await noa.access.revoke(entitlement.id);
```

`check` tells you *why* access was denied, so "your subscription expired" and "this is paid content" can render differently instead of collapsing into one 402:

```ts
const { allowed, reason, entitlement } = await noa.checkAccess(user.id, "pro-tier");
// reason: "not_granted" | "expired" | "revoked"
```

Payments confirmed through the engine grant with `extend: true` automatically, so a user who renews before their current period ends keeps the remaining time.

### Crypto rails

Etherfuse, Koywe and Abroad are bundled, but they are **crypto ramps, not payment processors**: their charge is inseparable from a crypto purchase. They price the order themselves, require a destination wallet, and the money reaches *that wallet* rather than a merchant account. For a plain paywall charge, use Mercado Pago or your own rail via `CustomProvider`.

When you do want one, pass `crypto.destinationAddress` — the engine takes the rail's own binding quote and passes it back at charge creation, so the buyer is charged the price they were shown:

```ts
const payment = await noa.payments!.createPayment({
  provider: "abroad",
  amount: 100,
  currency: FiatCurrency.BRL,
  crypto: { destinationAddress: "USER_STELLAR_ADDRESS", asset: Asset.USDC },
});

payment.quote; // { providerQuoteId, fiatAmount, cryptoAmount, fee, spread: 0, ... }
```

`spread` is always `0` and `rate` always equals `effectiveRate`: the rail quotes one all-in price and this library adds nothing on top. There is no rate oracle anywhere in it.

Omitting `crypto.destinationAddress` for one of these rails throws, naming what's missing — it never fabricates a wallet.

## Etherfuse

`noa.etherfuse` is a full ramp client for the [Etherfuse](https://docs.etherfuse.com) API (BRL·PIX and MXN·SPEI against Solana, Stellar, Base, Polygon, Monad). It's a crypto ramp, not a paywall rail — it sells tokenized stablebonds to a wallet rather than collecting fiat for you — so it's used directly rather than through `noa.payments` (see [Crypto rails](#crypto-rails) above):

```ts
const noa = new NoaClient({ etherfuse: { apiKey: "YOUR_ETHERFUSE_API_KEY", environment: "sandbox" } });

const quote = await noa.etherfuse!.quotes.create({ /* ... */ });
const receipt = await quote.createOrder({ bankAccountId: "...", publicKey: "WALLET" });
const qr = receipt.createPixQr();
```

**Don't hardcode the target asset.** Etherfuse's onramp delivers one of its own tokenized stablebonds (CETES for MXN, TESOURO for BRL), not raw USDC, and which mint is "active" for a given chain rotates over time. Resolve it live instead:

```ts
const catalog = await noa.etherfuse!.lookup.stablebonds(); // public, no API key needed
```

Etherfuse webhook verification (Node-only) lives in the `noa-pay/webhooks` subpath. See [`examples/etherfuse/quickstart.ts`](./examples/etherfuse/quickstart.ts) for a minimal single-chain run, or [`examples/etherfuse/full-flow.ts`](./examples/etherfuse/full-flow.ts) for the complete flow across every supported chain, including automatic Stellar trustline setup.

## Koywe

`noa.koywe` is a dependency-free client for the [Koywe](https://docs-crypto.koywe.com) ramp API (ARS/CLP/MXN/COP/PEN/BRL ↔ USDC on Stellar). Like Etherfuse, Koywe delivers USDC directly to a Stellar address as part of the order, so it's used directly rather than through `noa.payments`:

```ts
import { NoaClient, FiatCurrency, Country } from "noa-pay";

const noa = new NoaClient({
  koywe: {
    clientId: "YOUR_KOYWE_CLIENT_ID",
    secret: "YOUR_KOYWE_SECRET",
    environment: "sandbox", // or "production" — picks the matching base URL
    usdcIssuer: "YOUR_USDC_ISSUER_ADDRESS",
  },
});

// On-ramp: ARS -> USDC on Stellar
const providers = await noa.koywe!.getPaymentProviders(FiatCurrency.ARS); // WIREAR (CVU), QRI-AR (QR)...
providers[0].deposit?.cvu;   // WIREAR: CVU/alias to transfer to — static per payment method, read it before creating the order
const quote = await noa.koywe!.getQuote({ ramp: "onramp", fiatCurrency: FiatCurrency.ARS, amount: "10000", paymentMethodId: providers[0].id });
const order = await noa.koywe!.createOnRampOrder({ quoteId: quote.id, stellarAddress: "USER_STELLAR_ADDRESS" });

order.interactiveUrl;    // checkout/status URL, returned for every rail (WIREAR, QRI, Khipu...)

// Off-ramp: USDC -> ARS to a registered bank account
const account = await noa.koywe!.createBankAccount({ email, accountNumber, countryCode: Country.AR, currencySymbol: FiatCurrency.ARS });
const offQuote = await noa.koywe!.getQuote({ ramp: "offramp", fiatCurrency: FiatCurrency.ARS, amount: "100" });
const offOrder = await noa.koywe!.createOffRampOrder({ quoteId: offQuote.id, bankAccountId: account.id });
// user sends USDC to the client's deposit address for that symbol, then:
const depositAddress = await noa.koywe!.getClientAddress();
await noa.koywe!.submitTxHash(offOrder.id, stellarTxHash);
```

Stellar addresses are validated locally (a from-scratch `StrKey` check — no `@stellar/stellar-sdk` dependency) before ever reaching the API. Poll orders with `noa.koywe!.getOrder(id)` (or `getOrderByExternalId` after a hosted redirect); delegated KYC lives in `createAccount` + `checkAccount`.

## SEP-1 / SEP-10 / SEP-24

`noa.sep` is always available, even with an empty `NoaClient` config — composable, framework-agnostic functions for the Stellar Ecosystem Proposals that cover discovery → authentication → the hosted deposit/withdraw flow. Not tied to Koywe or Etherfuse — point them at any anchor's domain (a reference [test anchor](https://testanchor.stellar.org), Vibrant, Settle, your own SEP-24 server...):

```ts
import { NoaClient, Asset } from "noa-pay";

const noa = new NoaClient({}); // no providers needed — noa.sep still works

// 1. SEP-1: discover the anchor's endpoints.
const toml = await noa.sep.fetchStellarToml("testanchor.stellar.org");

// 2. SEP-10: prove control of the account. The library never touches private
//    keys — bring your own signer (a server-side Keypair, Freighter...).
const jwt = await noa.sep.authenticateSep10({
  webAuthEndpoint: toml.WEB_AUTH_ENDPOINT,
  account: "USER_STELLAR_ADDRESS",
  sign: (challengeXdr, networkPassphrase) => myWallet.signTransaction(challengeXdr, networkPassphrase),
});

// 3. SEP-24: kick off a deposit; open `url` for the user's hosted KYC/amount entry.
const { url, id } = await noa.sep.startDeposit({
  transferServer: toml.TRANSFER_SERVER_SEP0024,
  jwt,
  assetCode: Asset.USDC,
  account: "USER_STELLAR_ADDRESS",
});

// 4. Poll until it settles.
const tx = await noa.sep.getSep24Transaction({ transferServer: toml.TRANSFER_SERVER_SEP0024, jwt, id });
tx.status; // "completed" | "pending_user_transfer_start" | ... — see SEP24_TERMINAL_STATUSES
```

`startWithdraw` mirrors `startDeposit` for the Stellar → fiat direction. This covers SEP-1/10/24 (anchor discovery, auth, and the interactive flow that most anchors and wallets build against) — SEP-6/12/31/38 (programmatic transfers, dedicated KYC, direct fiat payments, and quotes) aren't implemented yet.

## Custom providers

Wrap any payment API into a fully working provider — payment links, QRs, status normalization and webhooks included — without implementing `PaymentProvider` by hand. Pass it to `NoaClient` via `customProviders`, alongside (or instead of) `mercadopago`:

```ts
import { createCustomProvider, FiatCurrency } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: [FiatCurrency.ARS],

  // Raw API calls — return the provider response as-is.
  createCharge: (req) => acmeApi.post("/charges", { amount: req.amount, ref: req.reference }),
  getCharge: (id) => acmeApi.get(`/charges/${id}`),
  createPayout: (req) => acmeApi.post("/payouts", req), // optional

  // Map provider statuses onto: pending | approved | rejected | refunded | canceled | expired.
  // A big alias table is built in ("paid"/"succeeded" → approved, ...); unknown statuses
  // resolve to "pending" — never to a false approval.
  statusMap: { ok_dale: "approved" },

  // Webhooks: HMAC-SHA256 out of the box, or bring your own verify/parse.
  webhook: {
    hmac: { secret: "YOUR_ACME_WEBHOOK_SECRET", header: "x-acme-signature" },
    chargeIdPaths: ["data.id"], // where the payment id lives (this is the default)
  },
});

const noa = new NoaClient({ customProviders: [acme] });
```

Common response fields (`checkout_url`, `init_point`, `payment_url`, `qr_code`, `qr_code_base64`, `transaction_amount`, `external_reference`, nested `data`/`payment` objects...) are auto-mapped. For unusual shapes, take full control with `adapt`:

```ts
createCustomProvider({
  // ...
  adapt: {
    charge: (raw) => ({ id: raw.tx.id, link: raw.tx.hosted_page }),
    chargeState: (raw) => ({ status: raw.tx.phase, amount: raw.tx.cents / 100 }),
  },
});
```

Whatever the adapters return is still normalized and validated (a charge without a link/QR/deposit fails fast at creation), so `noa.payments!.handleWebhook` and `payment.charge.link` behave identically across built-in and custom providers.

## Emitting your own webhooks

Get notified on your backend(s) whenever a payment moves — pass `webhooks` to `NoaClient`:

```ts
const noa = new NoaClient({
  mercadopago: { accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", sandbox: true },
  webhooks: {
    endpoints: [{ url: "https://myapp.com/hooks/noa", secret: "YOUR_OUTGOING_WEBHOOK_SECRET" }],
  },
});
```

Every delivery is signed (`x-noa-signature: t=...,v1=...`). Verify it on the receiving end:

```ts
import { verifyNoaSignature } from "noa-pay";

const ok = await verifyNoaSignature(rawBody, req.get("x-noa-signature"), secret);
```

Events: `payment.created`, `payment.paid`, `payment.rejected`, `payment.mismatch`, `payment.canceled`, `access.granted`.

## Persistence

By default `noa.payments` keeps payments in memory and `noa.access` keeps entitlements in memory — fine for dev, but a restart loses every in-flight payment *and* everyone's access. In production, implement the small `PaymentStore` (5 methods) and `AccessStore` (4 methods) interfaces over your database:

```ts
const noa = new NoaClient({
  mercadopago: { /* ... */ },
  store: new MyPostgresPaymentStore(),
  accessStore: new MyPostgresAccessStore(),
});
```

## Safety model

- Webhook bodies are never trusted: the engine re-reads the payment from the provider API before unlocking anything.
- The paid amount must match what was charged (± `defaults.amountTolerance`), or nothing unlocks — a user can't buy a subscription for one cent.
- Duplicate webhooks are idempotent — a payment grants access exactly once.
- A payment that reaches `paid` but whose grant fails stays `paid` with no `entitlementId`, and the failure is emitted rather than thrown: the money is already taken and the webhook still has to be acknowledged, so the gap is visible and retryable with `noa.access.grant(...)` instead of making the provider retry forever.
- The library never reads `process.env` or any config file on its own; every credential is an explicit constructor parameter.

## Standalone PIX QR codes

Generate and parse PIX BR Codes (EMV "copia e cola") without any API — no `NoaClient` needed, this one's a plain utility:

```ts
import { Pix } from "noa-pay";

const qr = Pix.create({
  pixKey: "payments@mycompany.com.br",
  merchantName: "My Company",
  merchantCity: "Sao Paulo",
  amount: 99.9,
});

await qr.toDataURL(); // PNG data URL for <img src>
qr.toString();        // "copia e cola" payload
Pix.parse("00020126..."); // decode + validate any BR Code
```

## Standard identifiers: Chain, Asset, FiatCurrency, Country

Every provider/client in this library shares one set of identifiers instead of scattering raw string literals — `Chain.Stellar` instead of `"stellar"`, `Asset.USDC` instead of `"USDC"`. A typo becomes a compile error instead of a silent 404:

```ts
import { Chain, Asset, FiatCurrency, Country } from "noa-pay";

Chain.Stellar;       // "stellar" — also: Solana, Base, Polygon, Monad
Asset.USDC;          // "USDC" — also: USDT, DAI, BTC, ETH, SOL, XLM, and Etherfuse's
                     // own stablebonds: CETES, TESOURO, CARN, JOGO
FiatCurrency.ARS;    // "ARS" — also: BRL, MXN, CLP, COP, PEN, UYU
Country.AR;          // "AR" — also: BR, MX, CL, CO, PE, UY
```

Each is a frozen const object that also works as a type (`function f(c: Chain) {}` and `f(Chain.Stellar)` both type-check) — a `Chain` **is** the string `"stellar"` at runtime, so this is purely a typed front door: existing code that already passes plain strings keeps working unchanged. Stablebond addresses (which mint on which chain) are deliberately **not** baked into `Asset` — resolve those at runtime from `noa.etherfuse!.lookup.stablebonds()`, never hardcode them (see [Etherfuse](#etherfuse) above).

## Using the pieces directly

`NoaClient` is the recommended entry point, but every piece it wires up is also a plain, independently importable class/function, for when you'd rather not go through the unified client — a library embedding just the PIX QR engine, or a service that only ever talks to one provider:

```ts
import { NoaPay, AccessManager, MercadoPagoProvider, EtherfuseClient, KoyweClient, fetchStellarToml } from "noa-pay";
```

`NoaClient` itself is a thin composition layer over exactly these — `new NoaClient({ mercadopago })` and `new NoaPay({ providers: [new MercadoPagoProvider(mercadopago)] })` end up equivalent. Everything documented above under each provider's `noa.X` still applies one-for-one to the class directly (`new MercadoPagoProvider(...)` has the exact same `createPaymentLink`/`createPixCharge`/etc. as `noa.mercadopago`).

## Errors

| Error | Meaning |
|---|---|
| `ProviderError` | A provider API call failed (`.provider`, `.status`, `.body`) |
| `PaymentError` | A payment couldn't be created, found or transitioned |
| `AccessError` | An entitlement couldn't be granted, found or revoked |
| `WebhookSignatureError` | Invalid webhook signature |
| `NoaError` | Base class for all of the above |
| `KoyweError` | A Koywe API call failed (`.code`, `.statusCode`) |
| `SepError` | A SEP-1/10/24 call failed (`.sep`, `.statusCode`) |

## Examples

Every example in [`examples/`](./examples) is standalone and runnable — the snippets throughout this README are excerpts of these files. They're organized one folder per provider:

```
examples/
├── quickstart.ts                        full NoaClient paywall, one file
├── all-flows.ts                         runs everything below, one after another (npm run flow:all)
├── mercadopago/
│   ├── payment-link.ts                  npm run flow:mercadopago:link
│   ├── pix.ts                           npm run flow:mercadopago:pix
│   ├── paywall-demo.ts                  npm run demo — simulated webhook → automatic unlock
│   ├── demo-ui.tsx                      npm run demo:ui — paywalled magazine at localhost:4000
│   ├── confirm-order-on-return.ts       fallback for when the webhook is slow/unreachable
│   └── webhook-server.ts                minimal Node webhook receiver
├── etherfuse/
│   ├── quickstart.ts                    npm run flow:etherfuse:quickstart — single chain, minimal
│   ├── full-flow.ts                     npm run flow — every supported chain + trustlines
│   └── webhook-server.ts                Express webhook receiver (illustrative)
├── koywe/
│   └── full-flow.ts                     npm run flow:koywe — on-ramp + off-ramp + KYC
├── sep/
│   └── full-flow.ts                     npm run flow:sep — SEP-1/10/24 against the public test anchor
└── frontend/
    └── pix-qr.tsx                       React PIX QR + rate display (illustrative)
```

```bash
npm run demo                    # paywall demo: simulated webhook → automatic unlock
npm run demo:ui                 # the same, as a paywalled magazine at http://localhost:4000
npm run flow:mercadopago:link   # Mercado Pago payment link
npm run flow:mercadopago:pix    # Mercado Pago PIX (needs a real production BRL account)
npm run flow                    # Etherfuse, every supported chain
npm run flow:etherfuse:quickstart # Etherfuse, single chain, minimal
npm run flow:koywe              # Koywe on-ramp + off-ramp + KYC
npm run flow:sep                # SEP-1/10/24 against the public test anchor
npm run flow:all                # everything above, one after another
```

These example scripts read per-country/per-provider env vars from `.env` (`MP_AR_ACCESS_TOKEN`/`MP_BR_ACCESS_TOKEN`, `ETHERFUSE_API_KEY`, `KOYWE_CLIENT_ID`/`KOYWE_SECRET`, ...) purely so they're runnable without editing code — that's the scripts calling `process.env.X` themselves and passing it to `NoaClient`, same as the Configuration section above. See `.env.example` for the full list.

## Scripts

```bash
npm run build      # tsup → dist/ (ESM + CJS + .d.ts)
npm run typecheck  # tsc --noEmit
npm test           # vitest
```

## License

MIT
