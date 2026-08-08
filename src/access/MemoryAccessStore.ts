/**
 * Default in-memory entitlement store. Good for development and tests; back
 * `AccessStore` with your database in production — access that disappears on
 * restart means every paying user loses what they bought.
 */

import type { AccessStore, Entitlement } from "@/access/types";

export class MemoryAccessStore implements AccessStore {
  // Cloned on every read/write so callers can't mutate our internal state
  // through the object references they get back.
  #entitlements = new Map<string, Entitlement>();

  async save(entitlement: Entitlement): Promise<void> {
    this.#entitlements.set(entitlement.id, { ...entitlement });
  }

  /**
   * Every entitlement for this subject/resource pair, newest grant first, in
   * any state — filtering expired/revoked ones is `AccessManager`'s job, and
   * a caller listing a user's history wants to see them.
   */
  async find(subject: string, resource: string): Promise<Entitlement[]> {
    return [...this.#entitlements.values()]
      .filter((e) => e.subject === subject && e.resource === resource)
      .sort((a, b) => b.grantedAt - a.grantedAt)
      .map((e) => ({ ...e }));
  }

  /** Every entitlement held by this subject, newest grant first. Linear scan: fine for dev/tests, index this in a real store. */
  async listBySubject(subject: string): Promise<Entitlement[]> {
    return [...this.#entitlements.values()]
      .filter((e) => e.subject === subject)
      .sort((a, b) => b.grantedAt - a.grantedAt)
      .map((e) => ({ ...e }));
  }

  async update(id: string, patch: Partial<Entitlement>): Promise<Entitlement | null> {
    const current = this.#entitlements.get(id);
    if (!current) return null;
    const next = { ...current, ...patch, id };
    this.#entitlements.set(id, next);
    return { ...next };
  }
}
