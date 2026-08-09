/**
 * Tests for the `confirmPaymentOnReturn` fallback in
 * `examples/mercadopago/confirm-order-on-return.ts` — resolves a payment when
 * the buyer returns from checkout before the Mercado Pago webhook has arrived.
 *
 * Drives the exact `noa`/`mp` instances the runnable script uses (exported
 * for this purpose), so this is the same end-to-end path, just without going
 * through `main()`.
 */

import { describe, expect, it } from "vitest";
import { confirmPaymentOnReturn, noa, mp } from "../examples/mercadopago/confirm-order-on-return";

describe("confirmPaymentOnReturn", () => {
  it("reports a payment as approved once it has actually been paid", async () => {
    const payment = await noa.createPayment({ amount: 50_000, currency: "ARS", method: "link" });
    mp.pay(payment.id);

    const result = await confirmPaymentOnReturn(payment.reference);

    expect(result.paid).toBe(true);
    expect(result.status).toBe("approved");
    expect(result.payment?.amount).toBe(50_000);
    expect(result.payment?.reference).toBe(payment.reference);
  });

  it("is read-only: checking twice reports the same thing", async () => {
    const payment = await noa.createPayment({ amount: 20_000, currency: "ARS", method: "link" });
    mp.pay(payment.id);

    const first = await confirmPaymentOnReturn(payment.reference);
    const second = await confirmPaymentOnReturn(payment.reference);

    expect(second).toEqual(first);
  });

  it("reports unpaid while nobody has paid — the redirect alone proves nothing", async () => {
    const payment = await noa.createPayment({ amount: 10_000, currency: "ARS", method: "link" });

    expect(await confirmPaymentOnReturn(payment.reference)).toEqual({ status: "unpaid", paid: false });
  });

  it("reports unpaid for a reference that was never charged", async () => {
    expect(await confirmPaymentOnReturn("does-not-exist")).toEqual({ status: "unpaid", paid: false });
  });
});
