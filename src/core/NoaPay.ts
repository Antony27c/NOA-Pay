/**
 * NoaPay — one client for collecting payments.
 *
 * You configure the rails you actually use, and then there are four calls:
 * create a payment, read its state, handle the webhook the rail sends, and
 * (optionally) price it in crypto. Nothing else — this library collects
 * money, it never moves funds afterwards.
 *
 * ```ts
 * import { NoaPay, FiatCurrency } from "noa-pay";
 *
 * const noa = new NoaPay({
 *   mercadopago: { accessToken: process.env.MP_ACCESS_TOKEN!, sandbox: true },
 * });
 *
 * const payment = await noa.createPayment({
 *   amount: 5000,
 *   currency: FiatCurrency.ARS,
 *   description: "Order #1234",
 * });
 *
 * console.log(payment.link);      // hosted checkout
 * console.log(payment.qrImage);   // data URL, ready for <img src>
 * ```
 *
 * Later, from your webhook endpoint:
 *
 * ```ts
 * const result = await noa.handleWebhook({ body: rawBody, headers, query });
 * if (result.payment?.status === "approved") fulfil(result.payment.reference);
 * ```
 *
 * MORE THAN ONE RAIL: pass extra `providers` (built with
 * `createCustomProvider`) alongside `mercadopago`. With several configured,
 * name one per call (`{ provider: "stripe" }`) or set `defaultProvider` —
 * this never guesses which rail should take someone's money.
 */

import { paymentReference } from "@/atoms/id";
import { NoaError, WebhookSignatureError } from "@/core/errors";
import type {
  Charge,
  ChargeState,
  CreatePayoutRequest,
  CryptoQuote,
  CryptoAssetCode,
  DepositInstructions,
  FiatCurrencyCode,
  PayerDetails,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  PayoutResult,
  RateOracle,
  ResolvedPaymentMethod,
  WebhookNotification,
  WebhookRequest,
} from "@/core/types";
import { CoinGeckoOracle, applySpread, type CoinGeckoOracleOptions } from "@/oracles/CoinGeckoOracle";
import { MercadoPagoProvider, type MercadoPagoProviderOptions } from "@/providers/mercadopago/MercadoPagoProvider";
import { WebhookEmitter, type WebhookEndpoint } from "@/webhooks/WebhookEmitter";
import QRCode from "qrcode";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** What you ask for when you want to get paid. */
export interface CreatePaymentRequest {
  /** Amount to collect, in `currency`. */
  amount: number;
  /** ISO 4217 code, e.g. `FiatCurrency.ARS`. */
  currency: FiatCurrencyCode;
  /** Which configured rail collects it. Optional when only one is configured (or `defaultProvider` is set). */
  provider?: string;
  /** Your own id for this payment — echoed back by the rail in webhooks and lookups. Default: a generated one. */
  reference?: string;
  /** Shown to the payer at checkout. */
  description?: string;
  /** `"link"`, `"qr"`, `"transfer"`, or `"auto"` (default) to let the rail pick what fits the market. */
  method?: PaymentMethod;
  /** Payer hints. Some rails require an email for QR payments. */
  payer?: PayerDetails;
  /** Expire the charge after this many minutes, where the rail supports it. */
  expiresInMinutes?: number;
  /** Your own data, carried on the returned {@link Payment}. Not sent to the provider. */
  metadata?: Record<string, unknown>;
  /** Free-form provider-specific fields, passed through untouched. */
  providerOptions?: Record<string, unknown>;
  /**
   * Render `qrImage` for this payment. Default: `true`. Turning it off skips
   * the PNG encoding when you only need the raw payload or the link.
   */
  qrImage?: boolean;
}

/**
 * A payment waiting to be made — the same shape whichever rail built it.
 *
 * `qr`/`qrImage` are filled whenever there is anything scannable: the rail's
 * own QR when it has one (PIX, in-store), otherwise one rendered from the
 * checkout `link`, so a UI never has to branch on "does this rail have a QR".
 * `synthesizedQr` says which of the two happened.
 */
export interface Payment {
  /** Provider-side id (payment id, preference id, ...). */
  id: string;
  /** Which rail built it. */
  provider: string;
  /** Your reference — the one to match webhooks against. */
  reference: string;
  amount: number;
  currency: FiatCurrencyCode;
  /** The method the rail actually built. */
  method: ResolvedPaymentMethod;
  /** Always `"pending"` at creation — a charge nobody has paid yet. */
  status: PaymentStatus;
  /** Hosted checkout / payment link, when the rail has one. */
  link?: string;
  /** Scannable payload (EMV "copia e cola" for PIX, the link itself otherwise). */
  qr?: string;
  /** `image/png` data URL of `qr`, ready for `<img src>`. */
  qrImage?: string;
  /** `true` when `qr`/`qrImage` were rendered here rather than returned by the rail. */
  synthesizedQr: boolean;
  /** Bank/deposit instructions, for transfer-style charges. */
  deposit?: DepositInstructions;
  /** When the charge stops being payable (ms since epoch), when known. */
  expiresAt?: number;
  createdAt: number;
  /** Whatever you passed in `metadata`. */
  metadata?: Record<string, unknown>;
  /** The provider's own response, untouched. */
  raw: unknown;
}

/** The trusted state of a payment, read back from the provider's API. */
export interface PaymentState {
  provider: string;
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: FiatCurrencyCode;
  /** Your reference, echoed back by the rail. */
  reference?: string;
  raw: unknown;
}

/** What {@link NoaPay.handleWebhook} resolves to. */
export interface WebhookResult {
  /** Rail the notification came from. */
  provider: string;
  /** The parsed notification, when the body was about a payment. */
  notification?: WebhookNotification;
  /**
   * The payment's state, re-fetched from the provider API. Never taken from
   * the webhook body — a signature proves who sent the notification, not
   * that its contents are current.
   */
  payment?: PaymentState;
  /** `true` when there was nothing to act on (a test ping, a non-payment topic). */
  ignored: boolean;
}

export interface NoaPayOptions {
  /** Mercado Pago config — one account, or one per country (see {@link MercadoPagoProviderOptions.accounts}). */
  mercadopago?: MercadoPagoProviderOptions;
  /** Any other rails, e.g. from `createCustomProvider({...})`. */
  providers?: PaymentProvider[];
  /** Which rail is used when a call doesn't name one and more than one is configured. */
  defaultProvider?: string;
  /**
   * Rate oracle for {@link NoaPay.quoteCrypto}. Pass a `RateOracle`, or
   * `CoinGeckoOracleOptions` to have one built for you.
   * Default: `new CoinGeckoOracle()` (no key, public rate limits).
   */
  oracle?: RateOracle | CoinGeckoOracleOptions;
  /** Default margin over the mid-market rate for {@link NoaPay.quoteCrypto} (0.02 = 2%). Default: 0. */
  spread?: number;
  /** Outgoing webhooks: signed `payment.*` events POSTed to these URLs whenever {@link NoaPay.handleWebhook} resolves a payment. */
  webhooks?: { endpoints: WebhookEndpoint[]; maxAttempts?: number; fetch?: typeof fetch };
  /** Generates a `reference` when a request doesn't carry one. Default: `noa-<time>-<random>`. */
  reference?: () => string;
}

function isRateOracle(value: unknown): value is RateOracle {
  return !!value && typeof (value as RateOracle).getRate === "function";
}

export class NoaPay {
  /** Every configured rail, in the order they were registered. */
  readonly providers: readonly PaymentProvider[];
  /** The Mercado Pago provider, for the calls this client doesn't wrap (`buildTestWebhook`, `createPixCharge`...). `undefined` if it wasn't configured. */
  readonly mercadopago?: MercadoPagoProvider;
  /** The rate oracle behind {@link quoteCrypto}. */
  readonly oracle: RateOracle;
  /** Signs and delivers your own outgoing `payment.*` events. `undefined` unless `webhooks` was configured. */
  readonly emitter?: WebhookEmitter;

  #defaultProvider?: string;
  #spread: number;
  #reference: () => string;

  constructor(options: NoaPayOptions = {}) {
    const providers: PaymentProvider[] = [];
    if (options.mercadopago) {
      this.mercadopago = new MercadoPagoProvider(options.mercadopago);
      providers.push(this.mercadopago);
    }
    if (options.providers?.length) providers.push(...options.providers);

    const names = new Set<string>();
    for (const provider of providers) {
      if (names.has(provider.name)) {
        throw new NoaError(`Two providers are registered under the name "${provider.name}" — names must be unique.`);
      }
      names.add(provider.name);
    }
    if (options.defaultProvider && !names.has(options.defaultProvider)) {
      throw new NoaError(
        `defaultProvider "${options.defaultProvider}" is not configured. Registered: ${[...names].join(", ") || "none"}.`,
      );
    }

    this.providers = providers;
    this.#defaultProvider = options.defaultProvider;
    this.#spread = options.spread ?? 0;
    this.#reference = options.reference ?? (() => paymentReference());
    this.oracle = isRateOracle(options.oracle) ? options.oracle : new CoinGeckoOracle(options.oracle);
    if (options.webhooks) this.emitter = new WebhookEmitter(options.webhooks);
  }

  /**
   * The rail called `name`, or the one to use when a call doesn't say:
   * `defaultProvider` if set, else the only configured one. Throws — never
   * guesses — when several are configured and none was named.
   */
  provider(name?: string): PaymentProvider {
    if (this.providers.length === 0) {
      throw new NoaError('No payment provider configured — pass "mercadopago" and/or "providers" to NoaPay.');
    }
    const wanted = name ?? this.#defaultProvider;
    if (wanted) {
      const found = this.providers.find((p) => p.name === wanted);
      if (!found) {
        throw new NoaError(
          `Provider "${wanted}" is not configured. Registered: ${this.providers.map((p) => p.name).join(", ")}.`,
        );
      }
      return found;
    }
    if (this.providers.length === 1) return this.providers[0]!;
    throw new NoaError(
      `More than one provider is configured (${this.providers.map((p) => p.name).join(", ")}) — pass ` +
        `{ provider: "..." } on the call, or set \`defaultProvider\`.`,
    );
  }

  /** Rails that can collect `currency` — for building a payment-method picker. */
  providersFor(currency: FiatCurrencyCode): readonly PaymentProvider[] {
    const code = currency.toUpperCase();
    // An empty `currencies` list means "no restriction" (the CustomProvider default).
    return this.providers.filter((p) => p.currencies.length === 0 || p.currencies.includes(code));
  }

  // -------------------------------------------------------------------------
  // Collecting
  // -------------------------------------------------------------------------

  /** Create a payment: a checkout link, a QR, or deposit instructions — whatever the rail builds for `method`. */
  async createPayment(request: CreatePaymentRequest): Promise<Payment> {
    if (!Number.isFinite(request.amount) || request.amount <= 0) {
      throw new NoaError(`createPayment(): amount must be a positive number, got ${String(request.amount)}.`);
    }
    const provider = this.provider(request.provider);
    const reference = request.reference ?? this.#reference();
    const currency = request.currency.toUpperCase();

    // An empty `currencies` list means "no restriction"; a populated one is a
    // promise, so charging outside it is caught here rather than surfacing as
    // a confusing 401/400 from the rail's API.
    if (provider.currencies.length > 0 && !provider.currencies.includes(currency)) {
      throw new NoaError(
        `Provider "${provider.name}" does not support ${currency} (supports: ${provider.currencies.join(", ")}).`,
      );
    }

    const charge = await provider.createCharge({
      amount: request.amount,
      currency,
      method: request.method ?? "auto",
      reference,
      description: request.description,
      payer: request.payer,
      expiresInMinutes: request.expiresInMinutes,
      providerOptions: request.providerOptions,
    });

    const qr = await buildQr(charge, request.qrImage ?? true);

    return {
      id: charge.id,
      provider: provider.name,
      reference,
      amount: request.amount,
      currency,
      method: charge.method,
      status: "pending",
      link: charge.link,
      deposit: charge.deposit,
      expiresAt: charge.expiresAt,
      createdAt: Date.now(),
      metadata: request.metadata,
      raw: charge.raw,
      ...qr,
    };
  }

  /**
   * The trusted state of a payment, read from the provider's API.
   *
   * `id` is the provider's own payment id. For rails where the id you got at
   * creation is not a payment id — a Mercado Pago Checkout Pro link hands
   * back a *preference* id — use {@link findPayment} with your `reference`
   * instead; that's the only lookup that can resolve those.
   */
  async getPayment(id: string, options?: { provider?: string }): Promise<PaymentState> {
    const provider = this.provider(options?.provider);
    return toPaymentState(provider.name, await provider.getCharge(id));
  }

  /**
   * Find a payment by the `reference` you created it with. `null` when
   * nobody has paid yet.
   *
   * This is the lookup that works for every rail, because the reference is
   * yours: it survives the preference→payment id change on hosted checkouts,
   * and a payer who retries after a rejection. Throws if the rail can't
   * search by reference (no `findChargeByReference`).
   */
  async findPayment(reference: string, options?: { provider?: string }): Promise<PaymentState | null> {
    const provider = this.provider(options?.provider);
    if (!provider.findChargeByReference) {
      throw new NoaError(
        `Provider "${provider.name}" can't look payments up by reference — use getPayment(id) with its own ` +
          "payment id, or implement `findChargeByReference` on the provider.",
      );
    }
    const state = await provider.findChargeByReference(reference);
    return state ? toPaymentState(provider.name, state) : null;
  }

  /**
   * Verify, parse and resolve an incoming provider webhook.
   *
   * The webhook body is never trusted for the outcome: once the signature
   * checks out, the payment is re-fetched from the provider's API, and that
   * is what lands in `result.payment`. A body that isn't about a payment
   * (test pings, other topics) comes back as `{ ignored: true }` rather than
   * an error.
   *
   * Throws {@link WebhookSignatureError} when the signature doesn't verify —
   * pass `{ throwOnInvalid: false }` to get `{ ignored: true }` instead.
   *
   * When `webhooks` was configured, the resolved payment is also re-emitted
   * to your own endpoints as a signed `payment.<status>` event.
   */
  async handleWebhook(
    request: WebhookRequest,
    options?: { provider?: string; throwOnInvalid?: boolean },
  ): Promise<WebhookResult> {
    const provider = this.provider(options?.provider);

    const verified = await provider.verifyWebhook(request).catch(() => false);
    if (!verified) {
      if (options?.throwOnInvalid === false) return { provider: provider.name, ignored: true };
      throw new WebhookSignatureError(`[${provider.name}] webhook signature verification failed.`);
    }

    const notification = await provider.parseWebhook(request);
    if (!notification) return { provider: provider.name, ignored: true };

    const payment = toPaymentState(provider.name, await provider.getCharge(notification.chargeId));
    await this.emitter?.emit(`payment.${payment.status}`, payment);

    return { provider: provider.name, notification, payment, ignored: false };
  }

  /** Send money out through a rail that supports payouts (refunds, seller settlements). */
  async createPayout(request: CreatePayoutRequest & { provider?: string }): Promise<PayoutResult> {
    const { provider: name, ...payout } = request;
    const provider = this.provider(name);
    if (!provider.createPayout) {
      throw new NoaError(`Provider "${provider.name}" has no payout rail.`);
    }
    return provider.createPayout(payout);
  }

  // -------------------------------------------------------------------------
  // Crypto pricing
  // -------------------------------------------------------------------------

  /**
   * Price a payment in crypto — for charging (or being paid) in USDC while
   * your catalogue is listed in fiat, or the other way round.
   *
   * Pass `amount` (fiat) to get the crypto to collect, or `cryptoAmount` to
   * get the fiat it's worth. The `spread` is your margin over the oracle's
   * mid-market rate and always works in your favour: the payer covers it.
   *
   * This is pricing only — no wallet, no chain, no transfer. What you do
   * with `cryptoAmount` is yours.
   */
  async quoteCrypto(request: {
    /** Fiat amount to convert. Pass this or `cryptoAmount`. */
    amount?: number;
    /** Crypto amount to convert. Pass this or `amount`. */
    cryptoAmount?: number;
    /** Fiat currency the price is listed in. */
    currency: FiatCurrencyCode;
    /** Crypto asset to price in, e.g. `Asset.USDC`. Default: `"USDC"`. */
    asset?: CryptoAssetCode;
    /** Margin over the mid rate for this quote (0.02 = 2%). Default: the client's `spread`. */
    spread?: number;
  }): Promise<CryptoQuote> {
    const asset = request.asset ?? "USDC";
    const currency = request.currency.toUpperCase();
    const spread = request.spread ?? this.#spread;

    if ((request.amount === undefined) === (request.cryptoAmount === undefined)) {
      throw new NoaError('quoteCrypto(): pass exactly one of "amount" (fiat) or "cryptoAmount".');
    }

    const rate = await this.oracle.getRate(asset, currency);
    const effectiveRate = applySpread(rate, spread);

    const fiatAmount = request.amount ?? request.cryptoAmount! * effectiveRate;
    const cryptoAmount = request.cryptoAmount ?? request.amount! / effectiveRate;

    return { asset, currency, rate, spread, effectiveRate, fiatAmount, cryptoAmount, quotedAt: Date.now() };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toPaymentState(provider: string, state: ChargeState): PaymentState {
  return {
    provider,
    id: state.id,
    status: state.status,
    amount: state.amount,
    currency: state.currency,
    reference: state.reference,
    raw: state.raw,
  };
}

/**
 * The `qr`/`qrImage`/`synthesizedQr` trio for a {@link Payment}: the rail's
 * own QR when it returned one, otherwise the checkout link encoded as a QR
 * so the payer can still continue from their phone. Neither exists for a
 * transfer-only charge, and that's a valid result — the deposit
 * instructions carry it instead.
 */
async function buildQr(
  charge: Charge,
  render: boolean,
): Promise<{ qr?: string; qrImage?: string; synthesizedQr: boolean }> {
  const payload = charge.qr ?? charge.link;
  if (!payload) return { synthesizedQr: false };

  const native = !!charge.qr;
  const nativeImage = native && charge.qrBase64 ? asDataUrl(charge.qrBase64) : undefined;
  const qrImage = render ? (nativeImage ?? (await QRCode.toDataURL(payload, { width: 320, margin: 2 }))) : undefined;

  return { qr: payload, qrImage, synthesizedQr: !nativeImage };
}

function asDataUrl(base64: string): string {
  return base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;
}
