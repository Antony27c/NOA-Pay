export interface DetailRowProps {
  label: string;
  value: string;
  valueColor?: string;
  /** When set, `value` renders as a link to this URL (e.g. a block explorer tx page) instead of plain text — opens in a new tab. */
  href?: string;
  /**
   * Marks `value` as a long, copy-oriented id (a tx hash, not prose) — it
   * renders truncated (`abcd12…34ef56`) with the full string in a `title`
   * tooltip, plus a small copy button next to it.
   *
   * The copy button doesn't call `navigator.clipboard` itself — server-only
   * rendering (`renderToStaticMarkup`, no hydration) can't attach a React
   * `onClick` handler that will actually run. Instead it's a plain
   * `<button data-noa-action="copy" data-copy-value="...">`; wire up ONE
   * delegated listener wherever this tree is mounted/rendered, e.g.:
   * `document.addEventListener('click', (e) => { const btn =
   * e.target.closest('[data-copy-value]'); if (btn)
   * navigator.clipboard.writeText(btn.dataset.copyValue); })`. Works
   * identically whether the page hydrates or not.
   *
   * The button ships BOTH icons — a clipboard (`.noa-copy-idle`) and a tick
   * (`.noa-copy-done`, hidden until then) — and flips between them off a
   * `data-copied` attribute the listener sets, so "it copied" is visible
   * without the page having to rebuild the button's markup.
   */
  copyable?: boolean;
  /** Tooltip/`aria-label` for the copy button. Pass your locale's word. Default: `"Copy"`. */
  copyLabel?: string;
  /**
   * Show as much of `value` as the row is WIDE, instead of cutting it to a
   * fixed `abcd12…34ef56`.
   *
   * The middle truncation exists for a phone-width sheet, where any id is
   * too long whatever you do. Give the same row a desktop column and that
   * budget is wrong in the other direction — it hides characters there was
   * room for. With this set the value keeps its full string and the
   * browser elides only what genuinely overflows, so the row shows
   * everything it can fit and nothing it can't.
   */
  fit?: boolean;
  /**
   * Flag this row as the one that MUST be got right — an amber exclamation
   * beside the value, the value in the same amber, and a soft wash behind
   * the whole line.
   *
   * For the field whose omission breaks the payment rather than merely
   * inconveniencing someone: a transfer memo, a required reference. The
   * alternative — a warning paragraph under the sheet — puts the sentence
   * somewhere other than the thing it's about, so it gets read after the
   * mistake instead of before it.
   */
  warn?: boolean;
  /**
   * Renders `value` with each word's first letter capitalized (e.g. a raw
   * status like "settling" → "Settling") — for words, not for opaque ids:
   * leave this off for anything like `order.id`, a charge id, or a tx hash,
   * where capitalization would just be noise (or actively wrong — hex
   * strings and UUIDs aren't case-normalized). Purely a display transform
   * (CSS `text-transform`); `value` itself, and whatever `copyable` copies,
   * are unaffected.
   */
  capitalize?: boolean;
}

/** `abcd1234…ef567890` — first/last 6 chars, only when that's actually shorter than the original. */
function truncateMiddle(value: string): string {
  return value.length > 16 ? `${value.slice(0, 6)}…${value.slice(-6)}` : value;
}

/** A label/value line for a transaction detail sheet (status, date, id...). `value` renders as a link when `href` is set, truncated with a copy button when `copyable` is set, capitalized when `capitalize` is set — always right-aligned against `label`. */
export function DetailRow({ label, value, valueColor, href, copyable = false, capitalize = false, copyLabel = "Copy", fit = false, warn = false }: DetailRowProps) {
  const displayValue = copyable && !fit ? truncateMiddle(value) : value;
  // An explicit `valueColor` still wins — `warn` only supplies the default,
  // so a caller that already colour-codes this row keeps its colour and
  // gains the mark.
  const resolvedColor = valueColor ?? (warn ? "var(--noa-warning, #B45309)" : "var(--noa-fg, #111827)");
  const valueStyle = {
    fontSize: 14,
    fontWeight: warn ? 700 : 600,
    color: resolvedColor,
    textTransform: capitalize ? ("capitalize" as const) : undefined,
    // `fit` hands the eliding to the browser: the string goes in whole and
    // only what actually overflows the column is cut.
    ...(fit ? { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const } : {}),
  };

  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        // The wash needs room to read as a band rather than as a smudge
        // behind the text; the negative margin keeps the label and value
        // aligned with the rows above and below it anyway.
        padding: warn ? "10px 12px" : "10px 0",
        margin: warn ? "2px -12px" : undefined,
        background: warn ? "var(--noa-warning-wash, rgba(245, 158, 11, 0.12))" : undefined,
        borderRadius: warn ? "var(--noa-radius-sm, 8px)" : undefined,
        fontFamily: "var(--noa-font, Helvetica, Arial, sans-serif)",
        gap: 12,
      }}
    >
      <span style={{ fontSize: 14, color: warn ? "var(--noa-warning, #B45309)" : "var(--noa-muted, #9CA3AF)", flexShrink: 0 }}>{label}</span>
      <span
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
          textAlign: "right",
          justifyContent: "flex-end",
          // Only a fitting row claims the leftover width — otherwise the
          // value stays hugged to the right edge, as it always has.
          ...(fit ? { flex: "1 1 auto" } : {}),
        }}
      >
        {warn ? (
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--noa-warning, #B45309)"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ flexShrink: 0 }}
            aria-hidden="true"
          >
            <path d="M10.3 3.6 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0Z" />
            <path d="M12 9v4.5M12 17.2h.01" />
          </svg>
        ) : null}
        {href ? (
          <a href={href} target="_blank" rel="noopener noreferrer" title={copyable || fit ? value : undefined} style={{ ...valueStyle, textDecoration: "underline", textUnderlineOffset: 2 }}>
            {displayValue}
          </a>
        ) : (
          <span title={copyable || fit ? value : undefined} style={valueStyle}>
            {displayValue}
          </span>
        )}
        {copyable ? (
          <button
            type="button"
            className="noa-copy"
            data-noa-action="copy"
            data-copy-value={value}
            aria-label={copyLabel}
            title={copyLabel}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              padding: 0,
              flexShrink: 0,
              border: "none",
              borderRadius: "var(--noa-radius-sm, 8px)",
              background: "none",
              color: "var(--noa-muted, #9CA3AF)",
              cursor: "pointer",
              transition: "color 160ms ease, background 160ms ease",
            }}
          >
            <svg className="noa-copy-idle" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            {/* Hidden inline so a page that wires up no CSS at all still shows
                exactly one icon; the delegated listener's stylesheet swaps the
                pair with `!important` (see the docstring above). */}
            <svg className="noa-copy-done" style={{ display: "none" }} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="m4.5 12.5 5 5 10-11" />
            </svg>
          </button>
        ) : null}
      </span>
    </div>
  );
}
