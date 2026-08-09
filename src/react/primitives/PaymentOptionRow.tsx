export type PaymentOptionBadge = "paypal" | "google-pay" | "cash";

export interface PaymentOptionRowProps {
  label: string;
  /**
   * One line under the label, INSIDE the row — what this option actually is
   * ("Card, account money or cash"). Belongs in the box: a caption floating
   * underneath reads as commentary on the list rather than as part of the
   * option you're selecting.
   */
  description?: string;
  selected?: boolean;
  radioColor?: string;
  /** Fill of the selected radio's inner dot. Defaults to `radioColor`, so one prop themes the whole control. */
  dotColor?: string;
  badge?: PaymentOptionBadge;
  onSelect?: () => void;
}

/** A selectable checkout payment option row, with an optional description and brand badge. */
export function PaymentOptionRow({
  label,
  description,
  selected = false,
  radioColor = "var(--noa-radio, #D1D5DB)",
  dotColor,
  badge,
  onSelect,
}: PaymentOptionRowProps) {
  return (
    <div
      onClick={onSelect}
      role={onSelect ? "button" : undefined}
      // Same hover hooks as `PaymentMethodCard`: state as attributes, the
      // interaction itself left to the page's stylesheet.
      className="noa-option-row"
      data-noa-selected={selected || undefined}
      style={{
        transition: "border-color 180ms ease, background 180ms ease",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        // Tighter vertically when there's a second line to make room for.
        padding: description ? "16px 20px" : "20px 24px",
        border: "1px solid var(--noa-border, #E5E7EB)",
        borderRadius: "var(--noa-radius-md, 12px)",
        background: "var(--noa-panel, #fff)",
        gap: 16,
        fontFamily: "var(--noa-font, Helvetica, Arial, sans-serif)",
        cursor: onSelect ? "pointer" : undefined,
      }}
    >
      <div style={{ display: "flex", alignItems: description ? "flex-start" : "center", gap: 14, minWidth: 0 }}>
        <div
          style={{
            width: 20,
            height: 20,
            borderRadius: "50%",
            border: `2px solid ${radioColor}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            // Keeps the control optically on the label's line, not centred
            // against a two-line block.
            marginTop: description ? 1 : undefined,
          }}
        >
          {selected ? <div style={{ width: 10, height: 10, borderRadius: "50%", background: dotColor ?? radioColor }} /> : null}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
          <span style={{ fontSize: 15, color: "var(--noa-fg, #111827)", fontWeight: 600 }}>{label}</span>
          {description ? (
            <span style={{ fontSize: 12.5, lineHeight: 1.5, color: "var(--noa-muted, #9CA3AF)" }}>{description}</span>
          ) : null}
        </div>
      </div>
      {badge === "paypal" ? <span style={{ fontWeight: 700, fontSize: 15, color: "#003087", fontStyle: "italic" }}>PayPal</span> : null}
      {badge === "google-pay" ? <span style={{ fontWeight: 600, fontSize: 15, color: "#5F6368" }}>G Pay</span> : null}
      {badge === "cash" ? (
        <div style={{ width: 28, height: 20, borderRadius: 3, background: "#16A34A", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <span style={{ color: "#fff", fontSize: 11, fontWeight: 700 }}>$</span>
        </div>
      ) : null}
    </div>
  );
}
