/** Atom: id generation. */

/** Random UUID v4 (available in Node >= 18 and all modern browsers). */
export function randomUUID(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  // Highly unlikely fallback (environments without WebCrypto)
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** A short, sortable-ish payment reference, e.g. `noa-lz4k9x-8f2a`. */
export function paymentReference(prefix = "noa"): string {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}
