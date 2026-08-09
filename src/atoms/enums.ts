/**
 * Atom: the library's single standard for currency/country/asset
 * identifiers. Every provider imports these instead of typing raw string
 * literals, so `FiatCurrency.ARS` and `"ARS"` (or `"ars "`, or `"ARG"`
 * typo'd) can never silently diverge — a typo becomes a compile error
 * instead of a 400 from a provider API.
 *
 * Each export is a frozen const object AND, under the same name, a union
 * type of its values (`typeof FiatCurrency[keyof typeof FiatCurrency]`) — a
 * well-known TypeScript pattern that lets `FiatCurrency` work both as a
 * namespace of values (`FiatCurrency.ARS`) and as a type annotation
 * (`currency: FiatCurrency`).
 *
 * These are plain string enums, not opaque/branded types: a `FiatCurrency`
 * IS the string `"ARS"` at runtime, so API calls that expect that exact
 * string keep working unchanged — this only adds a typed front door.
 */

// ---------------------------------------------------------------------------
// FiatCurrency — ISO 4217 codes for every market this library can collect in:
// Mercado Pago's seven, plus USD for the rails that aren't tied to a Latin
// American market at all (a stablecoin is priced in dollars everywhere, so
// `UsdcProvider` collects in USD wherever the payer happens to be). A custom
// provider can accept any other code.
// ---------------------------------------------------------------------------

export const FiatCurrency = {
  USD: "USD",
  ARS: "ARS",
  BRL: "BRL",
  MXN: "MXN",
  CLP: "CLP",
  COP: "COP",
  PEN: "PEN",
  UYU: "UYU",
} as const;

export type FiatCurrency = (typeof FiatCurrency)[keyof typeof FiatCurrency];

// ---------------------------------------------------------------------------
// Country — ISO 3166-1 alpha-2 codes for the regions a payment provider can
// collect in (parallels FiatCurrency 1:1 for the markets above).
// ---------------------------------------------------------------------------

export const Country = {
  AR: "AR",
  BR: "BR",
  MX: "MX",
  CL: "CL",
  CO: "CO",
  PE: "PE",
  UY: "UY",
} as const;

export type Country = (typeof Country)[keyof typeof Country];

// ---------------------------------------------------------------------------
// Asset — crypto symbols the rate oracle can price a payment in. Used for
// PRICING only (`NoaPay.quoteCrypto`); this library never moves crypto.
// ---------------------------------------------------------------------------

export const Asset = {
  USDC: "USDC",
  USDT: "USDT",
  DAI: "DAI",
  BTC: "BTC",
  ETH: "ETH",
  SOL: "SOL",
  XLM: "XLM",
} as const;

export type Asset = (typeof Asset)[keyof typeof Asset];

/** The payment methods a rail can build, as values (the type lives in `core/types`). */
export const PaymentMethods = {
  Link: "link",
  Qr: "qr",
  Transfer: "transfer",
  Auto: "auto",
} as const;

/** Normalized payment statuses, as values (the type lives in `core/types`). */
export const PaymentStatuses = {
  Pending: "pending",
  Approved: "approved",
  Rejected: "rejected",
  Refunded: "refunded",
  Canceled: "canceled",
  Expired: "expired",
} as const;

/** Statuses from which a payment no longer advances. */
export const TERMINAL_PAYMENT_STATUSES = [
  PaymentStatuses.Approved,
  PaymentStatuses.Rejected,
  PaymentStatuses.Refunded,
  PaymentStatuses.Canceled,
  PaymentStatuses.Expired,
] as const;
