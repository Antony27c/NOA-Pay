/**
 * Local demo: two ways to take money with this SDK, from one round button in
 * the bottom-right corner.
 *
 *   Charge   — the primary flow. A classic stepped wizard: rail → currency →
 *              method → amount, each step auto-skipped when it has only one
 *              option, then the payment itself. This is the library reduced
 *              to its point: pick where the money comes in, say how much,
 *              hand over a QR or a link.
 *   Checkout — the same payment, seen from a storefront: a fixed cart, a
 *              payment-method picker beside it, one price.
 *
 * Both end in the same place — `noa.createPayment(...)` → show the QR /
 * checkout link → poll `noa.findPayment(reference)` until the rail says
 * approved → receipt. The screens are the actual `noa-pay/react` components
 * (`CartItemRow`, `SummaryRow`, `PaymentMethodCard`, `PaymentOptionRow`,
 * `ReceivePayment`, `PaymentConfirmation`), server-rendered with
 * `react-dom/server` and fed by the `noa-pay/react/server` mappers.
 *
 *   npm run demo:ui         (test mode  → loads .env.test,       MP sandbox forced on)
 *   npm run demo:ui:prod    (production → loads .env.production, MP sandbox from MP_SANDBOX)
 *   → open http://localhost:4000 (test) or :4001 (production) — see PORT below;
 *     override either with a PORT env var
 *
 * The language dropdown and the light/dark toggle (top right) re-render the
 * whole view from the server, so switching either never loses your place in
 * the flow.
 *
 * WHICH .env FILE — `--env=test` (default) loads `.env.test`, `--env=production`
 * loads `.env.production`, read before anything else runs:
 *   - test forces Mercado Pago `sandbox: true` no matter what the file says,
 *     and falls back to local in-memory simulators for any rail with no
 *     credentials, so the whole thing is walkable with an empty file.
 *   - production reads `MP_SANDBOX` and registers NOTHING it has no
 *     credentials for: an uncredentialed rail is dropped outright rather than
 *     silently mocked, so it never reaches the picker (or `/api/*`, or a
 *     checkout someone could reach by posting its name directly). Startup
 *     aborts if that leaves zero rails.
 * `mockBackedProviders` tracks which rails are on a local simulator, and is
 * the ONLY thing that enables the "simulate the payment" button. It is always
 * empty in production mode.
 *
 * HOW A PAYMENT IS CONFIRMED — one way, and it's the honest one: the page
 * polls `/api/status`, which calls `noa.findPayment(reference)` and reports
 * whatever the rail says (for USDC, whatever Horizon says arrived). There is
 * no "mark as paid" override. A real integration gets the same answer sooner
 * from its webhook handler (`/webhooks/<provider>` below is a working one);
 * the poll is the backstop for when the tunnel carrying those is down, and
 * the only mechanism at all for the USDC rail, which nothing notifies.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { renderToStaticMarkup } from "react-dom/server";
import {
  NoaPay,
  MercadoPagoProvider,
  UsdcProvider,
  CIRCLE_USDC_ISSUER,
  CIRCLE_USDC_ISSUER_TESTNET,
  CoinGeckoOracle,
  FiatCurrency,
  Country,
  WebhookSignatureError,
  type CryptoQuote,
  type Payment,
  type PaymentState,
  type PaymentProvider,
} from "../../src/index";
import {
  CartItemRow,
  PaymentConfirmation,
  PaymentMethodCard,
  PaymentOptionRow,
  ReceivePayment,
  SummaryRow,
} from "../../src/react";
import { formatFiat, paymentToDetailRows, statusColor } from "../../src/react/server";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";
import { createMockHorizon } from "../helpers/mock-horizon";

// ---------------------------------------------------------------------------
// --env=test (default) | --env=production
// ---------------------------------------------------------------------------

const envFlag = process.argv.find((arg) => arg.startsWith("--env="));
const DEMO_ENV = envFlag ? envFlag.slice("--env=".length) : "test";
if (DEMO_ENV !== "test" && DEMO_ENV !== "production") {
  console.error(`Unknown --env=${DEMO_ENV} — expected "test" or "production".`);
  process.exit(1);
}
const ENV_FILE = `.env.${DEMO_ENV}`;
const envResult = loadEnv({ path: ENV_FILE });
if (envResult.error) {
  console.warn(
    `⚠ Could not load ${ENV_FILE} (${(envResult.error as Error).message}) — continuing with whatever's already in the environment. Copy .env.${DEMO_ENV}.example to get started.`,
  );
} else {
  console.log(`Loaded ${ENV_FILE} (--env=${DEMO_ENV})`);
}

/**
 * An environment variable, or `undefined` when it's absent OR blank.
 *
 * The `.env.*.example` files ship every key as `KEY=""`, so "set to an empty
 * string" is the normal way a credential is *missing* here — treating it as
 * present would hand a rail an empty access token and crash the demo instead
 * of falling back to the simulator.
 */
const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

/** ALWAYS true in test mode, regardless of `.env.test`; only production reads MP_SANDBOX. */
const MP_SANDBOX = DEMO_ENV === "test" ? true : (env("MP_SANDBOX") ?? "true") !== "false";
/** Production refuses to register a rail it has no API key for — see the top docstring. */
const REQUIRE_REAL_CREDENTIALS = DEMO_ENV === "production";
const PORT = env("PORT") ? Number(env("PORT")) : DEMO_ENV === "production" ? 4001 : 4000;
const PUBLIC_BASE_URL = env("PUBLIC_BASE_URL")?.replace(/\/+$/, "") ?? "";
const WEBHOOK_SECRET = "demo-mp-secret";

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

type Lang = "en" | "es" | "pt";
type Flow = "charge" | "checkout";
type Method = "link" | "qr" | "transfer";

const STRINGS: Record<Lang, Record<string, string>> = {
  en: {
    langName: "English",
    brand: "NOA Pay",
    tagline: "One SDK call away from getting paid.",

    flowCharge: "Charge",
    flowCheckout: "Store checkout",
    chooseFlow: "Choose a flow",
    subtitleCharge: "Pick where the money comes in, and how much.",
    subtitleCheckout: "The same payment, seen from a storefront.",

    stepProvider: "Rail",
    stepCurrency: "Currency",
    stepMethod: "Method",
    stepAmount: "Amount",
    step: "Step",
    of: "of",
    back: "‹ Back",
    continueLabel: "Continue",

    yourOrder: "Your order",
    subtotal: "Subtotal",
    shipping: "Shipping",
    free: "Free",
    total: "Total",
    payWith: "Pay with",
    howToPay: "How would you like to pay?",
    methodLink: "Checkout link",
    methodLinkHint: "Card, account money or cash",
    methodQr: "PIX QR",
    methodQrHint: "Instant bank transfer",
    methodTransfer: "USDC transfer",
    methodTransferHint: "On Stellar, priced at today's rate",
    amountLabel: "Amount to charge",
    emailLabel: "Email for the receipt",
    emailPlaceholder: "you@example.com",
    payNow: "Pay",
    chargeNow: "Create the payment",
    creating: "Creating payment…",

    comingSoon: "Coming soon",
    feeCaption: "fee",
    waiting: "Waiting for payment",
    approved: "Payment approved",
    rejected: "Payment rejected",
    expired: "Payment expired",
    canceled: "Payment canceled",
    refunded: "Payment refunded",
    paymentCode: "Payment code",
    scanTitle: "Scan to pay",
    sendUsdcTitle: "Send USDC",
    startOver: "‹ Start over",
    simulate: "Simulate the payment",
    simulateHint: "This rail has no credentials, so it runs on a local in-memory simulator.",
    receiptTitle: "Payment received",
    receiptSubtitle: "Thanks for your order",
    genericError: "Something went wrong. Please try again.",
    emailRequired: "Enter an email to continue.",
    amountRequired: "Enter an amount greater than zero.",
    cryptoNote: "≈ {amount} {asset} at today's rate",
    memoWarning: "Include the memo. Without it the transfer can't be matched to this payment.",
    noProviders: "No payment rail is configured in this run.",
    poweredBy: "Payments by noa-pay",
  },
  es: {
    langName: "Español",
    brand: "NOA Pay",
    tagline: "A una llamada del SDK de cobrar.",

    flowCharge: "Cobrar",
    flowCheckout: "Checkout de tienda",
    chooseFlow: "Elegí un flujo",
    subtitleCharge: "Elegí por dónde entra la plata, y cuánta.",
    subtitleCheckout: "El mismo cobro, visto desde una tienda.",

    stepProvider: "Medio",
    stepCurrency: "Moneda",
    stepMethod: "Método",
    stepAmount: "Monto",
    step: "Paso",
    of: "de",
    back: "‹ Atrás",
    continueLabel: "Continuar",

    yourOrder: "Tu pedido",
    subtotal: "Subtotal",
    shipping: "Envío",
    free: "Gratis",
    total: "Total",
    payWith: "Cobrar con",
    howToPay: "¿Cómo querés cobrar?",
    methodLink: "Link de pago",
    methodLinkHint: "Tarjeta, dinero en cuenta o efectivo",
    methodQr: "QR PIX",
    methodQrHint: "Transferencia bancaria instantánea",
    methodTransfer: "Transferencia USDC",
    methodTransferHint: "En Stellar, al valor de hoy",
    amountLabel: "Monto a cobrar",
    emailLabel: "Email para el comprobante",
    emailPlaceholder: "vos@ejemplo.com",
    payNow: "Pagar",
    chargeNow: "Crear el cobro",
    creating: "Creando el cobro…",

    comingSoon: "Próximamente",
    feeCaption: "comisión",
    waiting: "Esperando el pago",
    approved: "Pago aprobado",
    rejected: "Pago rechazado",
    expired: "Pago vencido",
    canceled: "Pago cancelado",
    refunded: "Pago reembolsado",
    paymentCode: "Código de pago",
    scanTitle: "Escaneá para pagar",
    sendUsdcTitle: "Enviá los USDC",
    startOver: "‹ Empezar de nuevo",
    simulate: "Simular el pago",
    simulateHint: "Este medio no tiene credenciales, así que corre sobre un simulador local en memoria.",
    receiptTitle: "Pago recibido",
    receiptSubtitle: "Gracias por tu compra",
    genericError: "Algo salió mal. Probá de nuevo.",
    emailRequired: "Ingresá un email para continuar.",
    amountRequired: "Ingresá un monto mayor a cero.",
    cryptoNote: "≈ {amount} {asset} al valor de hoy",
    memoWarning: "Incluí el memo. Sin él la transferencia no se puede asociar a este cobro.",
    noProviders: "No hay ningún medio de cobro configurado en esta corrida.",
    poweredBy: "Pagos con noa-pay",
  },
  pt: {
    langName: "Português",
    brand: "NOA Pay",
    tagline: "A uma chamada do SDK de receber.",

    flowCharge: "Cobrar",
    flowCheckout: "Checkout de loja",
    chooseFlow: "Escolha um fluxo",
    subtitleCharge: "Escolha por onde o dinheiro entra, e quanto.",
    subtitleCheckout: "A mesma cobrança, vista de uma loja.",

    stepProvider: "Trilho",
    stepCurrency: "Moeda",
    stepMethod: "Método",
    stepAmount: "Valor",
    step: "Etapa",
    of: "de",
    back: "‹ Voltar",
    continueLabel: "Continuar",

    yourOrder: "Seu pedido",
    subtotal: "Subtotal",
    shipping: "Frete",
    free: "Grátis",
    total: "Total",
    payWith: "Receber com",
    howToPay: "Como você quer receber?",
    methodLink: "Link de pagamento",
    methodLinkHint: "Cartão, saldo em conta ou dinheiro",
    methodQr: "QR PIX",
    methodQrHint: "Transferência bancária instantânea",
    methodTransfer: "Transferência USDC",
    methodTransferHint: "Na Stellar, pela cotação de hoje",
    amountLabel: "Valor a cobrar",
    emailLabel: "E-mail para o comprovante",
    emailPlaceholder: "voce@exemplo.com",
    payNow: "Pagar",
    chargeNow: "Criar a cobrança",
    creating: "Criando a cobrança…",

    comingSoon: "Em breve",
    feeCaption: "taxa",
    waiting: "Aguardando o pagamento",
    approved: "Pagamento aprovado",
    rejected: "Pagamento recusado",
    expired: "Pagamento expirado",
    canceled: "Pagamento cancelado",
    refunded: "Pagamento estornado",
    paymentCode: "Código de pagamento",
    scanTitle: "Escaneie para pagar",
    sendUsdcTitle: "Envie os USDC",
    startOver: "‹ Começar de novo",
    simulate: "Simular o pagamento",
    simulateHint: "Este trilho não tem credenciais, então roda num simulador local em memória.",
    receiptTitle: "Pagamento recebido",
    receiptSubtitle: "Obrigado pelo seu pedido",
    genericError: "Algo deu errado. Tente novamente.",
    emailRequired: "Informe um e-mail para continuar.",
    amountRequired: "Informe um valor maior que zero.",
    cryptoNote: "≈ {amount} {asset} pela cotação de hoje",
    memoWarning: "Inclua o memo. Sem ele a transferência não pode ser associada a esta cobrança.",
    noProviders: "Nenhum trilho de cobrança configurado nesta execução.",
    poweredBy: "Pagamentos com noa-pay",
  },
};

const t = (lang: Lang, key: string): string => STRINGS[lang]?.[key] ?? key;
const isLang = (value: unknown): value is Lang => value === "en" || value === "es" || value === "pt";

/** The storefront cart, priced per market. Fixed on purpose — the interesting part is the payment. */
const CART: Record<string, Array<{ name: Record<Lang, string>; qty: number; price: number }>> = {
  [FiatCurrency.ARS]: [
    { name: { en: "Merino wool scarf", es: "Bufanda de lana merino", pt: "Cachecol de lã merino" }, qty: 1, price: 18000 },
    { name: { en: "Leather card holder", es: "Tarjetero de cuero", pt: "Porta-cartões de couro" }, qty: 2, price: 4750 },
  ],
  [FiatCurrency.BRL]: [
    { name: { en: "Merino wool scarf", es: "Bufanda de lana merino", pt: "Cachecol de lã merino" }, qty: 1, price: 129.9 },
    { name: { en: "Leather card holder", es: "Tarjetero de cuero", pt: "Porta-cartões de couro" }, qty: 2, price: 34.95 },
  ],
  [FiatCurrency.MXN]: [
    { name: { en: "Merino wool scarf", es: "Bufanda de lana merino", pt: "Cachecol de lã merino" }, qty: 1, price: 380 },
    { name: { en: "Leather card holder", es: "Tarjetero de cuero", pt: "Porta-cartões de couro" }, qty: 2, price: 105 },
  ],
};

const cartFor = (currency: string) => CART[currency] ?? CART[FiatCurrency.ARS]!;
const cartTotal = (currency: string): number =>
  Math.round(cartFor(currency).reduce((sum, item) => sum + item.price * item.qty, 0) * 100) / 100;

/** Sensible prefill for the charge flow's amount step (~15 USD), per currency. */
const DEFAULT_AMOUNT: Record<string, number> = {
  [FiatCurrency.ARS]: 18000,
  [FiatCurrency.BRL]: 80,
  [FiatCurrency.MXN]: 280,
};

const PROVIDER_DISPLAY_NAME: Record<string, string> = {
  "mercadopago-ar": "Mercado Pago Argentina",
  "mercadopago-br": "Mercado Pago Brasil",
  "mercadopago-mx": "Mercado Pago México",
  usdc: "USDC on Stellar",
};
const providerLabel = (name: string): string =>
  PROVIDER_DISPLAY_NAME[name] ?? name.charAt(0).toUpperCase() + name.slice(1).replace(/[-_]/g, " ");

const COUNTRY_FOR_CURRENCY: Record<string, string> = {
  [FiatCurrency.ARS]: Country.AR,
  [FiatCurrency.BRL]: Country.BR,
  [FiatCurrency.MXN]: Country.MX,
};
const COUNTRY_NAME: Record<Lang, Record<string, string>> = {
  en: { AR: "Argentina", BR: "Brazil", MX: "Mexico" },
  es: { AR: "Argentina", BR: "Brasil", MX: "México" },
  pt: { AR: "Argentina", BR: "Brasil", MX: "México" },
};
const CURRENCY_NAME: Record<Lang, Record<string, string>> = {
  en: { ARS: "Argentine peso", BRL: "Brazilian real", MXN: "Mexican peso" },
  es: { ARS: "Peso argentino", BRL: "Real brasileño", MXN: "Peso mexicano" },
  pt: { ARS: "Peso argentino", BRL: "Real brasileiro", MXN: "Peso mexicano" },
};

/** Illustrative rail cost, for the trailing column of the picker. This demo charges nothing on top. */
const PROVIDER_FEE: Record<string, string> = {
  "mercadopago-ar": "3.5%",
  "mercadopago-br": "3.5%",
  "mercadopago-mx": "3.5%",
  usdc: "1.0%",
};

/** Listed as an example with nothing behind it: renders disabled, shows where a new logo would land. */
const DISABLED_PROVIDER_EXAMPLES = [
  { name: "paypal", title: "PayPal", subtitle: "USD · Global", logoUrl: "/assets/logo/paypal.webp" },
] as const;

/** Logo files that are SQUARE and should fill their circular badge edge to edge. `mp.svg` is a 150×104 wordmark, so it stays inset. */
const SQUARE_LOGO_FILES = new Set(["paypal.webp"]);
const logoFillsCircle = (logoUrl?: string): boolean => !!logoUrl && SQUARE_LOGO_FILES.has(logoUrl.split("/").pop()!);

const initials = (name: string): string => name.slice(0, 2).toUpperCase();
/** Everything echoed back into server-rendered HTML goes through this. */
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLAGS_DIR = path.join(path.dirname(require.resolve("flag-icons/package.json")), "flags", "4x3");
const LOGOS_DIR = path.join(HERE, "..", "..", "src", "react", "images");
const LANG_FLAG: Record<Lang, string> = { en: "us", es: "es", pt: "br" };

// ---------------------------------------------------------------------------
// Rails
// ---------------------------------------------------------------------------

const mp = createMockMercadoPago({ webhookSecret: WEBHOOK_SECRET });

/** Rails on a local simulator. Gates the "simulate the payment" button; always empty in production. */
const mockBackedProviders = new Set<string>();
/** Rails left unregistered for lack of credentials, for the startup log. */
const skippedProviders: string[] = [];

/**
 * One `MercadoPagoProvider` per market, because that's how Mercado Pago
 * works: a separate merchant account (and token) per country. Naming them
 * individually is what lets the picker list them as separate options with
 * their own currency, country and fee.
 */
function buildMercadoPago(
  name: string,
  region: string,
  currency: string,
  envToken: string | undefined,
  envWebhookSecret: string | undefined,
): MercadoPagoProvider | null {
  const real = !!envToken;
  if (!real && REQUIRE_REAL_CREDENTIALS) {
    skippedProviders.push(name);
    return null;
  }
  if (!real) mockBackedProviders.add(name);

  return new MercadoPagoProvider({
    name,
    regions: [region],
    currencies: [currency],
    logoUrl: "/assets/logo/mp.svg",
    accessToken: envToken ?? "TEST-demo", // `real` is false here, so this only ever reaches the simulator
    webhookSecret: real ? envWebhookSecret : WEBHOOK_SECRET,
    sandbox: MP_SANDBOX,
    notificationUrl: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/webhooks/${name}` : undefined,
    defaultPayerEmail: "buyer@example.com",
    fetch: real ? undefined : mp.fetchImpl,
  });
}

/**
 * The USDC rail: prices the same fiat amount in USDC and collects it into a
 * Stellar account, identified by the payment's reference as the memo.
 *
 * With `STELLAR_USDC_ADDRESS` set it reads the REAL chain through Horizon,
 * and there is no way to fake a payment — someone has to actually send the
 * USDC. Without it (test mode only) it runs on a local Horizon simulator so
 * the flow stays walkable, and that's the only case where the "simulate the
 * payment" button appears.
 */
const USDC_ADDRESS = env("STELLAR_USDC_ADDRESS") ?? "";
const USDC_MAINNET = (env("STELLAR_NETWORK") ?? "testnet").toLowerCase() === "public";
const USDC_ISSUER =
  env("STELLAR_USDC_ISSUER") ?? (USDC_MAINNET ? CIRCLE_USDC_ISSUER : CIRCLE_USDC_ISSUER_TESTNET);
const USDC_HORIZON =
  env("STELLAR_HORIZON_URL") ?? (USDC_MAINNET ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");
/** A syntactically valid placeholder, only ever used against the local simulator. */
const USDC_DEMO_ADDRESS = "GDEMO4ZQXQ7YQ6TDJZ2NNGZ4JXQFJ7NRJ4QW6TQ2ZQJ7VQKZQ4XQ7YQA";

const usdcMock = createMockHorizon({ address: USDC_DEMO_ADDRESS, issuer: USDC_ISSUER });

function buildUsdc(): UsdcProvider | null {
  const real = !!USDC_ADDRESS;
  if (!real && REQUIRE_REAL_CREDENTIALS) {
    skippedProviders.push("usdc");
    return null;
  }
  if (!real) mockBackedProviders.add("usdc");

  return new UsdcProvider({
    name: "usdc",
    address: real ? USDC_ADDRESS : USDC_DEMO_ADDRESS,
    issuer: USDC_ISSUER,
    horizonUrl: USDC_HORIZON,
    oracle: new CoinGeckoOracle({ apiKey: env("COINGECKO_API_KEY") }),
    spread: 0.01,
    currencies: [FiatCurrency.ARS, FiatCurrency.BRL, FiatCurrency.MXN],
    regions: [Country.AR, Country.BR, Country.MX],
    feeLabel: PROVIDER_FEE.usdc,
    fetch: real ? undefined : usdcMock.fetchImpl,
  });
}

/** `null` for every rail this run has no credentials for — dropped just below. */
const configuredRails: Array<PaymentProvider | null> = [
  buildMercadoPago("mercadopago-ar", Country.AR, FiatCurrency.ARS, env("MP_AR_ACCESS_TOKEN"), env("MP_AR_WEBHOOK_SECRET")),
  buildMercadoPago("mercadopago-br", Country.BR, FiatCurrency.BRL, env("MP_BR_ACCESS_TOKEN"), env("MP_BR_WEBHOOK_SECRET")),
  buildMercadoPago("mercadopago-mx", Country.MX, FiatCurrency.MXN, env("MP_MX_ACCESS_TOKEN"), env("MP_MX_WEBHOOK_SECRET")),
  buildUsdc(),
];
const providers = configuredRails.filter((rail): rail is PaymentProvider => rail !== null);

if (providers.length === 0) {
  console.error(
    `✘ No payment rail could be registered in production mode: none of MP_AR_ACCESS_TOKEN / MP_BR_ACCESS_TOKEN / ` +
      `MP_MX_ACCESS_TOKEN / STELLAR_USDC_ADDRESS is set in ${ENV_FILE}.\n` +
      "  Production never falls back to a local simulator — run `npm run demo:ui` for that.",
  );
  process.exit(1);
}

const noa = new NoaPay({
  providers,
  // Also used directly for the "≈ N USDC" line under a fiat total. Pricing
  // only — nothing in this library moves crypto.
  oracle: { apiKey: env("COINGECKO_API_KEY") },
});

const isMockBacked = (providerName: string): boolean => mockBackedProviders.has(providerName);
const isUsdc = (providerName: string): boolean => providerName === "usdc";

/** Fiat currencies a rail can collect. */
const currenciesFor = (provider: PaymentProvider): string[] =>
  provider.currencies.length > 0 ? [...provider.currencies] : [FiatCurrency.ARS];

/**
 * Methods a rail can actually build right now.
 *
 * PIX is BRL-only AND unavailable on sandbox/test credentials (Mercado Pago
 * grants the direct Payments API only to real production accounts), so
 * offering it on a sandbox account would be a button that always 401s. The
 * simulator implements the PIX endpoint, so mock-backed BRL keeps it.
 */
function methodsFor(provider: PaymentProvider, currency: string): Method[] {
  if (isUsdc(provider.name)) return ["transfer"];
  const pixCapable = currency === FiatCurrency.BRL && (isMockBacked(provider.name) || !MP_SANDBOX);
  return pixCapable ? ["link", "qr"] : ["link"];
}

// ---------------------------------------------------------------------------
// Payments this demo has created, by reference.
//
// A real integration would persist this. The point here is only that the
// STATUS never comes from memory — `readStatus` always asks the rail.
// ---------------------------------------------------------------------------

interface DemoOrder {
  payment: Payment;
  provider: string;
  email: string;
}
const orders = new Map<string, DemoOrder>();

/** The trusted status of an order, straight from the rail — never from anything stored here. */
async function readStatus(order: DemoOrder): Promise<PaymentState | null> {
  return noa.findPayment(order.payment.reference, { provider: order.provider });
}

// ---------------------------------------------------------------------------
// View state and step flow
// ---------------------------------------------------------------------------

/**
 * The classic wizard's steps. `currency` and `method` are auto-skipped when
 * the chosen rail offers only one option — see {@link applicableSteps} — so
 * a single-currency, link-only rail is two screens, not four.
 */
const CHARGE_STEPS = ["provider", "currency", "method", "amount"] as const;
type Step = (typeof CHARGE_STEPS)[number];

const STEP_LABEL_KEY: Record<Step, string> = {
  provider: "stepProvider",
  currency: "stepCurrency",
  method: "stepMethod",
  amount: "stepAmount",
};

interface ViewState {
  flow: Flow;
  lang: Lang;
  /** Charge flow only — which wizard screen is showing. */
  step: Step;
  provider: string;
  currency: string;
  method: Method;
  /** Charge flow only. The checkout flow takes its amount from the cart. */
  amount: number | null;
  email: string;
  /** Set once a payment exists — swaps the view for the payment itself. */
  reference: string | null;
  error?: string;
}

/** Steps that actually have a choice to make, for this rail. */
function applicableSteps(state: ViewState): Step[] {
  const provider = noa.provider(state.provider);
  return CHARGE_STEPS.filter((step) => {
    if (step === "currency") return currenciesFor(provider).length > 1;
    if (step === "method") return methodsFor(provider, state.currency).length > 1;
    return true;
  });
}

function parseState(raw: unknown): ViewState {
  const input = (raw ?? {}) as Record<string, unknown>;
  const lang = isLang(input.lang) ? input.lang : "en";
  const flow: Flow = input.flow === "checkout" ? "checkout" : "charge";

  const providerName =
    typeof input.provider === "string" && providers.some((p) => p.name === input.provider)
      ? input.provider
      : providers[0]!.name;
  const provider = noa.provider(providerName);

  const currencies = currenciesFor(provider);
  const currency = typeof input.currency === "string" && currencies.includes(input.currency) ? input.currency : currencies[0]!;

  const methods = methodsFor(provider, currency);
  const method = typeof input.method === "string" && methods.includes(input.method as Method) ? (input.method as Method) : methods[0]!;

  const amount = typeof input.amount === "number" && Number.isFinite(input.amount) ? input.amount : null;
  const step = (CHARGE_STEPS as readonly string[]).includes(String(input.step)) ? (input.step as Step) : "provider";

  return {
    flow,
    lang,
    step,
    provider: providerName,
    currency,
    method,
    amount,
    email: typeof input.email === "string" ? input.email.slice(0, 120) : "",
    reference: typeof input.reference === "string" && orders.has(input.reference) ? input.reference : null,
    error: typeof input.error === "string" ? input.error : undefined,
  };
}

/** The next step with something to ask, or `null` when the wizard is done. */
function nextStep(state: ViewState): Step | null {
  const steps = applicableSteps(state);
  const index = steps.indexOf(state.step);
  return steps[index + 1] ?? null;
}

function previousStep(state: ViewState): Step | null {
  const steps = applicableSteps(state);
  const index = steps.indexOf(state.step);
  return index > 0 ? steps[index - 1]! : null;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const SECTION_TITLE = "font-size:12px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin:0 0 12px";
const FIELD_STYLE =
  "width:100%;box-sizing:border-box;border:1px solid var(--border);border-radius:12px;padding:13px 14px;font-size:14px;background:var(--panel);color:var(--fg);outline:none";
const BUTTON_STYLE =
  "width:100%;background:var(--accent);color:var(--accent-fg);border:none;border-radius:14px;padding:15px;font-size:15px;font-weight:700;cursor:pointer";

/**
 * The "≈ N USDC" line under a fiat total.
 *
 * Uses the SDK's oracle, so it's a live rate rather than a decoration — and
 * it's allowed to fail: CoinGecko rate-limits anonymous callers, and a
 * checkout that can't render because a nice-to-have line didn't load would
 * be a worse demo than one without the line.
 */
async function cryptoLine(currency: string, amount: number, lang: Lang): Promise<string> {
  let quote: CryptoQuote;
  try {
    quote = await noa.quoteCrypto({ amount, currency, asset: "USDC" });
  } catch {
    return "";
  }
  const text = t(lang, "cryptoNote").replace("{amount}", quote.cryptoAmount.toFixed(2)).replace("{asset}", quote.asset);
  return `<div class="crypto-note">${escapeHtml(text)}</div>`;
}

// --- shared pieces ---------------------------------------------------------

function providerCards(state: ViewState, onPick: string): string {
  const cards = providers
    .map((provider) => {
      const currencies = currenciesFor(provider);
      const countries = [...new Set(currencies.map((c) => COUNTRY_FOR_CURRENCY[c]).filter(Boolean))]
        .map((code) => COUNTRY_NAME[state.lang][code!] ?? code!)
        .join(", ");
      const card = renderToStaticMarkup(
        <PaymentMethodCard
          iconLabel={initials(provider.name)}
          iconBg="#111827"
          logoUrl={provider.logoUrl}
          logoFills={logoFillsCircle(provider.logoUrl)}
          title={providerLabel(provider.name)}
          subtitle={`${currencies.join(", ")} · ${countries}`}
          selected={provider.name === state.provider}
          radioColor={provider.name === state.provider ? "var(--noa-fg, #111827)" : "var(--noa-radio, #D1D5DB)"}
          feeLabel={provider.feeLabel ?? PROVIDER_FEE[provider.name]}
          feeCaption={t(state.lang, "feeCaption")}
        />,
      );
      return `<div class="pickable" onclick="${onPick}('provider','${provider.name}')">${card}</div>`;
    })
    .join("");

  const disabled = DISABLED_PROVIDER_EXAMPLES.map((p) =>
    renderToStaticMarkup(
      <PaymentMethodCard
        iconLabel={initials(p.name)}
        iconBg="#111827"
        logoUrl={p.logoUrl}
        logoFills={logoFillsCircle(p.logoUrl)}
        title={p.title}
        subtitle={p.subtitle}
        disabled
        badge={t(state.lang, "comingSoon")}
        badgeColor="#6B7280"
      />,
    ),
  ).join("");

  return `<div class="stack">${cards}${disabled}</div>`;
}

const METHOD_LABEL_KEY: Record<Method, string> = { link: "methodLink", qr: "methodQr", transfer: "methodTransfer" };
const METHOD_HINT_KEY: Record<Method, string> = { link: "methodLinkHint", qr: "methodQrHint", transfer: "methodTransferHint" };

function methodRows(state: ViewState, onPick: string): string {
  const provider = noa.provider(state.provider);
  const rows = methodsFor(provider, state.currency)
    .map((method) => {
      const row = renderToStaticMarkup(
        <PaymentOptionRow
          label={t(state.lang, METHOD_LABEL_KEY[method])}
          selected={method === state.method}
          radioColor={method === state.method ? "var(--accent)" : "var(--noa-radio, #D1D5DB)"}
        />,
      );
      // `PaymentOptionRow`'s own `badge` is a fixed set of brand marks
      // (PayPal, Google Pay, cash), so the "what is this rail" hint goes
      // underneath the row rather than being forced into that slot.
      return `<div class="pickable" onclick="${onPick}('method','${method}')">${row}<p class="hint">${t(state.lang, METHOD_HINT_KEY[method])}</p></div>`;
    })
    .join("");
  return `<div class="stack">${rows}</div>`;
}

function currencyRows(state: ViewState, onPick: string): string {
  const rows = currenciesFor(noa.provider(state.provider))
    .map((currency) => {
      const row = renderToStaticMarkup(
        <PaymentOptionRow
          label={`${CURRENCY_NAME[state.lang][currency] ?? currency} (${currency})`}
          selected={currency === state.currency}
          radioColor={currency === state.currency ? "var(--accent)" : "var(--noa-radio, #D1D5DB)"}
        />,
      );
      return `<div class="pickable" onclick="${onPick}('currency','${currency}')">${row}</div>`;
    })
    .join("");
  return `<div class="stack">${rows}</div>`;
}

const STATUS_LABEL_KEY: Record<string, string> = {
  pending: "waiting",
  approved: "approved",
  rejected: "rejected",
  expired: "expired",
  canceled: "canceled",
  refunded: "refunded",
};

/** The payment itself: QR / link / deposit instructions, live status, details. Shared by both flows. */
function renderPayment(order: DemoOrder, status: PaymentState | null, lang: Lang): string {
  const payment = order.payment;
  const state = status?.status ?? "pending";
  const usdc = isUsdc(order.provider);

  if (state === "approved") {
    const receipt = renderToStaticMarkup(
      <PaymentConfirmation
        itemTitle={t(lang, "receiptTitle")}
        itemSubtitle={t(lang, "receiptSubtitle")}
        logoUrl={noa.provider(order.provider).logoUrl}
        rows={[
          { label: t(lang, "total"), value: formatFiat(payment.amount, payment.currency) },
          ...paymentToDetailRows({ ...payment, status: "approved" }),
        ]}
        locale={lang}
      />,
    );
    return `${receipt}<button class="ghost" onclick="reset()">${t(lang, "startOver")}</button>`;
  }

  // For a USDC charge the exact amount and the memo are the two things that
  // decide whether the transfer can be credited at all, so they lead the
  // detail rows rather than being buried under the payment's own metadata.
  const depositRows = usdc && payment.deposit
    ? [
        { label: "Send exactly", value: `${payment.deposit.amount} ${payment.deposit.asset}`, copyable: true },
        { label: "To address", value: payment.deposit.accountNumber ?? "", copyable: true },
        { label: "Memo (required)", value: payment.deposit.reference ?? "", copyable: true, valueColor: "#B45309" },
        { label: "Network", value: payment.deposit.network ?? "" },
      ]
    : // A native QR is a payload the payer can also paste into their banking
      // app (PIX "copia e cola"), so it's offered as text too — scanning your
      // own screen isn't possible when the checkout and the app are on the
      // same phone. A synthesized QR is just the checkout link, which the
      // button below already opens.
      !payment.synthesizedQr && payment.qr
      ? [{ label: t(lang, "paymentCode"), value: payment.qr, copyable: true }]
      : [];

  const view = renderToStaticMarkup(
    <ReceivePayment
      locale={lang}
      title={t(lang, usdc ? "sendUsdcTitle" : "scanTitle")}
      amount={formatFiat(payment.amount, payment.currency)}
      statusLabel={t(lang, STATUS_LABEL_KEY[state] ?? "waiting")}
      statusColor={statusColor(state)}
      qr={payment.qrImage ? { src: payment.qrImage } : undefined}
      qrIsPaymentLink={payment.synthesizedQr && !usdc}
      paymentLink={payment.link}
      rows={[...depositRows, ...paymentToDetailRows({ ...payment, status: state })]}
    />,
  );

  const memoWarning = usdc ? `<p class="warn">${t(lang, "memoWarning")}</p>` : "";

  // Only ever offered for a rail with no credentials behind it: there is no
  // way to fake a payment on a real account, sandbox or otherwise, and none
  // at all on the real chain.
  const simulate = isMockBacked(order.provider)
    ? `<div class="note">
         <button class="ghost" onclick="simulate()">${t(lang, "simulate")}</button>
         <p>${t(lang, "simulateHint")}</p>
       </div>`
    : "";

  return `${view}${memoWarning}${simulate}<button class="ghost" onclick="reset()">${t(lang, "startOver")}</button>`;
}

// --- the charge flow (classic wizard) --------------------------------------

/**
 * The wizard chrome: back button, step counter, progress dots, title.
 *
 * The dots count only the steps this rail actually asks for, so a
 * single-currency link-only rail shows two dots rather than four with two
 * that can never be reached.
 */
function wizardShell(state: ViewState, body: string): string {
  const steps = applicableSteps(state);
  const index = Math.max(0, steps.indexOf(state.step));
  const back = index > 0 ? `<button class="back" onclick="back()">${t(state.lang, "back")}</button>` : "<span></span>";
  const dots = steps.map((_, i) => `<span class="dot${i === index ? " active" : ""}"></span>`).join("");

  return `<div class="card">
    <div class="card-head">
      ${back}
      <span class="counter">${t(state.lang, "step")} ${index + 1} ${t(state.lang, "of")} ${steps.length}</span>
    </div>
    <div class="dots">${dots}</div>
    <h1>${t(state.lang, "flowCharge")}</h1>
    <p class="sub">${t(state.lang, "subtitleCharge")}</p>
    <div class="step-label">${t(state.lang, STEP_LABEL_KEY[state.step])}</div>
    ${body}
  </div>`;
}

async function renderAmountStep(state: ViewState): Promise<string> {
  const lang = state.lang;
  const value = state.amount ?? DEFAULT_AMOUNT[state.currency] ?? 1000;
  const error = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";
  const usdc = isUsdc(state.provider);

  return `<label class="field-label">${t(lang, "amountLabel")} (${state.currency})</label>
    <input id="amount" type="number" min="0" step="0.01" value="${value}" style="${FIELD_STYLE}" />
    ${usdc ? "" : `<label class="field-label" style="margin-top:16px">${t(lang, "emailLabel")}</label>
    <input id="email" type="email" value="${escapeHtml(state.email)}" placeholder="${t(lang, "emailPlaceholder")}" style="${FIELD_STYLE}" />`}
    ${await cryptoLine(state.currency, Number(value), lang)}
    ${error}
    <button id="payBtn" onclick="charge()" style="${BUTTON_STYLE};margin-top:20px">${t(lang, "chargeNow")}</button>`;
}

async function renderChargeFlow(state: ViewState): Promise<string> {
  const order = state.reference ? orders.get(state.reference) : undefined;
  if (order) {
    return `<div class="card card--payment">${renderPayment(order, await readStatus(order).catch(() => null), state.lang)}</div>`;
  }

  switch (state.step) {
    case "provider":
      return wizardShell(state, providerCards(state, "pick"));
    case "currency":
      return wizardShell(state, currencyRows(state, "pick"));
    case "method":
      return wizardShell(state, methodRows(state, "pick"));
    case "amount":
      return wizardShell(state, await renderAmountStep(state));
  }
}

// --- the checkout flow (storefront) ----------------------------------------

async function renderOrderColumn(currency: string, lang: Lang): Promise<string> {
  const rows = cartFor(currency)
    .map((item) =>
      renderToStaticMarkup(
        <CartItemRow name={item.name[lang]} qty={item.qty} price={formatFiat(item.price * item.qty, currency)} />,
      ),
    )
    .join("");

  const total = cartTotal(currency);
  const summary = [
    renderToStaticMarkup(<SummaryRow label={t(lang, "subtotal")} value={formatFiat(total, currency)} />),
    renderToStaticMarkup(<SummaryRow label={t(lang, "shipping")} value={t(lang, "free")} />),
    renderToStaticMarkup(<SummaryRow label={t(lang, "total")} value={formatFiat(total, currency)} size={18} weight={700} />),
  ].join("");

  return `<section class="col col--order">
    <h2 style="${SECTION_TITLE}">${t(lang, "yourOrder")}</h2>
    <div class="stack">${rows}</div>
    <div class="rule"></div>
    ${summary}
    ${await cryptoLine(currency, total, lang)}
  </section>`;
}

function renderCheckoutColumn(state: ViewState): string {
  const lang = state.lang;
  const error = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";
  const currencies = currenciesFor(noa.provider(state.provider));
  const currencyPicker = currencies.length > 1
    ? `<h2 style="${SECTION_TITLE};margin-top:24px">${t(lang, "stepCurrency")}</h2>${currencyRows(state, "set")}`
    : "";

  return `<section class="col">
    <h2 style="${SECTION_TITLE}">${t(lang, "payWith")}</h2>
    ${providerCards(state, "set")}
    ${currencyPicker}

    <h2 style="${SECTION_TITLE};margin-top:24px">${t(lang, "howToPay")}</h2>
    ${methodRows(state, "set")}

    <label class="field-label" style="margin-top:24px">${t(lang, "emailLabel")}</label>
    <input id="email" type="email" value="${escapeHtml(state.email)}" placeholder="${t(lang, "emailPlaceholder")}" style="${FIELD_STYLE};margin-bottom:16px" />

    ${error}
    <button id="payBtn" onclick="charge()" style="${BUTTON_STYLE}">${t(lang, "payNow")} ${formatFiat(cartTotal(state.currency), state.currency)}</button>
  </section>`;
}

async function renderCheckoutFlow(state: ViewState): Promise<string> {
  const order = state.reference ? orders.get(state.reference) : undefined;
  const currency = order ? order.payment.currency : state.currency;
  const right = order
    ? `<section class="col">${renderPayment(order, await readStatus(order).catch(() => null), state.lang)}</section>`
    : renderCheckoutColumn(state);
  return `${await renderOrderColumn(currency, state.lang)}${right}`;
}

/** The whole view for a given state. */
async function renderView(state: ViewState): Promise<string> {
  return state.flow === "checkout" ? renderCheckoutFlow(state) : renderChargeFlow(state);
}

/** Every action answers with the state it settled on, so the client just mirrors it. */
async function reply(state: ViewState): Promise<{ html: string; state: ViewState }> {
  return { html: await renderView(state), state };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const actions: Record<string, (payload: Record<string, unknown>) => Promise<unknown>> = {
  /** Re-render as-is — language, theme, flow switch. */
  view: async (payload) => {
    const state = parseState(payload);
    // Switching flows always starts clean: a half-finished wizard doesn't
    // mean anything on the checkout screen, and vice versa.
    return reply({ ...state, step: "provider", reference: null, error: undefined });
  },

  /** Charge flow: apply a choice, then advance to the next step that has a question. */
  pick: async (payload) => {
    const field = String(payload.field ?? "");
    const value = payload.value;
    const state = parseState({ ...payload, [field]: value });
    const next = nextStep(state);
    return reply({ ...state, step: next ?? state.step, error: undefined });
  },

  /** Checkout flow: apply a choice in place, no stepping. */
  set: async (payload) => {
    const field = String(payload.field ?? "");
    return reply({ ...parseState({ ...payload, [field]: payload.value }), error: undefined });
  },

  back: async (payload) => {
    const state = parseState(payload);
    return reply({ ...state, step: previousStep(state) ?? state.step, error: undefined });
  },

  /** Create the payment. This is the one call the whole demo exists to show. */
  charge: async (payload) => {
    const state = parseState(payload);
    const lang = state.lang;
    const provider = noa.provider(state.provider);
    const email = state.email.trim();

    const amount = state.flow === "checkout" ? cartTotal(state.currency) : Number(state.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return reply({ ...state, error: t(lang, "amountRequired") });
    }
    // The USDC rail has no payer email to send a receipt to — it's a transfer,
    // not a hosted checkout — so it's only required where it's actually used.
    if (!isUsdc(provider.name) && (!email || !email.includes("@"))) {
      return reply({ ...state, error: t(lang, "emailRequired") });
    }

    try {
      const payment = await noa.createPayment({
        provider: provider.name,
        amount,
        currency: state.currency,
        method: state.method,
        description: `${t(lang, "brand")} — ${t(lang, state.flow === "checkout" ? "flowCheckout" : "flowCharge")}`,
        payer: email ? { email } : undefined,
      });
      orders.set(payment.reference, { payment, provider: provider.name, email });
      console.log(`payment created [${provider.name}] ${payment.reference} → ${payment.method} ${payment.link ?? payment.deposit?.amount ?? ""}`);
      return reply({ ...state, reference: payment.reference, error: undefined });
    } catch (error) {
      console.error("createPayment failed:", error);
      return reply({ ...state, error: String((error as Error).message ?? error) });
    }
  },

  /** Poll: asks the rail, re-renders when the answer changed. */
  status: async (payload) => {
    const state = parseState(payload);
    const order = state.reference ? orders.get(state.reference) : undefined;
    if (!order) return { status: null };
    const status = await readStatus(order).catch(() => null);
    return { status: status?.status ?? "pending", ...(await reply(state)) };
  },

  /**
   * Mark the charge paid IN THE LOCAL SIMULATOR. Refused for anything else —
   * the endpoint is reachable by anyone who can reach this server, so the
   * check lives here and not only in the button's visibility.
   */
  simulate: async (payload) => {
    const state = parseState(payload);
    const order = state.reference ? orders.get(state.reference) : undefined;
    if (!order) throw new Error("Unknown payment.");
    if (!isMockBacked(order.provider)) {
      throw new Error(
        isUsdc(order.provider)
          ? "This rail watches a real Stellar account — the USDC has to actually be sent."
          : `"${order.provider}" is backed by a real Mercado Pago account — payments there can only be made for real.`,
      );
    }

    if (isUsdc(order.provider)) {
      usdcMock.pay(order.payment.reference, order.payment.deposit?.amount ?? "0");
    } else {
      mp.pay(order.payment.id);
    }
    return reply(state);
  },
};

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".png": "image/png",
};

function serveAsset(res: ServerResponse, dir: string, name: string): void {
  const file = path.basename(name);
  try {
    const body = readFileSync(path.join(dir, file));
    res
      .writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "public, max-age=86400" })
      .end(body);
  } catch {
    res.writeHead(404).end();
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => resolve(raw));
  });
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/assets/flag/")) {
    serveAsset(res, FLAGS_DIR, `${path.basename(url.pathname, ".svg").replace(/[^a-z]/gi, "")}.svg`);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/assets/logo/")) {
    serveAsset(res, LOGOS_DIR, url.pathname);
    return;
  }

  /**
   * Real inbound Mercado Pago webhooks — what `notificationUrl` points at
   * when PUBLIC_BASE_URL is set. One route per registered rail, since each
   * market is its own provider instance here (compare
   * examples/mercadopago/webhook-server.ts, which uses a single
   * multi-account provider on one fixed path).
   *
   * The UI doesn't depend on it — the poll would find the same payment
   * anyway — so the handler exists to show the verified path, and to make a
   * misconfigured secret visible in the log instead of silent.
   */
  if (req.method === "POST" && url.pathname.startsWith("/webhooks/")) {
    const providerName = url.pathname.slice("/webhooks/".length);
    const raw = await readBody(req);
    console.log(
      `webhook [${providerName}] ← ${url.search || "(no query)"} signed=${req.headers["x-signature"] ? "yes" : "NO"} body=${raw.slice(0, 200) || "(empty)"}`,
    );
    try {
      const result = await noa.handleWebhook({ body: raw, headers: req.headers, url: req.url }, { provider: providerName });
      console.log(
        result.ignored
          ? `webhook [${providerName}]: nothing to do`
          : `webhook [${providerName}]: ${result.payment!.reference ?? result.payment!.id} → ${result.payment!.status}`,
      );
      res.writeHead(200).end();
    } catch (error) {
      if (error instanceof WebhookSignatureError) {
        console.warn(
          `webhook [${providerName}]: bad signature — check MP_${providerName.split("-")[1]?.toUpperCase()}_WEBHOOK_SECRET in ${ENV_FILE} against the app's Webhooks panel.`,
        );
        res.writeHead(401).end();
        return;
      }
      console.error(`webhook [${providerName}] error:`, error);
      res.writeHead(500).end();
    }
    return;
  }

  if (req.method === "POST" && url.pathname.startsWith("/api/")) {
    const action = actions[url.pathname.slice("/api/".length)];
    if (!action) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unknown action" }));
      return;
    }
    const raw = await readBody(req);
    try {
      const result = await action(raw ? JSON.parse(raw) : {});
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: String((error as Error).message ?? error) }));
    }
    return;
  }

  res.writeHead(404).end();
});

// NOTE: `server.listen` is deliberately at the very BOTTOM of this file.
// `PAGE` below is built with a top-level `await` (it server-renders the first
// view), and a `const` isn't initialized until that await resolves. Listening
// before then means every `GET /` in that window dies on "Cannot access
// 'PAGE' before initialization". Bind the port once there's something to serve.

// ---------------------------------------------------------------------------
// Page (vanilla HTML/JS shell — everything inside #view is the real
// noa-pay/react components, server-rendered per request above)
// ---------------------------------------------------------------------------

const FIRST_PROVIDER = providers[0]!;
const INITIAL_STATE: ViewState = {
  flow: "charge",
  lang: "en",
  step: "provider",
  provider: FIRST_PROVIDER.name,
  currency: currenciesFor(FIRST_PROVIDER)[0]!,
  method: methodsFor(FIRST_PROVIDER, currenciesFor(FIRST_PROVIDER)[0]!)[0]!,
  amount: null,
  email: "",
  reference: null,
};
const INITIAL_VIEW = await renderView(INITIAL_STATE);

/** Inline SVG, not emoji — an emoji renders as a different glyph on every platform and can't take the page's colors. */
const ICON_SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.3A8.6 8.6 0 0 1 9.7 3.5a8.6 8.6 0 1 0 10.8 10.8Z"/></svg>`;
const ICON_CHEVRON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
const ICON_FLOWS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></svg>`;
const ICON_CHARGE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5.5" width="19" height="13" rx="3"/><path d="M2.5 10h19M6 14.5h3"/></svg>`;
const ICON_STORE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5V19a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19V9.5"/><path d="M3 6.5 4.6 3.5h14.8L21 6.5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z"/></svg>`;

const LANG_JSON = JSON.stringify(
  (["en", "es", "pt"] as Lang[]).map((lang) => ({
    code: lang,
    name: t(lang, "langName"),
    flag: LANG_FLAG[lang],
    tagline: t(lang, "tagline"),
    poweredBy: t(lang, "poweredBy"),
    creating: t(lang, "creating"),
    flowCharge: t(lang, "flowCharge"),
    flowCheckout: t(lang, "flowCheckout"),
    chooseFlow: t(lang, "chooseFlow"),
  })),
);

const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>NOA Pay — demo</title>
<style>
  * { box-sizing: border-box; }
  :root {
    --bg: #F1F2F4; --fg: #111827; --muted: #6B7280; --panel: #fff; --border: #E5E7EB;
    --accent: #111827; --accent-fg: #fff; --shadow: 0 24px 60px rgba(17,24,39,.10);
    /* noa-pay/react screens read these (light-mode fallbacks are baked in,
       so only the dark overrides below are strictly required). */
    --noa-fg: #111827; --noa-muted: #6B7280; --noa-panel: #fff; --noa-bg-soft: #F7F7F8;
    --noa-border: #E5E7EB; --noa-surface-alt: #F3F4F6; --noa-radio: #D1D5DB;
    --noa-button-bg: #111827; --noa-button-fg: #fff;
  }
  html[data-theme="dark"] {
    --bg: #0B0D12; --fg: #F3F4F6; --muted: #9AA1AC; --panel: #151922; --border: #262C38;
    --accent: #6366F1; --accent-fg: #fff; --shadow: 0 24px 60px rgba(0,0,0,.45);
    --noa-fg: #F3F4F6; --noa-muted: #9AA1AC; --noa-panel: #151922; --noa-bg-soft: #11151D;
    --noa-border: #262C38; --noa-surface-alt: #1C2029; --noa-radio: #3A4150;
    --noa-button-bg: #6366F1; --noa-button-fg: #fff;
  }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    min-height: 100vh; padding: 24px 16px 96px;
  }
  header {
    max-width: 980px; margin: 0 auto 20px; display: flex; align-items: center;
    justify-content: space-between; gap: 16px; flex-wrap: wrap;
  }
  .brand { display: flex; align-items: baseline; gap: 10px; }
  .brand b { font-size: 20px; letter-spacing: -.02em; }
  .brand span { font-size: 13px; color: var(--muted); }
  .tools { display: flex; align-items: center; gap: 8px; }
  .iconbtn {
    display: inline-flex; align-items: center; gap: 8px; background: var(--panel); color: var(--fg);
    border: 1px solid var(--border); border-radius: 999px; padding: 8px 14px;
    font-size: 13px; font-weight: 600; cursor: pointer; line-height: 1;
  }
  .iconbtn:hover { border-color: var(--accent); }
  .iconbtn img { width: 18px; height: 13px; border-radius: 2px; display: block; }
  .iconbtn svg { width: 16px; height: 16px; display: block; }
  .iconbtn.square { padding: 9px; }
  .iconbtn.square svg { width: 18px; height: 18px; }
  .chev { width: 13px !important; height: 13px !important; color: var(--muted); }

  .menu { position: relative; }
  .menu ul {
    position: absolute; right: 0; top: calc(100% + 8px); margin: 0; padding: 6px; list-style: none;
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
    box-shadow: var(--shadow); display: none; z-index: 30; min-width: 168px;
  }
  .menu.open ul { display: block; }
  .menu li {
    display: flex; align-items: center; gap: 10px; padding: 9px 11px; border-radius: 10px;
    font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
  }
  .menu li:hover { background: var(--noa-surface-alt); }
  .menu li img { width: 18px; height: 13px; border-radius: 2px; }
  .menu li svg { width: 17px; height: 17px; color: var(--muted); flex: none; }
  .menu li.active { color: var(--accent); }
  .menu li.active svg { color: var(--accent); }

  main {
    max-width: 980px; margin: 0 auto; background: var(--panel); border: 1px solid var(--border);
    border-radius: 28px; box-shadow: var(--shadow); overflow: hidden;
  }
  main.narrow { max-width: 520px; }
  #view { transition: opacity .18s ease, transform .18s ease; }
  #view.swap { opacity: 0; transform: translateY(6px); }
  #view.checkout { display: grid; grid-template-columns: 1fr 1fr; align-items: start; }
  .col { padding: 28px; min-width: 0; }
  .col--order { background: var(--noa-bg-soft); border-right: 1px solid var(--border); }
  @media (max-width: 820px) {
    #view.checkout { grid-template-columns: 1fr; }
    .col--order { border-right: none; border-bottom: 1px solid var(--border); }
    .col { padding: 22px; }
  }

  .card { padding: 28px; }
  .card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
  .card h1 { font-size: 21px; margin: 0 0 4px; text-align: center; letter-spacing: -.02em; }
  .card .sub { color: var(--muted); margin: 0 0 22px; font-size: 13px; text-align: center; }
  .back { background: none; border: none; color: var(--muted); font-size: 13px; font-weight: 600; cursor: pointer; padding: 0; }
  .back:hover { color: var(--fg); }
  .counter { font-size: 11px; color: var(--muted); font-weight: 600; letter-spacing: .04em; }
  .dots { display: flex; gap: 5px; justify-content: center; margin-bottom: 18px; }
  .dot { width: 24px; height: 3px; border-radius: 2px; background: var(--border); transition: background .2s ease; }
  .dot.active { background: var(--accent); }
  .step-label {
    font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase;
    letter-spacing: .06em; margin-bottom: 12px;
  }

  .stack { display: flex; flex-direction: column; gap: 8px; }
  .rule { height: 1px; background: var(--border); margin: 18px 0 12px; }
  .pickable { cursor: pointer; border-radius: 16px; transition: transform .12s ease; }
  .pickable:hover { transform: translateY(-1px); }
  .pickable:active { transform: none; }
  .hint { margin: 6px 0 0 24px; font-size: 12px; color: var(--muted); }
  .field-label { display: block; font-size: 12px; color: var(--muted); font-weight: 600; margin-bottom: 6px; }
  .crypto-note { font-size: 12px; color: var(--muted); text-align: right; margin-top: 8px; }
  .error { color: #DC2626; font-size: 13px; margin: 14px 0 0; }
  .warn {
    margin: 14px 0 0; padding: 12px 14px; border-radius: 14px; font-size: 12px; line-height: 1.5;
    color: #B45309; background: rgba(180,83,9,.08); border: 1px solid rgba(180,83,9,.22);
  }
  .ghost {
    display: block; width: 100%; margin-top: 14px; background: transparent; color: var(--muted);
    border: 1px solid var(--border); border-radius: 14px; padding: 12px;
    font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .ghost:hover { color: var(--fg); }
  .note { margin-top: 18px; padding: 14px; border: 1px dashed var(--border); border-radius: 16px; }
  .note p { margin: 8px 0 0; font-size: 12px; color: var(--muted); line-height: 1.5; }
  .note .ghost { margin-top: 0; }
  input:focus { border-color: var(--accent); }
  button[disabled] { opacity: .6; cursor: default; }

  /* Flow picker — the round button in the bottom-right corner. */
  .fab { position: fixed; right: 22px; bottom: 22px; z-index: 40; }
  .fab > button {
    width: 54px; height: 54px; border-radius: 50%; border: 1px solid var(--border);
    background: var(--accent); color: var(--accent-fg); cursor: pointer;
    box-shadow: var(--shadow); display: flex; align-items: center; justify-content: center;
    transition: transform .15s ease;
  }
  .fab > button:hover { transform: translateY(-2px); }
  .fab > button svg { width: 22px; height: 22px; }
  .fab ul {
    position: absolute; right: 0; bottom: calc(100% + 10px); margin: 0; padding: 6px; list-style: none;
    background: var(--panel); border: 1px solid var(--border); border-radius: 16px;
    box-shadow: var(--shadow); display: none; min-width: 210px;
  }
  .fab.open ul { display: block; }
  .fab .fab-title {
    font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase;
    letter-spacing: .06em; padding: 8px 11px 6px;
  }
  .fab li {
    display: flex; align-items: center; gap: 10px; padding: 10px 11px; border-radius: 12px;
    font-size: 13px; font-weight: 600; cursor: pointer; color: var(--fg);
  }
  .fab li:hover { background: var(--noa-surface-alt); }
  .fab li svg { width: 18px; height: 18px; color: var(--muted); flex: none; }
  .fab li.active { color: var(--accent); }
  .fab li.active svg { color: var(--accent); }

  footer { max-width: 980px; margin: 18px auto 0; text-align: center; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <div class="brand"><b>NOA Pay</b><span id="tagline">${t("en", "tagline")}</span></div>
  <div class="tools">
    <div class="menu" id="langMenu">
      <button class="iconbtn" onclick="toggleMenu(event,'langMenu')">
        <img id="langFlag" src="/assets/flag/us.svg" alt="" /><span id="langName">${t("en", "langName")}</span>
        <span class="chev">${ICON_CHEVRON}</span>
      </button>
      <ul id="langList"></ul>
    </div>
    <button class="iconbtn square" onclick="toggleTheme()" id="themeBtn" aria-label="Toggle theme">${ICON_MOON}</button>
  </div>
</header>

<main id="shell" class="narrow"><div id="view">${INITIAL_VIEW}</div></main>
<footer id="poweredBy">${t("en", "poweredBy")}</footer>

<div class="fab" id="fab">
  <ul>
    <li class="fab-title" id="fabTitle" style="cursor:default">${t("en", "chooseFlow")}</li>
    <li id="fabCharge" onclick="setFlow('charge')">${ICON_CHARGE}<span>${t("en", "flowCharge")}</span></li>
    <li id="fabCheckout" onclick="setFlow('checkout')">${ICON_STORE}<span>${t("en", "flowCheckout")}</span></li>
  </ul>
  <button onclick="toggleMenu(event,'fab')" aria-label="Switch flow">${ICON_FLOWS}</button>
</div>

<script>
  var LANGS = ${LANG_JSON};
  var ICONS = { sun: ${JSON.stringify(ICON_SUN)}, moon: ${JSON.stringify(ICON_MOON)} };
  var state = ${JSON.stringify(INITIAL_STATE)};
  var polling = null;

  function lang() {
    for (var i = 0; i < LANGS.length; i++) if (LANGS[i].code === state.lang) return LANGS[i];
    return LANGS[0];
  }

  function post(action, extra) {
    var body = {};
    for (var k in state) body[k] = state[k];
    for (var k2 in (extra || {})) body[k2] = extra[k2];
    return fetch('/api/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (r) { return r.json(); });
  }

  /** Swap #view's markup with a short cross-fade, so a re-render doesn't flash. */
  function paint(result) {
    if (!result || !result.html) return;
    if (result.state) state = result.state;
    var view = document.getElementById('view');
    var shell = document.getElementById('shell');
    view.classList.add('swap');
    setTimeout(function () {
      view.innerHTML = result.html;
      view.className = state.flow === 'checkout' ? 'checkout' : '';
      shell.className = state.flow === 'checkout' ? '' : 'narrow';
      bindInputs();
    }, 160);
  }

  /** The amount/email fields live inside the swapped markup, so they're re-bound after every paint. */
  function bindInputs() {
    var email = document.getElementById('email');
    if (email) {
      email.value = state.email || '';
      email.addEventListener('input', function () { state.email = email.value; });
    }
    var amount = document.getElementById('amount');
    if (amount) {
      if (state.amount != null) amount.value = state.amount;
      amount.addEventListener('input', function () { state.amount = amount.value === '' ? null : Number(amount.value); });
    }
  }

  function refresh() { post('view').then(paint); }
  function pick(field, value) { post('pick', { field: field, value: value }).then(paint); }
  function set(field, value) { post('set', { field: field, value: value }).then(paint); }
  function back() { post('back').then(paint); }

  function charge() {
    var amount = document.getElementById('amount');
    if (amount) state.amount = amount.value === '' ? null : Number(amount.value);
    var email = document.getElementById('email');
    if (email) state.email = email.value;

    var btn = document.getElementById('payBtn');
    if (btn) { btn.disabled = true; btn.textContent = lang().creating; }
    post('charge').then(function (r) {
      if (r.state && r.state.reference) startPolling();
      paint(r);
    }).catch(function () { if (btn) btn.disabled = false; });
  }

  function reset() {
    stopPolling();
    state.reference = null;
    refresh();
  }

  function simulate() { post('simulate').then(paint); }

  /** Ask the rail every 4s. Stops as soon as the payment reaches a state it can't leave. */
  function startPolling() {
    stopPolling();
    polling = setInterval(function () {
      post('status').then(function (r) {
        if (!r.status) return;
        if (r.status !== 'pending') { stopPolling(); paint(r); }
      });
    }, 4000);
  }
  function stopPolling() { if (polling) { clearInterval(polling); polling = null; } }

  // --- flows ---------------------------------------------------------------

  function setFlow(flow) {
    stopPolling();
    state.flow = flow;
    document.getElementById('fab').classList.remove('open');
    markActiveFlow();
    refresh();
  }
  function markActiveFlow() {
    document.getElementById('fabCharge').classList.toggle('active', state.flow === 'charge');
    document.getElementById('fabCheckout').classList.toggle('active', state.flow === 'checkout');
  }

  // --- language ------------------------------------------------------------

  function renderLangMenu() {
    var list = document.getElementById('langList');
    list.innerHTML = LANGS.map(function (l) {
      return '<li class="' + (l.code === state.lang ? 'active' : '') + '" onclick="setLang(\\'' + l.code + '\\')">' +
        '<img src="/assets/flag/' + l.flag + '.svg" alt="" />' + l.name + '</li>';
    }).join('');
  }

  function setLang(code) {
    state.lang = code;
    var l = lang();
    document.getElementById('langFlag').src = '/assets/flag/' + l.flag + '.svg';
    document.getElementById('langName').textContent = l.name;
    document.getElementById('tagline').textContent = l.tagline;
    document.getElementById('poweredBy').textContent = l.poweredBy;
    document.getElementById('fabTitle').textContent = l.chooseFlow;
    document.querySelector('#fabCharge span').textContent = l.flowCharge;
    document.querySelector('#fabCheckout span').textContent = l.flowCheckout;
    document.getElementById('langMenu').classList.remove('open');
    renderLangMenu();
    refresh();
  }

  // --- chrome --------------------------------------------------------------

  function toggleMenu(event, id) {
    event.stopPropagation();
    var el = document.getElementById(id);
    var wasOpen = el.classList.contains('open');
    closeMenus();
    if (!wasOpen) el.classList.add('open');
  }
  function closeMenus() {
    document.getElementById('langMenu').classList.remove('open');
    document.getElementById('fab').classList.remove('open');
  }
  document.addEventListener('click', closeMenus);

  function toggleTheme() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    applyTheme(!dark);
  }
  function applyTheme(dark) {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    // The button offers the OTHER mode, so it shows that mode's icon.
    document.getElementById('themeBtn').innerHTML = dark ? ICONS.sun : ICONS.moon;
    try { localStorage.setItem('noa-theme', dark ? 'dark' : 'light'); } catch (e) {}
  }
  (function () {
    var saved = null;
    try { saved = localStorage.getItem('noa-theme'); } catch (e) {}
    applyTheme(saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
  })();

  // The "copy" buttons DetailRow renders are plain markup (this page is
  // server-rendered, never hydrated), so one delegated listener wires them all.
  document.addEventListener('click', function (event) {
    var btn = event.target.closest ? event.target.closest('[data-noa-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-noa-action');
    if (action === 'copy' && navigator.clipboard) navigator.clipboard.writeText(btn.getAttribute('data-copy-value') || '');
    if (action === 'print') window.print();
    if (action === 'share' && navigator.share) navigator.share({ text: btn.getAttribute('data-share-text') || '' });
  });

  renderLangMenu();
  markActiveFlow();
  bindInputs();
</script>
</body>
</html>`;

server.listen(PORT, () => {
  console.log(`\nNOA Pay demo → http://localhost:${PORT}  (--env=${DEMO_ENV})`);
  console.log(`Rails: ${providers.map((p) => `${p.name}${isMockBacked(p.name) ? " (local simulator)" : ""}`).join(", ")}`);
  if (skippedProviders.length > 0) console.log(`Skipped for lack of credentials: ${skippedProviders.join(", ")}`);
  if (USDC_ADDRESS) console.log(`USDC: ${USDC_ADDRESS} on ${USDC_HORIZON}`);
  console.log(
    PUBLIC_BASE_URL
      ? `Webhooks: ${PUBLIC_BASE_URL}/webhooks/<provider>`
      : "Webhooks: not exposed (set PUBLIC_BASE_URL) — confirmation falls back to polling\n",
  );
});
