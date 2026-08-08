/**
 * Core types for the provider-agnostic paywall engine.
 *
 * The model is deliberately small: a `PaymentProvider` turns an amount of
 * fiat into something the user can pay (a QR, a payment link, deposit
 * instructions) and reports back when it's been paid; the engine records the
 * `Payment` and, once it's paid, unlocks whatever the payment was for.
 *
 * CRYPTO RAILS. Three of the bundled providers (Etherfuse, Koywe, Abroad)
 * are crypto ramps, not payment processors: their charge is inseparable from
 * a crypto purchase, so they need a quote and a destination wallet to build
 * one at all, and the money reaches that wallet rather than a merchant
 * account. Everything under "Crypto-rail extensions" below exists only for
 * them — a plain payment processor (Mercado Pago, or your own via
 * `CustomProvider`) implements none of it. See `CreatePaymentParams.crypto`.
 */

/** ISO 4217 fiat currency code (upper case), e.g. "ARS", "BRL", "MXN". */
export type FiatCurrencyCode = string;

/** Crypto asset symbol, e.g. "USDC". Crypto rails only. */
export type CryptoAssetCode = string;

/** How the user pays a charge. */
export type PaymentMethod =
  | "qr" // scannable QR (EMV / provider-specific)
  | "link" // hosted checkout / payment link
  | "transfer" // bank transfer or deposit to an account
  | "auto"; // let the provider pick the best method for the region

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

/**
 * Lifecycle of a payment. Terminal states are everything except `pending`;
 * `paid` is the only one that unlocks access.
 */
export type PaymentStatus =
  | "pending" // charge built, waiting for the user to pay
  | "paid" // provider confirmed the money arrived
  | "failed" // rejected by the provider, or the paid amount didn't match
  | "expired" // the charge lapsed before it was paid
  | "canceled"
  | "refunded";

/** Terminal payment states — a payment in one of these will not change again on its own. */
export const TERMINAL_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  "paid",
  "failed",
  "expired",
  "canceled",
  "refunded",
];

/** Persisted representation of one payment. */
export interface PaymentData {
  /** Engine-generated id. Also sent to the provider as the charge reference, so webhooks can be traced back here. */
  id: string;
  status: PaymentStatus;
  /** Name of the provider that built the charge. */
  provider: string;
  /** Fiat amount to collect. */
  amount: number;
  /** Fiat currency, upper case. */
  currency: FiatCurrencyCode;
  /** The charge the provider built (QR / link / deposit instructions). */
  charge?: Charge;
  /** Provider-side payment id, once known (charge id, or the id a webhook carried). */
  chargeId?: string;
  /**
   * Who is paying — your own user id. Required to unlock anything: access is
   * granted to a subject, so a payment without one is collected but unlocks
   * nothing.
   */
  subject?: string;
  /** What this payment unlocks — your own resource id (article, tier, course...). */
  resource?: string;
  /** How long access lasts once paid, in ms. Absent means it never expires. */
  accessDuration?: number;
  /** Id of the entitlement created when this payment was paid, if any. */
  entitlementId?: string;
  /** When the provider confirmed payment (ms since epoch). */
  paidAt?: number;
  /** Arbitrary caller metadata, stored untouched. */
  metadata?: Record<string, unknown>;
  /**
   * The crypto quote frozen for this payment — crypto rails only, absent for
   * a payment processor. See the note at the top of this file.
   */
  quote?: QuoteBreakdown;
  /** Destination wallet for crypto rails. Absent for a payment processor. */
  destinationAddress?: string;
  createdAt: number;
  updatedAt: number;
}

/** Pluggable payment persistence. The default is an in-memory Map (dev only). */
export interface PaymentStore {
  save(payment: PaymentData): Promise<void>;
  get(id: string): Promise<PaymentData | null>;
  /** Find by provider charge id — webhooks sometimes only carry the provider's own id. */
  findByChargeId(provider: string, chargeId: string): Promise<PaymentData | null>;
  update(id: string, patch: Partial<PaymentData>): Promise<PaymentData | null>;
  list(): Promise<PaymentData[]>;
}

// ---------------------------------------------------------------------------
// Provider contract
// ---------------------------------------------------------------------------

/** Request the engine sends to a provider to build a charge. */
export interface CreateChargeRequest {
  /** Fiat amount to collect. */
  amount: number;
  /** Fiat currency, upper case. */
  currency: FiatCurrencyCode;
  /** Preferred payment method. Providers may fall back when unsupported. */
  method: PaymentMethod;
  /** Opaque reference the provider must echo back in webhooks (the payment id). */
  reference: string;
  /** Human description shown at checkout. */
  description?: string;
  /** Payer hints (some providers require an email for QR payments). */
  payer?: { email?: string; name?: string; document?: string };
  /** Charge expiration in minutes, when the provider supports it. */
  expiresInMinutes?: number;
  /** Free-form provider-specific options passed through untouched. */
  providerOptions?: Record<string, unknown>;

  /**
   * The crypto quote the engine froze for this charge — CRYPTO RAILS ONLY.
   * Rails that price their own orders need their quote id back, or the user
   * would be charged a price they were never shown. A payment processor
   * ignores this; it is only ever set when {@link PaymentProvider.getQuote}
   * exists.
   */
  quote?: QuoteBreakdown;
  /**
   * Where the crypto should be delivered — CRYPTO RAILS ONLY, and required
   * by them. A payment processor ignores this: it collects fiat into the
   * merchant account, there is nothing to deliver.
   */
  destinationAddress?: string;
}

/** What a provider returns after building a charge. */
export interface Charge {
  /** Provider-side id of the charge/payment/preference. */
  id: string;
  /** Which method was actually built. */
  method: Exclude<PaymentMethod, "auto">;
  /** Scannable QR payload (EMV "copia e cola" for PIX, EMVCo for MP QR...). */
  qr?: string;
  /** Ready-to-embed base64 PNG of the QR, when the provider gives one. */
  qrBase64?: string;
  /** Hosted checkout / payment link. */
  link?: string;
  /** Deposit instructions for transfer-style charges. */
  deposit?: { bankName?: string; accountNumber?: string; alias?: string; reference?: string };
  /** Charge expiration (ms since epoch), when known. */
  expiresAt?: number;
  /** Raw provider response, untouched. */
  raw?: unknown;
}

/** Normalized status of a provider payment. */
export type ChargeStatus = "pending" | "approved" | "rejected" | "refunded" | "canceled" | "expired";

/** Normalized view of a provider payment (used to reconcile webhooks). */
export interface ChargeState {
  id: string;
  status: ChargeStatus;
  amount: number;
  currency: FiatCurrencyCode;
  /** The `reference` we sent at creation, echoed back by the provider. */
  reference?: string;
  raw?: unknown;
}

/**
 * Transport-agnostic view of an incoming HTTP request, so webhook handling
 * works with Express, Fastify, Next.js, Workers or anything else.
 */
export interface WebhookRequest {
  /** Raw body as received (string preferred for signature checks). */
  body: string | Record<string, unknown>;
  /** Header lookup, case-insensitive keys recommended. */
  headers: Record<string, string | string[] | undefined>;
  /** Query string parameters, if any. */
  query?: Record<string, string | undefined>;
  /** Full request URL, if available (used to extract query params). */
  url?: string;
}

/** Result of parsing a provider webhook. */
export interface WebhookNotification {
  /** Provider payment id the notification refers to. */
  chargeId: string;
  /** Event kind as reported by the provider ("payment", "test", ...). */
  kind: string;
  raw?: unknown;
}

/**
 * A payment rail: Mercado Pago, Stripe, or anything you plug in through
 * `CustomProvider`. The four required methods are the whole contract for a
 * payment processor — everything optional below is for crypto rails.
 */
export interface PaymentProvider {
  /** Unique name used to select the provider ("mercadopago", ...). */
  readonly name: string;
  /** ISO 3166-1 alpha-2 country codes this provider can collect in. */
  readonly regions: readonly string[];
  /** Fiat currencies this provider can collect. */
  readonly currencies: readonly FiatCurrencyCode[];
  /** Optional logo URL, for UIs that list providers (e.g. a payment-method picker). */
  readonly logoUrl?: string;
  /** Short, human-readable summary of what this rail costs, e.g. `"1.0%"` — for a picker to show before an amount is known. */
  readonly feeLabel?: string;
  /**
   * True for a crypto rail: this provider does not collect fiat into a
   * merchant account, it sells crypto to a destination wallet. Charges on
   * these need `CreatePaymentParams.crypto`.
   */
  readonly settlesCrypto?: boolean;

  /** Build a charge (QR, link or deposit instructions). */
  createCharge(request: CreateChargeRequest): Promise<Charge>;

  /** Fetch the current, trusted state of a charge from the provider API. */
  getCharge(chargeId: string): Promise<ChargeState>;

  /**
   * Verify an incoming webhook's authenticity. Return `false` (or throw)
   * for invalid signatures. Providers without signatures may return `true`.
   */
  verifyWebhook(request: WebhookRequest): Promise<boolean>;

  /**
   * Extract the charge reference from a webhook. Return `null` for
   * notifications that are not about payments (tests, chargebacks...).
   */
  parseWebhook(request: WebhookRequest): Promise<WebhookNotification | null>;

  // -- Crypto-rail extensions (see the note at the top of this file) --------

  /**
   * The rail's own binding price for a crypto purchase — CRYPTO RAILS ONLY.
   * When present, the engine takes a quote before building the charge and
   * passes it back through {@link CreateChargeRequest.quote}, because these
   * rails bind the order to a quote id they issued.
   */
  getQuote?(request: ProviderQuoteRequest): Promise<ProviderQuote>;

  /**
   * Open a crypto→fiat order and return where the user must send their
   * crypto — CRYPTO RAILS ONLY, and never called by the paywall engine.
   * Kept because the bundled rails implement it and it's reachable through
   * `provider.createOfframpDeposit(...)` directly.
   */
  createOfframpDeposit?(request: CreateOfframpDepositRequest): Promise<OfframpDeposit>;

  /**
   * Send fiat OUT to somebody — a refund or a payout. Not called by the
   * paywall engine (which only collects), but implemented by Mercado Pago
   * and reachable directly when you need to return money.
   */
  createPayout?(request: CreatePayoutRequest): Promise<PayoutResult>;
}

// ---------------------------------------------------------------------------
// Outbound money (payouts / crypto-rail offramp)
// ---------------------------------------------------------------------------
//
// None of this is used by the paywall engine, which only ever collects. It
// stays in the contract because the bundled providers implement it and you
// may need it for refunds — call the provider method directly.

/** Fiat payout instruction (a refund, or a crypto rail's fiat leg). */
export interface CreatePayoutRequest {
  amount: number;
  currency: FiatCurrencyCode;
  reference: string;
  /** Provider-specific destination (CVU/CBU, PIX key, MP account email...). */
  destination: Record<string, unknown>;
}

export interface PayoutResult {
  id: string;
  status: "pending" | "sent" | "failed";
  raw?: unknown;
}

/** What a crypto rail is asked for when a crypto→fiat order is opened. */
export interface CreateOfframpDepositRequest {
  /** Crypto amount the user will send. */
  cryptoAmount: number;
  asset: CryptoAssetCode;
  /** Fiat currency to pay out. */
  currency: FiatCurrencyCode;
  /** Opaque reference the rail should echo back. */
  reference: string;
  /**
   * Where the fiat goes: the user's bank/PIX/BREB details. Shape is
   * rail-specific (`accountNumber`, `taxId`, `pixKey`, `email`...) — passed
   * through untouched.
   */
  destination: Record<string, unknown>;
  /** The quote this deposit settles against, so the rail can bind its own quote id. */
  quote?: QuoteBreakdown;
  providerOptions?: Record<string, unknown>;
}

/**
 * Where an offramp user must send their crypto, and what they get back.
 *
 * Rails that take custody of the crypto themselves can only tell you this
 * once the order exists on their side — the address and memo are per-order,
 * and sending to the wrong one, or with no memo, generally loses the funds.
 * Surface every field of this verbatim to the user.
 */
export interface OfframpDeposit {
  /** Rail-side id of the offramp transaction. */
  id: string;
  /** Address the user sends crypto to. */
  address: string;
  /** Memo/tag identifying the deposit, when the rail needs one. Sending without it usually means the funds can't be credited. */
  memo?: string;
  /** Memo kind, e.g. "text" for Stellar. */
  memoType?: string;
  /** Exact crypto amount expected — an amount mismatch is a common failure state. */
  amount: number;
  asset: CryptoAssetCode;
  /** Chain the deposit must be made on, e.g. "STELLAR". Mismatched chains lose funds. */
  network?: string;
  /** Chain id in CAIP form when the rail gives one, e.g. "stellar:pubnet". */
  chainId?: string;
  /** Fiat the user receives once the deposit lands. */
  fiatAmount?: number;
  currency?: FiatCurrencyCode;
  /** The rail's human-facing reference for this transaction. */
  reference?: string;
  /** Whether the rail must be told about the transfer explicitly (rather than watching the chain itself). */
  notifyRequired?: boolean;
  /** Endpoint to notify on, when `notifyRequired`. */
  notifyEndpoint?: string;
  /** True when the rail won't proceed until the user passes KYC. */
  kycRequired?: boolean;
  expiresAt?: number;
  raw?: unknown;
}

// ---------------------------------------------------------------------------
// Crypto-rail extensions
// ---------------------------------------------------------------------------

/**
 * Side of the crypto trade being priced. The paywall engine only ever asks
 * for `"onramp"` (fiat in); `"offramp"` remains in the type because the
 * bundled rails' own clients expose both and reuse this shape.
 */
export type QuoteDirection = "onramp" | "offramp";

/** What the engine asks a crypto rail to price. */
export interface ProviderQuoteRequest {
  direction: QuoteDirection;
  /** Fiat currency of the payment leg. */
  currency: FiatCurrencyCode;
  /** Crypto asset being bought. */
  asset: CryptoAssetCode;
  /** Fiat amount to price from — set this or `cryptoAmount`. */
  amount?: number;
  /** Crypto amount to price from — set this or `amount`. */
  cryptoAmount?: number;
  /** Preferred payment method, when the rail prices per method. */
  method?: PaymentMethod;
  /** Free-form provider-specific options passed through untouched. */
  providerOptions?: Record<string, unknown>;
}

/** A crypto rail's own binding price for one conversion. */
export interface ProviderQuote {
  /** Fiat the user pays. */
  fiatAmount: number;
  /** Crypto the destination wallet receives. */
  cryptoAmount: number;
  /** The rail's id for this quote, echoed back when the charge is created. */
  quoteId?: string;
  /** The rail's stated fee, when it publishes one. */
  fee?: QuoteFee;
  /** When the quote stops being honoured (ms since epoch). */
  expiresAt?: number;
  /** Raw provider response, untouched. */
  raw?: unknown;
}

/** A rail's own stated fee on a quote. */
export interface QuoteFee {
  /** Fee amount, in {@link currency}. */
  amount: number;
  /** Currency the fee is expressed in — often the crypto asset, not the fiat. */
  currency: string;
  /** How the rail computes it, when it says. */
  type?: "combined" | "fixed" | "none" | "percentage" | string;
}

/**
 * Snapshot of the crypto conversion frozen onto a payment — crypto rails
 * only. `rate` equals `effectiveRate` and `spread` is always 0: the rail
 * quotes one all-in price and the engine applies nothing on top, so
 * presenting a mid rate and a spread would invent a breakdown nobody gave.
 * What the rail does publish — its fee — is carried verbatim in {@link fee}.
 */
export interface QuoteBreakdown {
  /** Crypto asset being bought. */
  asset: CryptoAssetCode;
  /** Fiat currency of the payment leg. */
  currency: FiatCurrencyCode;
  /** Fiat units per 1 crypto unit. */
  rate: number;
  /** Always 0 — the engine adds no spread of its own. */
  spread: number;
  /** Same as {@link rate}; kept distinct so callers don't have to special-case. */
  effectiveRate: number;
  /** Fiat amount of the payment. */
  fiatAmount: number;
  /** Crypto amount delivered. */
  cryptoAmount: number;
  /** When the quote was taken (ms since epoch). */
  quotedAt: number;
  /** Rail that priced it. */
  provider?: string;
  /** The rail's own id for this quote, required back at charge creation. */
  providerQuoteId?: string;
  /** The rail's stated fee. */
  fee?: QuoteFee;
  /** When the rail stops honouring it (ms since epoch). */
  expiresAt?: number;
}
