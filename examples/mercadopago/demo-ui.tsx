/**
 * Local demo UI: a small paywalled magazine. Three articles sit behind a
 * paywall; you pay one with Mercado Pago and watch it unlock, then watch the
 * access expire, renew and get revoked — all in the browser.
 *
 *   npm run demo:ui   → open http://localhost:4000  (override with PORT)
 *
 * The point is to make the paywall *visible*: the same article renders locked
 * or unlocked depending only on what `noa.hasAccess(reader, articleId)` says,
 * and every button on the page moves that one answer. Nothing about the
 * unlock is faked — the page never marks anything as paid itself. It calls
 * the same `handleWebhook`/`confirmPayment` pipeline a production integration
 * calls, and the article stays locked until that pipeline says otherwise.
 *
 * NO CREDENTIALS NEEDED. By default this runs against the local Mercado Pago
 * simulator (examples/helpers/mock-mercadopago.ts) — in-memory, no network.
 * The "Simulate payment" buttons build a webhook signed with the same HMAC
 * scheme real Mercado Pago uses and feed it to `handleWebhook`, so everything
 * past the HTTP layer is the real pipeline: signature check, re-reading the
 * payment, amount reconciliation, granting the entitlement.
 *
 * WITH A REAL TOKEN. Set `MP_AR_ACCESS_TOKEN` (and optionally
 * `MP_AR_WEBHOOK_SECRET`) in `.env` and this talks to the real Mercado Pago
 * sandbox instead. In that mode the simulate buttons DISAPPEAR — there is no
 * honest way to fake someone paying a real charge, so the page falls back to
 * polling `/api/status`, which asks Mercado Pago and unlocks only if somebody
 * actually paid. `sandbox: true` is hardcoded: this demo can never place a
 * real, chargeable preference.
 *
 * The UI is server-rendered with `react-dom/server` from the real
 * `noa-pay/react` components (`ReceivePayment`, `PaymentConfirmation`,
 * `QRCode`) fed by the `noa-pay/react/server` mappers — same path an app
 * using this library would take. There's no client-side React: fragments are
 * swapped in over `fetch`, and the couple of components that expect click
 * handlers expose `data-noa-action` attributes a delegated listener picks up.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import "dotenv/config";
import { renderToStaticMarkup } from "react-dom/server";
import { NoaPay, MercadoPagoProvider, FiatCurrency, type PaymentData } from "../../src/index";
import type { Entitlement } from "../../src/index";
import { ReceivePayment, PaymentConfirmation } from "../../src/react";
import { chargeToQrProps, paymentToDetailRows, renderQrDataUrl } from "../../src/react/server";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";

const PORT = process.env.PORT ? Number(process.env.PORT) : 4000;
const WEBHOOK_SECRET = process.env.MP_AR_WEBHOOK_SECRET || "demo-mp-secret";
// `|| undefined`, not `?.trim()` alone: `.env` files routinely carry
// `MP_AR_ACCESS_TOKEN=""`, and an empty string would sail past `??` below and
// reach the provider as a blank token.
const REAL_TOKEN = process.env.MP_AR_ACCESS_TOKEN?.trim() || undefined;
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// The content behind the paywall
// ---------------------------------------------------------------------------

interface Resource {
  id: string;
  title: string;
  teaser: string;
  body: string;
  price: number;
  /** How long access lasts once paid. Omit for a permanent unlock. */
  duration?: number;
  durationLabel: string;
}

const RESOURCES: Resource[] = [
  {
    id: "article-42",
    title: "The Full Story",
    teaser: "The first two paragraphs are free. The rest is not.",
    body: "You paid for this, so here it is: the entitlement that unlocked this page is a row saying reader X may read article-42 until a given moment. Your route handler asked one question — hasAccess(reader, resource) — and got one boolean back. Everything else in this library exists to make that boolean trustworthy: the webhook signature was verified, the payment was re-read from Mercado Pago rather than trusted from the notification body, and the amount actually paid was reconciled against what was charged before this text became reachable.",
    price: 4500,
    duration: 30 * DAY,
    durationLabel: "30 days",
  },
  {
    id: "course-7",
    title: "Short Course: Webhooks That Don't Lie",
    teaser: "Four lessons on reconciling money you didn't watch arrive.",
    body: "Lesson one: never trust a webhook body. It arrives over the public internet, it can be replayed, and on most rails it can be forged by anyone who guesses your endpoint. Treat it strictly as a hint that something changed, then go read the truth from the provider's API. Lesson two: reconcile the amount. A notification saying 'approved' tells you a payment happened, not that it was YOUR payment for YOUR price. Lesson three: make it idempotent — the same notification will arrive twice. Lesson four: acknowledge fast, or the provider will retry forever and your queue becomes the outage.",
    price: 12000,
    duration: 90 * DAY,
    durationLabel: "90 days",
  },
  {
    id: "archive-pass",
    title: "Archive Pass",
    teaser: "Everything ever published. One payment, no expiry.",
    body: "This one never lapses: it was granted with no duration at all, so the entitlement has no expiresAt and hasAccess keeps answering true indefinitely. Try the Renew button on a perpetual pass — it stays perpetual rather than being downgraded to a fixed window, because extending 'forever' by thirty days is not a thing anyone means to do.",
    price: 60000,
    durationLabel: "forever",
  },
];

const resourceById = (id: string) => RESOURCES.find((r) => r.id === id);

const READERS = ["reader-1", "reader-2"];

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const mock = REAL_TOKEN ? null : createMockMercadoPago({ webhookSecret: WEBHOOK_SECRET });

const pay = new NoaPay({
  providers: [
    new MercadoPagoProvider({
      accessToken: REAL_TOKEN ?? "TEST-demo",
      webhookSecret: WEBHOOK_SECRET,
      // Hardcoded: this demo can never place a real, chargeable preference.
      sandbox: true,
      ...(mock ? { fetch: mock.fetchImpl } : {}),
    }),
  ],
});

const MODE = mock ? "simulator" : "Mercado Pago sandbox";

// ---------------------------------------------------------------------------
// Escaping — everything below is interpolated into HTML
// ---------------------------------------------------------------------------

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ---------------------------------------------------------------------------
// Fragments
// ---------------------------------------------------------------------------

function lockBadge(unlocked: boolean, reason?: string): string {
  if (unlocked) return `<span class="badge unlocked">unlocked</span>`;
  const label = reason === "expired" ? "expired" : reason === "revoked" ? "revoked" : "locked";
  return `<span class="badge ${esc(label)}">${esc(label)}</span>`;
}

async function renderCatalog(reader: string): Promise<string> {
  const items = await Promise.all(
    RESOURCES.map(async (resource) => {
      const { allowed, reason } = await pay.checkAccess(reader, resource.id);
      return `
        <button class="card" data-action="open" data-resource="${esc(resource.id)}">
          <div class="card-head">
            <strong>${esc(resource.title)}</strong>
            ${lockBadge(allowed, reason)}
          </div>
          <p class="muted">${esc(resource.teaser)}</p>
          <div class="price">${formatArs(resource.price)} · ${esc(resource.durationLabel)}</div>
        </button>`;
    }),
  );
  return items.join("");
}

function formatArs(amount: number): string {
  return new Intl.NumberFormat("es-AR", { style: "currency", currency: FiatCurrency.ARS, maximumFractionDigits: 0 }).format(amount);
}

/** The article itself — locked or unlocked, decided ONLY by `hasAccess`. */
async function renderArticle(reader: string, resourceId: string): Promise<string> {
  const resource = resourceById(resourceId);
  if (!resource) return `<p class="muted">No such resource.</p>`;

  const { allowed, reason, entitlement } = await pay.checkAccess(reader, resource.id);

  const until =
    entitlement?.expiresAt !== undefined
      ? `until ${new Date(entitlement.expiresAt).toLocaleString()}`
      : entitlement
        ? "with no expiry"
        : "";

  if (allowed) {
    return `
      <article>
        <h2>${esc(resource.title)} ${lockBadge(true)}</h2>
        <p class="muted">${esc(resource.teaser)}</p>
        <p class="body">${esc(resource.body)}</p>
        <p class="muted small">Access granted ${esc(until)}.</p>
      </article>`;
  }

  const denial =
    reason === "expired"
      ? `Your access to this ran out${entitlement?.expiresAt ? ` on ${new Date(entitlement.expiresAt).toLocaleString()}` : ""}.`
      : reason === "revoked"
        ? "Your access to this was revoked."
        : "";

  return `
    <article>
      <h2>${esc(resource.title)} ${lockBadge(false, reason)}</h2>
      <p class="muted">${esc(resource.teaser)}</p>
      <div class="locked">
        <p class="body blurred">${esc(resource.body.slice(0, 320))}…</p>
        <div class="gate">
          ${denial ? `<p class="denial">${esc(denial)}</p>` : ""}
          <p><strong>${formatArs(resource.price)}</strong> · unlocks for ${esc(resource.durationLabel)}</p>
          <button class="primary" data-action="pay" data-resource="${esc(resource.id)}">Unlock with Mercado Pago</button>
        </div>
      </div>
    </article>`;
}

/** The pay step, built from the real `ReceivePayment` screen. */
async function renderCheckout(payment: PaymentData, resource: Resource): Promise<string> {
  // A payment link has no native QR, and `<QRCode value>` renders in a
  // `useEffect` — which never runs on a page rendered with
  // renderToStaticMarkup and no hydration, leaving an empty grey square. So
  // the link's QR is rendered here, server-side, and passed as `src`.
  const nativeQr = await chargeToQrProps(payment.charge, { width: 240 });
  const linkQr = !nativeQr && payment.charge?.link ? { src: await renderQrDataUrl(payment.charge.link, { width: 240 }) } : undefined;
  const screen = renderToStaticMarkup(
    <ReceivePayment
      title={`Unlock “${resource.title}”`}
      amount={formatArs(payment.amount)}
      statusLabel="Waiting for payment"
      statusColor="#F59E0B"
      qr={nativeQr ?? linkQr}
      qrIsPaymentLink={!!linkQr}
      paymentLink={payment.charge?.link}
      rows={[
        { label: "Payment ID", value: payment.id, copyable: true },
        { label: "Unlocks", value: resource.id },
        { label: "Access", value: resource.durationLabel },
      ]}
    />,
  );

  const controls = mock
    ? `<div class="row">
         <button class="primary" data-action="simulate" data-payment="${esc(payment.id)}">Simulate payment</button>
         <button class="ghost" data-action="underpay" data-payment="${esc(payment.id)}">Simulate paying half</button>
       </div>
       <p class="muted small">Both build a webhook signed the way Mercado Pago signs one. The half payment is reconciled against what was charged and unlocks nothing.</p>`
    : `<p class="muted small" data-poll="${esc(payment.id)}">Waiting for Mercado Pago… this page asks every 5s and unlocks only once the payment really lands.</p>`;

  return `<div class="checkout">${screen}${controls}
    <button class="ghost" data-action="open" data-resource="${esc(resource.id)}">Back to the article</button></div>`;
}

/** The receipt, built from the real `PaymentConfirmation` screen. */
function renderReceipt(payment: PaymentData, resource: Resource, entitlement?: Entitlement): string {
  const rows = paymentToDetailRows(payment, { accessExpiresAt: entitlement?.expiresAt });
  return `<div class="checkout">${renderToStaticMarkup(
    <PaymentConfirmation
      itemTitle={resource.title}
      itemSubtitle={`Unlocked for ${resource.durationLabel}`}
      rows={rows}
    />,
  )}
    <button class="primary" data-action="open" data-resource="${esc(resource.id)}">Read it now</button></div>`;
}

async function renderAccessPanel(reader: string): Promise<string> {
  const entitlements = await pay.access.list(reader);
  if (entitlements.length === 0) {
    return `<p class="muted small">No access yet. Pay for something and it shows up here.</p>`;
  }
  const now = Date.now();
  const rows = entitlements.map((e) => {
    const live = e.revokedAt === undefined && (e.expiresAt === undefined || e.expiresAt > now);
    const state = e.revokedAt !== undefined ? "revoked" : e.expiresAt === undefined ? "perpetual" : live ? "active" : "expired";
    const when = e.expiresAt === undefined ? "no expiry" : new Date(e.expiresAt).toLocaleString();
    return `
      <li>
        <div>
          <strong>${esc(resourceById(e.resource)?.title ?? e.resource)}</strong>
          <span class="badge ${esc(state)}">${esc(state)}</span>
          <div class="muted small">${esc(when)}</div>
        </div>
        <div class="row">
          <button class="ghost small" data-action="renew" data-resource="${esc(e.resource)}">Renew</button>
          ${live ? `<button class="ghost small" data-action="revoke" data-entitlement="${esc(e.id)}">Revoke</button>` : ""}
        </div>
      </li>`;
  });
  return `<ul class="entitlements">${rows.join("")}</ul>`;
}

/** Everything that can change after an action, in one response. */
async function appState(reader: string, resourceId?: string, main?: string): Promise<Record<string, string>> {
  return {
    catalog: await renderCatalog(reader),
    access: await renderAccessPanel(reader),
    main: main ?? (resourceId ? await renderArticle(reader, resourceId) : welcome()),
  };
}

function welcome(): string {
  return `<article>
    <h2>A paywalled magazine</h2>
    <p class="body">Pick an article. It renders locked or unlocked based on one call — <code>noa.hasAccess(reader, articleId)</code> — and nothing on this page can unlock it except a payment that actually reconciles.</p>
    <p class="muted small">Running against: <strong>${esc(MODE)}</strong>. ${
      mock
        ? "No credentials needed; payments are simulated locally but the confirmation pipeline is real."
        : "Real Mercado Pago sandbox — the simulate buttons are gone, since faking a real charge would be a lie."
    }</p>
  </article>`;
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------

const PAGE = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NOA Pay — paywall demo</title>
<style>
  :root { --bg:#0B0E14; --panel:#151A23; --line:#232A36; --fg:#E6EAF2; --muted:#8B97AC; --accent:#3B82F6; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  header { padding:20px 24px; border-bottom:1px solid var(--line); display:flex; gap:16px; align-items:center; flex-wrap:wrap; }
  h1 { font-size:17px; margin:0; letter-spacing:-.01em; }
  main { display:grid; grid-template-columns:280px 1fr 300px; gap:24px; padding:24px; align-items:start; }
  @media (max-width:1000px) { main { grid-template-columns:1fr; } }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:16px; }
  h3 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 12px; }
  .card { display:block; width:100%; text-align:left; background:transparent; color:inherit; border:1px solid var(--line); border-radius:12px; padding:12px; margin-bottom:10px; cursor:pointer; font:inherit; }
  .card:hover { border-color:var(--accent); }
  .card-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .badge { font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid var(--line); color:var(--muted); }
  .badge.unlocked, .badge.active, .badge.perpetual { color:#4ADE80; border-color:#1B4332; }
  .badge.expired, .badge.revoked { color:#F87171; border-color:#4C1D24; }
  .muted { color:var(--muted); } .small { font-size:12px; }
  .price { font-size:12px; color:var(--muted); margin-top:6px; }
  .body { white-space:pre-wrap; }
  .blurred { filter:blur(4px); user-select:none; pointer-events:none; opacity:.55; }
  .locked { position:relative; }
  .gate { margin-top:-40px; position:relative; background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:20px; text-align:center; }
  .denial { color:#F87171; margin-top:0; }
  button.primary { background:var(--accent); color:#fff; border:0; border-radius:10px; padding:10px 16px; font:inherit; cursor:pointer; }
  button.ghost { background:transparent; color:var(--fg); border:1px solid var(--line); border-radius:10px; padding:9px 14px; font:inherit; cursor:pointer; }
  button.ghost.small { padding:4px 10px; font-size:12px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:12px; }
  .entitlements { list-style:none; margin:0; padding:0; }
  .entitlements li { display:flex; justify-content:space-between; gap:10px; padding:10px 0; border-bottom:1px solid var(--line); }
  .entitlements li:last-child { border-bottom:0; }
  select { background:var(--panel); color:var(--fg); border:1px solid var(--line); border-radius:8px; padding:6px 10px; font:inherit; }
  .checkout { max-width:520px; }
  code { background:var(--panel); padding:1px 5px; border-radius:5px; }
  .flash { margin-left:auto; font-size:12px; color:var(--muted); }
</style>
</head><body>
<header>
  <h1>NOA Pay — paywall demo</h1>
  <label class="muted small">Reader
    <select id="reader">${READERS.map((r) => `<option value="${r}">${r}</option>`).join("")}</select>
  </label>
  <span class="flash" id="flash">${esc(MODE)}</span>
</header>
<main>
  <section class="panel"><h3>Catalog</h3><div id="catalog"></div></section>
  <section class="panel" id="main"></section>
  <section class="panel"><h3>Access</h3><div id="access"></div></section>
</main>
<script>
const reader = () => document.getElementById("reader").value;
const flash = (msg) => { document.getElementById("flash").textContent = msg; };
function apply(state) {
  for (const [id, html] of Object.entries(state)) {
    const el = document.getElementById(id);
    if (el && html != null) el.innerHTML = html;
  }
  schedulePoll();
}
async function call(path, params) {
  const url = new URL(path, location.origin);
  url.searchParams.set("reader", reader());
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  const res = await fetch(url, { method: "POST" });
  const data = await res.json();
  if (data.flash) flash(data.flash);
  apply(data);
}
document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-action]");
  if (el) {
    const a = el.dataset.action;
    if (a === "open") return call("/api/article", { resource: el.dataset.resource });
    if (a === "pay") return call("/api/pay", { resource: el.dataset.resource });
    if (a === "simulate") return call("/api/simulate", { payment: el.dataset.payment });
    if (a === "underpay") return call("/api/simulate", { payment: el.dataset.payment, half: "1" });
    if (a === "renew") return call("/api/renew", { resource: el.dataset.resource });
    if (a === "revoke") return call("/api/revoke", { entitlement: el.dataset.entitlement });
  }
  // Components rendered without hydration expose their actions this way.
  const noa = event.target.closest("[data-noa-action]");
  if (noa) {
    if (noa.dataset.noaAction === "print") window.print();
    if (noa.dataset.noaAction === "share" && navigator.share) navigator.share({ text: noa.dataset.shareText });
  }
});
document.getElementById("reader").addEventListener("change", () => call("/api/article", {}));
let pollTimer;
function schedulePoll() {
  clearTimeout(pollTimer);
  const el = document.querySelector("[data-poll]");
  if (!el) return;
  pollTimer = setTimeout(() => call("/api/status", { payment: el.dataset.poll }), 5000);
}
call("/api/article", {});
</script>
</body></html>`;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Payments this demo created, so a confirmation can find its resource again. */
const resourceByPayment = new Map<string, string>();

async function handleApi(pathname: string, params: URLSearchParams): Promise<Record<string, unknown>> {
  const reader = READERS.includes(params.get("reader") ?? "") ? params.get("reader")! : READERS[0]!;

  if (pathname === "/api/article") {
    const resourceId = params.get("resource") ?? undefined;
    return appState(reader, resourceId);
  }

  if (pathname === "/api/pay") {
    const resource = resourceById(params.get("resource") ?? "");
    if (!resource) return { flash: "Unknown resource" };
    const payment = await pay.createPayment({
      provider: "mercadopago",
      amount: resource.price,
      currency: FiatCurrency.ARS,
      subject: reader,
      resource: resource.id,
      accessDuration: resource.duration,
      method: "link",
      description: `Unlock: ${resource.title}`,
    });
    resourceByPayment.set(payment.id, resource.id);
    return { ...(await appState(reader, undefined, await renderCheckout(payment, resource))), flash: `Payment ${payment.id.slice(0, 8)}… created` };
  }

  if (pathname === "/api/simulate" || pathname === "/api/status") {
    const paymentId = params.get("payment") ?? "";
    const payment = await pay.getPayment(paymentId);
    const resource = resourceById(resourceByPayment.get(paymentId) ?? "");
    if (!payment || !resource) return { flash: "Unknown payment" };

    let outcome: string;
    if (pathname === "/api/simulate") {
      if (!mock) return { flash: "Simulation is off when a real token is configured" };
      const half = params.get("half") === "1";
      // A webhook signed exactly the way Mercado Pago signs one — the demo
      // fakes the PAYMENT, never the confirmation.
      const request = mock.pay(payment.charge!.id, half ? { amount: Math.round(payment.amount / 2) } : undefined);
      outcome = (await pay.handleWebhook("mercadopago", request)).outcome;
    } else {
      outcome = (await pay.confirmPayment(paymentId)).outcome;
    }

    const settled = await pay.getPayment(paymentId);
    if (settled?.status === "paid") {
      const entitlement = (await pay.checkAccess(reader, resource.id)).entitlement;
      return {
        ...(await appState(reader, undefined, renderReceipt(settled, resource, entitlement))),
        flash: `${outcome} — unlocked`,
      };
    }
    return {
      ...(await appState(reader, undefined, await renderCheckout(settled ?? payment, resource))),
      flash: outcome === "amount_mismatch" ? "amount_mismatch — nothing unlocked" : outcome,
    };
  }

  if (pathname === "/api/renew") {
    const resource = resourceById(params.get("resource") ?? "");
    if (!resource) return { flash: "Unknown resource" };
    const entitlement = await pay.access.grant({
      subject: reader,
      resource: resource.id,
      duration: resource.duration,
      extend: true,
    });
    return {
      ...(await appState(reader, resource.id)),
      flash: entitlement.expiresAt ? `Renewed until ${new Date(entitlement.expiresAt).toLocaleString()}` : "Still perpetual",
    };
  }

  if (pathname === "/api/revoke") {
    await pay.access.revoke(params.get("entitlement") ?? "");
    return { ...(await appState(reader)), flash: "Revoked" };
  }

  return { flash: "Unknown endpoint" };
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    return;
  }

  // Real Mercado Pago deliveries, when this is running against a real token
  // and something can reach it (a tunnel). Same handler as production.
  if (req.method === "POST" && url.pathname === "/webhooks/mercadopago") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const result = await pay.handleWebhook("mercadopago", { body, headers: req.headers, url: req.url });
      console.log("webhook:", result.outcome);
      res.writeHead(result.status).end();
    });
    return;
  }

  if (req.method === "POST" && url.pathname.startsWith("/api/")) {
    try {
      const data = await handleApi(url.pathname, url.searchParams);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    } catch (error) {
      console.error(error);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ flash: String(error) }));
    }
    return;
  }

  res.writeHead(404).end();
});

server.listen(PORT, () => {
  console.log(`\n  NOA Pay paywall demo → http://localhost:${PORT}`);
  console.log(`  Mode: ${MODE}${mock ? " (no credentials needed)" : " — simulate buttons disabled"}\n`);
});
