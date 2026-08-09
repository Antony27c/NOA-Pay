/**
 * Random amounts/references for the demo & example flows — so re-running one
 * doesn't collide with a charge a previous run already created (processors
 * commonly reject a second pending charge for the same account + amount +
 * reference) and so the flows don't all look identical.
 */

import { randomUUID } from "node:crypto";

/** Random amount in `[min, max]`, with cents (2 decimals). */
export function randomAmount(min: number, max: number): number {
  return Math.round((min + Math.random() * (max - min)) * 100) / 100;
}

/** Random reference/idempotency key: `${prefix}-<uuid>`. */
export function randomReference(prefix = "noa-demo"): string {
  return `${prefix}-${randomUUID()}`;
}

/** BRL amount range used throughout the demo/example flows. */
export const BRL_RANGE = [20, 100] as const;
/** ARS amount range used throughout the demo/example flows. */
export const ARS_RANGE = [1000, 2000] as const;

export const randomBrlAmount = (): number => randomAmount(...BRL_RANGE);
export const randomArsAmount = (): number => randomAmount(...ARS_RANGE);
