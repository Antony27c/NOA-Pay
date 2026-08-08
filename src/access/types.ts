/**
 * Access control types — the paywall half of the library.
 *
 * A payment on its own only moves money. What makes this a paywall is the
 * `Entitlement`: a record saying "this subject may use this resource, until
 * this moment". The engine creates one when a payment is paid, and
 * `hasAccess` is what your route handler calls before serving the content.
 *
 * Subjects and resources are YOUR ids, opaque to this library — a user id and
 * an article slug, a tenant id and a plan name, whatever you already have.
 */

/** A granted right to use one resource, usually created by a paid payment. */
export interface Entitlement {
  /** Engine-generated id. */
  id: string;
  /** Who may access — your own user/tenant id. */
  subject: string;
  /** What they may access — your own resource id. */
  resource: string;
  /** The payment that paid for this, when it came from one. */
  paymentId?: string;
  /** When it was granted (ms since epoch). */
  grantedAt: number;
  /**
   * When it stops being valid (ms since epoch). Absent means perpetual —
   * a one-off unlock that never lapses.
   */
  expiresAt?: number;
  /** When it was revoked, if it was. A revoked entitlement is kept, not deleted, so the history survives. */
  revokedAt?: number;
  /** Arbitrary caller metadata, stored untouched. */
  metadata?: Record<string, unknown>;
}

/** Why access was denied, when it was. */
export type AccessDenialReason =
  | "not_granted" // no entitlement for this subject/resource pair
  | "expired" // there was one, its `expiresAt` has passed
  | "revoked"; // there was one, it was revoked

/**
 * Result of an access check. `allowed` is the answer; `entitlement` is the
 * one that granted it (or, when denied, the most recent one that failed —
 * useful for telling the user "your access expired" instead of "pay up").
 */
export interface AccessCheck {
  allowed: boolean;
  entitlement?: Entitlement;
  /** Only set when `allowed` is false. */
  reason?: AccessDenialReason;
}

/** Pluggable entitlement persistence. The default is in-memory (dev only). */
export interface AccessStore {
  /** Insert an entitlement. */
  save(entitlement: Entitlement): Promise<void>;
  /** Every entitlement for this subject/resource pair, in any state. */
  find(subject: string, resource: string): Promise<Entitlement[]>;
  /** Every entitlement held by this subject, in any state. */
  listBySubject(subject: string): Promise<Entitlement[]>;
  /** Merge a patch into a stored entitlement. `null` if it doesn't exist. */
  update(id: string, patch: Partial<Entitlement>): Promise<Entitlement | null>;
}
