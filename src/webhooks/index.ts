/**
 * noa-pay/webhooks — the webhook toolkit, both directions.
 *
 * OUTGOING: {@link WebhookEmitter} signs your own `payment.*` events and
 * POSTs them to your endpoints with retries; the receiving end verifies them
 * with {@link verifyNoaSignature}.
 *
 * INCOMING: {@link verifyHmacSignature} is the generic HMAC-SHA256 check
 * most processors use, for wiring a rail into `createCustomProvider`. The
 * built-in providers already verify their own webhooks — you don't need this
 * for Mercado Pago.
 *
 * Backend only: the incoming helpers use `node:crypto` for a constant-time
 * comparison. The isomorphic pieces are re-exported from the package root.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { WebhookVerificationError } from "@/atoms/errors";

export { WebhookVerificationError };

export {
  WebhookEmitter,
  verifyNoaSignature,
  NOA_SIGNATURE_HEADER,
} from "@/webhooks/WebhookEmitter";
export type {
  WebhookEmitterOptions,
  WebhookEndpoint,
  WebhookDeliveryResult,
  NoaWebhookEvent,
} from "@/webhooks/WebhookEmitter";

export type { WebhookRequest, WebhookNotification } from "@/core/types";

export interface VerifyHmacOptions {
  /** Raw request body, exactly as received — parsing and re-serializing it breaks the signature. */
  body: string;
  /** Signature from the request header. A `sha256=` prefix is tolerated. */
  signature: string | null | undefined;
  /** The shared secret from your processor's dashboard. */
  secret: string;
  /** Digest encoding the processor uses. Default: `"hex"`. */
  encoding?: "hex" | "base64";
  /**
   * What actually gets signed, when the processor signs more than the body
   * (a timestamp prefix, a concatenation of fields...). Default: `body`.
   */
  payload?: string;
}

/**
 * Constant-time HMAC-SHA256 verification of an incoming webhook.
 *
 * ```ts
 * app.post("/hooks/acme", express.raw({ type: "application/json" }), (req, res) => {
 *   const raw = req.body.toString("utf8");
 *   if (!verifyHmacSignature({ body: raw, signature: req.get("x-acme-signature"), secret })) {
 *     return res.sendStatus(401);
 *   }
 *   res.sendStatus(200);
 * });
 * ```
 */
export function verifyHmacSignature({
  body,
  signature,
  secret,
  encoding = "hex",
  payload,
}: VerifyHmacOptions): boolean {
  if (!signature) return false;

  const digest = createHmac("sha256", secret)
    .update(payload ?? body, "utf8")
    .digest(encoding);

  const expected = Buffer.from(digest);
  const received = Buffer.from(signature.trim().replace(/^sha256=/i, ""));

  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Verify the signature and return the parsed JSON body.
 * Throws {@link WebhookVerificationError} when it doesn't check out, so a
 * forged notification can never reach your handler by accident.
 */
export function constructEvent<T = unknown>(options: VerifyHmacOptions): T {
  if (!verifyHmacSignature(options)) {
    throw new WebhookVerificationError("Invalid webhook signature.");
  }
  return JSON.parse(options.body) as T;
}
