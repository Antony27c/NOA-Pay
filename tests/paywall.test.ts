/** Tests for the provider-agnostic paywall engine. */

import { describe, expect, it, vi } from "vitest";
import { NoaPay } from "@/core/NoaPay";
import type {
  Charge,
  ChargeState,
  CreateChargeRequest,
  PaymentProvider,
  ProviderQuote,
  WebhookRequest,
} from "@/core/types";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface FakeProviderState {
  charges: CreateChargeRequest[];
  chargeState: ChargeState;
  verify: boolean;
}

function fakeProvider(overrides: Partial<FakeProviderState> = {}) {
  const state: FakeProviderState = {
    charges: [],
    chargeState: { id: "pay-1", status: "approved", amount: 0, currency: "ARS", reference: "" },
    verify: true,
    ...overrides,
  };

  const provider: PaymentProvider = {
    name: "fake",
    regions: ["AR"],
    currencies: ["ARS"],
    async createCharge(request) {
      state.charges.push(request);
      const charge: Charge = { id: "charge-1", method: "link", link: "https://pay.example/1" };
      return charge;
    },
    async getCharge() {
      return state.chargeState;
    },
    async verifyWebhook() {
      return state.verify;
    },
    async parseWebhook(request: WebhookRequest) {
      const body = typeof request.body === "string" ? JSON.parse(request.body) : request.body;
      if (body.type !== "payment") return null;
      return { chargeId: String(body.data.id), kind: "payment" };
    },
  };

  return { provider, state };
}

const webhook = (paymentId = "pay-1"): WebhookRequest => ({
  body: JSON.stringify({ type: "payment", data: { id: paymentId } }),
  headers: {},
});

/** Points the provider's trusted charge state at a payment we just created. */
function approve(state: FakeProviderState, reference: string, amount: number) {
  state.chargeState = { id: "pay-1", status: "approved", amount, currency: "ARS", reference };
}

// ---------------------------------------------------------------------------
// Creating payments
// ---------------------------------------------------------------------------

describe("NoaPay.createPayment", () => {
  it("builds the charge with the payment id as reference", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 4500,
      currency: "ARS",
      subject: "user-1",
      resource: "article-42",
      method: "link",
    });

    expect(payment.status).toBe("pending");
    expect(payment.charge?.link).toBe("https://pay.example/1");
    expect(payment.subject).toBe("user-1");
    expect(payment.resource).toBe("article-42");
    expect(state.charges[0]?.reference).toBe(payment.id);
    expect(state.charges[0]?.amount).toBe(4500);
    // A payment processor gets no crypto baggage.
    expect(state.charges[0]?.quote).toBeUndefined();
    expect(state.charges[0]?.destinationAddress).toBeUndefined();
  });

  it("rejects currencies the provider does not support", async () => {
    const pay = new NoaPay({ providers: [fakeProvider().provider] });
    await expect(pay.createPayment({ provider: "fake", amount: 10, currency: "EUR" })).rejects.toThrow(
      /does not support EUR/,
    );
  });

  it("rejects a resource with nobody to unlock it for", async () => {
    const pay = new NoaPay({ providers: [fakeProvider().provider] });
    await expect(
      pay.createPayment({ provider: "fake", amount: 10, currency: "ARS", resource: "article-42" }),
    ).rejects.toThrow(/subject/i);
  });

  it("rejects non-positive amounts", async () => {
    const pay = new NoaPay({ providers: [fakeProvider().provider] });
    await expect(pay.createPayment({ provider: "fake", amount: 0, currency: "ARS" })).rejects.toThrow(/amount/i);
  });
});

// ---------------------------------------------------------------------------
// Payment → access
// ---------------------------------------------------------------------------

describe("NoaPay webhook flow", () => {
  it("unlocks the resource when the webhook confirms the payment", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 4500,
      currency: "ARS",
      subject: "user-1",
      resource: "article-42",
    });
    approve(state, payment.id, 4500);

    expect(await pay.hasAccess("user-1", "article-42")).toBe(false);

    const events: string[] = [];
    pay.on("payment:paid", () => events.push("paid"));
    pay.on("access:granted", () => events.push("granted"));

    const result = await pay.handleWebhook("fake", webhook());

    expect(result).toMatchObject({ status: 200, ok: true, outcome: "paid", paymentId: payment.id });
    expect(result.entitlement?.resource).toBe("article-42");
    expect(events).toEqual(["paid", "granted"]);
    expect(await pay.hasAccess("user-1", "article-42")).toBe(true);

    const stored = await pay.getPayment(payment.id);
    expect(stored?.status).toBe("paid");
    expect(stored?.paidAt).toBeGreaterThan(0);
    expect(stored?.entitlementId).toBe(result.entitlement?.id);
  });

  it("is idempotent — a duplicate webhook grants nothing twice", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 100,
      currency: "ARS",
      subject: "user-1",
      resource: "r",
    });
    approve(state, payment.id, 100);

    await pay.handleWebhook("fake", webhook());
    const dup = await pay.handleWebhook("fake", webhook());

    expect(dup.outcome).toBe("duplicate");
    expect(await pay.access.list("user-1")).toHaveLength(1);
  });

  it("collects without unlocking when no subject/resource is attached", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({ provider: "fake", amount: 100, currency: "ARS" });
    approve(state, payment.id, 100);

    const result = await pay.handleWebhook("fake", webhook());
    expect(result.outcome).toBe("paid");
    expect(result.entitlement).toBeUndefined();
  });

  it("grants time-limited access that lapses", async () => {
    vi.useFakeTimers();
    try {
      const { provider, state } = fakeProvider();
      const pay = new NoaPay({ providers: [provider] });

      const payment = await pay.createPayment({
        provider: "fake",
        amount: 100,
        currency: "ARS",
        subject: "user-1",
        resource: "monthly",
        accessDuration: 1000,
      });
      approve(state, payment.id, 100);
      await pay.handleWebhook("fake", webhook());

      expect(await pay.hasAccess("user-1", "monthly")).toBe(true);
      vi.advanceTimersByTime(1001);
      expect(await pay.hasAccess("user-1", "monthly")).toBe(false);
      expect((await pay.checkAccess("user-1", "monthly")).reason).toBe("expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects webhooks with invalid signatures", async () => {
    const { provider } = fakeProvider({ verify: false });
    const pay = new NoaPay({ providers: [provider] });
    const result = await pay.handleWebhook("fake", webhook());
    expect(result).toMatchObject({ status: 401, outcome: "invalid_signature" });
  });

  it("flags amount mismatches and unlocks nothing", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 10000,
      currency: "ARS",
      subject: "user-1",
      resource: "article-42",
    });
    approve(state, payment.id, 5000); // user paid half

    const result = await pay.handleWebhook("fake", webhook());
    expect(result).toMatchObject({ status: 400, outcome: "amount_mismatch" });
    expect(await pay.hasAccess("user-1", "article-42")).toBe(false);
    expect((await pay.getPayment(payment.id))?.status).toBe("failed");
  });

  it("records a rejection without unlocking", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 100,
      currency: "ARS",
      subject: "user-1",
      resource: "r",
    });
    state.chargeState = { id: "pay-1", status: "rejected", amount: 100, currency: "ARS", reference: payment.id };

    const result = await pay.handleWebhook("fake", webhook());
    expect(result.outcome).toBe("rejected");
    expect((await pay.getPayment(payment.id))?.status).toBe("failed");
    expect(await pay.hasAccess("user-1", "r")).toBe(false);
  });

  it("records a refund on an already-paid payment instead of swallowing it", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({ provider: "fake", amount: 100, currency: "ARS" });
    approve(state, payment.id, 100);
    await pay.handleWebhook("fake", webhook());

    state.chargeState = { id: "pay-1", status: "refunded", amount: 100, currency: "ARS", reference: payment.id };
    const result = await pay.handleWebhook("fake", webhook());

    expect(result.outcome).toBe("rejected");
    expect((await pay.getPayment(payment.id))?.status).toBe("refunded");
  });

  it("ignores webhooks for unknown payments and non-payment events", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });
    state.chargeState.reference = "somebody-elses-payment";

    const unknown = await pay.handleWebhook("fake", webhook());
    expect(unknown).toMatchObject({ status: 200, outcome: "payment_not_found" });

    const test = await pay.handleWebhook("fake", { body: JSON.stringify({ type: "test", data: {} }), headers: {} });
    expect(test.outcome).toBe("ignored");

    const nobody = await pay.handleWebhook("nope", webhook());
    expect(nobody).toMatchObject({ status: 404, outcome: "unknown_provider" });
  });
});

// ---------------------------------------------------------------------------
// confirmPayment (return-URL / polling backstop)
// ---------------------------------------------------------------------------

describe("NoaPay.confirmPayment", () => {
  it("unlocks from a poll when no webhook arrives", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 100,
      currency: "ARS",
      subject: "user-1",
      resource: "r",
    });
    approve(state, payment.id, 100);

    const result = await pay.confirmPayment(payment.id);
    expect(result.outcome).toBe("paid");
    expect(await pay.hasAccess("user-1", "r")).toBe(true);

    // Same guarantee as a duplicate webhook.
    expect((await pay.confirmPayment(payment.id)).outcome).toBe("duplicate");
    expect(await pay.access.list("user-1")).toHaveLength(1);
  });

  it("reports still-pending charges", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });
    const payment = await pay.createPayment({ provider: "fake", amount: 100, currency: "ARS" });
    state.chargeState = { id: "pay-1", status: "pending", amount: 100, currency: "ARS", reference: payment.id };

    expect((await pay.confirmPayment(payment.id)).outcome).toBe("pending");
    expect((await pay.getPayment(payment.id))?.status).toBe("pending");
  });
});

// ---------------------------------------------------------------------------
// cancelPayment
// ---------------------------------------------------------------------------

describe("NoaPay.cancelPayment", () => {
  it("cancels a pending payment and refuses a paid one", async () => {
    const { provider, state } = fakeProvider();
    const pay = new NoaPay({ providers: [provider] });

    const abandoned = await pay.createPayment({ provider: "fake", amount: 100, currency: "ARS" });
    expect((await pay.cancelPayment(abandoned.id)).status).toBe("canceled");

    const settled = await pay.createPayment({ provider: "fake", amount: 100, currency: "ARS" });
    approve(state, settled.id, 100);
    await pay.confirmPayment(settled.id);
    await expect(pay.cancelPayment(settled.id)).rejects.toThrow(/only a pending payment/i);
  });
});

// ---------------------------------------------------------------------------
// Crypto rails
// ---------------------------------------------------------------------------

describe("NoaPay with a crypto rail", () => {
  /** A rail that prices its own orders and delivers to a wallet (Abroad/Etherfuse/Koywe shape). */
  function cryptoRail() {
    const { provider, state } = fakeProvider();
    const quoted: ProviderQuote = { fiatAmount: 5000, cryptoAmount: 5, quoteId: "q-1" };
    const rail: PaymentProvider = {
      ...provider,
      name: "crypto",
      settlesCrypto: true,
      getQuote: async () => quoted,
    };
    return { rail, state };
  }

  it("takes the rail's own quote and passes it through with the wallet", async () => {
    const { rail, state } = cryptoRail();
    const pay = new NoaPay({ providers: [rail] });

    const payment = await pay.createPayment({
      provider: "crypto",
      amount: 5000,
      currency: "ARS",
      crypto: { destinationAddress: "GWALLET", asset: "USDC" },
    });

    expect(state.charges[0]?.quote?.providerQuoteId).toBe("q-1");
    expect(state.charges[0]?.destinationAddress).toBe("GWALLET");
    expect(payment.quote?.cryptoAmount).toBe(5);
    // The rail's own price is what gets charged, not the requested amount.
    expect(payment.amount).toBe(5000);
  });

  it("refuses to build a charge without a destination wallet", async () => {
    const { rail } = cryptoRail();
    const pay = new NoaPay({ providers: [rail] });

    await expect(pay.createPayment({ provider: "crypto", amount: 5000, currency: "ARS" })).rejects.toThrow(
      /crypto\.destinationAddress/,
    );
  });
});
