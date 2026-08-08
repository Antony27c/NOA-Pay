/**
 * Tests for AbroadProvider and the crypto-rail path it exercises in NoaPay.
 *
 * All against a mock fetch — never the live API. Abroad has no sandbox, so a
 * test that talked to it for real would mint genuine PIX charges.
 */

import { describe, expect, it } from "vitest";
import { NoaPay } from "@/core/NoaPay";
import { AbroadProvider } from "@/providers/abroad/AbroadProvider";
import { AbroadKycRequiredError, AbroadQuoteError } from "@/client/abroad/errors";
import type { ProviderQuote, QuoteBreakdown } from "@/core/types";
import { createMockFetch } from "./helpers/mockFetch";

const ONRAMP_QUOTE = {
  quote_id: "q-onramp-1",
  value: 18.975411,
  fee: { amount: "0.189754", currency: "USDC", type: "percentage" },
  expiration_time: 1786030685661,
};

const REVERSE_QUOTE = {
  quote_id: "q-reverse-1",
  value: 97.72,
  fee: { amount: "0.491505", currency: "USDC", type: "combined" },
  expiration_time: 1786030688347,
};

function provider(rules: Parameters<typeof createMockFetch>[0], options?: { name?: string }) {
  const mock = createMockFetch(rules);
  return {
    mock,
    abroad: new AbroadProvider({ apiKey: "partner_test", userId: "user-1", fetch: mock.fetchImpl, ...options }),
  };
}

/**
 * The `QuoteBreakdown` the engine would have frozen from a `ProviderQuote`.
 * Offramp never goes through `NoaPay` (the paywall engine only collects), so
 * the outbound tests below build it the same way and call the provider directly.
 */
function toBreakdown(quote: ProviderQuote, currency: string): QuoteBreakdown {
  const rate = quote.fiatAmount / quote.cryptoAmount;
  return {
    asset: "USDC",
    currency,
    rate,
    spread: 0,
    effectiveRate: rate,
    fiatAmount: quote.fiatAmount,
    cryptoAmount: quote.cryptoAmount,
    quotedAt: Date.now(),
    provider: "abroad",
    providerQuoteId: quote.quoteId,
    fee: quote.fee,
    expiresAt: quote.expiresAt,
  };
}

describe("AbroadProvider quoting", () => {
  it("prices an onramp from the fiat side and reports its own fee", async () => {
    const { abroad, mock } = provider([{ route: "POST /quote/onramp", response: ONRAMP_QUOTE }]);

    const quote = await abroad.getQuote({ direction: "onramp", currency: "BRL", asset: "USDC", amount: 100 });

    expect(quote).toMatchObject({
      quoteId: "q-onramp-1",
      fiatAmount: 100,
      cryptoAmount: 18.975411,
      fee: { amount: 0.189754, currency: "USDC", type: "percentage" },
      expiresAt: 1786030685661,
    });
    expect(mock.requests[0]!.body).toMatchObject({
      target_currency: "BRL",
      payment_method: "PIX",
      network: "STELLAR",
      crypto_currency: "USDC",
      fiat_amount: 100,
    });
    expect(mock.requests[0]!.headers["x-api-key"]).toBe("partner_test");
  });

  it("uses the reverse endpoint when an offramp is quoted from the crypto side", async () => {
    const { abroad, mock } = provider([{ route: "POST /quote/reverse", response: REVERSE_QUOTE }]);

    const quote = await abroad.getQuote({ direction: "offramp", currency: "BRL", asset: "USDC", cryptoAmount: 20 });

    // `value` is FIAT on this endpoint — reading it as crypto would silently
    // quote the user ~5x what they asked to sell.
    expect(quote.fiatAmount).toBe(97.72);
    expect(quote.cryptoAmount).toBe(20);
    expect(mock.requests[0]!.body).toMatchObject({ source_amount: 20, target_currency: "BRL", payment_method: "PIX" });
  });

  it("routes COP over BREB rather than PIX", async () => {
    const { abroad, mock } = provider([{ route: "POST /quote/reverse", response: REVERSE_QUOTE }]);
    await abroad.getQuote({ direction: "offramp", currency: "COP", asset: "USDC", cryptoAmount: 20 });
    expect(mock.requests[0]!.body).toMatchObject({ target_currency: "COP", payment_method: "BREB" });
  });

  it("refuses an onramp quoted from the crypto side instead of approximating one", async () => {
    const { abroad } = provider([]);
    await expect(abroad.getQuote({ direction: "onramp", currency: "BRL", asset: "USDC", cryptoAmount: 20 })).rejects.toThrow(/fiat side only/i);
  });

  it("rejects a currency Abroad does not settle, naming the ones it does", async () => {
    const { abroad } = provider([]);
    await expect(abroad.getQuote({ direction: "onramp", currency: "ARS", asset: "USDC", amount: 1000 })).rejects.toThrow(/does not settle ARS.*BRL.*COP/is);
  });

  it("surfaces a below-minimum refusal as a typed, coded error", async () => {
    const { abroad } = provider([
      {
        route: "POST /quote/onramp",
        status: 400,
        response: { code: "minimum", reason: "The minimum allowed amount for BRL is 10 BRL", retryable: false },
      },
    ]);
    await expect(abroad.getQuote({ direction: "onramp", currency: "BRL", asset: "USDC", amount: 1 })).rejects.toMatchObject({
      name: "AbroadQuoteError",
      code: "minimum",
      retryable: false,
    });
    await expect(abroad.getQuote({ direction: "onramp", currency: "BRL", asset: "USDC", amount: 1 })).rejects.toBeInstanceOf(AbroadQuoteError);
  });
});

describe("AbroadProvider as a NoaPay crypto rail", () => {
  const chargeRules = [
    { route: "POST /quote/onramp", response: ONRAMP_QUOTE },
    {
      route: "POST /transaction",
      response: {
        id: "tx-1",
        kycRequired: false,
        transaction_reference: "ref-1",
        payment_instructions: { br_code: "00020126PIXPAYLOAD", expires_at: 1786030999000 },
      },
    },
  ];

  it("binds the charge to the quote it issued and to the buyer's wallet", async () => {
    const { abroad, mock } = provider(chargeRules);
    const pay = new NoaPay({ providers: [abroad] });

    const payment = await pay.createPayment({
      provider: "abroad",
      currency: "BRL",
      amount: 100,
      method: "qr",
      crypto: { destinationAddress: "GBUYER" },
    });

    expect(payment.charge).toMatchObject({ id: "tx-1", method: "qr", qr: "00020126PIXPAYLOAD", expiresAt: 1786030999000 });
    // The engine normalizes Abroad's own price onto the payment, with no spread of its own.
    expect(payment.quote).toMatchObject({ providerQuoteId: "q-onramp-1", fiatAmount: 100, cryptoAmount: 18.975411, spread: 0 });
    expect(payment.quote!.rate).toBe(payment.quote!.effectiveRate);

    const created = mock.requests.find((r) => r.path === "/transaction")!;
    // The same quote the user was shown — not a fresh one at a price they never saw.
    expect(created.body).toMatchObject({ quote_id: "q-onramp-1", user_id: "user-1", destination_address: "GBUYER" });
  });

  it("refuses to build a charge with no destination wallet, since Abroad delivers the crypto itself", async () => {
    const { abroad } = provider(chargeRules);
    const pay = new NoaPay({ providers: [abroad] });
    await expect(pay.createPayment({ provider: "abroad", currency: "BRL", amount: 100, method: "qr" })).rejects.toThrow(
      /crypto\.destinationAddress/,
    );
  });

  it("refuses to sell COP, which is payout-only", async () => {
    const { abroad } = provider([{ route: "POST /quote/onramp", response: ONRAMP_QUOTE }]);
    const pay = new NoaPay({ providers: [abroad] });
    await expect(
      pay.createPayment({ provider: "abroad", currency: "COP", amount: 80000, crypto: { destinationAddress: "GBUYER" } }),
    ).rejects.toThrow(/payout-only|does not settle/i);
  });

  it("raises a distinct, recoverable error when the user needs verifying", async () => {
    const { abroad } = provider([
      { route: "POST /quote/onramp", response: ONRAMP_QUOTE },
      { route: "POST /transaction", response: { id: null, kycRequired: true, transaction_reference: null } },
    ]);
    const pay = new NoaPay({ providers: [abroad] });

    // A 200 with kycRequired must NOT read as "the charge had no payment code".
    await expect(
      pay.createPayment({ provider: "abroad", currency: "BRL", amount: 100, crypto: { destinationAddress: "GBUYER" } }),
    ).rejects.toBeInstanceOf(AbroadKycRequiredError);
  });

  it("remembers the charged amount so a webhook can be reconciled against the payment", async () => {
    const { abroad } = provider([
      ...chargeRules,
      { route: "GET /transaction/tx-1", response: { id: "tx-1", status: "PAYMENT_COMPLETED", kycRequired: false, transaction_reference: "ref-1", user_id: "user-1", on_chain_tx_hash: "abc" } },
    ]);
    const pay = new NoaPay({ providers: [abroad] });
    const payment = await pay.createPayment({
      provider: "abroad",
      currency: "BRL",
      amount: 100,
      method: "qr",
      crypto: { destinationAddress: "GBUYER" },
    });

    // Abroad's status response carries no amount; without the creation-time
    // record this reads 0 and every reconciliation fails as a mismatch.
    const state = await abroad.getCharge("tx-1");
    expect(state).toMatchObject({ id: "tx-1", status: "approved", amount: 100, currency: "BRL", reference: payment.id });
  });

  it("maps a wrong-amount payment to rejected rather than to approved or pending", async () => {
    const { abroad } = provider([
      { route: "GET /transaction/tx-9", response: { id: "tx-9", status: "WRONG_AMOUNT", kycRequired: false, transaction_reference: "r", user_id: "u", on_chain_tx_hash: null } },
    ]);
    expect((await abroad.getCharge("tx-9")).status).toBe("rejected");
  });
});

describe("AbroadProvider offramp (outside the paywall engine)", () => {
  const offrampRules = [
    { route: "POST /quote/reverse", response: REVERSE_QUOTE },
    {
      route: "POST /transaction",
      response: {
        id: "tx-off-1",
        kycRequired: false,
        transaction_reference: "ref-off-1",
        payment_context: {
          blockchain: "STELLAR",
          chainFamily: "stellar",
          chainId: "stellar:pubnet",
          cryptoCurrency: "USDC",
          depositAddress: "GDEPOSIT",
          memo: "memo-token",
          memoType: "text",
          amount: 20,
          decimals: 7,
          mintAddress: null,
          rpcUrl: null,
          notify: { required: false, endpoint: null },
        },
      },
    },
  ];

  /** Quote then open the offramp — what `NoaRamp.offramp` used to run for you. */
  async function openOfframp(abroad: AbroadProvider, destination: Record<string, unknown>) {
    const quote = await abroad.getQuote({ direction: "offramp", currency: "BRL", asset: "USDC", cryptoAmount: 20 });
    return abroad.createOfframpDeposit!({
      cryptoAmount: 20,
      asset: "USDC",
      currency: "BRL",
      reference: "ref-1",
      destination,
      quote: toBreakdown(quote, "BRL"),
    });
  }

  it("returns the deposit address and memo the moment the order is created", async () => {
    const { abroad, mock } = provider(offrampRules);

    const deposit = await openOfframp(abroad, { accountNumber: "seller@pix.test", taxId: "00000000000" });

    expect(deposit).toMatchObject({
      id: "tx-off-1",
      address: "GDEPOSIT",
      memo: "memo-token",
      memoType: "text",
      amount: 20,
      asset: "USDC",
      network: "STELLAR",
      chainId: "stellar:pubnet",
      fiatAmount: 97.72,
      currency: "BRL",
    });
    expect(mock.requests.find((r) => r.path === "/transaction")!.body).toMatchObject({
      quote_id: "q-reverse-1",
      account_number: "seller@pix.test",
      tax_id: "00000000000",
    });
  });

  it("refuses to open an offramp without the payee's bank details", async () => {
    const { abroad } = provider(offrampRules);

    await expect(openOfframp(abroad, {})).rejects.toThrow(/PIX key/i);
    await expect(openOfframp(abroad, { accountNumber: "a@b.c" })).rejects.toThrow(/tax id/i);
  });

  it("accepts the destination spellings a caller's own form is likely to produce", async () => {
    const { abroad, mock } = provider(offrampRules);
    await openOfframp(abroad, { pixKey: "seller@pix.test", cpf: "123" });
    expect(mock.requests.find((r) => r.path === "/transaction")!.body).toMatchObject({
      account_number: "seller@pix.test",
      tax_id: "123",
    });
  });

  it("refuses when the provider returns no deposit address, rather than returning an unusable order", async () => {
    const { abroad } = provider([
      { route: "POST /quote/reverse", response: REVERSE_QUOTE },
      { route: "POST /transaction", response: { id: "tx-off-2", kycRequired: false, transaction_reference: "r", payment_context: null } },
    ]);
    await expect(openOfframp(abroad, { accountNumber: "a@b.c", taxId: "1" })).rejects.toThrow(/no deposit address/i);
  });
});

describe("AbroadProvider KYC", () => {
  it("reads the verification status for its configured user", async () => {
    const { abroad, mock } = provider([{ route: "GET /kyc/status", response: { hasApproved: false, status: "PENDING" } }]);
    expect(await abroad.getKycStatus()).toEqual({ approved: false, status: "PENDING" });
    expect(mock.requests[0]!.url).toContain("userId=user-1");
  });

  it("submits identity fields and the document as multipart", async () => {
    const { abroad, mock } = provider([{ route: "POST /kyc", status: 201, response: { status: "APPROVED" } }]);

    const result = await abroad.client.submitKyc(
      {
        userId: "user-1",
        fullName: "Ada Lovelace",
        documentType: "ID",
        documentNumber: "123",
        dateOfBirth: "1990-01-31",
        nationality: "BR",
        city: "São Paulo",
        address: "Rua 1",
        email: "ada@example.com",
        phone: "+5511999999999",
      },
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }),
    );

    expect(result.status).toBe("APPROVED");
    const body = mock.requests[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ userId: "user-1", fullName: "Ada Lovelace", nationality: "BR" });
    expect(body.document).toBeDefined();
    // fetch must set its own multipart boundary — a hand-set Content-Type breaks the body.
    expect(mock.requests[0]!.headers["content-type"]).toBeUndefined();
  });
});
