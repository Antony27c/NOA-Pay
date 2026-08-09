/**
 * Atom: errors thrown by the low-level building blocks.
 *
 * They share the library's base class, so `catch (e) { if (e instanceof
 * NoaError) ... }` covers everything noa-pay throws.
 */

import { NoaError } from "@/core/errors";

/** The PIX payload (BR Code) is invalid or couldn't be built/parsed. */
export class PixError extends NoaError {}

/** Invalid webhook signature. */
export class WebhookVerificationError extends NoaError {}
