/** Tests for the entitlement layer — grants, expiry, revocation. */

import { describe, expect, it, vi } from "vitest";
import { AccessManager } from "@/access/AccessManager";
import { MemoryAccessStore } from "@/access/MemoryAccessStore";
import { AccessError } from "@/core/errors";

const DAY = 24 * 60 * 60 * 1000;

describe("AccessManager.grant", () => {
  it("grants perpetual access when no duration is given", async () => {
    const access = new AccessManager();
    const entitlement = await access.grant({ subject: "u1", resource: "article-42" });

    expect(entitlement.expiresAt).toBeUndefined();
    expect(await access.hasAccess("u1", "article-42")).toBe(true);
  });

  it("grants time-limited access that lapses", async () => {
    vi.useFakeTimers();
    try {
      const access = new AccessManager();
      await access.grant({ subject: "u1", resource: "monthly", duration: 30 * DAY });

      expect(await access.hasAccess("u1", "monthly")).toBe(true);
      vi.advanceTimersByTime(30 * DAY + 1);
      expect(await access.hasAccess("u1", "monthly")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects contradictory or missing inputs", async () => {
    const access = new AccessManager();
    await expect(access.grant({ subject: "", resource: "r" })).rejects.toThrow(AccessError);
    await expect(access.grant({ subject: "u1", resource: "" })).rejects.toThrow(AccessError);
    await expect(
      access.grant({ subject: "u1", resource: "r", duration: DAY, expiresAt: Date.now() + DAY }),
    ).rejects.toThrow(/not both/);
    await expect(access.grant({ subject: "u1", resource: "r", duration: 0 })).rejects.toThrow(/positive/);
  });

  it("scopes access to the exact subject and resource", async () => {
    const access = new AccessManager();
    await access.grant({ subject: "u1", resource: "article-42" });

    expect(await access.hasAccess("u2", "article-42")).toBe(false);
    expect(await access.hasAccess("u1", "article-43")).toBe(false);
  });
});

describe("AccessManager renewals", () => {
  it("extends from the current expiry so early renewals lose nothing", async () => {
    vi.useFakeTimers();
    try {
      const access = new AccessManager();
      const first = await access.grant({ subject: "u1", resource: "monthly", duration: 30 * DAY });

      // Renew with 10 days still on the clock.
      vi.advanceTimersByTime(20 * DAY);
      const renewed = await access.grant({ subject: "u1", resource: "monthly", duration: 30 * DAY, extend: true });

      expect(renewed.expiresAt).toBe(first.expiresAt! + 30 * DAY);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts from now when the previous access already lapsed", async () => {
    vi.useFakeTimers();
    try {
      const access = new AccessManager();
      await access.grant({ subject: "u1", resource: "monthly", duration: DAY });
      vi.advanceTimersByTime(10 * DAY);

      const renewed = await access.grant({ subject: "u1", resource: "monthly", duration: DAY, extend: true });
      expect(renewed.expiresAt).toBe(Date.now() + DAY);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps perpetual access perpetual when extended", async () => {
    const access = new AccessManager();
    await access.grant({ subject: "u1", resource: "lifetime" });
    const renewed = await access.grant({ subject: "u1", resource: "lifetime", duration: DAY, extend: true });

    expect(renewed.expiresAt).toBeUndefined();
    expect(await access.hasAccess("u1", "lifetime")).toBe(true);
  });

  it("does not stack without `extend`", async () => {
    vi.useFakeTimers();
    try {
      const access = new AccessManager();
      await access.grant({ subject: "u1", resource: "monthly", duration: 30 * DAY });
      vi.advanceTimersByTime(10 * DAY);
      const second = await access.grant({ subject: "u1", resource: "monthly", duration: DAY });

      expect(second.expiresAt).toBe(Date.now() + DAY);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AccessManager.check", () => {
  it("distinguishes never-granted from expired and revoked", async () => {
    vi.useFakeTimers();
    try {
      const access = new AccessManager();

      expect(await access.check("u1", "r")).toMatchObject({ allowed: false, reason: "not_granted" });

      await access.grant({ subject: "u1", resource: "r", duration: DAY });
      vi.advanceTimersByTime(DAY + 1);
      expect(await access.check("u1", "r")).toMatchObject({ allowed: false, reason: "expired" });

      const fresh = await access.grant({ subject: "u1", resource: "r", duration: DAY });
      await access.revoke(fresh.id);
      expect(await access.check("u1", "r")).toMatchObject({ allowed: false, reason: "revoked" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the entitlement that allowed access", async () => {
    const access = new AccessManager();
    const granted = await access.grant({ subject: "u1", resource: "r", paymentId: "p-1" });

    const check = await access.check("u1", "r");
    expect(check.allowed).toBe(true);
    expect(check.entitlement?.id).toBe(granted.id);
    expect(check.entitlement?.paymentId).toBe("p-1");
  });

  it("still allows access when one of several entitlements is revoked", async () => {
    const access = new AccessManager();
    const revoked = await access.grant({ subject: "u1", resource: "r" });
    await access.grant({ subject: "u1", resource: "r" });
    await access.revoke(revoked.id);

    expect(await access.hasAccess("u1", "r")).toBe(true);
  });
});

describe("AccessManager.revoke", () => {
  it("keeps the record rather than deleting it", async () => {
    const access = new AccessManager();
    const granted = await access.grant({ subject: "u1", resource: "r" });
    const revoked = await access.revoke(granted.id);

    expect(revoked.revokedAt).toBeGreaterThan(0);
    expect(await access.hasAccess("u1", "r")).toBe(false);
    expect(await access.list("u1")).toHaveLength(1);
  });

  it("throws for an unknown entitlement", async () => {
    const access = new AccessManager();
    await expect(access.revoke("nope")).rejects.toThrow(AccessError);
  });
});

describe("MemoryAccessStore", () => {
  it("returns copies, not live references", async () => {
    const store = new MemoryAccessStore();
    await store.save({ id: "e1", subject: "u1", resource: "r", grantedAt: Date.now() });

    const copy = (await store.find("u1", "r"))[0]!;
    copy.revokedAt = 123;
    expect((await store.find("u1", "r"))[0]!.revokedAt).toBeUndefined();
  });

  it("lists a subject's entitlements newest first", async () => {
    const store = new MemoryAccessStore();
    await store.save({ id: "old", subject: "u1", resource: "a", grantedAt: 1000 });
    await store.save({ id: "new", subject: "u1", resource: "b", grantedAt: 2000 });
    await store.save({ id: "other", subject: "u2", resource: "a", grantedAt: 3000 });

    expect((await store.listBySubject("u1")).map((e) => e.id)).toEqual(["new", "old"]);
  });

  it("returns null when updating something that does not exist", async () => {
    const store = new MemoryAccessStore();
    expect(await store.update("nope", { revokedAt: 1 })).toBeNull();
  });
});
