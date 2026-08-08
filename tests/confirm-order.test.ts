/**
 * Tests for the `confirmOrderOnReturn` fallback in
 * `examples/mercadopago/confirm-order-on-return.ts` — confirms a payment (and
 * unlocks what it bought) when the user returns from checkout before the
 * Mercado Pago webhook has arrived.
 *
 * Drives the exact `pay`/`provider`/`mp` instances the runnable script uses
 * (exported for this purpose), so this is the same end-to-end path, just
 * without going through `main()`.
 */

import { describe, expect, it } from "vitest";
import { confirmOrderOnReturn, pay, mp } from "../examples/mercadopago/confirm-order-on-return";

function extractPaymentId(webhookBody: string): string {
  return String((JSON.parse(webhookBody) as { data: { id: number } }).data.id);
}

describe("confirmOrderOnReturn", () => {
  it("confirms and unlocks when the user returns before the webhook lands", async () => {
    const payment = await pay.createPayment({
      provider: "mercadopago",
      amount: 50_000,
      currency: "ARS",
      subject: "user-1",
      resource: "article-42",
      method: "link",
    });

    const webhook = mp.pay(payment.charge!.id);
    const mpPaymentId = extractPaymentId(webhook.body);

    const result = await confirmOrderOnReturn(payment.id, mpPaymentId);
    expect(result).toEqual({ status: "paid", outcome: "paid", alreadyProcessed: false });

    expect((await pay.getPayment(payment.id))?.status).toBe("paid");
    expect(await pay.hasAccess("user-1", "article-42")).toBe(true);
  });

  it("is idempotent: confirming twice doesn't unlock twice", async () => {
    const payment = await pay.createPayment({
      provider: "mercadopago",
      amount: 20_000,
      currency: "ARS",
      subject: "user-2",
      resource: "article-43",
      method: "link",
    });
    const webhook = mp.pay(payment.charge!.id);
    const mpPaymentId = extractPaymentId(webhook.body);

    await confirmOrderOnReturn(payment.id, mpPaymentId);
    const second = await confirmOrderOnReturn(payment.id, mpPaymentId);

    expect(second).toEqual({ status: "paid", alreadyProcessed: true });
    expect(await pay.access.list("user-2")).toHaveLength(1);
  });

  it("returns not_found for an unknown payment", async () => {
    const result = await confirmOrderOnReturn("does-not-exist", "1");
    expect(result).toEqual({ status: "not_found", alreadyProcessed: false });
  });
});
