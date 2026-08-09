/**
 * noa-pay — a small, provider-agnostic toolkit for collecting payments in
 * Latin America: Mercado Pago (checkout links, PIX, in-store QR), USDC on
 * Stellar, standalone PIX QR codes, any other processor through
 * `createCustomProvider`, signed webhooks in both directions, and a rate
 * oracle for pricing a payment in crypto.
 *
 * One client, four calls: create a payment, read its state, handle the
 * webhook, price it. The library collects money — it never moves funds
 * afterwards.
 *
 * Isomorphic entry: works in the backend (Node >= 18) and the browser.
 * Node-only webhook helpers live in `noa-pay/webhooks`; the presentational
 * UI kit in `noa-pay/react`.
 */

// The client
export { NoaPay } from "@/core/NoaPay";
export type {
  NoaPayOptions,
  CreatePaymentRequest,
  Payment,
  PaymentState,
  WebhookResult,
} from "@/core/NoaPay";

// Errors
export { NoaError, ProviderError, OracleError, WebhookSignatureError } from "@/core/errors";
export { PixError, WebhookVerificationError } from "@/atoms/errors";

// Core contracts (implement these to plug in a rail of your own)
export type * from "@/core/types";

// Payment providers
export { MercadoPagoProvider } from "@/providers/mercadopago/MercadoPagoProvider";
export type {
  MercadoPagoProviderOptions,
  MercadoPagoAccountCredentials,
  MercadoPagoPaymentLinkRequest,
  MercadoPagoPixChargeRequest,
} from "@/providers/mercadopago/MercadoPagoProvider";
export {
  CustomProvider,
  createCustomProvider,
  DEFAULT_STATUS_ALIASES,
} from "@/providers/custom/CustomProvider";
export type {
  CustomProviderConfig,
  CustomAdapters,
  CustomWebhookConfig,
} from "@/providers/custom/CustomProvider";
export {
  UsdcProvider,
  CIRCLE_USDC_ISSUER,
  CENTRE_USDC_ISSUER_TESTNET,
  CIRCLE_USDC_ISSUER_TESTNET,
  MAX_MEMO_BYTES,
} from "@/providers/usdc/UsdcProvider";
export type {
  UsdcProviderOptions,
  UsdcExpectation,
  UsdcTransfer,
  UsdcChargeRaw,
} from "@/providers/usdc/UsdcProvider";

// Crypto pricing (no wallets, no chains — just a rate)
export { CoinGeckoOracle, applySpread } from "@/oracles/CoinGeckoOracle";
export type { CoinGeckoOracleOptions } from "@/oracles/CoinGeckoOracle";

// Outgoing webhooks (signed deliveries) + receiver-side verification
export {
  WebhookEmitter,
  verifyNoaSignature,
  NOA_SIGNATURE_HEADER,
} from "@/webhooks/WebhookEmitter";
export type {
  WebhookEmitterOptions,
  WebhookEndpoint,
  WebhookDeliveryResult,
  NoaWebhookEvent,
} from "@/webhooks/WebhookEmitter";

// Standalone PIX QR codes (BR Code EMV) — collect without a processor
export { Pix, PixQr } from "@/molecules/Pix";
export type { ParsedPix, PixQrImageOptions, PixStaticOptions } from "@/molecules/Pix";

// Atoms
export { crc16ccitt } from "@/atoms/crc16";
export { randomUUID, paymentReference } from "@/atoms/id";
export { hmacSha256Hex, timingSafeEqualStr } from "@/core/signature";

// Standard currency/country/asset identifiers — the single source every
// provider in this library uses instead of raw string literals
// (`FiatCurrency.ARS`, `Country.BR`, `Asset.USDC`...).
export {
  FiatCurrency,
  Country,
  Asset,
  PaymentMethods,
  PaymentStatuses,
  TERMINAL_PAYMENT_STATUSES,
} from "@/atoms/enums";
