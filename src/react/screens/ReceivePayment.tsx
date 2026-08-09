"use client";

import { useEffect, useState } from "react";
import { QRCode, type QRCodeProps } from "../primitives/QRCode";
import { DetailRow, type DetailRowProps } from "../primitives/DetailRow";
import { screenCardStyle } from "./shared";
import { t, type Locale } from "../i18n";

export interface ReceivePaymentProps {
  title?: string;
  amount: string;
  /** Live status pill (e.g. "Waiting for payment") shown under the amount. Omit to skip it entirely. */
  statusLabel?: string;
  statusColor?: string;
  /**
   * Marks the status as still IN FLIGHT (the payer hasn't paid yet, the rail
   * hasn't answered yet). The pill then drops `statusColor` entirely and
   * renders monochrome with a spinner — waiting is shown as motion, not as a
   * warning colour, because nothing has gone wrong.
   */
  statusBusy?: boolean;
  /** QR to scan — pass `src` (server-rendered) or `value` (client-rendered). Omit when there's nothing scannable (e.g. a link-only charge) and let `paymentLink` drive an auto-generated QR instead. */
  qr?: Pick<QRCodeProps, "src" | "value">;
  /**
   * Marks `qr` as encoding `paymentLink` itself rather than a direct-pay
   * code (PIX and the like) — shows a small "Continue from your phone"
   * caption under the QR instead of the fixed "Scan to pay" title. Only
   * needed when you pre-render the link's QR yourself (server-side, passing
   * `qr.src`); when `qr` is omitted and `paymentLink` is set, this is
   * inferred automatically and the QR renders client-side from `paymentLink`.
   */
  qrIsPaymentLink?: boolean;
  /**
   * `"stacked"` (default) keeps the phone-shaped column the screen has
   * always been. `"split"` lays it out as a two-column form for a desktop
   * checkout — payment information on one side, the QR on the other, with
   * the payment-link button spanning both underneath — and collapses back
   * to one column under 760px.
   */
  layout?: "stacked" | "split";
  /** Shown instead of (or alongside) the QR for hosted-checkout charges. */
  paymentLink?: string;
  paymentLinkLabel?: string;
  /**
   * Label the payment-link button switches to once it has been opened. See
   * {@link paymentLinkLockMs}.
   */
  paymentLinkOpenedLabel?: string;
  /**
   * How long the payment-link button stays disabled after it's clicked, in
   * ms (default 30s; `0` disables the lock). Opening a hosted checkout
   * several times over leaves the buyer with a pile of tabs racing on the
   * same charge, so the button locks itself for one checkout attempt and
   * then comes back in case they closed the tab or the payment bounced.
   */
  paymentLinkLockMs?: number;
  /** Extra detail rows below the QR — order id, expiry, method... */
  rows?: DetailRowProps[];
  /**
   * Let every row show as much of its value as the column is wide (see
   * {@link DetailRowProps.fit}) instead of middle-truncating long ids.
   * Worth turning on with `layout="split"`, where the value column is a
   * desktop width rather than a phone's.
   */
  fitValues?: boolean;
  onCopyCode?: () => void;
  copyLabel?: string;
  locale?: Locale;
}

/**
 * The stylesheet this screen needs and inline styles can't express: the
 * spinner's keyframes and the split layout's media query. Rendered inside the
 * component so it travels with it — including through
 * `renderToStaticMarkup`, where there is no bundler and no hydration to
 * attach anything.
 */
const RECEIVE_CSS = `
.noa-receive-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(230px,330px);gap:clamp(20px,3vw,36px);align-items:stretch}
@media (max-width:760px){
  .noa-receive-split{grid-template-columns:minmax(0,1fr);gap:22px}
  .noa-receive-split .noa-receive__info{text-align:center}
}
@keyframes noa-spin{to{transform:rotate(360deg)}}
.noa-spinner{animation:noa-spin 900ms linear infinite}
@media (prefers-reduced-motion:reduce){.noa-spinner{animation-duration:2600ms}}
`;

/** "Scan to pay" screen: a real payment QR (e.g. PIX) or, for link-based checkouts, a QR of the link itself with a small "continue from your phone" caption. Amount, live status, and order details round it out. Colors are set via `--noa-*` CSS custom properties (with light-mode fallbacks baked in), so a page that defines dark-mode overrides for them re-themes this automatically. */
export function ReceivePayment({
  locale = "en",
  title,
  amount,
  statusLabel,
  statusColor = "#9CA3AF",
  statusBusy = false,
  qr,
  qrIsPaymentLink = false,
  layout = "stacked",
  paymentLink,
  paymentLinkLabel = t(locale, "openPaymentLink"),
  paymentLinkOpenedLabel = t(locale, "paymentLinkOpened"),
  paymentLinkLockMs = 30_000,
  rows,
  fitValues = false,
  onCopyCode,
  copyLabel = t(locale, "copyCode"),
}: ReceivePaymentProps) {
  const autoLinkQr = !qr && paymentLink ? { value: paymentLink } : undefined;
  const effectiveQr = qr ?? autoLinkQr;
  const isLinkQr = qrIsPaymentLink || (!qr && !!autoLinkQr);
  const resolvedTitle = title ?? t(locale, "scanToPay");
  const split = layout === "split";

  // One checkout attempt at a time — see `paymentLinkLockMs`. Only takes
  // effect once hydrated; a statically rendered page always ships the link
  // unlocked, and the `data-noa-payment-link` attribute below is the hook
  // for wiring the same behavior there.
  const [linkLocked, setLinkLocked] = useState(false);
  useEffect(() => {
    if (!linkLocked || paymentLinkLockMs <= 0) return;
    const timer = setTimeout(() => setLinkLocked(false), paymentLinkLockMs);
    return () => clearTimeout(timer);
  }, [linkLocked, paymentLinkLockMs]);

  const header = (
    <div style={{ textAlign: split ? "left" : "center" }}>
      <div style={{ fontSize: 18, fontWeight: 700 }}>{resolvedTitle}</div>
      <div style={{ fontSize: split ? 36 : 32, fontWeight: 800, marginTop: 8, letterSpacing: "-0.02em" }}>{amount}</div>
      {statusLabel ? (
        statusBusy ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              marginTop: 10,
              padding: "5px 12px 5px 10px",
              borderRadius: 999,
              background: "var(--noa-bg-soft, #F3F4F6)",
              border: "1px solid var(--noa-border, #E5E7EB)",
              color: "var(--noa-muted, #6B7280)",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            <span
              className="noa-spinner"
              aria-hidden="true"
              style={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                border: "1.6px solid var(--noa-border, #D1D5DB)",
                borderTopColor: "var(--noa-fg, #111827)",
                display: "block",
                flexShrink: 0,
              }}
            />
            <span role="status">{statusLabel}</span>
          </div>
        ) : (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              marginTop: 10,
              padding: "4px 10px",
              borderRadius: 999,
              background: `${statusColor}1A`,
              color: statusColor,
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: statusColor }} />
            {statusLabel}
          </div>
        )
      ) : null}
    </div>
  );

  const detailRows = rows?.length ? (
    <div style={{ marginTop: 20, paddingTop: 12, borderTop: "1px dashed var(--noa-border, #E5E7EB)" }}>
      {rows.map((row, i) => (
        <DetailRow key={i} fit={fitValues} {...row} />
      ))}
    </div>
  ) : null;

  // In the split layout the QR is its own column, so it centres inside it —
  // both across (`alignItems`) and down (`justifyContent`, against the
  // taller details column beside it) rather than hanging off the top edge.
  const qrBlock = effectiveQr ? (
    <div
      className="noa-receive__qr"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        height: split ? "100%" : undefined,
        marginTop: split ? 0 : 20,
      }}
    >
      <div style={{ background: "#fff", border: "1px solid var(--noa-border, #E5E7EB)", borderRadius: "var(--noa-radius-lg, 16px)", padding: 16 }}>
        <QRCode {...effectiveQr} size={split ? 240 : 220} />
      </div>
      {isLinkQr ? (
        <div style={{ fontSize: 12, color: "var(--noa-muted, #9CA3AF)", marginTop: 10, textAlign: "center" }}>{t(locale, "continueFromPhone")}</div>
      ) : null}
    </div>
  ) : null;

  const linkButton = paymentLink ? (
    <a
      href={paymentLink}
      target="_blank"
      rel="noopener noreferrer"
      className="noa-pay-link"
      data-noa-payment-link=""
      data-locked-label={paymentLinkOpenedLabel}
      data-lock-ms={paymentLinkLockMs}
      aria-disabled={linkLocked || undefined}
      onClick={(event) => {
        if (linkLocked) {
          event.preventDefault();
          return;
        }
        if (paymentLinkLockMs > 0) setLinkLocked(true);
      }}
      style={{
        display: "block",
        textAlign: "center",
        width: "100%",
        boxSizing: "border-box",
        background: linkLocked ? "var(--noa-surface-alt, #F3F4F6)" : "var(--noa-button-bg, #111827)",
        color: linkLocked ? "var(--noa-muted, #9CA3AF)" : "var(--noa-button-fg, #fff)",
        borderRadius: "var(--noa-radius-lg, 16px)",
        padding: 16,
        fontSize: 15,
        fontWeight: 700,
        marginTop: 20,
        textDecoration: "none",
        cursor: linkLocked ? "default" : "pointer",
        pointerEvents: linkLocked ? "none" : undefined,
        transition: "transform 180ms ease, filter 180ms ease, box-shadow 180ms ease",
      }}
    >
      {linkLocked ? paymentLinkOpenedLabel : paymentLinkLabel}
    </a>
  ) : null;

  const copyButton = onCopyCode ? (
    <button
      type="button"
      className="noa-copy-code"
      onClick={onCopyCode}
      style={{
        width: "100%",
        background: "var(--noa-surface-alt, #F3F4F6)",
        color: "var(--noa-fg, #111827)",
        border: "none",
        borderRadius: "var(--noa-radius-lg, 16px)",
        padding: 14,
        fontSize: 14,
        fontWeight: 700,
        marginTop: 10,
        cursor: "pointer",
        transition: "filter 180ms ease",
      }}
    >
      {copyLabel}
    </button>
  ) : null;

  return (
    <div
      style={{
        ...screenCardStyle,
        // A split screen is a desktop form, not a phone card: it fills the
        // panel it was given instead of capping at the stacked width.
        maxWidth: split ? "100%" : screenCardStyle.maxWidth,
        fontFamily: "var(--noa-font, Helvetica, Arial, sans-serif)",
        background: "var(--noa-panel, #fff)",
        borderRadius: "var(--noa-radius-xl, 24px)",
        padding: split ? 0 : 20,
        color: "var(--noa-fg, #111827)",
      }}
    >
      <style dangerouslySetInnerHTML={{ __html: RECEIVE_CSS }} />

      {split ? (
        <>
          <div className="noa-receive-split">
            <div className="noa-receive__info" style={{ minWidth: 0 }}>
              {header}
              {detailRows}
            </div>
            {qrBlock}
          </div>
          {linkButton}
          {copyButton}
        </>
      ) : (
        <>
          {header}
          {qrBlock}
          {linkButton}
          {copyButton}
          {detailRows}
        </>
      )}
    </div>
  );
}
