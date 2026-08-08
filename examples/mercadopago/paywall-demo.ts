/**
 * Runnable demo: executes EVERY engine action end to end — including the
 * piece that's hardest to demonstrate with real credentials: a payment being
 * confirmed and automatically unlocking the content it paid for.
 *
 *   npm run demo   (or: npx tsx examples/mercadopago/paywall-demo.ts)
 *
 * A real Mercado Pago payment link/PIX charge only turns "approved" once a
 * human actually pays it — nothing in this repo can automate that safely.
 * This demo uses the local Mercado Pago simulator
 * (examples/helpers/mock-mercadopago.ts) instead: it fakes a payment being
 * approved and returns a **signed webhook request, built exactly the way
 * real Mercado Pago signs one** (same x-signature/HMAC scheme). Feeding that
 * into `pay.handleWebhook(...)` exercises the real, production pipeline end
 * to end — signature verification, re-fetching the payment, amount matching,
 * and granting the entitlement — with nothing mocked past the HTTP layer.
 *
 * No credentials needed; this runs fully offline.
 *
 * Actions covered:
 *   1. Access denied before paying
 *   2. Payment via payment LINK (ARS), 30-day access
 *   3. Simulated approved-payment webhook → automatic unlock
 *   4. Duplicate webhook → idempotency (unlocks exactly once)
 *   5. Payment via PIX QR (BRL) → simulated webhook → unlock
 *   6. Amount-mismatch protection (simulated underpayment unlocks nothing)
 *   7. Expiry, early renewal (stacks), and revocation
 *   8. Outgoing signed webhooks (received + verified by a local server)
 */

import { createServer } from "node:http";
import { NoaPay, MercadoPagoProvider, verifyNoaSignature, FiatCurrency, type PaymentData } from "../../src/index";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";
import { isMainModule } from "../helpers/isMain";
import { randomArsAmount, randomBrlAmount } from "../helpers/random";
import { printQr } from "../helpers/qr";

const WEBHOOK_SECRET = "demo-mp-secret";
const HOOK_SECRET = "demo-noa-secret";
const HOOK_PORT = 4100;
const DAY = 24 * 60 * 60 * 1000;

const step = (title: string) => console.log(`\n─── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`);

export interface PaywallDemoSummary {
  unlocked: string[];
  finalPayments: PaymentData[];
  receivedWebhooks: string[];
}

/**
 * Runs the full simulated paywall demo and returns a summary. Never throws
 * for demo-internal outcomes (mismatch protection rejecting a webhook is an
 * expected, successful result, not a failure) — genuine setup errors (e.g.
 * the local hook server failing to bind) still throw.
 */
export async function runPaywallDemo(): Promise<PaywallDemoSummary> {
  const unlocked: string[] = [];

  // A tiny local server that receives OUR outgoing webhooks and verifies them.
  const received: string[] = [];
  const hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const ok = await verifyNoaSignature(body, req.headers["x-noa-signature"] as string, HOOK_SECRET);
      const event = JSON.parse(body);
      received.push(`${event.type} (signature ${ok ? "valid" : "INVALID"})`);
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(HOOK_PORT, resolve));

  const mp = createMockMercadoPago({ webhookSecret: WEBHOOK_SECRET });

  const pay = new NoaPay({
    providers: [
      new MercadoPagoProvider({
        accessToken: "TEST-demo",
        webhookSecret: WEBHOOK_SECRET,
        notificationUrl: "https://myapp.example/webhooks/mercadopago",
        defaultPayerEmail: "buyer@example.com",
        fetch: mp.fetchImpl, // ← simulator; remove for the real API
      }),
    ],
    defaults: { accessDuration: 30 * DAY },
    webhooks: {
      endpoints: [{ url: `http://localhost:${HOOK_PORT}/hooks/noa`, secret: HOOK_SECRET }],
    },
  });

  pay.on("payment:paid", (payment) => console.log(`   ✔ payment confirmed ${payment.id.slice(0, 8)}…`));
  pay.on("access:granted", (entitlement) => {
    const until = entitlement.expiresAt ? new Date(entitlement.expiresAt).toISOString() : "forever";
    console.log(`   ✔ unlocked "${entitlement.resource}" for ${entitlement.subject} until ${until}`);
    unlocked.push(`${entitlement.subject} → ${entitlement.resource} (until ${until})`);
  });
  pay.on("payment:mismatch", () => console.log("   ✘ paid amount does not match the charge — NOT unlocking"));

  const READER = "reader-1";
  const ARTICLE = "article-42";
  const COURSE = "course-7";

  try {
    // 1 ────────────────────────────────────────────────────────────────────
    step("1. Access before paying");
    console.log(`   hasAccess(${READER}, ${ARTICLE}) → ${await pay.hasAccess(READER, ARTICLE)}`);
    console.log(`   reason: ${(await pay.checkAccess(READER, ARTICLE)).reason}`);

    // 2 ────────────────────────────────────────────────────────────────────
    step("2. Payment via LINK (ARS) — unlocks an article for 30 days");
    const linkPayment = await pay.createPayment({
      provider: "mercadopago",
      amount: randomArsAmount(),
      currency: FiatCurrency.ARS,
      subject: READER,
      resource: ARTICLE,
      method: "link",
      description: "Unlock: The Full Story",
    });
    console.log(`   payment ${linkPayment.id.slice(0, 8)}… | pay at: ${linkPayment.charge?.link}`);
    await printQr(linkPayment.charge?.qr ?? linkPayment.charge?.link, "Payment link QR");

    // 3 ────────────────────────────────────────────────────────────────────
    step("3. Simulated payment → signed webhook → automatic unlock");
    const webhook1 = mp.pay(linkPayment.charge!.id);
    const result1 = await pay.handleWebhook("mercadopago", webhook1);
    console.log(`   handleWebhook → ${result1.outcome} (HTTP ${result1.status})`);
    console.log(`   hasAccess(${READER}, ${ARTICLE}) → ${await pay.hasAccess(READER, ARTICLE)}`);

    // 4 ────────────────────────────────────────────────────────────────────
    step("4. Same webhook again → idempotent");
    const result2 = await pay.handleWebhook("mercadopago", webhook1);
    console.log(`   handleWebhook → ${result2.outcome} (granted exactly once)`);
    console.log(`   entitlements held by ${READER}: ${(await pay.access.list(READER)).length}`);

    // 5 ────────────────────────────────────────────────────────────────────
    step("5. Payment via PIX QR (BRL) — unlocks a course");
    const qrPayment = await pay.createPayment({
      provider: "mercadopago",
      amount: randomBrlAmount(),
      currency: FiatCurrency.BRL,
      subject: READER,
      resource: COURSE,
      method: "qr",
    });
    console.log(`   copia e cola: ${qrPayment.charge?.qr}`);
    await printQr(qrPayment.charge?.qr, "PIX QR");
    const webhook2 = mp.pay(qrPayment.charge!.id);
    console.log(`   handleWebhook → ${(await pay.handleWebhook("mercadopago", webhook2)).outcome}`);

    // 6 ────────────────────────────────────────────────────────────────────
    step("6. Amount-mismatch protection (user pays half)");
    const mismatchAmount = randomArsAmount();
    const badPayment = await pay.createPayment({
      provider: "mercadopago",
      amount: mismatchAmount,
      currency: FiatCurrency.ARS,
      subject: "freeloader",
      resource: "premium-tier",
      method: "link",
    });
    const badWebhook = mp.pay(badPayment.charge!.id, { amount: Math.round((mismatchAmount / 2) * 100) / 100 });
    const result4 = await pay.handleWebhook("mercadopago", badWebhook);
    console.log(`   handleWebhook → ${result4.outcome} (HTTP ${result4.status})`);
    console.log(`   hasAccess(freeloader, premium-tier) → ${await pay.hasAccess("freeloader", "premium-tier")}`);

    // 7 ────────────────────────────────────────────────────────────────────
    step("7. Expiry, early renewal, revocation");
    // A short-lived grant, straight from the access layer — no payment needed.
    const trial = await pay.access.grant({ subject: "trial-user", resource: ARTICLE, duration: 50 });
    console.log(`   trial granted, expires ${new Date(trial.expiresAt!).toISOString()}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
    console.log(`   after expiry → allowed: ${await pay.hasAccess("trial-user", ARTICLE)}, reason: ${(await pay.checkAccess("trial-user", ARTICLE)).reason}`);

    // Renewing early stacks onto the time already paid for rather than discarding it.
    const current = (await pay.checkAccess(READER, ARTICLE)).entitlement!;
    const renewed = await pay.access.grant({ subject: READER, resource: ARTICLE, duration: 30 * DAY, extend: true });
    console.log(`   renewed early: ${new Date(current.expiresAt!).toISOString()} → ${new Date(renewed.expiresAt!).toISOString()}`);

    await pay.access.revoke(renewed.id);
    console.log(`   after revoking the renewal, ${READER} still has the original grant: ${await pay.hasAccess(READER, ARTICLE)}`);

    // 8 ────────────────────────────────────────────────────────────────────
    step("8. Outgoing signed webhooks received by our local server");
    await new Promise((resolve) => setTimeout(resolve, 100)); // let deliveries flush
    for (const line of received) console.log(`   ← ${line}`);

    const finalPayments = await pay.store.list();
    return { unlocked, finalPayments, receivedWebhooks: received };
  } finally {
    hookServer.close();
  }
}

export function printPaywallDemoSummary(summary: PaywallDemoSummary) {
  console.log("\n══ Final summary — paywall demo ════════════════════════════");
  console.log("Access granted:");
  for (const line of summary.unlocked) console.log(`  🔓 ${line}`);
  console.log("Final payment states:");
  for (const payment of summary.finalPayments) {
    console.log(
      `  ${payment.id.slice(0, 8)}… ${payment.status.padEnd(9)} ${payment.amount} ${payment.currency}` +
        `${payment.resource ? ` → ${payment.resource}` : ""}`,
    );
  }
  console.log("═════════════════════════════════════════════════════════");
}

if (isMainModule(import.meta.url)) {
  runPaywallDemo()
    .then(printPaywallDemoSummary)
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
