/**
 * noa-pay/react/server — server-only companion to `noa-pay/react`.
 *
 * Import this from a server context (an API route, a Server Component, a
 * plain Node script) right after calling into `NoaPay` — those calls need
 * provider API keys and must never run in the browser. The functions here
 * turn their responses into the plain, serializable props the presentational
 * components in `noa-pay/react` accept, so nothing secret ever has to reach
 * the client — only the already-public payment payload (QR string, amounts,
 * status) does.
 */

export { renderQrDataUrl, renderQrSvg } from "./qr";
export type { QrRenderOptions } from "./qr";

export {
  paymentToDetailRows,
  paymentToSummaryRows,
  cryptoQuoteToSummaryRows,
  depositToDetailRows,
  paymentToQrProps,
  chargeToQrProps,
  formatFiat,
  statusColor,
  PAYMENT_STATUS_COLOR,
} from "./viewModels";
