/** Tests for MemoryStore, HMAC helpers and engine → outgoing webhook wiring. */

import { describe, expect, it } from "vitest";
import { NoaPay } from "@/core/NoaPay";
import { MemoryStore } from "@/core/MemoryStore";
import { hmacSha256Hex, timingSafeEqualStr } from "@/core/signature";
import type { PaymentData, PaymentProvider } from "@/core/types";
import { verifyNoaSignature } from "@/webhooks/WebhookEmitter";
import { createMockFetch } from "./helpers/mockFetch";

const samplePayment = (id: string, extra: Partial<PaymentData> = {}): PaymentData => ({
  id,
  status: "pending",
  provider: "fake",
  amount: 10200,
  currency: "ARS",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...extra,
});

describe("MemoryStore", () => {
  it("saves, gets, updates and lists payments", async () => {
    const store = new MemoryStore();
    await store.save(samplePayment("a"));
    await store.save(samplePayment("b"));

    expect((await store.get("a"))?.id).toBe("a");
    expect(await store.get("missing")).toBeNull();
    expect(await store.list()).toHaveLength(2);

    const updated = await store.update("a", { status: "paid" });
    expect(updated?.status).toBe("paid");
    expect((await store.get("a"))?.status).toBe("paid");
    expect(await store.update("missing", { status: "paid" })).toBeNull();
  });

  it("finds payments by provider charge id", async () => {
    const store = new MemoryStore();
    await store.save(samplePayment("a", { chargeId: "pay-9" }));
    await store.save(samplePayment("b", { charge: { id: "pref-7", method: "link", link: "https://x" } }));

    expect((await store.findByChargeId("fake", "pay-9"))?.id).toBe("a");
    expect((await store.findByChargeId("fake", "pref-7"))?.id).toBe("b");
    expect(await store.findByChargeId("other-provider", "pay-9")).toBeNull();
    expect(await store.findByChargeId("fake", "nope")).toBeNull();
  });

  it("returns copies, not live references", async () => {
    const store = new MemoryStore();
    await store.save(samplePayment("a"));
    const copy = (await store.get("a"))!;
    copy.status = "failed";
    expect((await store.get("a"))!.status).toBe("pending");
  });
});

describe("signature helpers", () => {
  it("computes stable HMAC-SHA256 hex digests", async () => {
    const digest = await hmacSha256Hex("secret", "message");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await hmacSha256Hex("secret", "message")).toBe(digest);
    expect(await hmacSha256Hex("other", "message")).not.toBe(digest);
  });

  it("compares strings in constant time semantics", () => {
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
    expect(timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
  });
});

describe("NoaPay outgoing webhooks", () => {
  it("broadcasts signed payment and access events to configured endpoints", async () => {
    const { fetchImpl, requests } = createMockFetch([{ route: "POST /hooks/noa", response: {} }]);

    const provider: PaymentProvider = {
      name: "fake",
      regions: ["AR"],
      currencies: ["ARS"],
      createCharge: async () => ({ id: "c1", method: "link", link: "https://pay" }),
      getCharge: async () => ({ id: "c1", status: "approved", amount: 10200, currency: "ARS", reference: "" }),
      verifyWebhook: async () => true,
      parseWebhook: async () => ({ chargeId: "c1", kind: "payment" }),
    };

    const pay = new NoaPay({
      providers: [provider],
      webhooks: {
        endpoints: [{ url: "https://app.example/hooks/noa", secret: "hook-secret" }],
        fetch: fetchImpl,
      },
    });

    const payment = await pay.createPayment({
      provider: "fake",
      amount: 10200,
      currency: "ARS",
      subject: "u1",
      resource: "article-42",
    });
    await pay.handleWebhook("fake", { body: "{}", headers: {} });

    const types = requests.map((request) => (request.body as { type: string }).type);
    expect(types).toEqual(["payment.created", "payment.paid", "access.granted"]);

    // Every delivery is verifiable with the shared secret.
    for (const request of requests) {
      const ok = await verifyNoaSignature(
        JSON.stringify(request.body),
        request.headers["x-noa-signature"],
        "hook-secret",
      );
      expect(ok).toBe(true);
    }

    const paid = requests[1]!.body as { data: PaymentData };
    expect(paid.data.id).toBe(payment.id);
    expect(paid.data.status).toBe("paid");
  });
});
