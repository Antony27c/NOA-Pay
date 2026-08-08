/**
 * NoaPay — the provider-agnostic paywall engine.
 *
 * Two moving parts, both pluggable:
 *
 * - **providers**: payment rails (Mercado Pago, or your own via
 *   `CustomProvider`) that turn an amount into something payable — a QR, a
 *   link, deposit instructions — and report back when it's paid.
 * - **access**: the entitlements that get unlocked when a payment lands.
 *
 * Flow: `pay.createPayment(...)` builds the charge → the user pays it → the
 * provider's webhook hits `pay.handleWebhook(...)` → the engine verifies the
 * signature, re-reads the payment from the provider API (the webhook body is
 * never trusted), checks the amount, marks it paid and grants access. From
 * then on `pay.hasAccess(subject, resource)` answers `true`.
 *
 * ```ts
 * const payment = await pay.createPayment({
 *   provider: "mercadopago",
 *   amount: 4500, currency: "ARS",
 *   subject: user.id, resource: "article-42",
 *   accessDuration: 30 * 24 * 60 * 60 * 1000, // 30 days
 * });
 * // → render payment.charge.qr / .link
 * ```
 */

import { TypedEventEmitter } from "@/atoms/EventEmitter";
import { randomUUID } from "@/atoms/constants";
import { AccessManager } from "@/access/AccessManager";
import type { AccessCheck, AccessStore, Entitlement } from "@/access/types";
import { NoaError, PaymentError } from "@/core/errors";
import { MemoryStore } from "@/core/MemoryStore";
import type {
  ChargeState,
  ChargeStatus,
  CreateChargeRequest,
  CryptoAssetCode,
  FiatCurrencyCode,
  PaymentData,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  PaymentStore,
  QuoteBreakdown,
  WebhookRequest,
} from "@/core/types";
import { WebhookEmitter, type WebhookEndpoint } from "@/webhooks/WebhookEmitter";

export interface NoaPayOptions {
  /** Payment rails, selected by name on each payment. At least one is required. */
  providers: PaymentProvider[];
  /** Payment persistence. Default: in-memory (dev only). */
  store?: PaymentStore;
  /** Entitlement persistence. Default: in-memory (dev only). */
  accessStore?: AccessStore;
  /** An `AccessManager` to use instead of the one built from `accessStore`. */
  access?: AccessManager;
  /** Outgoing webhooks: engine events signed and POSTed to these URLs. */
  webhooks?: { endpoints: WebhookEndpoint[]; maxAttempts?: number; fetch?: typeof fetch };
  defaults?: {
    /**
     * Allowed fiat drift when reconciling a payment against what was
     * charged, in currency units. Default: 0.01. A payment outside it is
     * marked `failed` rather than unlocking anything.
     */
    amountTolerance?: number;
    /** Default access duration in ms when a payment doesn't set one. Omit for perpetual unlocks. */
    accessDuration?: number;
    /** Default crypto asset for crypto rails. Default: "USDC". */
    asset?: CryptoAssetCode;
  };
}

export interface CreatePaymentParams {
  /** Provider name, e.g. "mercadopago". */
  provider: string;
  /** Fiat amount to collect. */
  amount: number;
  /** Fiat currency, e.g. "ARS", "BRL", "MXN". */
  currency: FiatCurrencyCode;
  /**
   * Who is paying — your own user id. Required for the payment to unlock
   * anything: without it the money is collected but no entitlement is
   * created, which is almost never what you want in a paywall.
   */
  subject?: string;
  /** What this unlocks — your own resource id (article, tier, course...). */
  resource?: string;
  /**
   * How long access lasts once paid, in ms. Defaults to
   * `defaults.accessDuration`; when neither is set the unlock is perpetual.
   */
  accessDuration?: number;
  /** Payment method: "qr", "link", "transfer" or "auto" (default). */
  method?: PaymentMethod;
  /** Human description shown at checkout. */
  description?: string;
  payer?: { email?: string; name?: string; document?: string };
  expiresInMinutes?: number;
  metadata?: Record<string, unknown>;
  /** Provider-specific pass-through options. */
  providerOptions?: Record<string, unknown>;
  /**
   * CRYPTO RAILS ONLY (Etherfuse, Koywe, Abroad). Those rails don't collect
   * fiat into a merchant account — they sell crypto to a wallet — so they
   * can only build a charge with a destination wallet, and they price it
   * themselves. Ignored by a payment processor; required when the resolved
   * provider has `settlesCrypto`.
   */
  crypto?: {
    /** Where the crypto is delivered. Required for a crypto rail. */
    destinationAddress: string;
    /** Asset to buy. Default: `defaults.asset` ("USDC"). */
    asset?: CryptoAssetCode;
  };
}

/** Outcome of processing an incoming provider webhook. */
export interface WebhookHandleResult {
  /** Suggested HTTP status to respond with. */
  status: number;
  ok: boolean;
  /** What happened. */
  outcome:
    | "paid"
    | "pending"
    | "rejected"
    | "ignored"
    | "duplicate"
    | "payment_not_found"
    | "amount_mismatch"
    | "invalid_signature"
    | "unknown_provider";
  paymentId?: string;
  /** The entitlement granted, when this webhook was what unlocked access. */
  entitlement?: Entitlement;
}

export interface PaywallEvents extends Record<string, unknown[]> {
  "payment:created": [payment: PaymentData];
  "payment:pending": [payment: PaymentData, charge: ChargeState];
  "payment:paid": [payment: PaymentData, charge: ChargeState];
  /** Any non-approved terminal state — rejected, refunded, canceled or expired. The precise one is on `payment.status`. */
  "payment:rejected": [payment: PaymentData, charge: ChargeState];
  "payment:mismatch": [payment: PaymentData, charge: ChargeState];
  "access:granted": [entitlement: Entitlement, payment: PaymentData];
  "webhook:received": [info: { provider: string; chargeId: string }];
  "webhook:ignored": [info: { provider: string; reason: string }];
  error: [error: Error];
  debug: [message: string];
}

/** Provider charge status → what it means for the payment holding it. */
const STATUS_MAP: Record<ChargeStatus, PaymentStatus> = {
  pending: "pending",
  approved: "paid",
  rejected: "failed",
  refunded: "refunded",
  canceled: "canceled",
  expired: "expired",
};

export class NoaPay extends TypedEventEmitter<PaywallEvents> {
  readonly store: PaymentStore;
  /** Entitlements. `pay.hasAccess(...)` is the shortcut; reach in here to grant/revoke by hand. */
  readonly access: AccessManager;

  #providers = new Map<string, PaymentProvider>();
  #emitter?: WebhookEmitter;
  #amountTolerance: number;
  #defaultAccessDuration?: number;
  #defaultAsset: CryptoAssetCode;

  constructor(options: NoaPayOptions) {
    super();
    if (!options.providers?.length) {
      throw new NoaError("At least one payment provider is required.");
    }
    for (const provider of options.providers) {
      this.#providers.set(provider.name, provider);
    }
    this.store = options.store ?? new MemoryStore();
    this.access = options.access ?? new AccessManager({ store: options.accessStore });
    this.#amountTolerance = options.defaults?.amountTolerance ?? 0.01;
    this.#defaultAccessDuration = options.defaults?.accessDuration;
    this.#defaultAsset = options.defaults?.asset ?? "USDC";

    if (options.webhooks?.endpoints.length) {
      this.#emitter = new WebhookEmitter({
        endpoints: options.webhooks.endpoints,
        maxAttempts: options.webhooks.maxAttempts,
        fetch: options.webhooks.fetch,
      });
    }
  }

  /** Registered provider by name. Throws for unknown names. */
  provider(name: string): PaymentProvider {
    const provider = this.#providers.get(name);
    if (!provider) {
      throw new NoaError(`Unknown provider "${name}". Registered: ${[...this.#providers.keys()].join(", ")}`);
    }
    return provider;
  }

  /** All registered providers, e.g. to let the user pick one in a UI. */
  get providers(): readonly PaymentProvider[] {
    return [...this.#providers.values()];
  }

  // -------------------------------------------------------------------------
  // Creating payments
  // -------------------------------------------------------------------------

  /**
   * Build a payment: asks the provider for a charge (QR / link / deposit)
   * and records it as `pending`. Render `payment.charge` for the user; when
   * the provider confirms it, `handleWebhook` unlocks `resource` for
   * `subject` automatically.
   */
  async createPayment(params: CreatePaymentParams): Promise<PaymentData> {
    const provider = this.provider(params.provider);
    const currency = params.currency.toUpperCase();
    this.#assertCurrency(provider, currency);
    if (!(params.amount > 0)) {
      throw new PaymentError(`createPayment() needs a positive \`amount\`, got ${params.amount}.`);
    }
    if (params.resource && !params.subject) {
      throw new PaymentError(
        "createPayment() got a `resource` but no `subject` — access is granted to somebody, so there is nothing to unlock without one.",
      );
    }

    const id = randomUUID();
    // Crypto rails price their own orders and deliver to a wallet; a payment
    // processor does neither. Everything crypto-shaped is confined here.
    const quote = await this.#quoteFor(provider, params, currency);

    const chargeRequest: CreateChargeRequest = {
      amount: quote?.fiatAmount ?? params.amount,
      currency,
      method: params.method ?? "auto",
      reference: id,
      description: params.description,
      payer: params.payer,
      expiresInMinutes: params.expiresInMinutes,
      providerOptions: params.providerOptions,
      quote,
      destinationAddress: params.crypto?.destinationAddress,
    };
    const charge = await provider.createCharge(chargeRequest);

    const now = Date.now();
    const payment: PaymentData = {
      id,
      status: "pending",
      provider: provider.name,
      amount: chargeRequest.amount,
      currency,
      charge,
      chargeId: charge.id,
      subject: params.subject,
      resource: params.resource,
      accessDuration: params.accessDuration ?? this.#defaultAccessDuration,
      metadata: params.metadata,
      quote,
      destinationAddress: params.crypto?.destinationAddress,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.save(payment);
    this.emit("payment:created", payment);
    await this.#broadcast("payment.created", payment);
    return payment;
  }

  /**
   * Take a crypto rail's own binding quote, or `undefined` for a payment
   * processor. Crypto rails bind the charge to a quote id they issued, so
   * this has to happen before `createCharge` — see `CreateChargeRequest.quote`.
   */
  async #quoteFor(
    provider: PaymentProvider,
    params: CreatePaymentParams,
    currency: string,
  ): Promise<QuoteBreakdown | undefined> {
    if (!provider.getQuote) {
      if (provider.settlesCrypto) {
        throw new PaymentError(
          `Provider "${provider.name}" delivers crypto but publishes no quote — it cannot build a charge through this engine.`,
        );
      }
      return undefined;
    }
    if (!params.crypto?.destinationAddress) {
      throw new PaymentError(
        `Provider "${provider.name}" is a crypto rail: it sells crypto to a wallet rather than collecting fiat into a ` +
          "merchant account, so it needs `crypto.destinationAddress`. Use a payment processor (e.g. mercadopago) for a " +
          "plain paywall charge.",
      );
    }

    const asset = params.crypto.asset ?? this.#defaultAsset;
    const quoted = await provider.getQuote({
      direction: "onramp",
      currency,
      asset,
      amount: params.amount,
      method: params.method,
      providerOptions: params.providerOptions,
    });

    const fiatAmount = round(quoted.fiatAmount, 2);
    const cryptoAmount = round(quoted.cryptoAmount, 6);
    if (!(fiatAmount > 0) || !(cryptoAmount > 0)) {
      throw new PaymentError(
        `Provider "${provider.name}" returned an unusable quote (${fiatAmount} ${currency} ↔ ${cryptoAmount} ${asset}).`,
      );
    }
    const rate = round(fiatAmount / cryptoAmount, 8);

    return {
      asset,
      currency,
      rate,
      spread: 0,
      effectiveRate: rate,
      fiatAmount,
      cryptoAmount,
      quotedAt: Date.now(),
      provider: provider.name,
      providerQuoteId: quoted.quoteId,
      fee: quoted.fee,
      expiresAt: quoted.expiresAt,
    };
  }

  // -------------------------------------------------------------------------
  // Incoming webhooks
  // -------------------------------------------------------------------------

  /**
   * Process an incoming provider webhook end to end: verify the signature,
   * re-read the payment from the provider API (never trust the webhook
   * body), match it to a stored payment, check the amount, and unlock access.
   *
   * Framework-agnostic: pass the raw body, headers and query/url, then
   * respond with `result.status`.
   */
  async handleWebhook(providerName: string, request: WebhookRequest): Promise<WebhookHandleResult> {
    const provider = this.#providers.get(providerName);
    if (!provider) {
      this.emit("webhook:ignored", { provider: providerName, reason: "unknown_provider" });
      return { status: 404, ok: false, outcome: "unknown_provider" };
    }

    let valid: boolean;
    try {
      valid = await provider.verifyWebhook(request);
    } catch {
      valid = false;
    }
    if (!valid) {
      this.emit("webhook:ignored", { provider: providerName, reason: "invalid_signature" });
      return { status: 401, ok: false, outcome: "invalid_signature" };
    }

    const notification = await provider.parseWebhook(request);
    if (!notification) {
      this.emit("webhook:ignored", { provider: providerName, reason: "not_a_payment" });
      return { status: 200, ok: true, outcome: "ignored" };
    }
    this.emit("webhook:received", { provider: providerName, chargeId: notification.chargeId });

    // Always read the trusted state from the provider API.
    const charge = await provider.getCharge(notification.chargeId);
    const payment =
      (charge.reference ? await this.store.get(charge.reference) : null) ??
      (await this.store.findByChargeId(providerName, charge.id));
    if (!payment) {
      this.emit("webhook:ignored", { provider: providerName, reason: "payment_not_found" });
      return { status: 200, ok: true, outcome: "payment_not_found" };
    }

    return this.#reconcile(payment, charge);
  }

  /**
   * Re-read a payment from the provider and apply whatever it says — the
   * same reconciliation `handleWebhook` runs, without a webhook.
   *
   * Use it for the return-URL flow (the user comes back from a hosted
   * checkout and you want an answer now), and as the backstop for webhooks
   * that never arrive. Safe to call repeatedly: a payment that already
   * unlocked access reports `duplicate` and grants nothing twice.
   */
  async confirmPayment(paymentId: string): Promise<WebhookHandleResult> {
    const payment = await this.#requirePayment(paymentId);
    const provider = this.provider(payment.provider);
    const chargeId = payment.chargeId ?? payment.charge?.id;
    if (!chargeId) {
      throw new PaymentError(`Payment ${paymentId} has no provider charge id to confirm against.`);
    }
    const charge = await provider.getCharge(chargeId);
    return this.#reconcile(payment, charge);
  }

  /**
   * Apply a trusted provider charge state to a stored payment: dedupe,
   * check the amount, persist the new status and unlock access when paid.
   */
  async #reconcile(payment: PaymentData, charge: ChargeState): Promise<WebhookHandleResult> {
    // Already settled and the provider still says approved: nothing new.
    // A paid payment whose charge later turns refunded/canceled DOES fall
    // through, so that transition is recorded instead of being swallowed.
    if (payment.status === "paid" && charge.status === "approved") {
      return { status: 200, ok: true, outcome: "duplicate", paymentId: payment.id };
    }

    if (charge.status === "pending") {
      this.emit("payment:pending", payment, charge);
      return { status: 200, ok: true, outcome: "pending", paymentId: payment.id };
    }

    if (charge.status !== "approved") {
      const updated = (await this.store.update(payment.id, {
        status: STATUS_MAP[charge.status],
        chargeId: charge.id,
      }))!;
      this.emit("payment:rejected", updated, charge);
      await this.#broadcast("payment.rejected", updated);
      return { status: 200, ok: true, outcome: "rejected", paymentId: payment.id };
    }

    // Approved — the amount actually paid has to match what we charged, or
    // a user could unlock a subscription by paying one cent.
    if (Math.abs(charge.amount - payment.amount) > this.#amountTolerance) {
      const updated = (await this.store.update(payment.id, { status: "failed", chargeId: charge.id }))!;
      this.emit("payment:mismatch", updated, charge);
      await this.#broadcast("payment.mismatch", { payment: updated, paidAmount: charge.amount });
      return { status: 400, ok: false, outcome: "amount_mismatch", paymentId: payment.id };
    }

    let updated = (await this.store.update(payment.id, {
      status: "paid",
      chargeId: charge.id,
      paidAt: Date.now(),
    }))!;
    this.emit("payment:paid", updated, charge);
    await this.#broadcast("payment.paid", updated);

    const entitlement = await this.#grantFor(updated);
    if (entitlement) {
      updated = (await this.store.update(payment.id, { entitlementId: entitlement.id })) ?? updated;
      this.emit("access:granted", entitlement, updated);
      await this.#broadcast("access.granted", entitlement);
    }

    return { status: 200, ok: true, outcome: "paid", paymentId: payment.id, entitlement };
  }

  /**
   * Unlock what a paid payment was for. Returns `undefined` when the payment
   * carries no `subject`/`resource` — a plain collection with nothing
   * attached, which is allowed but unlocks nothing.
   *
   * A failure here is emitted, not thrown: the money has already been taken
   * and the webhook must still be acknowledged, or the provider retries it
   * forever. The payment stays `paid` with no `entitlementId`, so a failed
   * grant is visible and can be retried with `access.grant(...)`.
   */
  async #grantFor(payment: PaymentData): Promise<Entitlement | undefined> {
    if (!payment.subject || !payment.resource) return undefined;
    try {
      return await this.access.grant({
        subject: payment.subject,
        resource: payment.resource,
        paymentId: payment.id,
        duration: payment.accessDuration,
        extend: true,
        metadata: payment.metadata,
      });
    } catch (error) {
      this.emit("error", error as Error);
      this.emit("debug", `access grant failed for paid payment ${payment.id}: ${String(error)}`);
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Access
  // -------------------------------------------------------------------------

  /** Whether the subject may use the resource right now. The one-liner for a route guard. */
  async hasAccess(subject: string, resource: string): Promise<boolean> {
    return this.access.hasAccess(subject, resource);
  }

  /** Full access check — tells you WHY access was denied, so "expired" and "never bought" can render differently. */
  async checkAccess(subject: string, resource: string): Promise<AccessCheck> {
    return this.access.check(subject, resource);
  }

  // -------------------------------------------------------------------------
  // Payments
  // -------------------------------------------------------------------------

  /** Look up a payment by id. */
  async getPayment(paymentId: string): Promise<PaymentData | null> {
    return this.store.get(paymentId);
  }

  /** Every stored payment. Dev/debug only — a real store should paginate. */
  async listPayments(): Promise<PaymentData[]> {
    return this.store.list();
  }

  /**
   * Mark a pending payment as canceled (the user abandoned checkout, the
   * charge lapsed). Refuses to touch one that already reached a terminal
   * state — cancelling a paid payment would strand access that was granted.
   */
  async cancelPayment(paymentId: string): Promise<PaymentData> {
    const payment = await this.#requirePayment(paymentId);
    if (payment.status !== "pending") {
      throw new PaymentError(`Payment ${paymentId} is "${payment.status}", only a pending payment can be canceled.`);
    }
    const updated = (await this.store.update(paymentId, { status: "canceled" }))!;
    await this.#broadcast("payment.canceled", updated);
    return updated;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async #requirePayment(paymentId: string): Promise<PaymentData> {
    const payment = await this.store.get(paymentId);
    if (!payment) throw new PaymentError(`Payment ${paymentId} not found.`);
    return payment;
  }

  #assertCurrency(provider: PaymentProvider, currency: FiatCurrencyCode): void {
    if (provider.currencies.length && !provider.currencies.includes(currency)) {
      throw new NoaError(
        `Provider "${provider.name}" does not support ${currency}. Supported: ${provider.currencies.join(", ")}`,
      );
    }
  }

  /** Fan out an event to outgoing webhook endpoints (fire and forget). */
  async #broadcast(type: string, data: unknown): Promise<void> {
    if (!this.#emitter) return;
    try {
      const results = await this.#emitter.emit(type, data);
      for (const result of results) {
        if (!result.ok) {
          this.emit("debug", `webhook delivery failed: ${result.event} → ${result.url}`);
        }
      }
    } catch (error) {
      this.emit("error", error as Error);
    }
  }
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}
