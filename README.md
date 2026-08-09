# noa-pay

A small, provider-agnostic toolkit for **collecting payments** in Latin America. **One client, `NoaPay`**, wires up the rails you use — Mercado Pago checkout links, PIX, in-store QR, USDC on Stellar, or any other processor through `createCustomProvider` — and gives you four calls: create a payment, read its state, handle the webhook, price it in crypto.

That's the whole surface. This library collects money; it never moves funds anywhere afterwards, and it never holds a key.

**Documentation in other languages:** [Español](./readme/README.es.md) · [Português](./readme/README.pt-BR.md)

## Contents

- [Install](#install)
- [Quickstart](#quickstart)
- [The four calls](#the-four-calls)
- [Features](#features)
- [Configuration](#configuration)
- [Try it locally (no credentials needed)](#try-it-locally-no-credentials-needed)
- [Mercado Pago](#mercado-pago)
  - [Sandbox vs. production](#sandbox-vs-production)
  - [Multi-account: one merchant per country](#multi-account-one-merchant-per-country)
  - [Payment links vs. PIX](#payment-links-vs-pix)
  - [Webhook verification](#webhook-verification)
- [Checking whether someone paid](#checking-whether-someone-paid)
- [Getting paid in USDC](#getting-paid-in-usdc)
- [Custom providers](#custom-providers)
- [Emitting your own webhooks](#emitting-your-own-webhooks)
- [Pricing a payment in crypto](#pricing-a-payment-in-crypto)
- [Standalone PIX QR codes](#standalone-pix-qr-codes)
- [React UI kit](#react-ui-kit)
- [Safety model](#safety-model)
- [Standard identifiers: FiatCurrency, Country, Asset](#standard-identifiers-fiatcurrency-country-asset)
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

```ts
import { NoaPay, FiatCurrency } from "noa-pay";

const noa = new NoaPay({
  mercadopago: {
    accessToken: "YOUR_MERCADO_PAGO_ACCESS_TOKEN", // from your Mercado Pago developer panel
    sandbox: true, // see "Sandbox vs. production" below for why this is explicit
  },
});

const payment = await noa.createPayment({
  amount: 5000,
  currency: FiatCurrency.ARS,
  description: "Order #1234",
});

console.log("Pay here:", payment.link);
console.log("Reference:", payment.reference); // yours — this is what webhooks match
```

Run it:

```bash
npx tsx quickstart.ts
```

`payment.link` is a real Checkout Pro URL. `payment.qrImage` is a data URL ready for `<img src>` — always present when there's anything scannable, whether the rail returned a QR of its own (PIX) or the link had to be encoded into one.

## The four calls

```ts
// 1. Get paid
const payment = await noa.createPayment({ amount: 5000, currency: "ARS" });

// 2. Did they pay? (by YOUR reference — works on every rail)
const state = await noa.findPayment(payment.reference);

// 3. The rail says something happened
const result = await noa.handleWebhook({ body: rawBody, headers, query });
if (result.payment?.status === "approved") fulfil(result.payment.reference);

// 4. What is that in USDC? (pricing only — no wallets, no chains)
const quote = await noa.quoteCrypto({ amount: 5000, currency: "ARS", asset: "USDC" });
```

## Features

- **One client.** `NoaPay` builds and holds every rail you configure; `noa.providers` is the list, `noa.providersFor("BRL")` narrows it for a payment-method picker.
- **Mercado Pago**, all seven markets (AR, BR, MX, CL, CO, PE, UY): Checkout Pro payment links, PIX (BRL), in-store dynamic QR, `x-signature` webhook verification, payouts. One instance can hold one merchant account per country.
- **USDC on Stellar** — price a fiat cart in USDC, hand over an address + memo and a scannable SEP-0007 URI, and read whether the transfer landed straight from Horizon. No key, no signing, no SDK.
- **Any other processor** through `createCustomProvider` — you supply the raw API calls, common field aliases (`init_point`, `qr_code`, `transaction_amount`, `external_reference`...) and status strings (`paid`/`succeeded`/`accredited` → `approved`) are mapped for you.
- **Normalized results.** Every rail returns the same `Payment` and `PaymentState`, with `qr`/`qrImage` filled in whether or not the rail has a native QR.
- **Webhooks both ways.** Verify what comes in (never trusting the body for the outcome), and sign and deliver your own `payment.*` events out, with retries.
- **Standalone PIX QR** (BR Code EMV) — build, validate and parse a "copia e cola" with no processor at all.
- **Crypto pricing** via CoinGecko, with your own spread — for listing in fiat and charging in USDC (or the reverse). Pricing only.
- **Presentational React kit** (`noa-pay/react`) with server-side mappers (`noa-pay/react/server`).
- **Isomorphic**, dependency-light (only `qrcode`), fully typed.

## Configuration

```ts
const noa = new NoaPay({
  // Mercado Pago — one account, or one per country (see "Multi-account" below).
  mercadopago: { accessToken: "...", sandbox: true, webhookSecret: "..." },

  // Any other rails.
  providers: [myStripeProvider, myLocalBankProvider],

  // Used when a call doesn't name a rail and more than one is configured.
  defaultProvider: "mercadopago",

  // Crypto pricing. A RateOracle instance, or CoinGecko options.
  oracle: { apiKey: process.env.COINGECKO_API_KEY },
  spread: 0.02, // default margin for quoteCrypto (2%)

  // Your own outgoing webhooks, signed and delivered on every resolved payment.
  webhooks: { endpoints: [{ url: "https://myapp.com/hooks", secret: "..." }] },

  // How references are generated when a request doesn't carry one.
  reference: () => `order-${Date.now()}`,
});
```

Everything is optional. A `NoaPay` with no rails still gives you `quoteCrypto`.

## Try it locally (no credentials needed)

```bash
npm run demo:ui
```

Opens a full merchant checkout at `http://localhost:4000` — cart, payment-method picker, QR/checkout link, live status polling, receipt — built from this SDK and the real `noa-pay/react` components. With an empty `.env.test` every rail runs on a local in-memory Mercado Pago simulator, so nothing external is called and nothing is charged; fill in a real `MP_*_ACCESS_TOKEN` and that rail talks to Mercado Pago's sandbox for real. See [`.env.test.example`](./.env.test.example).

`npm run demo:ui:prod` is the same demo against `.env.production`, where `MP_SANDBOX="false"` lets it place genuinely chargeable preferences. It never falls back to the simulator — see [`.env.production.example`](./.env.production.example).

## Mercado Pago

### Sandbox vs. production

`sandbox` is an explicit config value, never inferred and never read from an env file:

```ts
new NoaPay({ mercadopago: { accessToken: "...", sandbox: true } });
```

Mercado Pago issues the same `APP_USR-...` token prefix for real merchant accounts **and** for every "usuario de prueba" you create, so the prefix proves nothing. It matters because a sandbox checkout must be opened through `sandbox_init_point` — a production link on test credentials renders an unusable checkout, and vice versa. `noa-pay` picks the right one from this flag.

If you omit it, the provider falls back to detecting a `TEST-...` prefix.

### Multi-account: one merchant per country

Mercado Pago gives you a separate merchant account (and access token) per country. An Argentina token cannot process a Brazil charge. Rather than one client per country, pass them all at once:

```ts
const noa = new NoaPay({
  mercadopago: {
    accounts: {
      ARS: { accessToken: process.env.MP_AR_ACCESS_TOKEN!, webhookSecret: process.env.MP_AR_WEBHOOK_SECRET },
      BRL: { accessToken: process.env.MP_BR_ACCESS_TOKEN!, webhookSecret: process.env.MP_BR_WEBHOOK_SECRET },
    },
  },
});

await noa.createPayment({ amount: 50000, currency: "ARS" }); // → the AR account
await noa.createPayment({ amount: 100, currency: "BRL" });   // → the BR account
```

Each account resolves its own sandbox mode, webhook secret, notification URL and base URL independently.

`getCharge`/`verifyWebhook` don't get a currency hint — Mercado Pago's webhook payload doesn't carry one — so they try every configured account in turn and use whichever recognizes the payment or the signature. That's unambiguous, not a guess: a payment id only exists in its own account, and an HMAC only validates against the secret that produced it.

### Payment links vs. PIX

These are genuinely different rails, so they're different methods:

| | `method: "link"` | `method: "qr"` (BRL) |
|---|---|---|
| Endpoint | Checkout Pro preference | `POST /v1/payments`, `payment_method_id: "pix"` |
| Markets | all seven | Brazil only |
| Sandbox | ✅ works | ❌ production accounts only |
| Result | `payment.link` | `payment.qr` (copia e cola) + `payment.qrImage` |

`method: "auto"` (the default) picks PIX for BRL and a payment link everywhere else.

Mercado Pago grants the direct Payments API scope only to real production accounts, so `noa.mercadopago!.createPixCharge(...)` throws immediately on a sandbox account rather than letting the API fail with a confusing 401.

### Webhook verification

```ts
// Express, Fastify, Next.js, Workers — any transport.
app.post("/webhooks/mercadopago", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const result = await noa.handleWebhook({
      body: req.body.toString("utf8"),
      headers: req.headers,
      url: req.originalUrl,
    });

    if (!result.ignored && result.payment?.status === "approved") {
      await fulfil(result.payment.reference); // make this idempotent — MP retries
    }
    res.sendStatus(200);
  } catch (error) {
    res.sendStatus(error instanceof WebhookSignatureError ? 401 : 500);
  }
});
```

`handleWebhook` verifies the `x-signature` header (`ts=...,v1=...` HMAC-SHA256 over `id:{id};request-id:{req};ts:{ts};`), parses **both** notification formats Mercado Pago sends — Webhooks v2 (`data.id`) and the older IPN (`topic=payment&id=...`, which is what a Checkout Pro `notification_url` actually receives) — resolves `topic=merchant_order` through to the payment that went through, and then **re-fetches that payment from the API**. The body is never trusted for the outcome.

Set `webhookSecret` per account. Without one, verification is disabled — fine for local testing, never for production.

To test the whole path without a public URL:

```ts
const request = await noa.mercadopago!.buildTestWebhook(paymentId);
await noa.handleWebhook(request);
```

## Checking whether someone paid

```ts
const state = await noa.findPayment(payment.reference); // null until someone pays
state?.status; // "pending" | "approved" | "rejected" | "refunded" | "canceled" | "expired"
```

**Use `findPayment(reference)`, not `getPayment(id)`, for hosted checkouts.** A Checkout Pro charge's `id` is a *preference* id; the payment the buyer eventually makes has a completely different id, and `GET /v1/payments/<preferenceId>` always 404s however genuinely they paid. Your `reference` spans both, and it also handles a buyer who retries after a rejection (the approved payment wins over the older ones).

`getPayment(id)` is the right call when you already hold a real provider payment id — from a webhook, say.

The redirect back from a checkout carries `?status=approved&payment_id=...`. Those are query parameters; anyone can type them. Ask the API instead — see [`examples/mercadopago/confirm-order-on-return.ts`](./examples/mercadopago/confirm-order-on-return.ts).

## Getting paid in USDC

`UsdcProvider` is a rail like any other: you list a price in pesos, it quotes that in USDC, hands the payer an address plus a memo, and reads the chain to say whether the transfer landed.

```ts
import { NoaPay, UsdcProvider, CoinGeckoOracle } from "noa-pay";

const noa = new NoaPay({
  providers: [
    new UsdcProvider({
      address: "GA...YOUR_RECEIVING_ACCOUNT", // yours; this never holds a key
      oracle: new CoinGeckoOracle(),
      spread: 0.01,
      currencies: ["ARS", "BRL", "MXN"],
    }),
  ],
});

const payment = await noa.createPayment({ amount: 18000, currency: "ARS" });

payment.deposit;  // { network: "stellar", asset: "USDC", accountNumber, reference, amount: "11.8935574" }
payment.qr;       // web+stellar:pay?destination=…&amount=…&memo=… (SEP-0007)
payment.qrImage;  // the same, rendered — any Stellar wallet can scan it

await noa.findPayment(payment.reference); // "pending" until the transfer lands
```

**The memo is the reference.** Deposits into one shared address are told apart by memo, so the payment's `reference` is sent as a Stellar `MEMO_TEXT` — which caps it at **28 bytes**. A longer reference is rejected at creation rather than silently truncated into a memo that would credit the wrong payment. The generated default (`noa-<time>-<random>`) fits.

**A transfer only counts once it covers what was quoted.** That USDC figure is frozen at creation from a rate that has since moved, so it can't be recomputed later — a partial transfer reads as `pending`, never `approved`. The provider remembers what it quoted in memory, which is enough for one process; wire `expectedAmount` to wherever you persisted the payment so it survives a restart:

```ts
new UsdcProvider({
  address, oracle,
  expectedAmount: async (reference) => (await db.payments.find(reference))?.usdcAmount,
});
```

Asked about a reference neither the lookup nor its own memory knows, it **throws** rather than guessing — reporting `approved` on an unknown expectation would approve a one-cent transfer against a 50,000-peso order.

**No webhooks.** A blockchain doesn't call you, so `handleWebhook` reports `{ ignored: true }` for this rail rather than a signature error for a notification that was never going to arrive. Poll `findPayment` instead.

Defaults are Circle's mainnet USDC on `https://horizon.stellar.org`; pass `issuer`, `horizonUrl`, `assetCode`, `tolerance` (default `0.01` USDC) or `maxPages` (how far back the payment feed is scanned, default 2 pages of 200) to change any of that. `CIRCLE_USDC_ISSUER` and `CIRCLE_USDC_ISSUER_TESTNET` are exported.

## Custom providers

Plug in any processor without implementing the whole `PaymentProvider` interface. You write the API calls; the adapter normalizes everything else.

```ts
import { NoaPay, createCustomProvider } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: ["ARS"],

  createCharge: async (request) => {
    const response = await fetch("https://api.acme.test/charges", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        amount: request.amount,
        currency: request.currency,
        external_reference: request.reference,
      }),
    });
    return response.json(); // raw — the adapter maps it
  },

  getCharge: async (id) => (await fetch(`https://api.acme.test/charges/${id}`)).json(),

  // Optional but recommended: lets `noa.findPayment(reference)` work on this rail.
  findChargeByReference: async (reference) =>
    (await fetch(`https://api.acme.test/charges?ref=${reference}`)).json(),

  // Optional: map non-standard status strings.
  statusMap: { liquidado: "approved" },

  // Optional: webhook verification + parsing.
  webhook: { hmac: { secret: process.env.ACME_SECRET!, header: "x-acme-signature" } },
});

const noa = new NoaPay({ providers: [acme] });
```

Three layers of adaptation, from zero effort to full control:

1. **Auto-mapping** — `init_point`, `checkout_url`, `payment_url`, `qr_code`, `br_code`, `transaction_amount`, `external_reference`, `expires_at`… are picked up automatically, including from common nests (`data`, `payment`, `result`, `point_of_interaction.transaction_data`).
2. **`statusMap`** — merged over a large built-in alias table.
3. **`adapt.*` hooks** — full mappers for unusual shapes; whatever they return is still normalized and validated.

Unknown statuses resolve to `"pending"`, never to a false approval.

## Emitting your own webhooks

```ts
const noa = new NoaPay({
  mercadopago: { accessToken: "...", sandbox: true },
  webhooks: {
    endpoints: [{ url: "https://myapp.com/hooks/noa", secret: "shared-secret", events: ["payment.approved"] }],
  },
});
```

Every payment `handleWebhook` resolves is re-emitted to your endpoints as `payment.<status>`, signed:

```
x-noa-signature: t={unix_seconds},v1={hmac_sha256_hex}
```

over `{t}.{rawBody}`, with exponential-backoff retries. On the receiving end:

```ts
import { verifyNoaSignature } from "noa-pay";

const ok = await verifyNoaSignature(rawBody, req.get("x-noa-signature"), secret);
```

`WebhookEmitter` also works standalone for your own event types.

## Pricing a payment in crypto

For a catalogue listed in fiat that you want to charge (or be paid) in USDC:

```ts
const quote = await noa.quoteCrypto({ amount: 5000, currency: "ARS", asset: "USDC", spread: 0.02 });

quote.rate;          // mid-market, from CoinGecko
quote.effectiveRate; // rate * (1 + spread) — the margin is yours
quote.cryptoAmount;  // what the payer sends
```

Pass `cryptoAmount` instead of `amount` to convert the other way. Rates are cached briefly so a burst of quotes doesn't hit the API on every call, and a key is optional.

This is **pricing only**: no wallet, no chain, no transfer. What you do with `cryptoAmount` is yours.

## Standalone PIX QR codes

No processor, no API key, no backend required:

```ts
import { Pix } from "noa-pay";

const qr = Pix.create({
  pixKey: "payments@mycompany.com.br",
  merchantName: "My Company",
  merchantCity: "Sao Paulo",
  amount: 99.9,
  txid: "ORDER42",
});

qr.toString();     // the "copia e cola" payload
await qr.toDataURL();  // PNG data URL
await qr.toSVG();      // scalable SVG
await qr.toTerminal(); // scannable straight from a CLI

Pix.validate(code); // CRC16 check
Pix.parse(code);    // decode key, name, city, amount, txid
Pix.fromCode(code); // wrap a payload a processor gave you, to render it
```

## React UI kit

```tsx
import { ReceivePayment, PaymentMethodCard, CartItemRow, SummaryRow } from "noa-pay/react";
import { paymentToDetailRows, paymentToQrProps } from "noa-pay/react/server";

// Server: turn SDK responses into plain props.
const rows = paymentToDetailRows(payment);

// Client: pure presentation, no network, no keys.
<ReceivePayment amount="R$ 199,80" qr={{ src: payment.qrImage }} paymentLink={payment.link} rows={rows} />;
```

`noa-pay/react` is client-safe: the components take plain typed props and make no network calls. `noa-pay/react/server` holds the mappers that turn `Payment`, `PaymentState`, `Charge` and `CryptoQuote` into those props, so provider keys stay on the server. Colors come from `--noa-*` CSS custom properties (light-mode fallbacks baked in), so a page that defines dark-mode overrides re-themes the whole kit. English, Spanish and Portuguese microcopy via `locale`.

## Safety model

- **A webhook body is a notification, never a source of truth.** `handleWebhook` verifies the signature, then re-fetches the payment from the provider's API and reports *that*.
- **Bad signatures throw.** `handleWebhook` raises `WebhookSignatureError` rather than returning a falsy field you might forget to check. Pass `{ throwOnInvalid: false }` if you'd rather handle it as a result.
- **Nothing is guessed.** More than one rail configured and none named? That throws. A currency a rail doesn't support? That throws, before the request is sent. An unknown provider status? `"pending"` — never a false approval.
- **Sandbox is explicit**, never inferred from a token prefix that can't tell the two apart.
- **No keys in the browser.** The React kit is presentational; the mappers that touch SDK types live behind `noa-pay/react/server`.

## Standard identifiers: FiatCurrency, Country, Asset

```ts
import { FiatCurrency, Country, Asset, PaymentStatuses } from "noa-pay";

FiatCurrency.ARS; // "ARS"  — the seven Mercado Pago markets
Country.BR;       // "BR"
Asset.USDC;       // "USDC" — for quoteCrypto only
PaymentStatuses.Approved; // "approved"
```

Each is a frozen const object **and**, under the same name, a union type of its values — so `FiatCurrency` works both as a namespace (`FiatCurrency.ARS`) and as a type annotation (`currency: FiatCurrency`). They're plain strings at runtime, so a raw `"ARS"` keeps working; this only adds a typed front door where a typo becomes a compile error instead of a 400.

A custom provider can accept any other code — `currencies: []` means no restriction.

## Errors

Everything inherits from `NoaError`:

| Error | When |
|---|---|
| `ProviderError` | A provider API call failed (carries `provider`, `status`, `body`) |
| `WebhookSignatureError` | An incoming webhook failed verification |
| `OracleError` | The rate oracle couldn't produce a price |
| `PixError` | A PIX payload couldn't be built or parsed |
| `NoaError` | Configuration and usage errors (no provider, ambiguous rail, bad amount…) |

## Examples

| File | What it shows |
|---|---|
| [`examples/quickstart.ts`](./examples/quickstart.ts) | Charge someone, then check whether they paid |
| [`examples/mercadopago/payment-link.ts`](./examples/mercadopago/payment-link.ts) | Checkout Pro link (works in sandbox) |
| [`examples/mercadopago/pix.ts`](./examples/mercadopago/pix.ts) | PIX charge (production account required) |
| [`examples/mercadopago/webhook-server.ts`](./examples/mercadopago/webhook-server.ts) | A real webhook endpoint, plain Node |
| [`examples/mercadopago/confirm-order-on-return.ts`](./examples/mercadopago/confirm-order-on-return.ts) | Confirming on return from checkout, honestly |
| [`examples/mercadopago/demo-ui.tsx`](./examples/mercadopago/demo-ui.tsx) | The full checkout demo (`npm run demo:ui`) |
| [`examples/frontend/pix-qr.tsx`](./examples/frontend/pix-qr.tsx) | Rendering a PIX QR in the browser |

## Scripts

| Script | What it does |
|---|---|
| `npm run build` | Build ESM + CJS + types with tsup |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Run the test suite |
| `npm run quickstart` | The quickstart script |
| `npm run demo:ui` | Checkout demo on `:4000` (simulator by default) |
| `npm run demo:ui:prod` | Checkout demo on `:4001`, against `.env.production` |
| `npm run demo:link` / `demo:pix` | The Mercado Pago rails, individually |
| `npm run demo:webhook` | The webhook server example |
| `npm run demo:return` | Confirm-on-return example |

## License

MIT
