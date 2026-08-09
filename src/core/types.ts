/**
 * Core types for the payment engine.
 *
 * Everything here is regional/provider neutral: a `PaymentProvider` turns a
 * request to collect money into a payment link, a QR or deposit
 * instructions, tells you the trusted state of that payment, and verifies
 * the webhooks the rail sends about it. That's the whole contract — the
 * library collects payments, it does not move funds anywhere afterwards.
 */

/** ISO 4217 fiat currency code (upper case), e.g. "ARS", "BRL", "MXN". */
export type FiatCurrencyCode = string;

/** Crypto asset symbol, e.g. "USDC" — only used for pricing (see {@link RateOracle}). */
export type CryptoAssetCode = string;

/** How the payer settles a charge. */
export type PaymentMethod =
  | "qr" // scannable QR (EMV / provider-specific)
  | "link" // hosted checkout / payment link
  | "transfer" // bank transfer or deposit to an account
  | "auto"; // let the provider pick the best method for the region

/** A method a provider actually built — `"auto"` is a request, never a result. */
export type ResolvedPaymentMethod = Exclude<PaymentMethod, "auto">;

/** Normalized status of a payment, across every provider. */
export type PaymentStatus = "pending" | "approved" | "rejected" | "refunded" | "canceled" | "expired";

/** @deprecated Old name for {@link PaymentStatus}. */
export type ChargeStatus = PaymentStatus;

// ---------------------------------------------------------------------------
// Provider contract
// ---------------------------------------------------------------------------

/** What the engine asks a provider to build. */
export interface CreateChargeRequest {
  /** Amount to collect. */
  amount: number;
  /** Fiat currency, upper case. */
  currency: FiatCurrencyCode;
  /** Preferred payment method. Providers may fall back when unsupported. */
  method: PaymentMethod;
  /** Your own reference — the provider must echo it back in webhooks and lookups. */
  reference: string;
  /** Human description shown at checkout. */
  description?: string;
  /** Payer hints (some providers require an email for QR payments). */
  payer?: PayerDetails;
  /** Charge expiration in minutes, when the provider supports it. */
  expiresInMinutes?: number;
  /** Free-form provider-specific options passed through untouched. */
  providerOptions?: Record<string, unknown>;
}

/** Who is paying. Providers ask for different subsets; pass what you have. */
export interface PayerDetails {
  email?: string;
  name?: string;
  /** Tax/ID document (CPF, DNI, RFC...), for rails that require one. */
  document?: string;
}

/**
 * Deposit instructions for transfer-style charges — a bank account, or an
 * on-chain address.
 *
 * Surface every field of this to the payer verbatim. On a crypto rail
 * `reference` is the memo/tag that identifies the transfer, and a transfer
 * sent without it generally can't be credited.
 */
export interface DepositInstructions {
  bankName?: string;
  /** Account number, CBU/CLABE, or the address to send to. */
  accountNumber?: string;
  alias?: string;
  /** Reference/memo the payer must include. */
  reference?: string;
  /** Network the transfer must be made on, e.g. `"stellar"`. Sending on the wrong chain loses funds. */
  network?: string;
  /** Asset to send, e.g. `"USDC"`, when it isn't the charge's own currency. */
  asset?: string;
  /** Exact amount to send, as a string so precision survives. */
  amount?: string;
}

/** What a provider returns after building a charge. */
export interface Charge {
  /** Provider-side id of the charge/payment/preference. */
  id: string;
  /** Which method was actually built. */
  method: ResolvedPaymentMethod;
  /** Scannable QR payload (EMV "copia e cola" for PIX, EMVCo for MP QR...). */
  qr?: string;
  /** Ready-to-embed base64 PNG of the QR, when the provider gives one. */
  qrBase64?: string;
  /** Hosted checkout / payment link. */
  link?: string;
  /** Deposit instructions for transfer-style charges. */
  deposit?: DepositInstructions;
  /** Charge expiration (ms since epoch), when known. */
  expiresAt?: number;
  /** Raw provider response, untouched. */
  raw?: unknown;
}

/** Normalized view of a provider payment — the trusted answer to "was this paid?". */
export interface ChargeState {
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: FiatCurrencyCode;
  /** The `reference` sent at creation, echoed back by the provider. */
  reference?: string;
  raw?: unknown;
}

/** Instruction to send money out again (refunds to a wallet, seller payouts...). Optional on every provider. */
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
 * A payment rail: Mercado Pago, PIX, SPEI, Stripe... Implement this
 * interface — or build one from plain functions with `createCustomProvider`
 * — to plug any processor into the engine.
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
  /** Short, human-readable summary of what this rail costs, e.g. `"3.5%"` — for a picker to show next to each provider. */
  readonly feeLabel?: string;

  /** Build a charge (QR, link or deposit instructions). */
  createCharge(request: CreateChargeRequest): Promise<Charge>;

  /** Fetch the current, trusted state of a charge from the provider API. */
  getCharge(chargeId: string): Promise<ChargeState>;

  /**
   * Find a payment by the `reference` it was created with, rather than by
   * provider id. Implement this for rails whose `Charge.id` is not itself a
   * payment id — a Mercado Pago Checkout Pro link hands back a *preference*
   * id, and the payment the buyer eventually makes has a different id
   * entirely, so polling `getCharge` with it can never succeed.
   */
  findChargeByReference?(reference: string): Promise<ChargeState | null>;

  /**
   * Verify an incoming webhook's authenticity. Return `false` (or throw)
   * for invalid signatures. Providers without signatures may return `true`.
   */
  verifyWebhook(request: WebhookRequest): Promise<boolean>;

  /**
   * Extract the charge id from a webhook. Return `null` for notifications
   * that are not about payments (tests, chargebacks...).
   */
  parseWebhook(request: WebhookRequest): Promise<WebhookNotification | null>;

  /** Send money out. Optional: not all rails support payouts. */
  createPayout?(request: CreatePayoutRequest): Promise<PayoutResult>;
}

// ---------------------------------------------------------------------------
// Oracle contract
// ---------------------------------------------------------------------------

/**
 * Prices crypto assets in fiat — so a price listed in ARS/BRL/MXN can be
 * charged in USDC (or the other way round). Pricing only: nothing in this
 * library moves crypto.
 */
export interface RateOracle {
  /** Fiat units per 1 unit of `asset` (e.g. USDC → ARS = 1350.42). */
  getRate(asset: CryptoAssetCode, currency: FiatCurrencyCode): Promise<number>;
}

/** A fiat ⇄ crypto conversion, frozen at {@link quotedAt}. */
export interface CryptoQuote {
  /** Crypto asset the payment is denominated in. */
  asset: CryptoAssetCode;
  /** Fiat currency the price is listed in. */
  currency: FiatCurrencyCode;
  /** Mid-market rate from the oracle: fiat units per 1 crypto unit. */
  rate: number;
  /** Margin applied on top of the mid rate (0.02 = 2%). */
  spread: number;
  /** Rate actually applied: `rate * (1 + spread)` — the payer covers the margin. */
  effectiveRate: number;
  /** Fiat amount of the payment. */
  fiatAmount: number;
  /** Crypto amount of the payment. */
  cryptoAmount: number;
  /** When the quote was taken (ms since epoch). */
  quotedAt: number;
}
