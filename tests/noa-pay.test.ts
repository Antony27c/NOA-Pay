/** Tests for NoaPay — the single entry point for collecting payments. */

import { describe, expect, it, vi } from "vitest";
import { NoaPay } from "@/core/NoaPay";
import { NoaError, WebhookSignatureError } from "@/core/errors";
import { CoinGeckoOracle } from "@/oracles/CoinGeckoOracle";
import { createCustomProvider } from "@/providers/custom/CustomProvider";
import { createMockFetch } from "./helpers/mockFetch";

const PREFERENCE = {
  route: "POST /checkout/preferences",
  response: { id: "pref-1", init_point: "https://mp.example/pref-1", sandbox_init_point: "https://sandbox.mp.example/pref-1" },
};

describe("NoaPay — wiring", () => {
  it("registers the Mercado Pago provider and a default CoinGecko oracle", () => {
    const { fetchImpl } = createMockFetch([]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    expect(noa.mercadopago).toBeDefined();
    expect(noa.providers.map((p) => p.name)).toEqual(["mercadopago"]);
    expect(noa.oracle).toBeInstanceOf(CoinGeckoOracle);
    expect(noa.emitter).toBeUndefined();
  });

  it("uses a RateOracle instance passed in as-is", () => {
    const oracle = { getRate: async () => 1234 };
    expect(new NoaPay({ oracle }).oracle).toBe(oracle);
  });

  it("rejects two providers registered under the same name", () => {
    const make = (name: string) =>
      createCustomProvider({ name, createCharge: async () => ({ id: "1", url: "u" }), getCharge: async () => ({}) });
    expect(() => new NoaPay({ providers: [make("acme"), make("acme")] })).toThrow(/names must be unique/);
  });

  it("rejects a defaultProvider that isn't configured", () => {
    expect(() => new NoaPay({ defaultProvider: "nope" })).toThrow(/not configured/);
  });
});

describe("NoaPay — provider resolution", () => {
  const link = (name: string) =>
    createCustomProvider({
      name,
      currencies: name === "ars-only" ? ["ARS"] : ["BRL"],
      createCharge: async () => ({ id: `${name}-1`, checkout_url: `https://${name}.test/1` }),
      getCharge: async (id) => ({ id, status: "pending", amount: 1, currency: "ARS" }),
    });

  it("picks the only configured provider without being told", async () => {
    const noa = new NoaPay({ providers: [link("solo")] });
    expect(noa.provider().name).toBe("solo");
  });

  it("refuses to guess when several are configured", () => {
    const noa = new NoaPay({ providers: [link("ars-only"), link("brl-only")] });
    expect(() => noa.provider()).toThrow(/More than one provider/);
  });

  it("falls back to defaultProvider when a call doesn't name one", () => {
    const noa = new NoaPay({ providers: [link("ars-only"), link("brl-only")], defaultProvider: "brl-only" });
    expect(noa.provider().name).toBe("brl-only");
    expect(noa.provider("ars-only").name).toBe("ars-only");
  });

  it("names what is registered when asked for something that isn't", () => {
    const noa = new NoaPay({ providers: [link("solo")] });
    expect(() => noa.provider("ghost")).toThrow(/Registered: solo/);
  });

  it("throws a useful error when nothing at all is configured", () => {
    expect(() => new NoaPay().provider()).toThrow(/No payment provider configured/);
  });

  it("filters providers by the currency they can collect", () => {
    const open = createCustomProvider({
      name: "anywhere", // no `currencies` → no restriction
      createCharge: async () => ({ id: "1", url: "u" }),
      getCharge: async () => ({}),
    });
    const noa = new NoaPay({ providers: [link("ars-only"), link("brl-only"), open] });

    expect(noa.providersFor("ARS").map((p) => p.name)).toEqual(["ars-only", "anywhere"]);
    expect(noa.providersFor("brl").map((p) => p.name)).toEqual(["brl-only", "anywhere"]);
  });
});

describe("NoaPay — createPayment", () => {
  it("returns a normalized payment and synthesizes a QR from the checkout link", async () => {
    const { fetchImpl } = createMockFetch([PREFERENCE]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    const payment = await noa.createPayment({ amount: 1000, currency: "ars", reference: "order-1" });

    expect(payment).toMatchObject({
      id: "pref-1",
      provider: "mercadopago",
      reference: "order-1",
      amount: 1000,
      currency: "ARS", // upper-cased for us
      method: "link",
      status: "pending",
      link: "https://sandbox.mp.example/pref-1",
      qr: "https://sandbox.mp.example/pref-1", // no native QR on a checkout link
      synthesizedQr: true,
    });
    expect(payment.qrImage).toMatch(/^data:image\/png;base64,/);
  });

  it("keeps a native QR and its image instead of re-rendering one", async () => {
    const { fetchImpl } = createMockFetch([
      {
        route: "POST /v1/payments",
        response: {
          id: 42,
          point_of_interaction: { transaction_data: { qr_code: "00020126...BR", qr_code_base64: "iVBORw0KGgo=" } },
        },
      },
    ]);
    const noa = new NoaPay({
      mercadopago: { accessToken: "APP_USR-token", sandbox: false, defaultPayerEmail: "b@example.com", fetch: fetchImpl },
    });

    const payment = await noa.createPayment({ amount: 100, currency: "BRL", method: "qr" });

    expect(payment.method).toBe("qr");
    expect(payment.qr).toBe("00020126...BR");
    expect(payment.qrImage).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(payment.synthesizedQr).toBe(false);
  });

  it("skips the PNG encoding when qrImage is off, keeping the payload", async () => {
    const { fetchImpl } = createMockFetch([PREFERENCE]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    const payment = await noa.createPayment({ amount: 10, currency: "ARS", qrImage: false });

    expect(payment.qr).toBe("https://sandbox.mp.example/pref-1");
    expect(payment.qrImage).toBeUndefined();
  });

  it("generates a reference when none is given, and honours a custom generator", async () => {
    const { fetchImpl } = createMockFetch([PREFERENCE, PREFERENCE]);
    const generated = await new NoaPay({ mercadopago: { accessToken: "TEST-t", fetch: fetchImpl } }).createPayment({
      amount: 1,
      currency: "ARS",
    });
    expect(generated.reference).toMatch(/^noa-/);

    const custom = await new NoaPay({
      mercadopago: { accessToken: "TEST-t", fetch: fetchImpl },
      reference: () => "my-own-id",
    }).createPayment({ amount: 1, currency: "ARS" });
    expect(custom.reference).toBe("my-own-id");
  });

  it("routes to the right per-currency Mercado Pago account", async () => {
    const { fetchImpl: arFetch, requests: arRequests } = createMockFetch([PREFERENCE]);
    const { fetchImpl: brFetch, requests: brRequests } = createMockFetch([
      { route: "POST /v1/payments", response: { id: 7, point_of_interaction: { transaction_data: { qr_code: "PIX" } } } },
    ]);
    const merged: typeof fetch = (async (input, init) =>
      String(input).includes("/checkout/preferences") ? arFetch(input, init) : brFetch(input, init)) as typeof fetch;

    const noa = new NoaPay({
      mercadopago: {
        accounts: {
          ARS: { accessToken: "TEST-ar-token" },
          // `sandbox: false` because PIX is a production-only rail — the
          // provider refuses it on test credentials.
          BRL: { accessToken: "TEST-br-token", defaultPayerEmail: "buyer@example.com.br", sandbox: false },
        },
        fetch: merged,
      },
    });

    await noa.createPayment({ amount: 1000, currency: "ARS", method: "link" });
    expect(arRequests[0]!.headers["authorization"]).toBe("Bearer TEST-ar-token");

    await noa.createPayment({ amount: 100, currency: "BRL", method: "qr" });
    expect(brRequests[0]!.headers["authorization"]).toBe("Bearer TEST-br-token");
  });

  it("rejects a non-positive amount before calling the provider", async () => {
    const { fetchImpl, requests } = createMockFetch([PREFERENCE]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    await expect(noa.createPayment({ amount: 0, currency: "ARS" })).rejects.toThrow(NoaError);
    await expect(noa.createPayment({ amount: -5, currency: "ARS" })).rejects.toThrow(/positive number/);
    expect(requests).toHaveLength(0);
  });
});

describe("NoaPay — reading state", () => {
  it("getPayment returns the normalized, provider-tagged state", async () => {
    const { fetchImpl } = createMockFetch([
      {
        route: "GET /v1/payments/42",
        response: { id: 42, status: "approved", transaction_amount: 1000, currency_id: "ars", external_reference: "order-1" },
      },
    ]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    expect(await noa.getPayment("42")).toMatchObject({
      provider: "mercadopago",
      id: "42",
      status: "approved",
      amount: 1000,
      currency: "ARS",
      reference: "order-1",
    });
  });

  it("findPayment resolves a checkout link's reference to the payment actually made", async () => {
    const { fetchImpl } = createMockFetch([
      {
        route: "GET /v1/payments/search",
        response: {
          results: [
            { id: 99, status: "rejected", transaction_amount: 1000, currency_id: "ARS", external_reference: "order-1" },
            { id: 100, status: "approved", transaction_amount: 1000, currency_id: "ARS", external_reference: "order-1" },
          ],
        },
      },
    ]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    // The approved one wins over an earlier rejected retry.
    expect(await noa.findPayment("order-1")).toMatchObject({ id: "100", status: "approved" });
  });

  it("findPayment returns null while nobody has paid", async () => {
    const { fetchImpl } = createMockFetch([{ route: "GET /v1/payments/search", response: { results: [] } }]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    expect(await noa.findPayment("order-unpaid")).toBeNull();
  });
});

describe("NoaPay — handleWebhook", () => {
  /** A Mercado Pago-shaped notification, signed the way the real thing signs it. */
  async function signedRequest(noa: NoaPay, paymentId: string) {
    return noa.mercadopago!.buildTestWebhook(paymentId);
  }

  it("verifies, parses, and re-fetches the payment from the API", async () => {
    const { fetchImpl, requests } = createMockFetch([
      {
        route: "GET /v1/payments/77",
        response: { id: 77, status: "approved", transaction_amount: 250, currency_id: "ARS", external_reference: "order-7" },
      },
    ]);
    const noa = new NoaPay({
      mercadopago: { accessToken: "TEST-token", webhookSecret: "wh-secret", fetch: fetchImpl },
    });

    const result = await noa.handleWebhook(await signedRequest(noa, "77"));

    expect(result.ignored).toBe(false);
    expect(result.notification?.chargeId).toBe("77");
    // The outcome came from the API, not from the (attacker-controllable) body.
    expect(requests.some((r) => r.path === "/v1/payments/77")).toBe(true);
    expect(result.payment).toMatchObject({ status: "approved", amount: 250, reference: "order-7" });
  });

  it("throws on a bad signature, and fetches nothing", async () => {
    const { fetchImpl, requests } = createMockFetch([]);
    const noa = new NoaPay({
      mercadopago: { accessToken: "TEST-token", webhookSecret: "wh-secret", fetch: fetchImpl },
    });

    const forged = { body: JSON.stringify({ type: "payment", data: { id: "1" } }), headers: { "x-signature": "ts=1,v1=deadbeef" } };

    await expect(noa.handleWebhook(forged)).rejects.toThrow(WebhookSignatureError);
    expect(requests).toHaveLength(0);
  });

  it("reports a bad signature as ignored when asked not to throw", async () => {
    const { fetchImpl } = createMockFetch([]);
    const noa = new NoaPay({
      mercadopago: { accessToken: "TEST-token", webhookSecret: "wh-secret", fetch: fetchImpl },
    });

    const result = await noa.handleWebhook(
      { body: "{}", headers: { "x-signature": "ts=1,v1=nope" } },
      { throwOnInvalid: false },
    );
    expect(result).toEqual({ provider: "mercadopago", ignored: true });
  });

  it("ignores a notification that isn't about a payment", async () => {
    const { fetchImpl } = createMockFetch([]);
    const noa = new NoaPay({ mercadopago: { accessToken: "TEST-token", fetch: fetchImpl } });

    const result = await noa.handleWebhook({ body: JSON.stringify({ type: "plugin", data: {} }), headers: {} });
    expect(result).toEqual({ provider: "mercadopago", ignored: true });
  });

  it("re-emits the resolved payment to your own signed endpoints", async () => {
    const { fetchImpl } = createMockFetch([
      { route: "GET /v1/payments/88", response: { id: 88, status: "approved", transaction_amount: 10, currency_id: "ARS" } },
    ]);
    const deliveries: Array<{ url: string; body: unknown }> = [];
    const emitterFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      deliveries.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const noa = new NoaPay({
      mercadopago: { accessToken: "TEST-token", webhookSecret: "wh-secret", fetch: fetchImpl },
      webhooks: { endpoints: [{ url: "https://myapp.test/hooks", secret: "mine" }], fetch: emitterFetch },
    });

    await noa.handleWebhook(await noa.mercadopago!.buildTestWebhook("88"));

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.url).toBe("https://myapp.test/hooks");
    expect(deliveries[0]!.body).toMatchObject({ type: "payment.approved", data: { id: "88", status: "approved" } });
  });
});

describe("NoaPay — quoteCrypto", () => {
  const noa = (spread?: number) => new NoaPay({ oracle: { getRate: async () => 1000 }, spread });

  it("converts a fiat price into the crypto to collect", async () => {
    const quote = await noa().quoteCrypto({ amount: 5000, currency: "ARS", asset: "USDC" });

    expect(quote).toMatchObject({
      asset: "USDC",
      currency: "ARS",
      rate: 1000,
      spread: 0,
      effectiveRate: 1000,
      fiatAmount: 5000,
      cryptoAmount: 5,
    });
  });

  it("applies the spread in your favour: the payer sends less crypto for the same price", async () => {
    const quote = await noa().quoteCrypto({ amount: 5000, currency: "ARS", spread: 0.02 });

    expect(quote.effectiveRate).toBe(1020);
    expect(quote.cryptoAmount).toBeCloseTo(4.902, 3);
  });

  it("falls back to the client-wide spread", async () => {
    expect((await noa(0.05).quoteCrypto({ amount: 100, currency: "ARS" })).spread).toBe(0.05);
  });

  it("converts the other way when given a crypto amount", async () => {
    const quote = await noa().quoteCrypto({ cryptoAmount: 2.5, currency: "ARS" });
    expect(quote.fiatAmount).toBe(2500);
    expect(quote.cryptoAmount).toBe(2.5);
  });

  it("refuses both (or neither) of amount/cryptoAmount", async () => {
    await expect(noa().quoteCrypto({ currency: "ARS" })).rejects.toThrow(/exactly one/);
    await expect(noa().quoteCrypto({ amount: 1, cryptoAmount: 1, currency: "ARS" })).rejects.toThrow(/exactly one/);
  });
});
