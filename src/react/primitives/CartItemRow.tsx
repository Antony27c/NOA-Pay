export interface CartItemRowProps {
  name: string;
  qty: number | string;
  price: string;
  imageUrl?: string;
  /** Word in front of `qty` — pass your locale's, e.g. `"Cant."` / `"Qtd."`. Default: `"Qty"`. */
  qtyLabel?: string;
}

/**
 * A line item in a cart/order summary: thumbnail, name, quantity, price.
 *
 * Every colour here is a `--noa-*` custom property with its light value as
 * the fallback, so the row follows the page into dark mode instead of
 * painting near-black text on a near-black panel.
 */
export function CartItemRow({ name, qty, price, imageUrl, qtyLabel = "Qty" }: CartItemRowProps) {
  return (
    <div style={{ display: "flex", gap: 12, paddingBottom: 16, marginBottom: 16, borderBottom: "1px solid var(--noa-border, #EEF0F3)", fontFamily: "var(--noa-font, Helvetica, Arial, sans-serif)" }}>
      <div
        style={{
          width: 64,
          height: 64,
          borderRadius: "var(--noa-radius-sm, 8px)",
          background: imageUrl
            ? undefined
            : "repeating-linear-gradient(45deg, var(--noa-border, #E5E7EB), var(--noa-border, #E5E7EB) 6px, var(--noa-surface-alt, #EDEEF0) 6px, var(--noa-surface-alt, #EDEEF0) 12px)",
          flexShrink: 0,
          overflow: "hidden",
        }}
      >
        {imageUrl ? <img src={imageUrl} alt={name} style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : null}
      </div>
      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <span style={{ fontSize: 14, color: "var(--noa-fg, #111827)", fontWeight: 600, lineHeight: 1.3 }}>{name}</span>
        <span style={{ fontSize: 13, color: "var(--noa-muted, #6B7280)" }}>
          {qtyLabel} : {qty}
        </span>
        <span style={{ fontSize: 14, color: "var(--noa-fg, #111827)", fontWeight: 700, marginTop: 2 }}>{price}</span>
      </div>
    </div>
  );
}
