/**
 * noa-pay/react — presentational payment UI kit.
 *
 * Client-safe: no network calls, no API keys. Components take plain typed
 * props; use `noa-pay/react/server` to turn SDK responses (`Payment`,
 * `PaymentState`, `Charge`, `CryptoQuote`) into those props.
 *
 * THEMING. Every component reads CSS custom properties with its current
 * value baked in as the fallback, so a page that sets none of them looks
 * exactly as it always has. Define any subset on an ancestor (`:root`, a
 * wrapper div) to re-skin the whole kit — including under a dark-mode media
 * query or a `[data-theme]` attribute, since these resolve at paint time:
 *
 * ```css
 * :root {
 *   --noa-font: "Inter", system-ui, sans-serif;
 *
 *   --noa-fg: #111827;          --noa-muted: #6B7280;
 *   --noa-panel: #fff;          --noa-bg-soft: #F7F7F8;
 *   --noa-border: #E5E7EB;      --noa-surface-alt: #F3F4F6;
 *   --noa-radio: #D1D5DB;
 *   --noa-button-bg: #111827;   --noa-button-fg: #fff;
 *
 *   --noa-radius-sm: 8px;   --noa-radius-md: 12px;
 *   --noa-radius-lg: 16px;  --noa-radius-xl: 24px;
 * }
 * ```
 */

export * from "./primitives";
export * from "./screens";
export { t, DICTIONARIES } from "./i18n";
export type { Locale, TranslationKey } from "./i18n";
