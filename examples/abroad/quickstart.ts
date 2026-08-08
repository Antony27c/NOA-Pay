/**
 * Abroad Finance quickstart — read-only. Prints the partner account, the
 * live corridors, and real quotes on both legs, plus the KYC status of one
 * user. Nothing here moves money.
 *
 * ⚠ ABROAD HAS NO SANDBOX. Every corridor it publishes is mainnet — you'll
 * see `stellar:pubnet` in the output below — and the partner key is a live
 * credential. That's why this script stops at quoting: the next call,
 * `POST /transaction`, mints a real PIX charge (onramp) or a real deposit
 * address expecting real Circle USDC (offramp). Warn the user about exactly
 * that before taking anyone's money.
 *
 * Run:  npx tsx examples/abroad/quickstart.ts
 * Env:  ABROAD_API_KEY in .env (or .env.test — same key, there is only one)
 */

import "dotenv/config";
import { AbroadProvider, FiatCurrency, AbroadQuoteError } from "../../src/index";
import { isMainModule } from "../helpers/isMain";

export async function runAbroadQuickstart() {
  const apiKey = process.env.ABROAD_API_KEY?.trim();
  if (!apiKey) {
    console.error("✘ ABROAD_API_KEY is not set. Add it to .env (see .env.example).");
    return;
  }

  const abroad = new AbroadProvider({ apiKey, userId: "noa-quickstart-user" });

  // 1. Who the key belongs to. `needsKyc`/`isKybApproved` are the account's
  //    own onboarding state — a transaction can be refused on those grounds
  //    even when every corridor below looks open.
  const partner = await abroad.client.getPartner();
  console.log(`Partner: ${partner.name} (${partner.country ?? "?"}) — KYB approved: ${partner.isKybApproved}, needs KYC: ${partner.needsKyc}`);

  // 2. Coverage, straight from the API rather than hardcoded — limits and
  //    corridors change, and `chainId` is where "there is no testnet"
  //    becomes visible rather than a claim in a comment.
  for (const direction of ["FIAT_TO_CRYPTO", "CRYPTO_TO_FIAT"] as const) {
    const corridors = await abroad.client.getCorridors(direction);
    console.log(`\n${direction} corridors:`);
    for (const c of corridors) {
      console.log(
        `  ${c.cryptoCurrency} on ${c.blockchain} (${c.chainId}) ↔ ${c.targetCurrency} via ${c.paymentMethod}` +
          `  [${c.minAmount ?? "—"} – ${c.maxAmount ?? "—"} ${c.targetCurrency}]`,
      );
    }
  }

  // 3. Abroad's own pricing. It quotes every order itself — there is no
  //    oracle or spread anywhere in this library — so `fee` and `quoteId`
  //    below are the real numbers the buyer would be charged.
  const buy = await abroad.getQuote({ direction: "onramp", currency: FiatCurrency.BRL, asset: "USDC", amount: 100 });
  console.log(`\nBuy  100 BRL → ${buy.cryptoAmount} USDC  (fee ${buy.fee?.amount} ${buy.fee?.currency}, quote ${buy.quoteId})`);

  const sell = await abroad.getQuote({ direction: "offramp", currency: FiatCurrency.BRL, asset: "USDC", cryptoAmount: 20 });
  console.log(`Sell 20 USDC → ${sell.fiatAmount} BRL  (fee ${sell.fee?.amount} ${sell.fee?.currency})`);

  const sellCop = await abroad.getQuote({ direction: "offramp", currency: FiatCurrency.COP, asset: "USDC", cryptoAmount: 20 });
  console.log(`Sell 20 USDC → ${sellCop.fiatAmount} COP  (fee ${sellCop.fee?.amount} ${sellCop.fee?.currency})`);

  // 4. Refusals are ordinary answers, not crashes: an amount outside the
  //    corridor comes back as a typed error carrying Abroad's own code, so a
  //    UI can say "below the minimum" instead of "something went wrong".
  try {
    await abroad.getQuote({ direction: "onramp", currency: FiatCurrency.BRL, asset: "USDC", amount: 1 });
  } catch (error) {
    if (error instanceof AbroadQuoteError) console.log(`\nBelow-minimum quote → ${error.code}: ${error.message}`);
    else throw error;
  }

  // 5. KYC gate. Abroad also reports this on the transaction response, but
  //    reading it up front is what lets you present verification as an extra
  //    step instead of failing a checkout the user already committed to.
  const kyc = await abroad.getKycStatus();
  console.log(`\nKYC for noa-quickstart-user: ${kyc.status ?? "not started"} (approved: ${kyc.approved})`);
  console.log("\nStopping before POST /transaction — that call charges real money on mainnet.");
}

if (isMainModule(import.meta.url)) {
  runAbroadQuickstart().catch(console.error);
}
