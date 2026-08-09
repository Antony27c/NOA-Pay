/**
 * Provisioning helpers for the demo's Stellar TESTNET accounts.
 *
 * Everything here is idempotent and testnet-only: it funds through
 * friendbot, which does not exist on the public network, and it refuses
 * outright to run against a mainnet Horizon. Re-running after Stellar's
 * periodic testnet reset (which wipes every account) puts things back.
 *
 * The three accounts a USDC demo needs:
 *
 *   ISSUER    the account the asset is issued BY. On testnet you generally
 *             want your own — Circle's testnet USDC can only be obtained
 *             from Circle's faucet, so an issuer you hold the key to is the
 *             difference between "the flow is walkable" and "the flow is
 *             walkable if a third party's faucet is up".
 *   RECEIVER  where the demo collects. Needs to EXIST (a Stellar account
 *             isn't created by being referenced) and needs a TRUSTLINE to
 *             the asset — without one the network rejects the payment, and
 *             the payer's transfer fails rather than sitting unmatched.
 *   PAYER     a wallet holding some of the asset, so a payment can actually
 *             be made. Only provisionable when we hold the issuer's key,
 *             since funding it means minting.
 */

import { Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, Transaction, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";

export const TESTNET_HORIZON = "https://horizon-testnet.stellar.org";
export const FRIENDBOT = "https://friendbot.stellar.org";

/** How much the issuer mints into the payer wallet, once. Enough for a long demo, meaningless money. */
const PAYER_FUNDING = "5000";

export interface StellarAccountReport {
  publicKey: string;
  /** `true` when this run created the account (friendbot), rather than finding it. */
  created: boolean;
  /** `true` when this run added the trustline. `undefined` for accounts that don't need one (the issuer). */
  trustlineAdded?: boolean;
  /** Balance of the demo asset after provisioning, when the account holds one. */
  balance?: string;
}

export function testnetServer(horizonUrl: string = TESTNET_HORIZON): Horizon.Server {
  if (!/testnet/i.test(horizonUrl)) {
    throw new Error(
      `Refusing to provision against "${horizonUrl}" — these helpers fund through friendbot and mint assets, ` +
        "which only makes sense on testnet.",
    );
  }
  return new Horizon.Server(horizonUrl);
}

/** The account, or `null` when it doesn't exist yet (Horizon 404). */
async function loadAccount(server: Horizon.Server, publicKey: string) {
  try {
    return await server.loadAccount(publicKey);
  } catch (error) {
    if ((error as { response?: { status?: number } }).response?.status === 404) return null;
    throw error;
  }
}

/** Create the account if Horizon has never heard of it. Friendbot pays the base reserve. */
async function ensureFunded(server: Horizon.Server, publicKey: string): Promise<boolean> {
  if (await loadAccount(server, publicKey)) return false;
  const response = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) {
    throw new Error(`Friendbot refused to fund ${publicKey}: ${response.status} ${await response.text()}`);
  }
  return true;
}

/**
 * Submit, and don't mistake a dropped connection for a rejected payment.
 *
 * Testnet Horizon regularly takes longer to answer than the HTTP client is
 * willing to wait, and the transaction is already in the network by then —
 * reporting that as a failure sends someone off to debug a payment that
 * actually settled, or worse, to send it twice. A REJECTION comes back with
 * `extras.result_codes`; anything else means we simply didn't hear the
 * answer, so we go and look the hash up instead of guessing.
 */
async function submitTransaction(server: Horizon.Server, transaction: Transaction): Promise<string> {
  const hash = transaction.hash().toString("hex");
  try {
    await server.submitTransaction(transaction);
    return hash;
  } catch (error) {
    if ((error as HorizonError).response?.data?.extras?.result_codes) throw error;
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      try {
        await server.transactions().transaction(hash).call();
        return hash;
      } catch {
        // Not visible yet — or never will be. The loop decides which.
      }
    }
    throw error;
  }
}

interface HorizonError {
  response?: { data?: { extras?: { result_codes?: unknown } } };
}

/** Submit one operation signed by `keypair`, on the account it owns. */
async function submit(server: Horizon.Server, keypair: Keypair, operation: xdr.Operation): Promise<string> {
  const account = await server.loadAccount(keypair.publicKey());
  const transaction = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  transaction.sign(keypair);
  return submitTransaction(server, transaction);
}

/** How much of `asset` the account holds, or `null` when it has no trustline to it. */
export async function assetBalance(
  server: Horizon.Server,
  publicKey: string,
  asset: Asset,
): Promise<string | null> {
  const account = await loadAccount(server, publicKey);
  if (!account) return null;
  const line = account.balances.find(
    (balance) =>
      "asset_code" in balance && balance.asset_code === asset.getCode() && balance.asset_issuer === asset.getIssuer(),
  );
  return line ? line.balance : null;
}

/**
 * Make sure `keypair`'s account exists AND trusts `asset`.
 *
 * The trustline is the part people forget: an account that exists but
 * doesn't trust the asset will bounce the payment (`op_no_trust`), which
 * looks from the payer's side like the demo is broken rather than like the
 * wallet was never set up.
 */
export async function ensureTrustline(
  server: Horizon.Server,
  keypair: Keypair,
  asset: Asset,
): Promise<StellarAccountReport> {
  const created = await ensureFunded(server, keypair.publicKey());
  const existing = await assetBalance(server, keypair.publicKey(), asset);
  if (existing !== null) {
    return { publicKey: keypair.publicKey(), created, trustlineAdded: false, balance: existing };
  }
  await submit(server, keypair, Operation.changeTrust({ asset }));
  return {
    publicKey: keypair.publicKey(),
    created,
    trustlineAdded: true,
    balance: (await assetBalance(server, keypair.publicKey(), asset)) ?? "0",
  };
}

/** Make sure the issuing account exists. An issuer holds no trustline — it mints. */
export async function ensureIssuer(server: Horizon.Server, issuer: Keypair): Promise<StellarAccountReport> {
  return { publicKey: issuer.publicKey(), created: await ensureFunded(server, issuer.publicKey()) };
}

/**
 * Top the payer up to something worth demoing with, minting from the
 * issuer. A payment FROM the issuing account is how an asset comes into
 * existence on Stellar — there is no separate mint operation.
 */
export async function fundPayer(
  server: Horizon.Server,
  issuer: Keypair,
  payer: Keypair,
  asset: Asset,
): Promise<string> {
  const held = Number((await assetBalance(server, payer.publicKey(), asset)) ?? "0");
  if (held > 0) return held.toString();

  const account = await server.loadAccount(issuer.publicKey());
  const transaction = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: payer.publicKey(), asset, amount: PAYER_FUNDING }))
    .setTimeout(60)
    .build();
  transaction.sign(issuer);
  await submitTransaction(server, transaction);
  return (await assetBalance(server, payer.publicKey(), asset)) ?? "0";
}

/**
 * Pay `amount` of `asset` to `destination`, tagging it with `memo`.
 *
 * The memo is not decoration: `UsdcProvider` matches an incoming transfer
 * to a charge by its `MEMO_TEXT` and nothing else, so a payment without one
 * arrives, settles on-chain, and is credited to no order at all.
 */
export async function sendAsset(
  server: Horizon.Server,
  from: Keypair,
  destination: string,
  asset: Asset,
  amount: string,
  memo: string,
): Promise<string> {
  const account = await server.loadAccount(from.publicKey());
  const transaction = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination, asset, amount }))
    .addMemo(Memo.text(memo))
    .setTimeout(60)
    .build();
  transaction.sign(from);
  return submitTransaction(server, transaction);
}

/** A keypair from `secret`, or a fresh one when there's nothing to read. */
export function keypairFrom(secret: string | undefined): { keypair: Keypair; generated: boolean } {
  if (secret) return { keypair: Keypair.fromSecret(secret), generated: false };
  return { keypair: Keypair.random(), generated: true };
}
