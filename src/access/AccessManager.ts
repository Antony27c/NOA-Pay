/**
 * AccessManager — grants, checks and revokes the entitlements that make this
 * a paywall rather than a payment button.
 *
 * ```ts
 * // In your route handler, before serving the content:
 * if (!(await noa.access.hasAccess(userId, "article-42"))) return res.status(402).send(...);
 * ```
 *
 * You rarely call `grant` yourself: `NoaPay` calls it automatically when a
 * payment carrying a `subject` and `resource` is confirmed paid. Reach for it
 * directly to comp someone access, migrate existing customers, or run a trial.
 */

import { randomUUID } from "@/atoms/constants";
import { AccessError } from "@/core/errors";
import { MemoryAccessStore } from "@/access/MemoryAccessStore";
import type { AccessCheck, AccessStore, Entitlement } from "@/access/types";

export interface AccessManagerOptions {
  /** Entitlement persistence. Default: in-memory (dev only — access is lost on restart). */
  store?: AccessStore;
}

export interface GrantParams {
  /** Who gets access — your own user/tenant id. */
  subject: string;
  /** What they get access to — your own resource id. */
  resource: string;
  /** The payment that paid for it, when there is one. */
  paymentId?: string;
  /**
   * How long access lasts, in ms. Omit for a perpetual unlock (a one-off
   * purchase that never lapses). Mutually exclusive with `expiresAt`.
   */
  duration?: number;
  /** Exact expiry (ms since epoch). Mutually exclusive with `duration`. */
  expiresAt?: number;
  /**
   * Stack onto access the subject already has instead of starting from now:
   * a renewal bought early extends from the current expiry rather than
   * throwing away the remaining time. Only meaningful with `duration`, and
   * only when there is unexpired access to extend — otherwise it starts now.
   * Default: false.
   */
  extend?: boolean;
  metadata?: Record<string, unknown>;
}

export class AccessManager {
  readonly store: AccessStore;

  constructor(options: AccessManagerOptions = {}) {
    this.store = options.store ?? new MemoryAccessStore();
  }

  /**
   * Grant access. Returns the entitlement created — `expiresAt` is absent for
   * a perpetual unlock, which is what you get when neither `duration` nor
   * `expiresAt` is passed.
   */
  async grant(params: GrantParams): Promise<Entitlement> {
    if (!params.subject) throw new AccessError("grant() needs a `subject` — there is nobody to grant access to.");
    if (!params.resource) throw new AccessError("grant() needs a `resource` — there is nothing to grant access to.");
    if (params.duration !== undefined && params.expiresAt !== undefined) {
      throw new AccessError("grant() takes `duration` or `expiresAt`, not both.");
    }
    if (params.duration !== undefined && !(params.duration > 0)) {
      throw new AccessError(`grant() needs a positive \`duration\` in ms, got ${params.duration}.`);
    }

    const now = Date.now();
    let expiresAt = params.expiresAt;
    if (params.duration !== undefined) {
      // Extending starts from whatever unexpired access already exists, so a
      // renewal bought a day early doesn't silently discard that day.
      const base = params.extend ? Math.max(now, (await this.#activeExpiry(params.subject, params.resource)) ?? now) : now;
      // Extending perpetual access keeps it perpetual — `Infinity + duration`
      // would store a nonsense expiry for something that already never lapses.
      expiresAt = Number.isFinite(base) ? base + params.duration : undefined;
    }

    const entitlement: Entitlement = {
      id: randomUUID(),
      subject: params.subject,
      resource: params.resource,
      paymentId: params.paymentId,
      grantedAt: now,
      expiresAt,
      metadata: params.metadata,
    };
    await this.store.save(entitlement);
    return entitlement;
  }

  /**
   * Full access check: whether the subject may use the resource, and when
   * denied, why. Use this when the answer shapes the response — "your access
   * expired" is a different page from "this is paid content".
   */
  async check(subject: string, resource: string): Promise<AccessCheck> {
    if (!subject || !resource) return { allowed: false, reason: "not_granted" };

    const found = await this.store.find(subject, resource);
    if (found.length === 0) return { allowed: false, reason: "not_granted" };

    const now = Date.now();
    const active = found.find((e) => isActive(e, now));
    if (active) return { allowed: true, entitlement: active };

    // Denied — report the most recent entitlement and why it doesn't count,
    // so the caller can distinguish "lapsed" from "never had it".
    const latest = found[0]!;
    return {
      allowed: false,
      entitlement: latest,
      reason: latest.revokedAt !== undefined ? "revoked" : "expired",
    };
  }

  /** Whether the subject may use the resource right now. The one-liner for a route guard. */
  async hasAccess(subject: string, resource: string): Promise<boolean> {
    return (await this.check(subject, resource)).allowed;
  }

  /**
   * Revoke an entitlement (refund, chargeback, abuse). The record is kept
   * with `revokedAt` set rather than deleted, so the history survives and
   * `check` can say "revoked" instead of "never had it".
   */
  async revoke(entitlementId: string): Promise<Entitlement> {
    const updated = await this.store.update(entitlementId, { revokedAt: Date.now() });
    if (!updated) throw new AccessError(`Entitlement ${entitlementId} not found.`);
    return updated;
  }

  /** Every entitlement this subject holds, newest first, in any state. */
  async list(subject: string): Promise<Entitlement[]> {
    return this.store.listBySubject(subject);
  }

  /** Latest expiry among the subject's currently-active entitlements for a resource; `undefined` if none, `Infinity` if one is perpetual. */
  async #activeExpiry(subject: string, resource: string): Promise<number | undefined> {
    const now = Date.now();
    const active = (await this.store.find(subject, resource)).filter((e) => isActive(e, now));
    if (active.length === 0) return undefined;
    // A perpetual entitlement can't be extended past "forever".
    if (active.some((e) => e.expiresAt === undefined)) return Infinity;
    return Math.max(...active.map((e) => e.expiresAt!));
  }
}

/** An entitlement counts right now if it hasn't been revoked and hasn't lapsed. */
function isActive(entitlement: Entitlement, now: number): boolean {
  if (entitlement.revokedAt !== undefined) return false;
  return entitlement.expiresAt === undefined || entitlement.expiresAt > now;
}
