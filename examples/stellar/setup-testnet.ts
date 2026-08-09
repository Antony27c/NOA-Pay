/**
 * Provision the demo's Stellar TESTNET wallets, then write them back into
 * the env file the demo reads.
 *
 *   npm run demo:usdc:setup              (→ .env.test)
 *   npm run demo:usdc:setup -- --env=production   (refuses: mainnet has no friendbot)
 *
 * Idempotent. Run it once before `npm run demo:ui`, and again after any
 * Stellar testnet reset — the reset wipes every account, and re-running
 * recreates them under the same keys.
 *
 * WHAT IT GUARANTEES, which is the whole point:
 *
 *   - the receiving wallet EXISTS on testnet (a Stellar address is just a
 *     public key until somebody funds it), and
 *   - it TRUSTS the USDC being sent to it. Without a trustline the network
 *     rejects the incoming payment with `op_no_trust`, so the demo would
 *     show a QR nobody can actually pay.
 *
 * WHICH USDC. The real testnet USDC by default — the one issued by CENTRE
 * (`home_domain: centre.io`), which is what testnet wallets, anchors and
 * explorers already know as USDC. Nothing here can mint it, so the payer
 * wallet has to be topped up from a faucet.
 *
 * Point `STELLAR_USDC_ISSUER` at an account whose `STELLAR_ISSUER_SECRET`
 * you also hold and the script switches to minting instead: it funds the
 * payer itself, and the whole flow runs without depending on anyone's
 * faucet — at the cost of the asset being your own USDC-shaped token rather
 * than the one everything else on testnet recognises.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { Asset } from "@stellar/stellar-sdk";
import { CENTRE_USDC_ISSUER_TESTNET } from "../../src/index";
import {
  TESTNET_HORIZON,
  ensureIssuer,
  ensureTrustline,
  fundPayer,
  keypairFrom,
  testnetServer,
} from "../helpers/stellar-testnet";
import { isMainModule } from "../helpers/isMain";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const envFlag = process.argv.find((arg) => arg.startsWith("--env="));
const DEMO_ENV = envFlag ? envFlag.slice("--env=".length) : "test";
if (DEMO_ENV !== "test") {
  console.error(
    `✘ --env=${DEMO_ENV} is not supported. This script funds accounts through friendbot and mints an asset, ` +
      "both of which are testnet-only. Production wallets are created by whoever owns the keys, not by a demo script.",
  );
  process.exit(1);
}

const ENV_PATH = path.join(ROOT, ".env.test");
loadEnv({ path: ENV_PATH });

const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

/**
 * Upsert `KEY="value"` in the env file, leaving every comment and every
 * other line exactly where it was — this file is hand-maintained and
 * heavily commented, so rewriting it wholesale would throw that away.
 */
function writeEnv(updates: Record<string, string>): void {
  const original = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  let text = original;
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}="${value}"`;
    const existing = new RegExp(`^${key}=.*$`, "m");
    text = existing.test(text) ? text.replace(existing, line) : `${text.replace(/\s*$/, "")}${eol}${line}${eol}`;
  }
  writeFileSync(ENV_PATH, text, "utf8");
}

async function main(): Promise<void> {
  const horizonUrl = env("STELLAR_HORIZON_URL") ?? TESTNET_HORIZON;
  const server = testnetServer(horizonUrl);
  const assetCode = env("STELLAR_USDC_ASSET_CODE") ?? "USDC";

  const updates: Record<string, string> = {};

  // --- the issuer ---------------------------------------------------------
  //
  // Testnet USDC means CENTRE's unless told otherwise. Minting is gated on
  // actually BEING the issuer: holding some issuer secret proves nothing if
  // it doesn't open the account the asset is issued from, and quietly
  // minting a same-code token from a different key would produce an asset
  // that looks like USDC in every log and is accepted by nothing.
  const issuerPublicKey = env("STELLAR_USDC_ISSUER") ?? CENTRE_USDC_ISSUER_TESTNET;
  const issuerSecret = env("STELLAR_ISSUER_SECRET");
  let issuerKeypair = null as ReturnType<typeof keypairFrom>["keypair"] | null;

  if (issuerSecret) {
    const { keypair } = keypairFrom(issuerSecret);
    if (keypair.publicKey() === issuerPublicKey) issuerKeypair = keypair;
    else {
      console.log(
        `note     STELLAR_ISSUER_SECRET opens ${keypair.publicKey()}, which does not issue this asset — ignoring it.`,
      );
    }
  }

  if (issuerKeypair) {
    const report = await ensureIssuer(server, issuerKeypair);
    console.log(`issuer   ${report.publicKey}  ${report.created ? "(created)" : "(already on testnet)"}  — ours, can mint`);
  } else {
    console.log(`issuer   ${issuerPublicKey}  (CENTRE's testnet USDC — external, nothing here can mint it)`);
  }
  updates.STELLAR_USDC_ISSUER = issuerPublicKey;

  const asset = new Asset(assetCode, issuerPublicKey);

  // --- the receiving wallet (what the demo collects into) -----------------
  const { keypair: receiver, generated: receiverGenerated } = keypairFrom(env("STELLAR_USDC_SECRET"));
  if (receiverGenerated) updates.STELLAR_USDC_SECRET = receiver.secret();
  const receiverReport = await ensureTrustline(server, receiver, asset);
  updates.STELLAR_USDC_ADDRESS = receiver.publicKey();
  updates.STELLAR_NETWORK = "testnet";
  updates.STELLAR_HORIZON_URL = horizonUrl;
  console.log(
    `receiver ${receiverReport.publicKey}  ${receiverReport.created ? "(created)" : "(already on testnet)"}, ` +
      `${assetCode} trustline ${receiverReport.trustlineAdded ? "ADDED" : "already active"}, balance ${receiverReport.balance}`,
  );

  // --- a payer, so the flow can actually be completed ---------------------
  //
  // Provisioned either way: the trustline is what lets it HOLD the asset, and
  // it needs one whether the funds come from us or from a faucet.
  const { keypair: payer, generated: payerGenerated } = keypairFrom(env("STELLAR_PAYER_SECRET"));
  if (payerGenerated) updates.STELLAR_PAYER_SECRET = payer.secret();
  const payerReport = await ensureTrustline(server, payer, asset);
  updates.STELLAR_PAYER_ADDRESS = payer.publicKey();
  const payerBalance = issuerKeypair
    ? await fundPayer(server, issuerKeypair, payer, asset)
    : (payerReport.balance ?? "0");
  console.log(
    `payer    ${payerReport.publicKey}  ${payerReport.created ? "(created)" : "(already on testnet)"}, ` +
      `${assetCode} trustline ${payerReport.trustlineAdded ? "ADDED" : "already active"}, balance ${payerBalance}`,
  );

  writeEnv(updates);
  console.log(`\nWrote ${Object.keys(updates).join(", ")} to .env.test`);

  console.log(
    issuerKeypair
      ? "\nThe USDC rail is now live on testnet. `npm run demo:ui` collects into the receiver above;\n" +
          "pay a charge with `npm run demo:usdc:pay -- <reference> <amount>` (the reference is the memo\n" +
          "the payment screen shows) and the demo's poll will flip it to approved."
      : `\nBoth wallets trust ${assetCode} from ${issuerPublicKey}, so the rail is live and can receive.\n` +
          `Nothing here can mint CENTRE's USDC, so top the payer up once from a testnet faucet\n` +
          `(https://faucet.circle.com — pick Stellar Testnet, paste ${payer.publicKey()}).\n` +
          "After that, `npm run demo:usdc:pay -- <reference> <amount>` pays a charge with the right memo —\n" +
          "and the memo is not optional: it is the only thing tying a transfer to an order.",
  );
  console.log("\nStellar resets testnet periodically, which deletes these accounts. Re-run this script if the rail stops answering.");
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error("✘ Testnet setup failed:", error?.response?.data ?? error);
    process.exit(1);
  });
}
