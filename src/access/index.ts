/** Access control — entitlements, the paywall half of the library. */

export { AccessManager } from "@/access/AccessManager";
export type { AccessManagerOptions, GrantParams } from "@/access/AccessManager";
export { MemoryAccessStore } from "@/access/MemoryAccessStore";
export type { AccessCheck, AccessDenialReason, AccessStore, Entitlement } from "@/access/types";
