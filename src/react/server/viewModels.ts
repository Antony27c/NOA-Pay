/**
 * Maps SDK responses — `PaymentData` (NoaPay/NoaClient), Etherfuse's
 * `Order`/`OrderReceipt`, `DepositInstructions` — into the plain, typed props
 * `noa-pay/react` components expect.
 *
 * Server-only by convention: these run right after the calls that produced
 * the data they normalize (`payments.createPayment()`,
 * `payments.getPayment()`, `client.orders.create()`...), which need provider
 * API keys. Nothing here touches the network itself — it's pure formatting —
 * but keeping it behind `noa-pay/react/server` keeps the client bundle free
 * of the provider SDKs these types come from.
 */

import type { Charge, OfframpDeposit, PaymentData, QuoteBreakdown } from "@/core/types";
import type { APIOrder, DepositInstructions } from "@/types/index";
import type { SummaryRowProps } from "../primitives/SummaryRow";
import type { DetailRowProps } from "../primitives/DetailRow";
import type { QRCodeProps } from "../primitives/QRCode";
import { renderQrDataUrl } from "./qr";

const STATUS_COLOR: Record<string, string> = {
  pending: "#9CA3AF",
  paid: "#16A34A",
  failed: "#DC2626",
  expired: "#DC2626",
  canceled: "#DC2626",
  refunded: "#F59E0B",
  // Etherfuse `APIOrder` statuses, rendered by `apiOrderToDetailRows` below.
  created: "#9CA3AF",
  completed: "#16A34A",
};

function formatFiat(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/**
 * Summary rows (amount/fee/total-style breakdown) from a crypto rail's quote.
 *
 * Only the rail's own fee is shown, never a spread: the engine quotes
 * nothing itself and adds nothing on top, so a "0.00%" row would imply the
 * rail is free. Crypto rails only — a payment processor has no quote.
 */
export function quoteToSummaryRows(quote: QuoteBreakdown): SummaryRowProps[] {
  const rows: SummaryRowProps[] = [
    { label: `${quote.asset} amount`, value: quote.cryptoAmount.toString() },
    { label: "Rate", value: `${formatFiat(quote.effectiveRate, quote.currency)} / ${quote.asset}` },
  ];
  if (quote.fee && quote.fee.amount > 0) {
    rows.push({ label: "Provider fee", value: `${quote.fee.amount} ${quote.fee.currency}` });
  }
  rows.push({ label: "Total", value: formatFiat(quote.fiatAmount, quote.currency), size: 18, weight: 700 });
  return rows;
}

/**
 * The rows a seller must act on to fund an offramp order: exact amount,
 * address, memo, and network.
 *
 * Every one of these is copyable and none are truncated away, because each
 * is a way to lose the funds — a transfer to the right address on the wrong
 * chain, or without the memo that identifies it in a pooled account, is
 * generally not recoverable. The memo row is labelled as required when the
 * provider gave one, rather than being presented as an optional extra.
 */
export function offrampDepositToDetailRows(deposit: OfframpDeposit): DetailRowProps[] {
  const rows: DetailRowProps[] = [
    { label: "Send exactly", value: `${deposit.amount} ${deposit.asset}` },
    { label: "To address", value: deposit.address, copyable: true },
  ];
  if (deposit.memo) {
    rows.push({ label: `Memo (required)`, value: deposit.memo, copyable: true, valueColor: "#B45309" });
  }
  if (deposit.network) rows.push({ label: "Network", value: deposit.chainId ?? deposit.network });
  if (deposit.fiatAmount !== undefined && deposit.currency) {
    rows.push({ label: "You receive", value: formatFiat(deposit.fiatAmount, deposit.currency) });
  }
  if (deposit.reference) rows.push({ label: "Reference", value: deposit.reference, copyable: true });
  if (deposit.expiresAt) rows.push({ label: "Expires", value: new Date(deposit.expiresAt).toLocaleString() });
  return rows;
}

/**
 * Transaction-detail rows (status, id, method, dates) for a payment.
 *
 * When the payment unlocked something, the resource it paid for and the
 * expiry of the access it bought are part of the receipt — a paywall
 * customer's first question after "did it go through" is "until when".
 */
export function paymentToDetailRows(payment: PaymentData, options?: { accessExpiresAt?: number }): DetailRowProps[] {
  const rows: DetailRowProps[] = [
    { label: "Payment ID", value: payment.id },
    { label: "Status", value: payment.status, valueColor: STATUS_COLOR[payment.status] ?? "var(--noa-fg, #111827)", capitalize: true },
    { label: "Provider", value: payment.provider, capitalize: true },
  ];
  if (payment.chargeId) rows.push({ label: "Charge ID", value: payment.chargeId });
  if (payment.charge?.method) rows.push({ label: "Method", value: payment.charge.method, capitalize: true });
  if (payment.resource) rows.push({ label: "Unlocks", value: payment.resource });
  const expiresAt = options?.accessExpiresAt ?? (payment.paidAt && payment.accessDuration ? payment.paidAt + payment.accessDuration : undefined);
  if (expiresAt) rows.push({ label: "Access until", value: new Date(expiresAt).toLocaleString() });
  rows.push({ label: "Created", value: new Date(payment.createdAt).toLocaleString() });
  return rows;
}

/**
 * QR props for a payment's charge, ready to spread into `<QRCode>`.
 * Returns `null` when the charge has no scannable payload (e.g. a payment
 * link or transfer-only charge).
 */
export async function chargeToQrProps(charge: Charge | undefined, options?: { width?: number }): Promise<Pick<QRCodeProps, "src"> | null> {
  if (!charge) return null;
  if (charge.qrBase64) {
    return { src: charge.qrBase64.startsWith("data:") ? charge.qrBase64 : `data:image/png;base64,${charge.qrBase64}` };
  }
  if (charge.qr) {
    return { src: await renderQrDataUrl(charge.qr, { width: options?.width }) };
  }
  return null;
}

/** QR props for an onramp's normalized deposit instructions (PIX only — SPEI/CLABE has no QR). */
export async function depositInstructionsToQrProps(deposit: DepositInstructions, options?: { width?: number }): Promise<Pick<QRCodeProps, "src"> | null> {
  if (deposit.method !== "pix" || !deposit.pixCode) return null;
  return { src: await renderQrDataUrl(deposit.pixCode, { width: options?.width }) };
}

/** Transaction-detail rows for an Etherfuse `APIOrder` (onramp/offramp). */
export function apiOrderToDetailRows(order: APIOrder): DetailRowProps[] {
  const rows: DetailRowProps[] = [{ label: "Order ID", value: order.orderId }];
  if (order.status) rows.push({ label: "Status", value: order.status, valueColor: STATUS_COLOR[order.status] ?? "var(--noa-fg, #111827)", capitalize: true });
  if (order.sourceAsset && order.targetAsset) rows.push({ label: "Pair", value: `${order.sourceAsset} → ${order.targetAsset}` });
  if (order.amountInFiat) rows.push({ label: "Amount", value: order.amountInFiat });
  if (order.exchangeRate) rows.push({ label: "Rate", value: order.exchangeRate });
  if (order.trackingCode) rows.push({ label: "Tracking Code", value: order.trackingCode });
  if (order.createdAt) rows.push({ label: "Created", value: new Date(order.createdAt).toLocaleString() });
  return rows;
}
