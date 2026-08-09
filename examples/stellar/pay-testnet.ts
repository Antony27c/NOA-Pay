/**
 * Pay a USDC charge on Stellar TESTNET, from the payer wallet
 * `demo:usdc:setup` provisioned.
 *
 *   npm run demo:usdc:pay -- <reference> <amount>
 *
 * `<reference>` is the memo the demo's payment screen shows under "Memo
 * (required)", and `<amount>` is the figure next to "Send exactly". Both
 * are copyable from that screen. Within a few seconds the demo's poll asks
 * Horizon, sees the transfer, and the charge flips to approved — the same
 * path a real payer's wallet would take, with no simulator in it.
 *
 * This exists because the alternative for testing the USDC rail is opening
 * a wallet app, funding it, and typing a 56-character address and a memo by
 * hand for every run.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { Asset } from "@stellar/stellar-sdk";
import { CENTRE_USDC_ISSUER_TESTNET } from "../../src/index";
import { TESTNET_HORIZON, assetBalance, keypairFrom, sendAsset, testnetServer } from "../helpers/stellar-testnet";
import { isMainModule } from "../helpers/isMain";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
loadEnv({ path: path.join(ROOT, ".env.test") });

const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

async function main(): Promise<void> {
  const [reference, amount] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (!reference || !amount || !(Number(amount) > 0)) {
    console.error(
      'Usage: npm run demo:usdc:pay -- <reference> <amount>\n' +
        '  e.g. npm run demo:usdc:pay -- noa-abc123-def456 27.19\n' +
        "  Both values are on the demo's payment screen — the memo and the exact amount.",
    );
    process.exit(1);
  }

  const payerSecret = env("STELLAR_PAYER_SECRET");
  const destination = env("STELLAR_USDC_ADDRESS");
  if (!payerSecret || !destination) {
    console.error(
      "✘ No payer wallet in .env.test. Run `npm run demo:usdc:setup` first — it creates the accounts, adds the\n" +
        "  USDC trustlines and writes STELLAR_PAYER_SECRET / STELLAR_USDC_ADDRESS back here.",
    );
    process.exit(1);
  }

  const server = testnetServer(env("STELLAR_HORIZON_URL") ?? TESTNET_HORIZON);
  const asset = new Asset(env("STELLAR_USDC_ASSET_CODE") ?? "USDC", env("STELLAR_USDC_ISSUER") ?? CENTRE_USDC_ISSUER_TESTNET);
  const { keypair: payer } = keypairFrom(payerSecret);

  const held = await assetBalance(server, payer.publicKey(), asset);
  if (held === null) {
    console.error(`✘ ${payer.publicKey()} has no ${asset.getCode()} trustline. Re-run \`npm run demo:usdc:setup\`.`);
    process.exit(1);
  }
  if (Number(held) < Number(amount)) {
    console.error(`✘ Payer holds ${held} ${asset.getCode()}, which doesn't cover ${amount}. Re-run \`npm run demo:usdc:setup\` to top it up.`);
    process.exit(1);
  }

  const hash = await sendAsset(server, payer, destination, asset, Number(amount).toFixed(7), reference);
  console.log(`Sent ${amount} ${asset.getCode()} → ${destination}`);
  console.log(`memo: ${reference}`);
  console.log(`tx:   ${hash}`);
  console.log("\nThe demo polls every 4s — the charge should turn approved on its own.");
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    const detail = error?.response?.data?.extras?.result_codes ?? error?.response?.data ?? error;
    console.error("✘ Payment failed:", detail);
    process.exit(1);
  });
}
