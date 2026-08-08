/**
 * Default in-memory payment store. Good for development and tests; use a
 * database-backed `PaymentStore` in production — a restart otherwise loses
 * every in-flight payment, and a webhook arriving after it can no longer be
 * matched to anything.
 */

import type { PaymentData, PaymentStore } from "@/core/types";

export class MemoryStore implements PaymentStore {
  // Cloned on every read/write so callers can't mutate our internal state
  // through the object references they get back.
  #payments = new Map<string, PaymentData>();

  /** Insert or overwrite a payment by id. */
  async save(payment: PaymentData): Promise<void> {
    this.#payments.set(payment.id, { ...payment });
  }

  /** Look up a payment by its engine-generated id. `null` if it doesn't exist. */
  async get(id: string): Promise<PaymentData | null> {
    const payment = this.#payments.get(id);
    return payment ? { ...payment } : null;
  }

  /**
   * Look up a payment by the provider's charge id — needed when a webhook
   * only carries the provider's own id. Linear scan: fine for dev/tests, a
   * database-backed store should index this column.
   */
  async findByChargeId(provider: string, chargeId: string): Promise<PaymentData | null> {
    for (const payment of this.#payments.values()) {
      if (payment.provider !== provider) continue;
      if (payment.chargeId === chargeId || payment.charge?.id === chargeId) return { ...payment };
    }
    return null;
  }

  /** Merge `patch` into the stored payment, bumping `updatedAt`. `null` if it doesn't exist. */
  async update(id: string, patch: Partial<PaymentData>): Promise<PaymentData | null> {
    const current = this.#payments.get(id);
    if (!current) return null;
    const next = { ...current, ...patch, id, updatedAt: Date.now() };
    this.#payments.set(id, next);
    return { ...next };
  }

  /** All stored payments. Dev/debug only — a real store should paginate/filter instead. */
  async list(): Promise<PaymentData[]> {
    return [...this.#payments.values()].map((payment) => ({ ...payment }));
  }
}
