/**
 * Confirm-on-return fallback: when the user comes back to your app from
 * Mercado Pago's checkout before the webhook has arrived (slow delivery, or
 * a local dev server MP can't reach), re-check the payment through the same
 * verified pipeline instead of re-implementing signature/amount/idempotency
 * checks by hand — and unlock the content in the same step.
 *
 * Run with: npx tsx examples/mercadopago/confirm-order-on-return.ts
 */

import { NoaPay, MercadoPagoProvider, FiatCurrency } from "../../src/index";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";
import { isMainModule } from "../helpers/isMain";
import { randomArsAmount } from "../helpers/random";
import { printQr } from "../helpers/qr";

// Exported so tests can drive the exact same instances this script runs —
// swap `mp.fetchImpl` for nothing (real network) and a real TEST-... token
// to point this at the real Mercado Pago sandbox.
export const mp = createMockMercadoPago({ webhookSecret: "demo-secret" });

export const provider = new MercadoPagoProvider({
  accessToken: "TEST-demo",
  webhookSecret: "demo-secret",
  fetch: mp.fetchImpl,
});

export const pay = new NoaPay({ providers: [provider] });

/**
 * Call this from your "return from checkout" route. Idempotent: if the
 * webhook already confirmed the payment (it won the race), this is a no-op
 * and nothing is unlocked twice.
 *
 * Note this goes through `handleWebhook` rather than `pay.confirmPayment`:
 * on a Mercado Pago payment link the id we stored is the *preference* id,
 * while the id the browser comes back with is the *payment* id, and only the
 * latter can be read from the payments API. `buildTestWebhook` signs a real
 * notification for that real payment id — not fake data, just built locally
 * instead of delivered by MP — which re-enters the exact verify → re-fetch →
 * amount-check → unlock pipeline real webhooks use.
 */
export async function confirmOrderOnReturn(paymentRef: string, mpPaymentId: string) {
  const payment = await pay.getPayment(paymentRef);
  if (!payment) return { status: "not_found" as const, alreadyProcessed: false };
  if (payment.status === "paid") {
    return { status: payment.status, alreadyProcessed: true };
  }

  const webhookRequest = await provider.buildTestWebhook(mpPaymentId);
  const result = await pay.handleWebhook("mercadopago", webhookRequest);

  const updated = await pay.getPayment(paymentRef);
  return { status: updated?.status ?? payment.status, outcome: result.outcome, alreadyProcessed: false };
}

async function main() {
  const payment = await pay.createPayment({
    provider: "mercadopago",
    amount: randomArsAmount(),
    currency: FiatCurrency.ARS,
    subject: "user-1",
    resource: "article-42",
    accessDuration: 30 * 24 * 60 * 60 * 1000, // 30 days
    method: "link",
  });
  console.log("payment created:", payment.id, "| pay at:", payment.charge?.link);
  await printQr(payment.charge?.qr ?? payment.charge?.link, "Payment link QR");
  console.log("access before paying:", await pay.hasAccess("user-1", "article-42"));

  // Simulate the user paying, then returning to your app with the payment id
  // Mercado Pago appends to the redirect URL (`?payment_id=...`).
  const webhook = mp.pay(payment.charge!.id);
  const mpPaymentId = String((JSON.parse(webhook.body) as { data: { id: number } }).data.id);

  console.log("confirming:         ", await confirmOrderOnReturn(payment.id, mpPaymentId));
  console.log("confirming again:   ", await confirmOrderOnReturn(payment.id, mpPaymentId));
  console.log("access after paying:", await pay.hasAccess("user-1", "article-42"));
}

if (isMainModule(import.meta.url)) {
  main().catch(console.error);
}
