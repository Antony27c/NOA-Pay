/**
 * Confirm-on-return: when the buyer comes back to your app from Mercado
 * Pago's checkout before the webhook has arrived (slow delivery, or a local
 * dev server MP can't reach), check the payment for real instead of
 * believing the redirect.
 *
 * The redirect carries `?status=approved&payment_id=...` — query parameters,
 * which anyone can type. This asks Mercado Pago's API about YOUR reference
 * and trusts only the answer, which is the same thing the webhook path does.
 *
 * Note it looks the payment up by `reference`, not by the id the charge came
 * back with: a Checkout Pro charge's id is a *preference* id, and the payment
 * the buyer makes has a different id entirely. The reference is yours and
 * spans both.
 *
 * Run with: npx tsx examples/mercadopago/confirm-order-on-return.ts
 */

import { NoaPay, FiatCurrency, type PaymentState } from "../../src/index";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";
import { isMainModule } from "../helpers/isMain";
import { randomArsAmount } from "../helpers/random";
import { printQr } from "../helpers/qr";

// Exported so tests can drive the exact same instances this script runs —
// swap `mp.fetchImpl` for nothing (real network) and a real TEST-... token
// to point this at the real Mercado Pago sandbox.
export const mp = createMockMercadoPago({ webhookSecret: "demo-secret" });

export const noa = new NoaPay({
  mercadopago: {
    accessToken: "TEST-demo",
    webhookSecret: "demo-secret",
    fetch: mp.fetchImpl,
  },
});

/** What your return route learned about the payment. */
export interface ConfirmResult {
  /** `"unpaid"` when Mercado Pago has no payment against this reference yet. */
  status: PaymentState["status"] | "unpaid";
  /** True only when Mercado Pago itself says the money is in. */
  paid: boolean;
  payment?: PaymentState;
}

/**
 * Call this from your "return from checkout" route with the reference you
 * created the payment with. Safe to call repeatedly — it only reads.
 *
 * Fulfilment stays idempotent on your side: this and the webhook race each
 * other on every real payment, and both will report the same `approved`.
 */
export async function confirmPaymentOnReturn(reference: string): Promise<ConfirmResult> {
  const payment = await noa.findPayment(reference);
  if (!payment) return { status: "unpaid", paid: false };
  return { status: payment.status, paid: payment.status === "approved", payment };
}

async function main() {
  const payment = await noa.createPayment({
    amount: randomArsAmount(),
    currency: FiatCurrency.ARS,
    method: "link",
    description: "noa-pay demo — confirm on return",
  });
  console.log("payment created:", payment.reference, "| pay at:", payment.link);
  await printQr(payment.qr, "Payment QR");

  console.log("before paying:  ", await confirmPaymentOnReturn(payment.reference));

  // Simulate the buyer paying, then landing back on your `back_urls.success`.
  mp.pay(payment.id);

  console.log("after paying:   ", (await confirmPaymentOnReturn(payment.reference)).status);
  console.log("checked again:  ", (await confirmPaymentOnReturn(payment.reference)).status);
}

if (isMainModule(import.meta.url)) {
  main().catch(console.error);
}
