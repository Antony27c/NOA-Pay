/** Tests for UsdcProvider — collecting a fiat-priced payment in USDC on Stellar. */

import { describe, expect, it } from "vitest";
import { NoaPay } from "@/core/NoaPay";
import { ProviderError } from "@/core/errors";
import { CIRCLE_USDC_ISSUER, UsdcProvider } from "@/providers/usdc/UsdcProvider";

const ADDRESS = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ORACLE = { getRate: async () => 1000 }; // 1 USDC = 1000 ARS

/** A Horizon payment record, with only the fields the provider reads. */
function credit(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    type: "payment",
    amount: "5.0000000",
    asset_code: "USDC",
    asset_issuer: CIRCLE_USDC_ISSUER,
    from: "GPAYER",
    to: ADDRESS,
    transaction_hash: "abc123",
    created_at: "2026-08-09T00:00:00Z",
    transaction: { memo: "order-1", memo_type: "text", successful: true },
    ...overrides,
  };
}

/** A fetch that answers Horizon's payments feed with `records`, and counts calls. */
function horizon(records: unknown[]) {
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ _embedded: { records } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

function provider(fetchImpl: typeof fetch, options: Record<string, unknown> = {}) {
  return new UsdcProvider({ address: ADDRESS, oracle: ORACLE, fetch: fetchImpl, ...options });
}

describe("UsdcProvider — construction", () => {
  it("requires an address and an oracle", () => {
    const { fetchImpl } = horizon([]);
    expect(() => new UsdcProvider({ address: "", oracle: ORACLE, fetch: fetchImpl })).toThrow(/address.*required/i);
    // @ts-expect-error — deliberately omitting the oracle
    expect(() => new UsdcProvider({ address: ADDRESS, fetch: fetchImpl })).toThrow(/oracle.*required/i);
  });

  it("defaults to Circle's mainnet USDC on public Horizon", () => {
    const { fetchImpl } = horizon([]);
    const usdc = provider(fetchImpl);
    expect(usdc.name).toBe("usdc");
    expect(usdc.assetCode).toBe("USDC");
    expect(usdc.issuer).toBe(CIRCLE_USDC_ISSUER);
    expect(usdc.horizonUrl).toBe("https://horizon.stellar.org");
  });
});

describe("UsdcProvider — createCharge", () => {
  it("prices the fiat amount in USDC and returns where to send it", async () => {
    const { fetchImpl } = horizon([]);
    const charge = await provider(fetchImpl).createCharge({
      amount: 5000,
      currency: "ARS",
      method: "auto",
      reference: "order-1",
    });

    expect(charge.method).toBe("transfer");
    expect(charge.id).toBe("order-1"); // the memo IS the id on this rail
    expect(charge.deposit).toEqual({
      network: "stellar",
      asset: "USDC",
      accountNumber: ADDRESS,
      reference: "order-1",
      amount: "5", // 5000 ARS / 1000 = 5 USDC
    });
  });

  it("encodes a SEP-0007 payment URI as the QR payload", async () => {
    const { fetchImpl } = horizon([]);
    const charge = await provider(fetchImpl).createCharge({
      amount: 5000,
      currency: "ARS",
      method: "auto",
      reference: "order-1",
    });

    expect(charge.qr).toContain("web+stellar:pay?");
    const params = new URLSearchParams(charge.qr!.split("?")[1]);
    expect(params.get("destination")).toBe(ADDRESS);
    expect(params.get("amount")).toBe("5");
    expect(params.get("asset_code")).toBe("USDC");
    expect(params.get("asset_issuer")).toBe(CIRCLE_USDC_ISSUER);
    expect(params.get("memo")).toBe("order-1");
    expect(params.get("memo_type")).toBe("MEMO_TEXT");
  });

  it("applies the spread in your favour: the payer sends less USDC for the same price", async () => {
    const { fetchImpl } = horizon([]);
    const charge = await provider(fetchImpl, { spread: 0.02 }).createCharge({
      amount: 5000,
      currency: "ARS",
      method: "auto",
      reference: "order-1",
    });

    // 5000 / (1000 * 1.02) = 4.9019608
    expect(charge.deposit?.amount).toBe("4.9019608");
  });

  it("treats a price already listed in USDC as a no-op conversion, without calling the oracle", async () => {
    const { fetchImpl } = horizon([]);
    const oracle = {
      getRate: async () => {
        throw new Error("the oracle should not be consulted here");
      },
    };
    const charge = await provider(fetchImpl, { oracle }).createCharge({
      amount: 12.5,
      currency: "USDC",
      method: "auto",
      reference: "order-1",
    });

    expect(charge.deposit?.amount).toBe("12.5");
  });

  it("rejects a reference too long for a Stellar text memo instead of truncating it", async () => {
    const { fetchImpl } = horizon([]);
    const tooLong = "order-that-is-far-too-long-to-fit-in-a-memo";

    await expect(
      provider(fetchImpl).createCharge({ amount: 100, currency: "ARS", method: "auto", reference: tooLong }),
    ).rejects.toThrow(/28/);
  });

  it("carries the expiry through to the charge", async () => {
    const { fetchImpl } = horizon([]);
    const charge = await provider(fetchImpl).createCharge({
      amount: 5000,
      currency: "ARS",
      method: "auto",
      reference: "order-1",
      expiresInMinutes: 30,
    });

    expect(charge.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe("UsdcProvider — reading what arrived", () => {
  async function charged(records: unknown[], options: Record<string, unknown> = {}) {
    const { fetchImpl, urls } = horizon(records);
    const usdc = provider(fetchImpl, options);
    await usdc.createCharge({ amount: 5000, currency: "ARS", method: "auto", reference: "order-1", ...(options.charge as object) });
    return { usdc, urls };
  }

  it("stays pending while nothing has arrived", async () => {
    const { usdc } = await charged([]);
    const state = await usdc.findChargeByReference("order-1");

    expect(state.status).toBe("pending");
    expect(state.amount).toBe(0);
    expect(state.currency).toBe("USDC");
  });

  it("approves once the transfers carrying the memo cover the quoted amount", async () => {
    const { usdc } = await charged([credit()]);
    const state = await usdc.findChargeByReference("order-1");

    expect(state.status).toBe("approved");
    expect(state.amount).toBe(5);
    expect(state.reference).toBe("order-1");
  });

  it("sums several transfers under the same memo", async () => {
    const { usdc } = await charged([credit({ amount: "2.0000000" }), credit({ amount: "3.0000000", transaction_hash: "def456" })]);
    const state = await usdc.findChargeByReference("order-1");

    expect(state.status).toBe("approved");
    expect(state.amount).toBe(5);
  });

  it("reports a partial transfer as pending, not paid", async () => {
    const { usdc } = await charged([credit({ amount: "1.0000000" })]);
    const state = await usdc.findChargeByReference("order-1");

    expect(state.status).toBe("pending");
    expect(state.raw).toMatchObject({ expected: 5, received: 1, partial: true });
  });

  it("absorbs a rounding shortfall within the tolerance", async () => {
    const { usdc } = await charged([credit({ amount: "4.9950000" })]);
    expect((await usdc.findChargeByReference("order-1")).status).toBe("approved");
  });

  it("ignores transfers that aren't this charge: wrong memo, wrong asset, wrong issuer, failed tx, outbound", async () => {
    const { usdc } = await charged([
      credit({ transaction: { memo: "order-2", memo_type: "text", successful: true } }),
      credit({ transaction: { memo: "order-1", memo_type: "id", successful: true } }),
      credit({ asset_code: "EURC" }),
      credit({ asset_issuer: "GSOMEONEELSE" }),
      credit({ transaction: { memo: "order-1", memo_type: "text", successful: false } }),
      credit({ to: "GSOMEWHEREELSE" }), // the outbound leg of a path payment
    ]);

    const state = await usdc.findChargeByReference("order-1");
    expect(state.status).toBe("pending");
    expect(state.amount).toBe(0);
  });

  it("counts a path payment that credits the address", async () => {
    const { usdc } = await charged([credit({ type: "path_payment_strict_send" })]);
    expect((await usdc.findChargeByReference("order-1")).status).toBe("approved");
  });

  it("expires an unpaid charge once its expiry has passed", async () => {
    const { fetchImpl } = horizon([]);
    const usdc = provider(fetchImpl, {
      // Look the expectation up as if it had been stored, with an expiry in the past.
      expectedAmount: () => ({ amount: 5, expiresAt: Date.now() - 1000 }),
    });

    expect((await usdc.findChargeByReference("order-1")).status).toBe("expired");
  });

  it("still approves a charge paid after its expiry — money that arrived is not undone", async () => {
    const { fetchImpl } = horizon([credit()]);
    const usdc = provider(fetchImpl, { expectedAmount: () => ({ amount: 5, expiresAt: Date.now() - 1000 }) });

    expect((await usdc.findChargeByReference("order-1")).status).toBe("approved");
  });

  it("getCharge is the same lookup — the memo is the id", async () => {
    const { usdc } = await charged([credit()]);
    expect(await usdc.getCharge("order-1")).toEqual(await usdc.findChargeByReference("order-1"));
  });
});

describe("UsdcProvider — knowing how much was owed", () => {
  it("throws rather than guess for a reference it never quoted", async () => {
    const { fetchImpl } = horizon([credit()]);
    await expect(provider(fetchImpl).findChargeByReference("order-unknown")).rejects.toThrow(
      /No quoted amount known/,
    );
  });

  it("prefers your stored lookup over its own in-memory record", async () => {
    const { fetchImpl } = horizon([credit({ amount: "5.0000000" })]);
    // Quoted at 5 USDC in memory, but the stored record says 50 was owed.
    const usdc = provider(fetchImpl, { expectedAmount: () => 50 });
    await usdc.createCharge({ amount: 5000, currency: "ARS", method: "auto", reference: "order-1" });

    const state = await usdc.findChargeByReference("order-1");
    expect(state.status).toBe("pending");
    expect(state.raw).toMatchObject({ expected: 50, received: 5, partial: true });
  });

  it("falls back to its own record when the lookup has nothing", async () => {
    const { fetchImpl } = horizon([credit()]);
    const usdc = provider(fetchImpl, { expectedAmount: () => undefined });
    await usdc.createCharge({ amount: 5000, currency: "ARS", method: "auto", reference: "order-1" });

    expect((await usdc.findChargeByReference("order-1")).status).toBe("approved");
  });
});

describe("UsdcProvider — Horizon errors", () => {
  it("reports a missing account as a configuration problem, not as unpaid", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ title: "Resource Missing" }), { status: 404 })) as typeof fetch;
    const usdc = provider(fetchImpl, { expectedAmount: () => 5 });

    await expect(usdc.findChargeByReference("order-1")).rejects.toThrow(ProviderError);
    await expect(usdc.findChargeByReference("order-1")).rejects.toThrow(/does GA5ZSE.*exist/);
  });
});

describe("UsdcProvider — inside NoaPay", () => {
  it("creates a payment with deposit instructions and a rendered QR", async () => {
    const { fetchImpl } = horizon([]);
    const noa = new NoaPay({ providers: [provider(fetchImpl)] });

    const payment = await noa.createPayment({ amount: 5000, currency: "ARS", reference: "order-1" });

    expect(payment.provider).toBe("usdc");
    expect(payment.method).toBe("transfer");
    expect(payment.status).toBe("pending");
    expect(payment.deposit?.amount).toBe("5");
    expect(payment.qr).toContain("web+stellar:pay?");
    expect(payment.qrImage).toMatch(/^data:image\/png;base64,/);
    expect(payment.synthesizedQr).toBe(true);
  });

  it("findPayment reports the on-chain state", async () => {
    const { fetchImpl } = horizon([credit()]);
    const noa = new NoaPay({ providers: [provider(fetchImpl)] });
    await noa.createPayment({ amount: 5000, currency: "ARS", reference: "order-1" });

    expect(await noa.findPayment("order-1")).toMatchObject({
      provider: "usdc",
      status: "approved",
      amount: 5,
      currency: "USDC",
    });
  });

  it("handleWebhook ignores this rail rather than failing — a chain never calls you", async () => {
    const { fetchImpl } = horizon([]);
    const noa = new NoaPay({ providers: [provider(fetchImpl)] });

    expect(await noa.handleWebhook({ body: "{}", headers: {} })).toEqual({ provider: "usdc", ignored: true });
  });
});
