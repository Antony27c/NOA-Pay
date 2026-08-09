/**
 * Maps SDK responses — `Payment`, `PaymentState`, `Charge`, `CryptoQuote` —
 * into the plain, typed props `noa-pay/react` components expect.
 *
 * Server-only by convention: these run right after the calls that produced
 * the data they normalize (`noa.createPayment()`, `noa.getPayment()`...),
 * which need provider API keys. Nothing here touches the network itself —
 * it's pure formatting — but keeping it behind `noa-pay/react/server` keeps
 * the client bundle free of the provider code these types come from.
 */

import type { Payment, PaymentState } from "@/core/NoaPay";
import type { Charge, CryptoQuote, DepositInstructions, PaymentStatus } from "@/core/types";
import type { SummaryRowProps } from "../primitives/SummaryRow";
import type { DetailRowProps } from "../primitives/DetailRow";
import type { QRCodeProps } from "../primitives/QRCode";
import { t, type Locale, type TranslationKey } from "../i18n";
import { renderQrDataUrl } from "./qr";

/**
 * Status → colour, shared by every status pill and row this file produces.
 *
 * `pending` is deliberately NEUTRAL grey rather than amber: nothing is wrong
 * with a payment that hasn't arrived yet — it's the expected state for the
 * whole time the payer is scanning the QR — and a warning colour sitting
 * under the amount reads as a problem. Waiting is shown as motion instead
 * (the spinner in `ReceivePayment`), not as colour.
 */
export const PAYMENT_STATUS_COLOR: Record<PaymentStatus, string> = {
  pending: "#6B7280",
  approved: "#16A34A",
  rejected: "#DC2626",
  refunded: "#6B7280",
  canceled: "#6B7280",
  expired: "#DC2626",
};

export function statusColor(status: string): string {
  return PAYMENT_STATUS_COLOR[status as PaymentStatus] ?? "var(--noa-fg, #111827)";
}

export function formatFiat(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** A payment's status in the reader's language: `"pending"` → "Pendiente". */
export function statusLabel(status: string, locale?: Locale): string {
  const key = STATUS_LABEL_KEY[status as PaymentStatus];
  return key ? t(locale, key) : titleCase(status);
}

const STATUS_LABEL_KEY: Record<PaymentStatus, TranslationKey> = {
  pending: "statusPending",
  approved: "statusApproved",
  rejected: "statusRejected",
  refunded: "statusRefunded",
  canceled: "statusCanceled",
  expired: "statusExpired",
};

const METHOD_LABEL_KEY: Record<string, TranslationKey> = {
  link: "paymentMethodLink",
  qr: "paymentMethodQr",
  transfer: "paymentMethodTransfer",
};

/** `mercadopago-br` → `Mercadopago Br`. The last resort — see `providerLabel`. */
function titleCase(value: string): string {
  return value
    .replace(/[-_]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export interface PaymentDetailRowOptions {
  /** Language for the labels, the status, the method and the dates. Default: `"en"`. */
  locale?: Locale;
  /**
   * The rail's name AS THE PAYER KNOWS IT — `"mercadopago-br"` is a config
   * key, not a brand, and "Mercadopago Br" (the default title-casing) is
   * nobody's product. Whoever registered the rail is the only one who knows
   * it's "Mercado Pago Brasil", so pass that mapping in.
   */
  providerLabel?: (name: string) => string;
  /** Word for the copy buttons' tooltip. Default: the `locale`'s. */
  copyLabel?: string;
}

/**
 * Transaction-detail rows for a payment: reference, provider, method,
 * status, dates.
 *
 * `reference` comes first and is copyable because it's the one id that
 * means anything on both sides — it's what you match a webhook against, and
 * what support will ask the payer for. The provider id is included too, but
 * it only exists on the rail.
 *
 * Every LABEL and every enum VALUE goes through the kit's dictionary, so a
 * Spanish screen doesn't end with a table of English words: a payer reading
 * "Estado" expects "Pendiente" under it, not "pending". Ids, references and
 * amounts are data and are never translated or re-cased.
 */
export function paymentToDetailRows(
  payment: Payment | PaymentState,
  options: PaymentDetailRowOptions = {},
): DetailRowProps[] {
  const { locale, providerLabel } = options;
  const copyLabel = options.copyLabel ?? t(locale, "copy");
  const dateLocale = locale ?? "en";

  const rows: DetailRowProps[] = [];
  if (payment.reference) rows.push({ label: t(locale, "rowReference"), value: payment.reference, copyable: true, copyLabel });
  rows.push({ label: t(locale, "rowPaymentId"), value: payment.id, copyable: true, copyLabel });
  rows.push({ label: t(locale, "rowProvider"), value: providerLabel?.(payment.provider) ?? titleCase(payment.provider) });
  rows.push({
    label: t(locale, "rowStatus"),
    value: statusLabel(payment.status, locale),
    valueColor: statusColor(payment.status),
  });
  if ("method" in payment && payment.method) {
    const key = METHOD_LABEL_KEY[payment.method];
    rows.push({ label: t(locale, "rowMethod"), value: key ? t(locale, key) : titleCase(payment.method) });
  }
  if ("expiresAt" in payment && payment.expiresAt) {
    rows.push({ label: t(locale, "rowExpires"), value: new Date(payment.expiresAt).toLocaleString(dateLocale) });
  }
  if ("createdAt" in payment && payment.createdAt) {
    rows.push({ label: t(locale, "rowCreated"), value: new Date(payment.createdAt).toLocaleString(dateLocale) });
  }
  return rows;
}

/** Summary rows (amount / fee / total) for a checkout screen. `fee` is whatever you charge on top, in the same currency. */
export function paymentToSummaryRows(
  payment: Pick<Payment, "amount" | "currency">,
  options?: { fee?: number; feeLabel?: string; totalLabel?: string; subtotalLabel?: string },
): SummaryRowProps[] {
  const fee = options?.fee ?? 0;
  const rows: SummaryRowProps[] = [
    { label: options?.subtotalLabel ?? "Subtotal", value: formatFiat(payment.amount, payment.currency) },
  ];
  if (fee > 0) rows.push({ label: options?.feeLabel ?? "Fee", value: formatFiat(fee, payment.currency) });
  rows.push({
    label: options?.totalLabel ?? "Total",
    value: formatFiat(payment.amount + fee, payment.currency),
    size: 18,
    weight: 700,
  });
  return rows;
}

/**
 * Summary rows for a crypto-priced payment: what the payer sends, at what
 * rate, for what listed price.
 *
 * The spread row is only shown when there is one — rendering "0.00%" on a
 * pass-through quote would imply a margin that isn't being charged.
 */
export function cryptoQuoteToSummaryRows(quote: CryptoQuote): SummaryRowProps[] {
  const rows: SummaryRowProps[] = [
    { label: `${quote.asset} to send`, value: quote.cryptoAmount.toFixed(6).replace(/\.?0+$/, "") },
    { label: "Rate", value: `${formatFiat(quote.effectiveRate, quote.currency)} / ${quote.asset}` },
  ];
  if (quote.spread > 0) rows.push({ label: "Spread", value: `${(quote.spread * 100).toFixed(2)}%` });
  rows.push({
    label: "Price",
    value: formatFiat(quote.fiatAmount, quote.currency),
    size: 18,
    weight: 700,
  });
  return rows;
}

/** Copyable rows for a transfer-style charge's bank details. */
export function depositToDetailRows(
  deposit: DepositInstructions,
  options: Pick<PaymentDetailRowOptions, "locale" | "copyLabel"> = {},
): DetailRowProps[] {
  const { locale } = options;
  const copyLabel = options.copyLabel ?? t(locale, "copy");
  const rows: DetailRowProps[] = [];
  if (deposit.bankName) rows.push({ label: t(locale, "rowBank"), value: deposit.bankName });
  if (deposit.accountNumber) rows.push({ label: t(locale, "rowAccount"), value: deposit.accountNumber, copyable: true, copyLabel });
  if (deposit.alias) rows.push({ label: t(locale, "rowAlias"), value: deposit.alias, copyable: true, copyLabel });
  if (deposit.reference) rows.push({ label: t(locale, "rowReference"), value: deposit.reference, copyable: true, copyLabel });
  return rows;
}

/**
 * QR props ready to spread into `<QRCode>`.
 *
 * `Payment` already carries a rendered `qrImage`, so this is a no-op for
 * one; it re-renders only when the image was skipped (`qrImage: false`).
 * Returns `null` when there's nothing scannable at all.
 */
export async function paymentToQrProps(
  payment: Pick<Payment, "qr" | "qrImage">,
  options?: { width?: number },
): Promise<Pick<QRCodeProps, "src"> | null> {
  if (payment.qrImage) return { src: payment.qrImage };
  if (payment.qr) return { src: await renderQrDataUrl(payment.qr, { width: options?.width }) };
  return null;
}

/**
 * QR props for a raw provider `Charge` — for when you call a provider
 * directly (`noa.mercadopago!.createPixCharge(...)`) instead of going
 * through `noa.createPayment`. Returns `null` for a link-only charge.
 */
export async function chargeToQrProps(
  charge: Charge | undefined,
  options?: { width?: number },
): Promise<Pick<QRCodeProps, "src"> | null> {
  if (!charge) return null;
  if (charge.qrBase64) {
    return { src: charge.qrBase64.startsWith("data:") ? charge.qrBase64 : `data:image/png;base64,${charge.qrBase64}` };
  }
  if (charge.qr) return { src: await renderQrDataUrl(charge.qr, { width: options?.width }) };
  return null;
}
