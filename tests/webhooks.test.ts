/** Tests for `noa-pay/webhooks` — the incoming-signature helpers. */

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { constructEvent, verifyHmacSignature, WebhookVerificationError } from "@/webhooks/index";

const SECRET = "super-secreto-de-webhook";

function sign(body: string, encoding: "hex" | "base64" = "hex"): string {
  return createHmac("sha256", SECRET).update(body, "utf8").digest(encoding);
}

describe("verifyHmacSignature", () => {
  const body = JSON.stringify({ type: "payment.updated", id: "abc-123", amount: "150.50" });

  it("accepts a correct hex signature", () => {
    expect(verifyHmacSignature({ body, signature: sign(body), secret: SECRET })).toBe(true);
  });

  it("tolerates the common `sha256=` prefix", () => {
    expect(verifyHmacSignature({ body, signature: `sha256=${sign(body)}`, secret: SECRET })).toBe(true);
  });

  it("accepts a base64 digest when the processor uses one", () => {
    expect(
      verifyHmacSignature({ body, signature: sign(body, "base64"), secret: SECRET, encoding: "base64" }),
    ).toBe(true);
  });

  it("verifies a custom signed payload (e.g. a timestamp prefix)", () => {
    const payload = `1700000000.${body}`;
    expect(verifyHmacSignature({ body, payload, signature: sign(payload), secret: SECRET })).toBe(true);
    // ...and the same signature over the bare body alone does not pass.
    expect(verifyHmacSignature({ body, signature: sign(payload), secret: SECRET })).toBe(false);
  });

  it("rejects a tampered body", () => {
    const signature = sign(body);
    expect(verifyHmacSignature({ body: body.replace("150.50", "999.99"), signature, secret: SECRET })).toBe(false);
  });

  it("rejects the wrong secret", () => {
    expect(verifyHmacSignature({ body, signature: sign(body), secret: "not-it" })).toBe(false);
  });

  it("rejects a missing or malformed signature", () => {
    expect(verifyHmacSignature({ body, signature: null, secret: SECRET })).toBe(false);
    expect(verifyHmacSignature({ body, signature: undefined, secret: SECRET })).toBe(false);
    expect(verifyHmacSignature({ body, signature: "", secret: SECRET })).toBe(false);
    // A digest of the wrong length must not throw out of timingSafeEqual.
    expect(verifyHmacSignature({ body, signature: "deadbeef", secret: SECRET })).toBe(false);
  });
});

describe("constructEvent", () => {
  const body = JSON.stringify({ type: "payment.updated", id: "abc-123" });

  it("returns the parsed event when the signature is valid", () => {
    const event = constructEvent<{ type: string; id: string }>({ body, signature: sign(body), secret: SECRET });
    expect(event).toEqual({ type: "payment.updated", id: "abc-123" });
  });

  it("throws WebhookVerificationError when the signature is invalid", () => {
    expect(() => constructEvent({ body, signature: "sha256=deadbeef", secret: SECRET })).toThrow(
      WebhookVerificationError,
    );
  });
});
