/**
 * USDC payment provider — collect a fiat-priced payment in USDC on Stellar.
 *
 * You list a price in ARS/BRL/MXN; this quotes it in USDC with the rate
 * oracle plus your spread, hands the payer an address + memo (and a SEP-0007
 * `web+stellar:pay` URI that renders as a QR any Stellar wallet can scan),
 * and then reads whether the transfer actually landed straight from Horizon.
 *
 * ```ts
 * const noa = new NoaPay({
 *   providers: [
 *     new UsdcProvider({
 *       address: "GA...YOUR_RECEIVING_ACCOUNT",
 *       oracle: new CoinGeckoOracle(),
 *       spread: 0.01,
 *     }),
 *   ],
 * });
 *
 * const payment = await noa.createPayment({ amount: 5000, currency: "ARS" });
 * payment.deposit; // { network: "stellar", asset: "USDC", accountNumber, reference, amount }
 * payment.qrImage; // the SEP-7 URI, ready for <img src>
 *
 * await noa.findPayment(payment.reference); // "pending" until the transfer lands
 * ```
 *
 * WHAT THIS IS NOT: a wallet. It never holds a key, never signs, never moves
 * anything. It watches an address you own and reports what arrived.
 *
 * THE MEMO IS THE REFERENCE. Stellar deposits into one shared address are
 * identified by memo, so the payment's `reference` is sent as a `MEMO_TEXT`
 * — which caps it at 28 bytes (see {@link MAX_MEMO_BYTES}). A longer
 * reference is rejected at creation rather than silently truncated into a
 * memo that would credit the wrong payment.
 *
 * KNOWING HOW MUCH WAS OWED. A transfer is only "approved" once it covers
 * the USDC amount that was quoted, and that number is frozen at creation
 * time from a rate that has since moved — so it cannot be recomputed later.
 * This provider remembers what it quoted in memory, which is enough for one
 * process; wire {@link UsdcProviderOptions.expectedAmount} to whatever you
 * persisted the `Payment` in so it survives a restart. Asked about a
 * reference neither knows, it throws rather than guessing — reporting
 * "approved" on an unknown expectation would approve a 1-cent transfer
 * against a 50,000-peso order.
 */

import { ProviderError } from "@/core/errors";
import { applySpread } from "@/oracles/CoinGeckoOracle";
import type {
  Charge,
  ChargeState,
  CreateChargeRequest,
  FiatCurrencyCode,
  PaymentProvider,
  PaymentStatus,
  RateOracle,
  WebhookNotification,
} from "@/core/types";

/** Circle's USDC issuer on Stellar mainnet (`home_domain: circle.com`). */
export const CIRCLE_USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
/**
 * The USDC issuer on Stellar TESTNET.
 *
 * It publishes itself as CENTRE, not Circle — the account's on-chain
 * `home_domain` is `centre.io`, the consortium that originally issued USDC
 * before Circle absorbed it. Mainnet and testnet USDC are therefore issued
 * under different names as well as different keys, which is worth knowing
 * before you go looking for a "Circle testnet issuer" that doesn't exist
 * under that name.
 */
export const CENTRE_USDC_ISSUER_TESTNET = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/**
 * @deprecated Misnamed — this issuer is CENTRE's, not Circle's (see
 * {@link CENTRE_USDC_ISSUER_TESTNET}, which this now aliases). Kept so the
 * old name keeps resolving.
 */
export const CIRCLE_USDC_ISSUER_TESTNET = CENTRE_USDC_ISSUER_TESTNET;

const HORIZON_MAINNET = "https://horizon.stellar.org";
/** Stellar `MEMO_TEXT` is capped at 28 bytes — the hard limit on a payment reference here. */
export const MAX_MEMO_BYTES = 28;
/** Stellar amounts carry 7 decimal places. */
const STELLAR_DECIMALS = 7;

/** What a reference was quoted for, remembered so a partial transfer isn't reported as paid. */
export interface UsdcExpectation {
  /** USDC the payer must send. */
  amount: number;
  /** Charge expiry (ms since epoch), when the charge had one. */
  expiresAt?: number;
}

export interface UsdcProviderOptions {
  /** The Stellar account that receives the USDC. Yours — this provider never holds a key. */
  address: string;
  /** Prices the fiat amount in USDC. Any {@link RateOracle}; `CoinGeckoOracle` is the usual one. */
  oracle: RateOracle;
  /** Your margin over the mid-market rate (0.02 = 2%). Default: 0. */
  spread?: number;
  /** Provider name used to select this rail. Default: `"usdc"`. */
  name?: string;
  /** Fiat currencies you list prices in. Default: `[]` — no restriction. */
  currencies?: readonly FiatCurrencyCode[];
  /** ISO 3166-1 alpha-2 codes, for UIs that group rails by country. Default: `[]`. */
  regions?: readonly string[];
  /** Asset code to collect. Default: `"USDC"`. */
  assetCode?: string;
  /** Asset issuer. Default: Circle's mainnet USDC ({@link CIRCLE_USDC_ISSUER}). */
  issuer?: string;
  /** Horizon instance to read from. Default: `https://horizon.stellar.org`. */
  horizonUrl?: string;
  /**
   * How far short of the quoted amount still counts as paid, in USDC —
   * absorbs a wallet that rounds. Default: `0.01`.
   */
  tolerance?: number;
  /**
   * How much a reference was quoted for, for references this process didn't
   * create (a restart, another instance, a queue worker). Look it up wherever
   * you stored the `Payment`. Consulted before the in-memory record.
   */
  expectedAmount?: (reference: string) => UsdcExpectation | number | undefined | Promise<UsdcExpectation | number | undefined>;
  /**
   * Pages of 200 payments to scan back through on each status check.
   * Default: 2 (the most recent 400 payments into the address). Raise it for
   * a busy account where a charge can stay open a long time.
   */
  maxPages?: number;
  /** Optional logo URL, for UIs that list providers. */
  logoUrl?: string;
  /** Short human-readable cost of this rail, for a picker. */
  feeLabel?: string;
  /** Custom fetch implementation. */
  fetch?: typeof fetch;
}

/** One inbound USDC transfer that carried the charge's memo. */
export interface UsdcTransfer {
  amount: number;
  transactionHash: string;
  from: string;
  createdAt: string;
}

/** The `raw` on a {@link UsdcProvider} charge state — what actually arrived, and what was owed. */
export interface UsdcChargeRaw {
  reference: string;
  address: string;
  asset: string;
  issuer: string;
  /** USDC quoted at creation. */
  expected: number;
  /** USDC received so far, across every transfer carrying the memo. */
  received: number;
  /** True when something arrived but it doesn't cover `expected`. */
  partial: boolean;
  transfers: UsdcTransfer[];
}

/** Trims trailing zeros off a Stellar-precision amount: `12.3400000` → `12.34`. */
function formatAmount(amount: number): string {
  return amount.toFixed(STELLAR_DECIMALS).replace(/\.?0+$/, "");
}

function memoByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export class UsdcProvider implements PaymentProvider {
  readonly name: string;
  readonly regions: readonly string[];
  readonly currencies: readonly FiatCurrencyCode[];
  readonly logoUrl?: string;
  readonly feeLabel?: string;
  /** The receiving Stellar account. */
  readonly address: string;
  /** Asset code being collected. */
  readonly assetCode: string;
  /** Asset issuer being collected. */
  readonly issuer: string;
  /** Horizon instance this reads from. */
  readonly horizonUrl: string;

  #oracle: RateOracle;
  #spread: number;
  #tolerance: number;
  #maxPages: number;
  #expectedAmount?: UsdcProviderOptions["expectedAmount"];
  #fetch: typeof fetch;
  /** What THIS process quoted, by reference. Lost on restart — see `expectedAmount`. */
  #quoted = new Map<string, UsdcExpectation>();

  constructor(options: UsdcProviderOptions) {
    this.name = options.name ?? "usdc";
    this.regions = options.regions ?? [];
    this.currencies = (options.currencies ?? []).map((c) => c.toUpperCase());
    this.logoUrl = options.logoUrl;
    this.feeLabel = options.feeLabel;
    this.address = options.address;
    this.assetCode = options.assetCode ?? "USDC";
    this.issuer = options.issuer ?? CIRCLE_USDC_ISSUER;
    this.horizonUrl = (options.horizonUrl ?? HORIZON_MAINNET).replace(/\/+$/, "");
    this.#oracle = options.oracle;
    this.#spread = options.spread ?? 0;
    this.#tolerance = options.tolerance ?? 0.01;
    this.#maxPages = Math.max(1, options.maxPages ?? 2);
    this.#expectedAmount = options.expectedAmount;
    this.#fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);

    if (!this.address) throw new ProviderError(this.name, "`address` is required — it's the account that receives the USDC.");
    if (!this.#oracle || typeof this.#oracle.getRate !== "function") {
      throw new ProviderError(this.name, "`oracle` is required — it's what prices a fiat amount in USDC.");
    }
    if (typeof this.#fetch !== "function") {
      throw new ProviderError(this.name, "No fetch implementation available. Use Node >= 18 or pass `fetch`.");
    }
  }

  // -------------------------------------------------------------------------
  // Charges
  // -------------------------------------------------------------------------

  /**
   * Quote the fiat amount in USDC and return where to send it.
   *
   * `method` is ignored: there is exactly one way to pay this rail. The
   * result is always a `"transfer"` charge whose `qr` is a SEP-0007 URI, so
   * a UI gets a scannable code without special-casing crypto.
   */
  async createCharge(request: CreateChargeRequest): Promise<Charge> {
    const reference = request.reference;
    if (memoByteLength(reference) > MAX_MEMO_BYTES) {
      throw new ProviderError(
        this.name,
        `Reference "${reference}" is ${memoByteLength(reference)} bytes; a Stellar text memo holds ${MAX_MEMO_BYTES}. ` +
          "Use a shorter reference — it's the only thing identifying this transfer in a shared account.",
      );
    }

    const rate = await this.#rateFor(request.currency);
    const effectiveRate = applySpread(rate, this.#spread);
    const usdc = Number((request.amount / effectiveRate).toFixed(STELLAR_DECIMALS));
    if (!Number.isFinite(usdc) || usdc <= 0) {
      throw new ProviderError(this.name, `Priced ${request.amount} ${request.currency} at ${usdc} ${this.assetCode}, which can't be collected.`);
    }

    const expiresAt = request.expiresInMinutes ? Date.now() + request.expiresInMinutes * 60_000 : undefined;
    this.#quoted.set(reference, { amount: usdc, expiresAt });

    return {
      id: reference, // the memo IS the id on this rail — see the class doc comment
      method: "transfer",
      qr: this.#paymentUri(usdc, reference),
      deposit: {
        network: "stellar",
        asset: this.assetCode,
        accountNumber: this.address,
        reference,
        amount: formatAmount(usdc),
      },
      expiresAt,
      raw: {
        asset: this.assetCode,
        issuer: this.issuer,
        address: this.address,
        amount: usdc,
        rate,
        effectiveRate,
        spread: this.#spread,
        fiatAmount: request.amount,
        currency: request.currency.toUpperCase(),
      },
    };
  }

  /** The trusted state of a charge, read from Horizon. `chargeId` is the reference/memo. */
  async getCharge(chargeId: string): Promise<ChargeState> {
    return this.findChargeByReference(chargeId);
  }

  /**
   * What arrived for `reference`, straight from the chain.
   *
   * `amount`/`currency` on the result describe what was actually received
   * (`12.34` / `"USDC"`), not the fiat the payment was listed at — that's in
   * `raw.expected` alongside it. `status` is `"approved"` only once the
   * transfers carrying this memo cover the quoted amount (minus `tolerance`).
   */
  async findChargeByReference(reference: string): Promise<ChargeState> {
    const expectation = await this.#expectationFor(reference);
    const transfers = await this.#transfersFor(reference);
    const received = Number(transfers.reduce((sum, transfer) => sum + transfer.amount, 0).toFixed(STELLAR_DECIMALS));

    const covered = received >= expectation.amount - this.#tolerance;
    const expired = !covered && !!expectation.expiresAt && Date.now() > expectation.expiresAt;
    const status: PaymentStatus = covered ? "approved" : expired ? "expired" : "pending";

    const raw: UsdcChargeRaw = {
      reference,
      address: this.address,
      asset: this.assetCode,
      issuer: this.issuer,
      expected: expectation.amount,
      received,
      partial: received > 0 && !covered,
      transfers,
    };

    return { id: reference, status, amount: received, currency: this.assetCode, reference, raw };
  }

  // -------------------------------------------------------------------------
  // Webhooks — there are none
  // -------------------------------------------------------------------------

  /**
   * A blockchain doesn't call you. Nothing ever reaches this rail to verify,
   * so this accepts and {@link parseWebhook} then finds nothing to act on —
   * `noa.handleWebhook(...)` reports `{ ignored: true }` rather than a
   * signature error for a notification that was never going to arrive.
   * Poll {@link findChargeByReference} instead.
   */
  async verifyWebhook(): Promise<boolean> {
    return true;
  }

  /** Always `null`: see {@link verifyWebhook}. */
  async parseWebhook(): Promise<WebhookNotification | null> {
    return null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Fiat per 1 USDC. Listing in the asset itself is a no-op conversion, not an oracle call. */
  async #rateFor(currency: FiatCurrencyCode): Promise<number> {
    if (currency.toUpperCase() === this.assetCode.toUpperCase()) return 1;
    return this.#oracle.getRate(this.assetCode, currency);
  }

  /** SEP-0007 payment URI — what the QR encodes. */
  #paymentUri(amount: number, memo: string): string {
    const params = new URLSearchParams({
      destination: this.address,
      amount: formatAmount(amount),
      asset_code: this.assetCode,
      asset_issuer: this.issuer,
      memo,
      memo_type: "MEMO_TEXT",
    });
    return `web+stellar:pay?${params.toString()}`;
  }

  /** What `reference` was quoted for: your lookup first, then this process's own memory. Throws rather than guess. */
  async #expectationFor(reference: string): Promise<UsdcExpectation> {
    const looked = await this.#expectedAmount?.(reference);
    if (typeof looked === "number") return { amount: looked };
    if (looked && typeof looked.amount === "number") return looked;

    const remembered = this.#quoted.get(reference);
    if (remembered) return remembered;

    throw new ProviderError(
      this.name,
      `No quoted amount known for "${reference}", so whether it was paid in full can't be answered. ` +
        "The amount is frozen at creation from a rate that has since moved, so it can't be recomputed — " +
        "wire `expectedAmount` to wherever you stored the payment (this provider's in-memory record doesn't survive a restart).",
    );
  }

  /**
   * Every USDC transfer into the address carrying `reference` as its memo.
   *
   * Horizon can't filter by memo, so this scans the account's payment feed
   * newest-first, `maxPages` pages of 200. A charge left open longer than
   * that many payments ago falls off the end — raise `maxPages` on a busy
   * account. Only successful transactions of the exact asset+issuer count.
   */
  async #transfersFor(reference: string): Promise<UsdcTransfer[]> {
    const found: UsdcTransfer[] = [];
    let url =
      `${this.horizonUrl}/accounts/${encodeURIComponent(this.address)}/payments` +
      `?limit=200&order=desc&join=transactions`;

    for (let page = 0; page < this.#maxPages; page++) {
      const body = await this.#request<HorizonPaymentsPage>(url);
      const records = body._embedded?.records ?? [];
      if (records.length === 0) break;

      for (const record of records) {
        if (!this.#isMatchingCredit(record, reference)) continue;
        found.push({
          amount: Number(record.amount),
          transactionHash: record.transaction_hash,
          from: record.from ?? "",
          createdAt: record.created_at,
        });
      }

      const next = body._links?.next?.href;
      if (!next || records.length < 200) break;
      url = next;
    }

    return found;
  }

  /** A successful inbound transfer of exactly this asset, memo'd with `reference`. */
  #isMatchingCredit(record: HorizonPayment, reference: string): boolean {
    if (record.type !== "payment" && !record.type.startsWith("path_payment")) return false;
    if (record.to !== this.address) return false; // path payments record both legs
    if (record.asset_code !== this.assetCode || record.asset_issuer !== this.issuer) return false;
    if (record.transaction?.successful === false) return false;
    if (record.transaction?.memo_type !== "text") return false;
    if (record.transaction?.memo !== reference) return false;
    return Number.isFinite(Number(record.amount));
  }

  async #request<T>(url: string): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(url, { headers: { accept: "application/json" } });
    } catch (cause) {
      throw new ProviderError(this.name, `Horizon request failed for ${url}`, { cause });
    }
    const text = await response.text().catch(() => "");
    let payload: unknown = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }
    if (!response.ok) {
      // 404 on the payments feed means the account doesn't exist yet — a real
      // configuration problem (wrong address, wrong network), not "unpaid".
      const detail = response.status === 404 ? ` — does ${this.address} exist on ${this.horizonUrl}?` : "";
      throw new ProviderError(this.name, `Horizon responded ${response.status}${detail}`, { status: response.status, body: payload });
    }
    return payload as T;
  }
}

// ---------------------------------------------------------------------------
// The slice of Horizon's payment records this reads
// ---------------------------------------------------------------------------

interface HorizonPayment {
  type: string;
  amount: string;
  asset_code?: string;
  asset_issuer?: string;
  from?: string;
  to?: string;
  transaction_hash: string;
  created_at: string;
  transaction?: { memo?: string; memo_type?: string; successful?: boolean };
}

interface HorizonPaymentsPage {
  _embedded?: { records?: HorizonPayment[] };
  _links?: { next?: { href?: string } };
}
