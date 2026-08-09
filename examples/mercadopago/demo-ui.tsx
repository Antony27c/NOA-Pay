/**
 * Local demo: two ways to take money with this SDK, from one round button in
 * the bottom-right corner.
 *
 *   Charge   — the primary flow. A classic stepped wizard: rail → currency →
 *              method → amount, each step auto-skipped when it has only one
 *              option, then the payment itself. This is the library reduced
 *              to its point: pick where the money comes in, say how much,
 *              hand over a QR or a link.
 *   Pay      — the same wizard from the buyer's side, and NOTHING after it:
 *              the last choice creates the charge, so picking the method
 *              hands over the QR instead of a "Pay $X" button that promises
 *              one. A payer confirming they want to see how to pay is a
 *              screen with no question on it.
 *   Checkout — the same payment, seen from a storefront: a fixed cart, a
 *              payment-method picker beside it, one price.
 *
 * All three end in the same place — `noa.createPayment(...)` → show the QR /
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
  createCustomProvider,
  CIRCLE_USDC_ISSUER,
  CENTRE_USDC_ISSUER_TESTNET,
  CoinGeckoOracle,
  FiatCurrency,
  Country,
  WebhookSignatureError,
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
  type DetailRowProps,
} from "../../src/react";
import { formatFiat, paymentToDetailRows, statusColor } from "../../src/react/server";
import { createMockMercadoPago } from "../helpers/mock-mercadopago";
import { createMockHorizon } from "../helpers/mock-horizon";
import { createMockMacro } from "../helpers/mock-macro";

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
type Flow = "charge" | "checkout" | "pay";
type Method = "link" | "qr" | "transfer";

const STRINGS: Record<Lang, Record<string, string>> = {
  en: {
    langName: "English",
    providerRequired: "Pick a payment rail to continue.",
    flowPay: "Pay as the customer",
    flowPayHint: "The payer's side: pick a rail, get the payment details",
    flowChargeHint: "The merchant's side: build a charge to send",
    flowCheckoutHint: "The same charge, seen from a storefront",
    subtitlePay: "You're the buyer now. Pick how you'd like to pay.",
    preparing: "Preparing the payment…",
    brand: "NOA Pay",
    global: "Global",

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
    qtyLabel: "Qty",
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
    emailLabel: "Email for the receipt (optional)",
    emailPlaceholder: "you@example.com",
    payNow: "Pay",
    chargeNow: "Create the payment",
    creating: "Creating payment…",

    comingSoon: "Coming soon",
    feeCaption: "fee",
    waiting: "Waiting for payment",
    processing: "Processing the payment",
    approved: "Payment approved",
    rejected: "Payment rejected",
    expired: "Payment expired",
    canceled: "Payment canceled",
    refunded: "Payment refunded",
    paymentCode: "Payment code",
    sendExactly: "Send exactly",
    toAddress: "To address",
    memoRequired: "Memo (required)",
    networkLabel: "Network",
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
    rateNote: "at today's rate",
    quoting: "updating…",
    copy: "Copy",
    copied: "Copied",
    noProviders: "No payment rail is configured in this run.",
  },
  es: {
    langName: "Español",
    providerRequired: "Elegí un medio de cobro para continuar.",
    flowPay: "Pagar como cliente",
    flowPayHint: "El lado del pagador: elegí el medio y pagá",
    flowChargeHint: "El lado del comercio: armar un cobro para enviar",
    flowCheckoutHint: "El mismo cobro, visto desde una tienda",
    subtitlePay: "Ahora sos el comprador. Elegí cómo querés pagar.",
    preparing: "Preparando el pago…",
    brand: "NOA Pay",
    global: "Global",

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
    qtyLabel: "Cant.",
    subtotal: "Subtotal",
    shipping: "Envío",
    free: "Gratis",
    total: "Total",
    // Esta vista es la del CLIENTE en una tienda, no la del comercio: acá se
    // paga, no se cobra.
    payWith: "Pagar con",
    howToPay: "¿Cómo querés pagar?",
    methodLink: "Link de pago",
    methodLinkHint: "Tarjeta, dinero en cuenta o efectivo",
    methodQr: "QR PIX",
    methodQrHint: "Transferencia bancaria instantánea",
    methodTransfer: "Transferencia USDC",
    methodTransferHint: "En Stellar, al valor de hoy",
    amountLabel: "Monto a cobrar",
    emailLabel: "Email para el comprobante (opcional)",
    emailPlaceholder: "vos@ejemplo.com",
    payNow: "Pagar",
    chargeNow: "Crear el cobro",
    creating: "Creando el cobro…",

    comingSoon: "Próximamente",
    feeCaption: "comisión",
    waiting: "Esperando el pago",
    processing: "Procesando el pago",
    approved: "Pago aprobado",
    rejected: "Pago rechazado",
    expired: "Pago vencido",
    canceled: "Pago cancelado",
    refunded: "Pago reembolsado",
    paymentCode: "Código de pago",
    sendExactly: "Enviá exactamente",
    toAddress: "A la dirección",
    memoRequired: "Memo (obligatorio)",
    networkLabel: "Red",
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
    rateNote: "al valor de hoy",
    quoting: "actualizando…",
    copy: "Copiar",
    copied: "Copiado",
    noProviders: "No hay ningún medio de cobro configurado en esta corrida.",
  },
  pt: {
    langName: "Português",
    providerRequired: "Escolha um meio de cobrança para continuar.",
    flowPay: "Pagar como cliente",
    flowPayHint: "O lado do pagador: escolha o meio e pague",
    flowChargeHint: "O lado do lojista: montar uma cobrança para enviar",
    flowCheckoutHint: "A mesma cobrança, vista de uma loja",
    subtitlePay: "Agora você é o comprador. Escolha como quer pagar.",
    preparing: "Preparando o pagamento…",
    brand: "NOA Pay",
    global: "Global",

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
    qtyLabel: "Qtd.",
    subtotal: "Subtotal",
    shipping: "Frete",
    free: "Grátis",
    total: "Total",
    payWith: "Pagar com",
    howToPay: "Como você quer pagar?",
    methodLink: "Link de pagamento",
    methodLinkHint: "Cartão, saldo em conta ou dinheiro",
    methodQr: "QR PIX",
    methodQrHint: "Transferência bancária instantânea",
    methodTransfer: "Transferência USDC",
    methodTransferHint: "Na Stellar, pela cotação de hoje",
    amountLabel: "Valor a cobrar",
    emailLabel: "E-mail para o comprovante (opcional)",
    emailPlaceholder: "voce@exemplo.com",
    payNow: "Pagar",
    chargeNow: "Criar a cobrança",
    creating: "Criando a cobrança…",

    comingSoon: "Em breve",
    feeCaption: "taxa",
    waiting: "Aguardando o pagamento",
    processing: "Processando o pagamento",
    approved: "Pagamento aprovado",
    rejected: "Pagamento recusado",
    expired: "Pagamento expirado",
    canceled: "Pagamento cancelado",
    refunded: "Pagamento estornado",
    paymentCode: "Código de pagamento",
    sendExactly: "Envie exatamente",
    toAddress: "Para o endereço",
    memoRequired: "Memo (obrigatório)",
    networkLabel: "Rede",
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
    rateNote: "pela cotação de hoje",
    quoting: "atualizando…",
    copy: "Copiar",
    copied: "Copiado",
    noProviders: "Nenhum trilho de cobrança configurado nesta execução.",
  },
};

/** Spanish is the default: this collects in Latin America. */
const DEFAULT_LANG: Lang = "es";

const t = (lang: Lang, key: string): string => STRINGS[lang]?.[key] ?? key;
const isLang = (value: unknown): value is Lang => value === "en" || value === "es" || value === "pt";

/**
 * One product, priced per market, drawn ONCE at startup and then fixed for
 * the life of the process: every screen and every charge in a run sees the
 * same number, but two runs don't look identical. `BASE_PRICE` is roughly
 * the same real value in each currency, so switching rails doesn't quietly
 * change what the cart is worth.
 */
const BASE_PRICE: Record<string, [number, number]> = {
  [FiatCurrency.USD]: [18, 34],
  [FiatCurrency.ARS]: [16000, 30000],
  [FiatCurrency.BRL]: [95, 180],
};
const priceIn = (currency: string, share: number): number => {
  const [min, max] = BASE_PRICE[currency] ?? BASE_PRICE[FiatCurrency.ARS]!;
  const value = (min + Math.random() * (max - min)) * share;
  // Whole units where the currency's unit is small (ARS), cents elsewhere.
  return currency === FiatCurrency.ARS ? Math.round(value / 50) * 50 : Math.round(value * 100) / 100;
};

/**
 * The two cart lines, with a thumbnail each.
 *
 * The artwork is DRAWN (`examples/assets/*.svg`, served from
 * `/assets/product/`) rather than photographed: a demo that ships its own
 * vectors has no image licence to track, no remote host to go down mid
 * presentation, and stays sharp at whatever size the row is. They're
 * placeholders standing in for a real catalogue's photos — which is exactly
 * what `CartItemRow`'s `imageUrl` takes.
 */
const SCARF = { en: "Merino wool scarf", es: "Bufanda de lana merino", pt: "Cachecol de lã merino" };
const HOLDER = { en: "Leather card holder", es: "Tarjetero de cuero", pt: "Porta-cartões de couro" };
const SCARF_IMAGE = "/assets/product/scarf.svg";
const HOLDER_IMAGE = "/assets/product/card-holder.svg";

interface CartLine {
  name: Record<Lang, string>;
  qty: number;
  price: number;
  imageUrl: string;
}

const cartLines = (currency: string): CartLine[] => [
  { name: SCARF, qty: 1, price: priceIn(currency, 0.72), imageUrl: SCARF_IMAGE },
  { name: HOLDER, qty: 2, price: priceIn(currency, 0.14), imageUrl: HOLDER_IMAGE },
];

const CART: Record<string, CartLine[]> = {
  [FiatCurrency.USD]: cartLines(FiatCurrency.USD),
  [FiatCurrency.ARS]: cartLines(FiatCurrency.ARS),
  [FiatCurrency.BRL]: cartLines(FiatCurrency.BRL),
};

const cartFor = (currency: string) => CART[currency] ?? CART[FiatCurrency.ARS]!;
const cartTotal = (currency: string): number =>
  Math.round(cartFor(currency).reduce((sum, item) => sum + item.price * item.qty, 0) * 100) / 100;

/**
 * Rail names as shown to the payer. Brand names don't translate — "Mercado
 * Pago Argentina" is the same in every language — but a descriptive name
 * does, so the USDC rail reads in the language the rest of the screen is in.
 */
const PROVIDER_DISPLAY_NAME: Record<string, string | Record<Lang, string>> = {
  "mercadopago-ar": "Mercado Pago Argentina",
  "mercadopago-br": "Mercado Pago Brasil",
  macro: "Banco Macro · Click de Pago",
  usdc: { en: "USDC on Stellar", es: "USDC en Stellar", pt: "USDC na Stellar" },
};
const providerLabel = (name: string, lang: Lang): string => {
  const label = PROVIDER_DISPLAY_NAME[name];
  if (typeof label === "string") return label;
  if (label) return label[lang];
  return name.charAt(0).toUpperCase() + name.slice(1).replace(/[-_]/g, " ");
};

const COUNTRY_NAME: Record<Lang, Record<string, string>> = {
  en: { AR: "Argentina", BR: "Brazil" },
  es: { AR: "Argentina", BR: "Brasil" },
  pt: { AR: "Argentina", BR: "Brasil" },
};
const CURRENCY_NAME: Record<Lang, Record<string, string>> = {
  en: { ARS: "Argentine peso", BRL: "Brazilian real" },
  es: { ARS: "Peso argentino", BRL: "Real brasileño" },
  pt: { ARS: "Peso argentino", BRL: "Real brasileiro" },
};

/**
 * What each rail charges the merchant, as PUBLISHED by the rail — the whole
 * point of the fee column is that the cheapest option genuinely differs, so
 * inventing numbers would defeat it. This demo adds nothing on top.
 *
 * Every figure below is the immediate-settlement rate (the most expensive
 * one); all of these rails get cheaper if you accept a longer payout delay,
 * and Mercado Pago lets you pick that per account.
 *
 * - Mercado Pago Argentina: 4,99% + IVA on a payment link with immediate
 *   accreditation. The IVA is NOT included in the published percentage, so
 *   the real cost is ~6,04%; the label says "+ IVA" rather than quietly
 *   folding it in. Next-day accreditation is ~2,99% + IVA.
 * - Mercado Pago Brasil: 4,98% on credit received na hora, and 0,99% on PIX
 *   — which is why the two methods carry different labels below. Credit at
 *   30 days drops to 3,98%.
 * - Banco Macro Click de Pago: publishes NO public rate card. It's onboarded
 *   commercially per company, so the honest label is "on request" rather
 *   than a plausible-looking number.
 * - USDC on Stellar: nothing. There is no acquirer taking a cut; the payer
 *   covers the network fee, which is a fraction of a cent.
 */
const RAIL_FEE: Record<string, { label?: string; byMethod?: Partial<Record<Method, string>> }> = {
  "mercadopago-ar": { label: "4,99% + IVA" },
  "mercadopago-br": { label: "4,98%", byMethod: { link: "4,98%", qr: "0,99%" } },
  macro: {}, // no published rate — the card shows nothing rather than a guess
  usdc: { label: "0%" },
};

const feeLabelFor = (providerName: string, method?: Method): string | undefined => {
  const fee = RAIL_FEE[providerName];
  if (!fee) return undefined;
  return (method && fee.byMethod?.[method]) ?? fee.label;
};

/** Listed as an example with nothing behind it: renders disabled, shows where a new logo would land. */
const DISABLED_PROVIDER_EXAMPLES = [
  { name: "paypal", title: "PayPal", subtitle: "USD · Global", logoUrl: "/assets/logo/paypal.webp" },
] as const;

/**
 * Logo files that are SQUARE, and so should fill their circular badge edge
 * to edge rather than sitting inset on a plate (see
 * `PaymentMethodCard.logoFills`). Everything else stays INSET, which is what
 * gives it breathing room inside the circle: `mp.svg` and `macro.png` are
 * wordmarks that filling would crop to an unreadable middle slice, and
 * `stellar.webp` is wider than it is tall, so filling clipped its ends.
 */
const SQUARE_LOGO_FILES = new Set(["paypal.webp"]);
const logoFillsCircle = (logoUrl?: string): boolean => !!logoUrl && SQUARE_LOGO_FILES.has(logoUrl.split("/").pop()!);

const initials = (name: string): string => name.slice(0, 2).toUpperCase();

/**
 * A rail's subtitle: what it charges in, and where it works.
 *
 * An EMPTY `regions` list is a provider saying "no country restriction", so
 * it reads "Global" rather than being back-derived from the currencies this
 * demo happens to price in — Stellar is a network, not a market, and
 * claiming "Argentina, Brasil" for it would be wrong in both directions.
 */
function providerSubtitle(provider: PaymentProvider, lang: Lang): string {
  const currencies = currenciesFor(provider);
  if (provider.regions.length === 0) return `${currencies.join(", ")} · ${t(lang, "global")}`;
  const countries = [...new Set(provider.regions)].map((code) => COUNTRY_NAME[lang][code] ?? code).join(", ");
  return `${currencies.join(", ")} · ${countries}`;
}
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
/** The cart's product thumbnails — demo content, so they live with the examples, not in the kit. */
const PRODUCTS_DIR = path.join(HERE, "..", "assets");
/**
 * The flag each language is offered under. Spanish shows ARGENTINA, not
 * Spain: every Spanish-speaking market this demo collects in is Latin
 * American, and the copy is written in rioplatense ("elegí", "querés").
 */
const LANG_FLAG: Record<Lang, string> = { en: "us", es: "ar", pt: "br" };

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
  env("STELLAR_USDC_ISSUER") ?? (USDC_MAINNET ? CIRCLE_USDC_ISSUER : CENTRE_USDC_ISSUER_TESTNET);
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
    logoUrl: "/assets/logo/stellar.webp",
    // No spread: this rail takes no cut (see RAIL_FEE). The payer sends the
    // mid-market equivalent of the listed price, nothing more.
    spread: 0,
    // USD only, and no region. A stablecoin is priced in dollars wherever
    // the payer is, so pricing this rail in pesos would be inventing a
    // local market it doesn't have — Stellar is a network, not a country's
    // rail, and an empty `regions` is how a provider says "no restriction"
    // (see `providerSubtitle`).
    currencies: [FiatCurrency.USD],
    regions: [],
    feeLabel: feeLabelFor("usdc"),
    fetch: real ? undefined : usdcMock.fetchImpl,
  });
}

/**
 * Banco Macro's "Click de Pago" — a TEMPORARY stand-in.
 *
 * The bank has no public sandbox and no self-service credentials (it's
 * onboarded commercially per company), so this runs entirely on the local
 * fake in `examples/helpers/mock-macro`. What's real is the wiring: it goes
 * in through `createCustomProvider` exactly as a live integration would, so
 * swapping those three functions for HTTP calls is the whole migration.
 */
const macroMock = createMockMacro();

function buildBancoMacro(): PaymentProvider | null {
  if (REQUIRE_REAL_CREDENTIALS) {
    // Nothing to credential yet — production never lists a rail it can't
    // actually charge on.
    skippedProviders.push("macro");
    return null;
  }
  mockBackedProviders.add("macro");

  return createCustomProvider({
    name: "macro",
    regions: [Country.AR],
    currencies: [FiatCurrency.ARS],
    logoUrl: "/assets/logo/macro.png",
    createCharge: (request) => macroMock.createCharge(request),
    getCharge: (id) => macroMock.getCharge(id),
    findChargeByReference: (reference) => macroMock.findChargeByReference(reference),
    // The bank's own Spanish statuses, mapped onto the normalized set. The
    // built-in alias table doesn't know these two.
    statusMap: { pendiente: "pending", acreditado: "approved", rechazado: "rejected" },
  });
}

/** `null` for every rail this run has no credentials for — dropped just below. */
const configuredRails: Array<PaymentProvider | null> = [
  buildMercadoPago("mercadopago-ar", Country.AR, FiatCurrency.ARS, env("MP_AR_ACCESS_TOKEN"), env("MP_AR_WEBHOOK_SECRET")),
  buildMercadoPago("mercadopago-br", Country.BR, FiatCurrency.BRL, env("MP_BR_ACCESS_TOKEN"), env("MP_BR_WEBHOOK_SECRET")),
  buildBancoMacro(),
  buildUsdc(),
];
const providers = configuredRails.filter((rail): rail is PaymentProvider => rail !== null);

if (providers.length === 0) {
  console.error(
    `✘ No payment rail could be registered in production mode: none of MP_AR_ACCESS_TOKEN / MP_BR_ACCESS_TOKEN / ` +
      `STELLAR_USDC_ADDRESS is set in ${ENV_FILE}.\n` +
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
const isMacro = (providerName: string): boolean => providerName === "macro";

/** Fiat currencies a rail can collect. `null` (no rail chosen yet) falls back to the demo's home currency. */
const currenciesFor = (provider: PaymentProvider | null): string[] =>
  provider && provider.currencies.length > 0 ? [...provider.currencies] : [FiatCurrency.ARS];

/**
 * Methods a rail can actually build right now.
 *
 * PIX is BRL-only AND unavailable on sandbox/test credentials (Mercado Pago
 * grants the direct Payments API only to real production accounts), so
 * offering it on a sandbox account would be a button that always 401s. The
 * simulator implements the PIX endpoint, so mock-backed BRL keeps it.
 */
function methodsFor(provider: PaymentProvider | null, currency: string): Method[] {
  if (!provider) return ["link"];
  if (isUsdc(provider.name)) return ["transfer"];
  // Mercado Pago Brasil genuinely supports both, so both are offered. On
  // SANDBOX credentials PIX is refused by Mercado Pago itself (the direct
  // Payments API is granted only to production accounts) — the provider
  // says so in as many words rather than the option being hidden, which is
  // the more useful failure: "this account can't do PIX yet" instead of
  // "this rail apparently has one method".
  return currency === FiatCurrency.BRL ? ["link", "qr"] : ["link"];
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
 * The classic wizard's steps. Every one of them is auto-skipped when it has
 * only one possible answer — see {@link applicableSteps} — so a lone
 * single-currency, link-only rail is ONE screen, not four.
 */
const CHARGE_STEPS = ["provider", "currency", "method", "amount"] as const;
/**
 * The payer flow's steps: the same choices a buyer genuinely has (which
 * rail, which currency, which method) and nothing else.
 *
 * There is deliberately no confirmation screen at the end. Everything the
 * payer needs — the QR, the checkout link, the deposit instructions — is
 * what they came for, so the last CHOICE hands it straight over rather than
 * asking them to press "Pay $X" first to be shown how to pay $X.
 */
const PAY_STEPS = ["provider", "currency", "method"] as const;
type Step = (typeof CHARGE_STEPS)[number] | (typeof PAY_STEPS)[number];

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
  /** `null` until the user picks a rail — nothing is pre-selected for them, unless there's only one to pick. */
  provider: string | null;
  currency: string;
  method: Method;
  /** Charge flow only. The checkout and payer flows take their amount from the cart. */
  amount: number | null;
  email: string;
  /** Set once a payment exists — swaps the view for the payment itself. */
  reference: string | null;
  error?: string;
}

/**
 * Steps that actually have a choice to make, for this rail and this flow.
 *
 * A step with ONE possible answer is not a question, so it never gets a
 * screen: the answer is filled in and the wizard moves on. That covers the
 * rail picker too — a run configured with a single rail (production with one
 * set of credentials) shows the payment, not a list of one.
 */
function applicableSteps(state: ViewState): Step[] {
  const steps: readonly Step[] = state.flow === "pay" ? PAY_STEPS : CHARGE_STEPS;
  // Before a rail is chosen there's nothing to narrow the rest by, so the
  // progress dots show the flow at full length and shrink once it is.
  if (!state.provider) return steps.filter((step) => step !== "provider" || providers.length > 1);
  const provider = noa.provider(state.provider);
  return steps.filter((step) => {
    if (step === "provider") return providers.length > 1;
    if (step === "currency") return currenciesFor(provider).length > 1;
    if (step === "method") return methodsFor(provider, state.currency).length > 1;
    return true;
  });
}

function parseState(raw: unknown): ViewState {
  const input = (raw ?? {}) as Record<string, unknown>;
  const lang = isLang(input.lang) ? input.lang : DEFAULT_LANG;
  const flow: Flow = input.flow === "checkout" ? "checkout" : input.flow === "pay" ? "pay" : "charge";

  // Nothing is chosen for the user — EXCEPT when there is nothing to choose:
  // a run with a single rail has it selected from the start, which is what
  // lets `applicableSteps` drop the picker entirely. A stale name (a rail
  // dropped between requests) falls back the same way rather than to some
  // other rail's settings.
  const soleProvider = providers.length === 1 ? providers[0]!.name : null;
  const providerName =
    typeof input.provider === "string" && providers.some((p) => p.name === input.provider) ? input.provider : soleProvider;
  const provider = providerName ? noa.provider(providerName) : null;

  const currencies = currenciesFor(provider);
  const currency = typeof input.currency === "string" && currencies.includes(input.currency) ? input.currency : currencies[0]!;

  const methods = methodsFor(provider, currency);
  const method = typeof input.method === "string" && methods.includes(input.method as Method) ? (input.method as Method) : methods[0]!;

  const amount = typeof input.amount === "number" && Number.isFinite(input.amount) ? input.amount : null;
  const step = ([...CHARGE_STEPS, ...PAY_STEPS] as readonly string[]).includes(String(input.step)) ? (input.step as Step) : "provider";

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

/** The system's `.card-kicker`: 10px, 0.1em, uppercase, in the accent. */
const SECTION_TITLE =
  "font-size:12px;color:var(--pg-green-ink);text-transform:uppercase;letter-spacing:.14em;margin:0 0 12px";

/**
 * Currencies a total is quoted ACROSS, beyond the one it's listed in.
 *
 * A price only means something next to the money the reader actually holds,
 * so every total says what it is in USDC and in each of the local
 * currencies, and never repeats the one it's already denominated in.
 *
 * USD is deliberately NOT here: a USDC leg is already within a fraction of a
 * cent of it, and "≈ 17.35 USDC · ≈ $17.35" spends a line on the same
 * number twice.
 */
const QUOTE_CURRENCIES = [FiatCurrency.ARS, FiatCurrency.BRL] as const;
/** Everything the rate book holds — the quoted currencies plus the one the USDC rail prices in. */
const RATE_CURRENCIES = [FiatCurrency.ARS, FiatCurrency.BRL, FiatCurrency.USD] as const;
const QUOTE_ASSET = "USDC";
/** How long a snapshot is served before the next request triggers a refresh. */
const RATE_TTL_MS = 60_000;

/**
 * ONE rate book for the whole process.
 *
 * Every screen quotes the same total in the same three currencies, so
 * pricing them per render meant a CoinGecko call per currency per screen
 * per language switch — three round trips to redraw a line that hadn't
 * changed, and a rate limit waiting at the end of it. The oracle is asked
 * once per {@link RATE_TTL_MS} instead, and every render reads the snapshot:
 * the checkout, the amount step and the payment screen are then guaranteed
 * to agree with each other, which per-render quoting never was.
 *
 * `perUsdc[c]` is fiat units per 1 USDC. A stablecoin is the hop because it
 * turns N² currency pairs into N rates, and it's the same
 * `oracle.getRate(asset, currency)` call `noa.quoteCrypto` prices a real
 * charge with — this is a cache in front of the SDK, not a second source.
 */
interface RateBook {
  /** Fiat per 1 USDC, by ISO code. A currency is absent when it has never priced. */
  perUsdc: Partial<Record<string, number>>;
  /** When this snapshot was taken. `0` means "never" — nothing has priced yet. */
  fetchedAt: number;
}

let rateBook: RateBook = { perUsdc: {}, fetchedAt: 0 };
/** The refresh currently in flight, so ten concurrent renders share one. */
let rateRefresh: Promise<RateBook> | null = null;

async function refreshRates(): Promise<RateBook> {
  const legs = await Promise.all(
    RATE_CURRENCIES.map(async (currency) => {
      try {
        return [currency, await noa.oracle.getRate(QUOTE_ASSET, currency)] as const;
      } catch {
        // A currency that failed keeps its LAST GOOD rate rather than
        // disappearing: a stale peso is far closer to the truth than no
        // peso, and CoinGecko rate-limits anonymous callers often enough
        // that dropping the line on one bad response would make the whole
        // feature flicker.
        return [currency, rateBook.perUsdc[currency]] as const;
      }
    }),
  );
  const perUsdc: RateBook["perUsdc"] = {};
  for (const [currency, rate] of legs) if (typeof rate === "number") perUsdc[currency] = rate;
  // An entirely failed refresh doesn't stamp itself as fresh — otherwise
  // one rate-limited minute would silence the quote for the next one too.
  rateBook = { perUsdc, fetchedAt: Object.keys(perUsdc).length > 0 ? Date.now() : rateBook.fetchedAt };
  return rateBook;
}

/** The current book, refreshing it first if it has aged out. Never throws. */
async function rates(): Promise<RateBook> {
  if (Date.now() - rateBook.fetchedAt < RATE_TTL_MS) return rateBook;
  rateRefresh ??= refreshRates().finally(() => {
    rateRefresh = null;
  });
  return rateRefresh.catch(() => rateBook);
}

/**
 * The "≈ 12,34 USDC · ≈ R$ 65,20" line under a fiat total, off the shared
 * book above — so it costs nothing to render and every screen shows the
 * same numbers.
 *
 * The line is allowed to come back empty: a checkout that can't render
 * because a nice-to-have line didn't load would be a worse demo than one
 * without the line, and a currency the book has no rate for simply drops
 * out rather than taking the others with it.
 */
async function quoteLine(currency: string, amount: number, lang: Lang): Promise<string> {
  const empty = `<div class="quote" id="quoteLine"></div>`;
  if (!Number.isFinite(amount) || amount <= 0) return empty;

  const book = await rates();
  const base = book.perUsdc[currency];
  if (!base) return empty;

  const inUsdc = amount / base;
  const legs = [`≈ ${inUsdc.toFixed(2)} ${QUOTE_ASSET}`];
  for (const target of QUOTE_CURRENCIES) {
    if (target === currency) continue;
    const rate = book.perUsdc[target];
    if (rate) legs.push(`≈ ${formatFiat(inUsdc * rate, target)}`);
  }

  return `<div class="quote" id="quoteLine">${escapeHtml(legs.join(" · "))} <span class="quote-note">${escapeHtml(t(lang, "rateNote"))}</span></div>`;
}

// --- shared pieces ---------------------------------------------------------

function providerCards(state: ViewState, onPick: string): string {
  const cards = providers
    .map((provider) => {
      const card = renderToStaticMarkup(
        <PaymentMethodCard
          iconLabel={initials(provider.name)}
          iconBg="var(--pg-band)"
          logoUrl={provider.logoUrl}
          logoFills={logoFillsCircle(provider.logoUrl)}
          title={providerLabel(provider.name, state.lang)}
          subtitle={providerSubtitle(provider, state.lang)}
          selected={provider.name === state.provider}
          radioColor={provider.name === state.provider ? "var(--pg-green-edge)" : "var(--noa-radio)"}
          // Fee column intentionally not rendered — the published rates
          // still live in RAIL_FEE/feeLabelFor, so putting it back is
          // passing these two props again.
          // feeLabel={feeLabelFor(provider.name, provider.name === state.provider ? state.method : undefined)}
          // feeCaption={t(state.lang, "feeCaption")}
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
        badgeColor="var(--pg-faint)"
      />,
    ),
  ).join("");

  return `<div class="stack">${cards}${disabled}</div>`;
}

const METHOD_LABEL_KEY: Record<Method, string> = { link: "methodLink", qr: "methodQr", transfer: "methodTransfer" };
const METHOD_HINT_KEY: Record<Method, string> = { link: "methodLinkHint", qr: "methodQrHint", transfer: "methodTransferHint" };

function methodRows(state: ViewState, onPick: string): string {
  const provider = state.provider ? noa.provider(state.provider) : null;
  const rows = methodsFor(provider, state.currency)
    .map((method) => {
      const row = renderToStaticMarkup(
        <PaymentOptionRow
          label={t(state.lang, METHOD_LABEL_KEY[method])}
          description={t(state.lang, METHOD_HINT_KEY[method])}
          selected={method === state.method}
          radioColor={method === state.method ? "var(--pg-green-edge)" : "var(--noa-radio)"}
          dotColor="var(--pg-green-edge)"
        />,
      );
      return `<div class="pickable" onclick="${onPick}('method','${method}')">${row}</div>`;
    })
    .join("");
  return `<div class="stack">${rows}</div>`;
}

function currencyRows(state: ViewState, onPick: string): string {
  const rows = currenciesFor(state.provider ? noa.provider(state.provider) : null)
    .map((currency) => {
      const row = renderToStaticMarkup(
        <PaymentOptionRow
          label={`${CURRENCY_NAME[state.lang][currency] ?? currency} (${currency})`}
          selected={currency === state.currency}
          radioColor={currency === state.currency ? "var(--pg-green-edge)" : "var(--noa-radio)"}
          dotColor="var(--pg-green-edge)"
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

/**
 * How the SDK's own rows are labelled and worded for this reader.
 *
 * `providerLabel` is the important one: a payment's `provider` is the
 * config key this demo registered the rail under — `"mercadopago-br"` — and
 * the payer has never seen that string in their life. The picker already
 * knows it as "Mercado Pago Brasil"; this hands the mapper the same
 * function so the receipt agrees with the card the payer clicked.
 */
const rowOptions = (lang: Lang) => ({
  locale: lang,
  providerLabel: (name: string) => providerLabel(name, lang),
  copyLabel: t(lang, "copy"),
});

/** Chain and network ids come off the wire lowercase; nobody writes "stellar". */
const NETWORK_NAME: Record<string, string> = { stellar: "Stellar" };

/** Every copyable row carries the reader's own word for "copy". */
const localizeRows = (rows: DetailRowProps[], lang: Lang): DetailRowProps[] =>
  rows.map((row) => (row.copyable ? { copyLabel: t(lang, "copy"), ...row } : row));

/**
 * The payment itself: QR / link / deposit instructions, live status, details.
 * Shared by both flows.
 *
 * `layout` is what the two callers disagree on. On its own screen this is a
 * desktop-width two-column form (details beside the QR, the checkout button
 * spanning both); dropped into the storefront's right-hand column it's
 * already half a page wide, so there it stays stacked.
 */
function renderPayment(order: DemoOrder, status: PaymentState | null, lang: Lang, layout: "stacked" | "split" = "split"): string {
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
          ...paymentToDetailRows({ ...payment, status: "approved" }, rowOptions(lang)),
        ]}
        locale={lang}
      />,
    );
    return `${receipt}<button class="ghost" onclick="reset()">${t(lang, "startOver")}</button>`;
  }

  // For a USDC charge the exact amount and the memo are the two things that
  // decide whether the transfer can be credited at all, so they lead the
  // detail rows rather than being buried under the payment's own metadata.
  const depositRows: DetailRowProps[] = usdc && payment.deposit
    ? [
        { label: t(lang, "sendExactly"), value: `${payment.deposit.amount} ${payment.deposit.asset}`, copyable: true },
        { label: t(lang, "toAddress"), value: payment.deposit.accountNumber ?? "", copyable: true },
        // The one field that decides whether the money can be credited at
        // all: a transfer without this memo settles on-chain and belongs to
        // no order. It's flagged ON THE ROW rather than explained in a
        // paragraph underneath, where it was being read after the mistake.
        { label: t(lang, "memoRequired"), value: payment.deposit.reference ?? "", copyable: true, warn: true },
        { label: t(lang, "networkLabel"), value: NETWORK_NAME[payment.deposit.network ?? ""] ?? payment.deposit.network ?? "" },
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
      layout={layout}
      title={t(lang, usdc ? "sendUsdcTitle" : "scanTitle")}
      amount={formatFiat(payment.amount, payment.currency)}
      statusLabel={t(lang, STATUS_LABEL_KEY[state] ?? "waiting")}
      // Nothing has gone wrong while a payment is pending, so it gets the
      // monochrome spinner rather than a colour that reads as a warning.
      statusBusy={state === "pending"}
      statusColor={statusColor(state)}
      qr={payment.qrImage ? { src: payment.qrImage } : undefined}
      qrIsPaymentLink={payment.synthesizedQr && !usdc}
      paymentLink={payment.link}
      rows={[...localizeRows(depositRows, lang), ...paymentToDetailRows({ ...payment, status: state }, rowOptions(lang))]}
      // In the wide layout the value column has room, so ids show as much of
      // themselves as fits rather than being cut to a fixed `abc123…def456`.
      fitValues={layout === "split"}
    />,
  );

  // Only ever offered for a rail with no credentials behind it: there is no
  // way to fake a payment on a real account, sandbox or otherwise, and none
  // at all on the real chain.
  const simulate = isMockBacked(order.provider)
    ? `<div class="note">
         <button class="ghost" onclick="simulate()">${t(lang, "simulate")}</button>
         <p>${t(lang, "simulateHint")}</p>
       </div>`
    : "";

  return `${view}${simulate}<button class="ghost" onclick="reset()">${t(lang, "startOver")}</button>`;
}

// --- the charge flow (classic wizard) --------------------------------------

/**
 * The wizard chrome: back button, step counter, progress dots, title.
 *
 * The dots count only the steps this rail actually asks for, so a
 * single-currency link-only rail shows two dots rather than four with two
 * that can never be reached — and a flow that came down to ONE question
 * drops the counter and the dots altogether, since "step 1 of 1" is a
 * progress bar for a journey nobody is on.
 */
function wizardShell(state: ViewState, body: string): string {
  const steps = applicableSteps(state);
  const index = Math.max(0, steps.indexOf(state.step));
  const stepped = steps.length > 1;
  const back = stepped && index > 0 ? `<button class="back" onclick="back()">${t(state.lang, "back")}</button>` : "<span></span>";
  const counter = stepped
    ? `<span class="counter">${t(state.lang, "step")} ${index + 1} ${t(state.lang, "of")} ${steps.length}</span>`
    : "";
  const dots = stepped
    ? `<div class="dots">${steps.map((_, i) => `<span class="dot${i === index ? " active" : ""}"></span>`).join("")}</div>`
    : "";

  return `<div class="card">
    <div class="card-head">
      ${back}
      ${counter}
    </div>
    ${dots}
    <h1>${t(state.lang, state.flow === "pay" ? "flowPay" : "flowCharge")}</h1>
    <p class="sub">${t(state.lang, state.flow === "pay" ? "subtitlePay" : "subtitleCharge")}</p>
    <div class="step-label">${t(state.lang, STEP_LABEL_KEY[state.step])}</div>
    ${body}
  </div>`;
}

async function renderAmountStep(state: ViewState): Promise<string> {
  const lang = state.lang;
  // Prefilled with the same figure the checkout charges, so both flows agree.
  const value = state.amount ?? cartTotal(state.currency);
  const error = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";
  const usdc = isUsdc(state.provider ?? "");

  return `<label class="field-label">${t(lang, "amountLabel")} (${state.currency})</label>
    <input id="amount" type="number" min="0" step="0.01" value="${value}" class="input" />
    ${usdc ? "" : `<label class="field-label" style="margin-top:16px">${t(lang, "emailLabel")}</label>
    <input id="email" type="email" value="${escapeHtml(state.email)}" placeholder="${t(lang, "emailPlaceholder")}" class="input" />`}
    ${await quoteLine(state.currency, Number(value), lang)}
    ${error}
    <button id="payBtn" onclick="charge()" class="btn btn-primary btn-block" style="margin-top:22.4px">${t(lang, "chargeNow")}</button>`;
}

/**
 * The payer's flow: the same picker screens the merchant sees, and then the
 * payment itself.
 *
 * There is no step after the last choice — see {@link PAY_STEPS}. Picking
 * the method IS the submit: `pick` notices the wizard has run out of
 * questions and creates the charge, so the payer lands on the QR/link
 * instead of on a button that promises one.
 */
async function renderPayFlow(state: ViewState): Promise<string> {
  const order = state.reference ? orders.get(state.reference) : undefined;
  if (order) {
    return `<div class="card card--payment">${renderPayment(order, await readStatus(order).catch(() => null), state.lang)}</div>`;
  }
  switch (state.step) {
    case "currency":
      return wizardShell(state, currencyRows(state, "pick"));
    case "method":
      return wizardShell(state, methodRows(state, "pick"));
    default:
      return wizardShell(state, providerCards(state, "pick"));
  }
}

async function renderChargeFlow(state: ViewState): Promise<string> {
  const order = state.reference ? orders.get(state.reference) : undefined;
  if (order) {
    return `<div class="card card--payment">${renderPayment(order, await readStatus(order).catch(() => null), state.lang)}</div>`;
  }

  switch (state.step) {
    case "currency":
      return wizardShell(state, currencyRows(state, "pick"));
    case "method":
      return wizardShell(state, methodRows(state, "pick"));
    case "amount":
      return wizardShell(state, await renderAmountStep(state));
    default:
      return wizardShell(state, providerCards(state, "pick"));
  }
}

// --- the checkout flow (storefront) ----------------------------------------

async function renderOrderColumn(currency: string, lang: Lang): Promise<string> {
  const rows = cartFor(currency)
    .map((item) =>
      renderToStaticMarkup(
        <CartItemRow
          name={item.name[lang]}
          qty={item.qty}
          qtyLabel={t(lang, "qtyLabel")}
          imageUrl={item.imageUrl}
          price={formatFiat(item.price * item.qty, currency)}
        />,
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
    ${await quoteLine(currency, total, lang)}
  </section>`;
}

function renderCheckoutColumn(state: ViewState): string {
  const lang = state.lang;
  const error = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";
  const currencies = currenciesFor(state.provider ? noa.provider(state.provider) : null);
  const currencyPicker = currencies.length > 1
    ? `<h2 style="${SECTION_TITLE};margin-top:24px">${t(lang, "stepCurrency")}</h2>${currencyRows(state, "set")}`
    : "";
  // Same rule as the wizard: a list of one isn't a choice. With a single
  // rail configured the storefront just shows how to pay on it.
  const providerPicker = providers.length > 1 || DISABLED_PROVIDER_EXAMPLES.length > 0
    ? `<h2 style="${SECTION_TITLE}">${t(lang, "payWith")}</h2>${providerCards(state, "set")}`
    : "";
  const methodPicker = methodsFor(state.provider ? noa.provider(state.provider) : null, state.currency).length > 1
    ? `<h2 style="${SECTION_TITLE};margin-top:24px">${t(lang, "howToPay")}</h2>${methodRows(state, "set")}`
    : "";

  return `<section class="col col--pay">
    ${providerPicker}
    ${currencyPicker}
    ${methodPicker}

    <label class="field-label" style="margin-top:24px">${t(lang, "emailLabel")}</label>
    <input id="email" type="email" value="${escapeHtml(state.email)}" placeholder="${t(lang, "emailPlaceholder")}" class="input" style="margin-bottom:16.8px" />

    ${error}
    <button id="payBtn" onclick="charge()" class="btn btn-primary btn-block">${t(lang, "payNow")} ${formatFiat(cartTotal(state.currency), state.currency)}</button>
  </section>`;
}

async function renderCheckoutFlow(state: ViewState): Promise<string> {
  const order = state.reference ? orders.get(state.reference) : undefined;
  const currency = order ? order.payment.currency : state.currency;
  const right = order
    ? `<section class="col col--pay">${renderPayment(order, await readStatus(order).catch(() => null), state.lang, "stacked")}</section>`
    : renderCheckoutColumn(state);
  return `${await renderOrderColumn(currency, state.lang)}${right}`;
}

/** The whole view for a given state. */
async function renderView(state: ViewState): Promise<string> {
  if (state.flow === "checkout") return renderCheckoutFlow(state);
  if (state.flow === "pay") return renderPayFlow(state);
  return renderChargeFlow(state);
}

/** Every action answers with the state it settled on, so the client just mirrors it. */
async function reply(state: ViewState): Promise<{ html: string; state: ViewState }> {
  return { html: await renderView(state), state };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Create the payment and land on it. The one call the whole demo exists to
 * show, shared by every flow that reaches it — the merchant's "create the
 * charge" button, the storefront's "Pay $X", and the payer flow's last
 * pick, which submits itself.
 */
async function createOrder(state: ViewState, amount: number): Promise<{ html: string; state: ViewState }> {
  const lang = state.lang;
  // "No rail chosen" is a real state a request can arrive in — the wizard
  // just can't reach it, since its first step is the picker (or the rail was
  // filled in for the user because there's only one).
  if (!state.provider) return reply({ ...state, error: t(lang, "providerRequired") });
  const provider = noa.provider(state.provider);
  const email = state.email.trim();

  if (!Number.isFinite(amount) || amount <= 0) {
    return reply({ ...state, error: t(lang, "amountRequired") });
  }
  // The email is OPTIONAL on every rail. Mercado Pago needs some payer
  // address for a PIX charge, and each account carries a `defaultPayerEmail`
  // for exactly that, so leaving the field blank is a supported choice
  // rather than a validation to fail on.

  const flowKey = state.flow === "checkout" ? "flowCheckout" : state.flow === "pay" ? "flowPay" : "flowCharge";
  try {
    const payment = await noa.createPayment({
      provider: provider.name,
      amount,
      currency: state.currency,
      method: state.method,
      description: `${t(lang, "brand")} — ${t(lang, flowKey)}`,
      payer: email ? { email } : undefined,
    });
    orders.set(payment.reference, { payment, provider: provider.name, email });
    console.log(`payment created [${provider.name}] ${payment.reference} → ${payment.method} ${payment.link ?? payment.deposit?.amount ?? ""}`);
    return reply({ ...state, reference: payment.reference, error: undefined });
  } catch (error) {
    console.error("createPayment failed:", error);
    return reply({ ...state, error: String((error as Error).message ?? error) });
  }
}

/** The payer pays the cart; the merchant names their own figure. */
const amountFor = (state: ViewState): number =>
  state.flow === "charge" ? Number(state.amount) : cartTotal(state.currency);

const actions: Record<string, (payload: Record<string, unknown>) => Promise<unknown>> = {
  /**
   * Re-render as-is — language, theme.
   *
   * Deliberately preserves the whole state, payment included: switching
   * language while a QR is on screen re-renders that QR in the new language
   * rather than throwing away the charge behind it. Starting over is what
   * `flow` and the "start over" button are for.
   */
  view: async (payload) => reply(parseState(payload)),

  /**
   * Switch flow. Always starts clean: a half-finished wizard doesn't mean
   * anything on the checkout screen, and vice versa.
   *
   * The payer flow can land with nothing left to ask (one rail, one
   * currency, one method), and in that case the "wizard" is the payment
   * itself — so it's created here rather than showing a screen whose only
   * content is a button.
   */
  flow: async (payload) => {
    const previous = parseState(payload);
    // Start over means START OVER. Only the language and the flow survive:
    // re-parsing from those two alone is what puts the rail, the currency,
    // the method and the amount back to unchosen, so the card someone
    // picked last time isn't still sitting there selected on a fresh run.
    const state = parseState({ lang: previous.lang, flow: previous.flow });
    if (state.flow === "pay" && applicableSteps(state).length === 0) return createOrder(state, amountFor(state));
    return reply(state);
  },

  /**
   * Wizard flows: apply a choice, then advance to the next step that has a
   * question — or, in the payer flow, straight to the payment when there
   * isn't one. The merchant flow always has `amount` left to ask.
   */
  pick: async (payload) => {
    const field = String(payload.field ?? "");
    const value = payload.value;
    const state = parseState({ ...payload, [field]: value });
    const next = nextStep(state);
    if (!next && state.flow === "pay") return createOrder({ ...state, error: undefined }, amountFor(state));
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

  /**
   * Re-price the amount on screen, on demand.
   *
   * Its own endpoint because the client only asks once the figure has SAT
   * STILL for a few seconds: quoting every keystroke would spend a CoinGecko
   * call per digit typed, for a number the payer is still in the middle of
   * writing.
   */
  quote: async (payload) => {
    const state = parseState(payload);
    return { html: await quoteLine(state.currency, Number(state.amount), state.lang) };
  },

  /** Create the payment — the merchant's button, and the storefront's. */
  charge: async (payload) => {
    const state = parseState(payload);
    return createOrder(state, amountFor(state));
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
          : `"${order.provider}" is backed by a real account — payments there can only be made for real.`,
      );
    }

    if (isUsdc(order.provider)) {
      usdcMock.pay(order.payment.reference, order.payment.deposit?.amount ?? "0");
    } else if (isMacro(order.provider)) {
      macroMock.pay(order.payment.id);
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
  if (req.method === "GET" && url.pathname.startsWith("/assets/product/")) {
    serveAsset(res, PRODUCTS_DIR, url.pathname);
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

/**
 * Nothing pre-selected: the first screen is the picker, with no rail chosen
 * — unless there's only one, which `parseState` fills in and
 * `applicableSteps` then skips past.
 */
const INITIAL_STATE: ViewState = parseState({ flow: "charge", lang: DEFAULT_LANG, step: "provider" });
const INITIAL_VIEW = await renderView(INITIAL_STATE);

/** Inline SVG, not emoji — an emoji renders as a different glyph on every platform and can't take the page's colors. */
const ICON_SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.3A8.6 8.6 0 0 1 9.7 3.5a8.6 8.6 0 1 0 10.8 10.8Z"/></svg>`;
const ICON_CHEVRON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
const ICON_FLOWS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></svg>`;
const ICON_CHARGE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5.5" width="19" height="13" rx="3"/><path d="M2.5 10h19M6 14.5h3"/></svg>`;
const ICON_CARD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M2.5 9.5h19M6 15h4"/></svg>`;
const ICON_STORE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5V19a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19V9.5"/><path d="M3 6.5 4.6 3.5h14.8L21 6.5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z"/></svg>`;
const ICON_CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5 10-11"/></svg>`;

const LANG_JSON = JSON.stringify(
  (["en", "es", "pt"] as Lang[]).map((lang) => ({
    code: lang,
    name: t(lang, "langName"),
    flag: LANG_FLAG[lang],
    creating: t(lang, "creating"),
    flowCharge: t(lang, "flowCharge"),
    flowChargeHint: t(lang, "flowChargeHint"),
    flowPay: t(lang, "flowPay"),
    flowPayHint: t(lang, "flowPayHint"),
    flowCheckout: t(lang, "flowCheckout"),
    flowCheckoutHint: t(lang, "flowCheckoutHint"),
    chooseFlow: t(lang, "chooseFlow"),
    preparing: t(lang, "preparing"),
    quoting: t(lang, "quoting"),
    copied: t(lang, "copied"),
  })),
);

const PAGE = /* html */ `<!doctype html>
<html lang="${DEFAULT_LANG}" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>NOA Pay — demo</title>
<style>
  /* =====================================================================
     Tokens lifted verbatim from "NOAPAY Landing v3.dc.html" — its own
     --pg-* theme objects, which OVERRIDE the nocturne.css defaults the
     design system ships: the landing sets its own palette and swaps Inter
     for Poppins. Both themes below are the landing's, not derived.
     ===================================================================== */
  @import url('https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap');

  *, *::before, *::after { box-sizing: border-box; }

  :root {
    /* light */
    --pg-bg: #f6f6f7;
    --pg-surface: #ffffff;
    --pg-border: #e3e3e6;
    --pg-text: #18181b;
    --pg-muted: #5c5c63;
    --pg-faint: #8a8a92;
    --pg-accent: #18181b;
    --pg-accent-text: #18181b;
    --pg-accent-soft: #f0f0f1;
    --pg-code: #f4f4f5;
    --pg-band: #18181b;
    --pg-selection-bg: #d4d4d8;
    --pg-selection-fg: #18181b;

    /* The landing's one chromatic note: a mint green for hovers, icons and
       "done" states, in three steps. Theme-independent. */
    --pg-green: #7fd6a2;
    --pg-green-edge: #5fae83;
    --pg-green-ink: #3f8d63;
    --pg-green-wash: rgba(127, 214, 162, 0.12);
    --pg-green-wash-soft: rgba(127, 214, 162, 0.07);

    /* One measure for the header and the panel under it, so the two always
       line up. Wide enough that a two-column payment form and a storefront
       get most of the screen; not so wide that a line of copy runs away. */
    --pg-max: 1160px;

    --pg-radius: 8px;        /* buttons, pills, code */
    --pg-radius-card: 14px;  /* cards and panels */
    --pg-shadow: 0 1px 2px rgba(0,0,0,0.06), 0 10px 24px -18px rgba(0,0,0,0.45);
    --pg-shadow-hover: 0 1px 2px rgba(0,0,0,0.07), 0 22px 42px -24px rgba(0,0,0,0.55);
    --pg-font: "Poppins", system-ui, sans-serif;

    /* The React kit reads these — one font and one radius scale for the
       chrome AND the SDK components inside it. */
    --noa-font: var(--pg-font);
    --noa-radius-sm: var(--pg-radius);
    --noa-radius-md: var(--pg-radius);
    --noa-radius-lg: var(--pg-radius-card);
    --noa-radius-xl: var(--pg-radius-card);
    --noa-fg: var(--pg-text);
    --noa-muted: var(--pg-muted);
    --noa-panel: var(--pg-surface);
    --noa-bg-soft: var(--pg-code);
    --noa-border: var(--pg-border);
    --noa-surface-alt: var(--pg-accent-soft);
    --noa-radio: var(--pg-border);
    --noa-button-bg: var(--pg-accent);
    --noa-button-fg: var(--pg-surface);
    /* The kit's one alarm colour, used by DetailRow's 'warn' rows. Amber
       is reserved for THIS — a field that breaks the payment if it's
       skipped — which is why a pending status doesn't get to use it. */
    --noa-warning: #B45309;
    --noa-warning-wash: rgba(245, 158, 11, 0.14);
  }

  html[data-theme="dark"] {
    --pg-bg: #131315;
    --pg-surface: #1c1c1f;
    --pg-border: #33333a;
    --pg-text: #ededee;
    --pg-muted: #9d9da5;
    --pg-faint: #75757d;
    --pg-accent: #d4d4d8;
    --pg-accent-text: #f4f4f5;
    --pg-accent-soft: rgba(244, 244, 245, 0.08);
    --pg-code: #171719;
    --pg-band: #232326;
    --noa-button-fg: #18181b;
    /* #B45309 is a dark amber for white paper; on a near-black panel it
       reads as brown. Same role, lifted to where it's legible. */
    --noa-warning: #F0B429;
    --noa-warning-wash: rgba(240, 180, 41, 0.13);
  }

  body {
    margin: 0; background: var(--pg-bg); color: var(--pg-text);
    font-family: var(--pg-font); font-size: 14px; line-height: 1.6;
    min-height: 100vh; padding: clamp(18px, 3vw, 28px) clamp(20px, 4vw, 40px) 96px;
    transition: background 260ms ease, color 260ms ease;
    -webkit-font-smoothing: antialiased;
  }
  h1, h2, h3, h4, button, input, select { font-family: var(--pg-font); }
  :focus { outline: none; }
  :focus-visible { outline: 2px solid #71717a; outline-offset: 2px; }
  ::selection { background: var(--pg-selection-bg); color: var(--pg-selection-fg); }
  img { display: block; max-width: 100%; }

  header {
    max-width: var(--pg-max); margin: 0 auto 24px; display: flex; align-items: center;
    justify-content: space-between; gap: 20px; flex-wrap: wrap;
  }
  /* The wordmark: the brand glyph IS the O of NOAPAY, set between the N and
     the APAY at cap height. One SVG serves both themes because it paints
     with currentColor. */
  .brand {
    display: flex; align-items: center; gap: 0.42em; font-weight: 600;
    letter-spacing: 0.08em; font-size: 18px; line-height: 1; color: var(--pg-text);
  }
  .brand .word { display: inline-flex; align-items: center; }
  /* Sized in em units, at Poppins' cap height — the mark stands in for the O of
     NOA, so it has to match the capitals around it rather than a fixed pixel
     size that drifts the moment the font size changes. */
  /* The mark ships as flat near-white / near-black artwork, which next to
     Poppins at 600 reads a shade washed out. 'saturate' on top of a small
     contrast push is what puts the colour back without touching the files. */
  .brand img {
    width: 0.78em; height: 0.78em; margin: 0 0.06em;
    filter: saturate(1.6) contrast(1.18);
  }
  /* Two files, not one tinted asset: the mark carries its own light and dark
     artwork, so each theme shows the one drawn for it. */
  .brand .on-dark { display: none; }
  html[data-theme="dark"] .brand .on-dark { display: block; }
  html[data-theme="dark"] .brand .on-light { display: none; }
  .brand .sep { color: var(--pg-border); font-weight: 400; }
  /* "Demo" is a status, not a footnote — it takes the accent as a pill
     instead of receding into the faintest grey on the page. */
  .brand .demo {
    color: var(--pg-green-ink); font-weight: 500; font-size: 0.62em; letter-spacing: 0.14em;
    text-transform: uppercase; padding: 0.28em 0.7em; border-radius: 999px;
    background: var(--pg-green-wash); border: 1px solid var(--pg-green-edge);
    line-height: 1;
  }
  .tools { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }

  /* Both chrome controls: 34px tall, transparent, hairline border, taking
     the accent on hover. The language one is wider by its padding only —
     the heights are identical. */
  .iconbtn {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    min-width: 34px; height: 34px; padding: 0 10px;
    border-radius: 999px; background: transparent; border: 1px solid var(--pg-border);
    color: var(--pg-muted); font-size: 12px; letter-spacing: 0.06em; cursor: pointer;
    font-family: var(--pg-font);
    transition: border-color 180ms ease, color 180ms ease;
  }
  .iconbtn:hover { border-color: var(--pg-accent); color: var(--pg-accent); }
  .iconbtn.square { width: 34px; padding: 0; }
  .iconbtn svg { width: 16px; height: 16px; display: block; }
  .iconbtn img { width: 18px; height: 13px; border-radius: 2px; }
  .iconbtn .chev { width: 12px; height: 12px; opacity: 0.7; }

  .menu { position: relative; }
  .menu ul {
    position: absolute; right: 0; top: calc(100% + 8px); margin: 0; padding: 6px; list-style: none;
    background: var(--pg-surface); border: 1px solid var(--pg-border); border-radius: var(--pg-radius-card);
    box-shadow: var(--pg-shadow); display: none; z-index: 30; min-width: 176px;
  }
  .menu.open ul { display: block; }
  .menu li {
    display: flex; align-items: center; gap: 10px; padding: 9px 11px; border-radius: var(--pg-radius);
    font-size: 13px; cursor: pointer; white-space: nowrap; color: var(--pg-muted);
    transition: background 160ms ease, color 160ms ease;
  }
  .menu li:hover { background: var(--pg-green-wash-soft); color: var(--pg-green-ink); }
  .menu li img { width: 18px; height: 13px; border-radius: 2px; }
  .menu li.active { color: var(--pg-green-ink); }

  main {
    max-width: var(--pg-max); margin: 0 auto; background: var(--pg-surface);
    border: 1px solid var(--pg-border); border-radius: var(--pg-radius-card);
    box-shadow: var(--pg-shadow); overflow: hidden;
    transition: max-width 260ms ease;
  }
  /* Three widths, one per kind of screen: a picker is a column of choices, a
     storefront and a payment form are both two-column layouts that want the
     page. */
  main.narrow { max-width: 560px; }
  #view { transition: opacity .18s ease, transform .18s ease; }
  #view.swap { opacity: 0; transform: translateY(6px); }
  /* 'stretch', not 'start': the order column carries its own background, and
     a column that stops short of its neighbour reads as a rendering bug
     rather than as "there was less to say on this side". */
  #view.checkout { display: grid; grid-template-columns: 1fr 1fr; align-items: stretch; }
  .col { padding: clamp(20px, 3vw, 26px); min-width: 0; }
  .col--order { background: var(--pg-code); border-right: 1px solid var(--pg-border); }
  @media (max-width: 900px) {
    #view.checkout { grid-template-columns: 1fr; }
    .col--order { border-right: none; border-bottom: 1px solid var(--pg-border); }
  }

  .card { padding: clamp(22px, 3.5vw, 30px); }
  /* The payment screen is a form, not a receipt slip: it gets the panel's
     full width so the details and the QR can sit side by side. */
  .card--payment { padding: clamp(22px, 3.5vw, 34px); }
  .card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .card-head:empty, .card-head:has(> span:only-child:empty) { margin-bottom: 0; }
  .card h1 {
    font-size: clamp(21px, 3vw, 26px); font-weight: 500; line-height: 1.15;
    margin: 0 0 6px; text-align: center; letter-spacing: -0.02em; text-wrap: balance;
  }
  .card .sub { color: var(--pg-muted); margin: 0 0 24px; font-size: 13px; line-height: 1.7; text-align: center; }
  .back {
    background: none; border: none; color: var(--pg-muted); font-size: 13px; cursor: pointer;
    padding: 0; font-family: var(--pg-font); transition: color 160ms ease;
  }
  .back:hover { color: var(--pg-green-ink); }
  .counter { font-size: 11.5px; color: var(--pg-faint); letter-spacing: 0.14em; }
  .dots { display: flex; gap: 6px; justify-content: center; margin-bottom: 20px; }
  .dot { width: 26px; height: 2px; border-radius: 999px; background: var(--pg-border); transition: background 240ms ease; }
  .dot.active { background: var(--pg-green-edge); }
  .step-label {
    font-size: 12px; color: var(--pg-green-ink); letter-spacing: 0.14em;
    text-transform: uppercase; margin-bottom: 12px;
  }

  .stack { display: flex; flex-direction: column; gap: 10px; }
  .rule { height: 1px; border: 0; background: var(--pg-border); margin: 18px 0 12px; }
  /* Selectable cards lift and take the green edge on hover — the landing's
     own card interaction. */
  .pickable {
    cursor: pointer; border-radius: var(--pg-radius-card);
    transition: transform 220ms ease, box-shadow 220ms ease;
  }
  .pickable:hover { transform: translateY(-3px); box-shadow: var(--pg-shadow-hover); }
  .pickable:active { transform: none; }
  .field-label { display: block; font-size: 12px; color: var(--pg-muted); margin-bottom: 6px; }

  /* The same total in the other three currencies. '.stale' is what a figure
     looks like while its replacement is in flight — dimmed, never blank, so
     the layout doesn't jump and the old number stays readable until the new
     one lands. */
  .quote {
    font-size: 11.5px; color: var(--pg-faint); text-align: right; margin-top: 10px;
    line-height: 1.7; min-height: 1.7em; transition: opacity 200ms ease;
  }
  .quote:empty { margin-top: 0; min-height: 0; }
  .quote.stale { opacity: 0.45; }
  .quote-note { opacity: 0.75; }

  .error { color: #c2536a; font-size: 12.5px; line-height: 1.65; margin: 12px 0 0; }

  /* Buttons — the landing's outlined shape: transparent, accent border, a
     mint wash and a 1px lift on hover. */
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    padding: 13px 22px; border-radius: var(--pg-radius);
    border: 1px solid var(--pg-accent); background: transparent; color: var(--pg-accent-text);
    font-family: var(--pg-font); font-size: 14px; line-height: 1.2; cursor: pointer;
    transition: background 180ms ease, border-color 180ms ease, transform 180ms ease;
  }
  .btn:hover:not(:disabled) {
    background: var(--pg-green-wash); border-color: var(--pg-green-edge); transform: translateY(-1px);
  }
  .btn:disabled { opacity: 0.6; cursor: default; transform: none; }
  .btn-block { width: 100%; margin-top: 6px; }
  .ghost {
    display: block; width: 100%; margin-top: 12px; padding: 11px 16px;
    border-radius: var(--pg-radius); border: 1px solid var(--pg-border);
    background: transparent; color: var(--pg-muted);
    font-family: var(--pg-font); font-size: 13px; cursor: pointer;
    transition: border-color 180ms ease, color 180ms ease;
  }
  .ghost:hover { border-color: var(--pg-green-edge); color: var(--pg-green-ink); }

  .input {
    width: 100%; min-height: 40px; padding: 11px 13px; font: inherit; font-size: 14px;
    font-family: var(--pg-font); color: var(--pg-text); caret-color: var(--pg-green-ink);
    background: var(--pg-surface); border: 1px solid var(--pg-border);
    border-radius: var(--pg-radius); outline: none;
    transition: border-color 180ms ease;
  }
  .input:hover { border-color: var(--pg-faint); }
  .input:focus { border-color: var(--pg-green-edge); }
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

  /* No spinner on a number field. The browser's own is a different control
     on every platform — a grey pair on Chrome, hidden until hover on
     Safari, nothing at all on mobile — so it can't be made to look like
     anything else on the page, and an amount is typed, not nudged. Both
     lines are needed: WebKit/Blink draw a pseudo-element, Firefox needs the
     field's own appearance reset. */
  .input[type="number"]::-webkit-outer-spin-button,
  .input[type="number"]::-webkit-inner-spin-button { -webkit-appearance: none; appearance: none; margin: 0; }
  .input[type="number"] { -moz-appearance: textfield; appearance: textfield; }

  .note {
    margin-top: 18px; padding: 14px; border: 1px solid var(--pg-border);
    border-radius: var(--pg-radius-card); background: var(--pg-code);
  }
  .note p { margin: 8px 0 0; font-size: 11.5px; color: var(--pg-faint); line-height: 1.65; }
  .note .ghost { margin-top: 0; }
  code.mono {
    display: block; margin-top: 12px; padding: 9px 11px; border-radius: var(--pg-radius);
    background: var(--pg-code); border: 1px solid var(--pg-border);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
    color: var(--pg-green-ink); overflow-x: auto;
  }

  /* Flow picker — the round button in the bottom-right corner. */
  .fab { position: fixed; right: 24px; bottom: 24px; z-index: 40; }
  .fab > button {
    width: 52px; height: 52px; border-radius: 999px;
    border: 1px solid var(--pg-accent); background: var(--pg-surface); color: var(--pg-accent-text);
    cursor: pointer; box-shadow: var(--pg-shadow);
    display: grid; place-items: center;
    transition: border-color 180ms ease, transform 180ms ease, background 180ms ease;
  }
  .fab > button:hover {
    transform: translateY(-2px); border-color: var(--pg-green-edge); background: var(--pg-green-wash);
  }
  .fab > button svg { width: 21px; height: 21px; }
  .fab ul {
    position: absolute; right: 0; bottom: calc(100% + 12px); margin: 0; padding: 6px; list-style: none;
    background: var(--pg-surface); border: 1px solid var(--pg-border);
    border-radius: var(--pg-radius-card); box-shadow: var(--pg-shadow); display: none; min-width: 252px;
  }
  .fab.open ul { display: block; }
  .fab .fab-title {
    font-size: 11px; color: var(--pg-faint); text-transform: uppercase;
    letter-spacing: 0.14em; padding: 9px 11px 6px;
  }
  .fab li {
    display: flex; align-items: flex-start; gap: 10px; padding: 11px; border-radius: var(--pg-radius);
    font-size: 13px; cursor: pointer; color: var(--pg-text);
    transition: background 160ms ease, color 160ms ease;
  }
  .fab li:hover { background: var(--pg-green-wash-soft); color: var(--pg-green-ink); }
  .fab li svg { width: 18px; height: 18px; color: var(--pg-faint); flex: none; margin-top: 1px; }
  .fab li.active { color: var(--pg-green-ink); }
  .fab li.active svg { color: var(--pg-green-ink); }
  .fab li small { display: block; font-size: 11px; color: var(--pg-faint); line-height: 1.5; }

  /* =====================================================================
     Interaction for the SDK components.
     ---------------------------------------------------------------------
     'noa-pay/react' styles itself inline (one file per component, no
     stylesheet to ship), and an inline style can't express ':hover'. So the
     components expose their state as classes and data attributes, and the
     page — this one, or any host — decides what hovering means. Everything
     below is the landing's own interaction language: a mint wash, a green
     edge, a 1px lift.
     ===================================================================== */

  /* Rail cards and option rows: the whole row is the hit target, so the
     whole row answers.

     Every background and border below is '!important' for one reason: the
     property it overrides is set INLINE by the component (that's how the kit
     ships with no stylesheet), and an inline declaration outranks any
     selector. This is the documented way to re-skin these. */
  .noa-method-card:not([data-noa-disabled]) { transition: background 180ms ease; }
  .pickable:hover .noa-method-card:not([data-noa-disabled]),
  .noa-method-card:not([data-noa-disabled]):hover { background: var(--pg-green-wash-soft) !important; }
  .noa-method-card[data-noa-selected] { background: var(--pg-green-wash) !important; }
  .noa-option-row:hover { border-color: var(--pg-green-edge) !important; background: var(--pg-green-wash-soft) !important; }
  .noa-option-row[data-noa-selected] { border-color: var(--pg-green-edge) !important; background: var(--pg-green-wash) !important; }

  /* The payment-link button and the receipt's print/share pair. */
  .noa-pay-link:hover:not([aria-disabled]) { transform: translateY(-1px); box-shadow: var(--pg-shadow-hover); filter: brightness(1.08); }
  .noa-pay-link:active:not([aria-disabled]) { transform: none; }
  .noa-btn:hover { filter: brightness(1.08); transform: translateY(-1px); }
  .noa-btn--soft:hover { filter: none; background: var(--pg-green-wash) !important; color: var(--pg-green-ink) !important; }
  .noa-btn:active { transform: none; }
  .noa-copy-code:hover { filter: brightness(1.06); }

  /* Copy buttons. The listener sets data-copied; these two rules are what
     make that visible — the clipboard swaps for a tick, in the accent, and
     '!important' because the hidden icon carries an inline display:none so
     that a page wiring up NO css still shows exactly one glyph. */
  .noa-copy:hover { color: var(--pg-green-ink) !important; background: var(--pg-green-wash) !important; }
  .noa-copy[data-copied] { color: var(--pg-green-ink) !important; }
  .noa-copy[data-copied] .noa-copy-idle { display: none !important; }
  .noa-copy[data-copied] .noa-copy-done { display: block !important; }

  /* Anything else clickable that isn't one of the above. */
  a:hover { text-decoration-color: var(--pg-green-edge); }
  [role="button"] { cursor: pointer; }

  /* The "copied" confirmation. A toast rather than only the tick, because
     the tick sits at the far right of a detail row and the eye is on the
     value that was just copied, not on the button. */
  .toast {
    position: fixed; left: 50%; bottom: 28px; transform: translate(-50%, 12px);
    display: flex; align-items: center; gap: 8px;
    padding: 9px 15px; border-radius: 999px;
    background: var(--pg-surface); border: 1px solid var(--pg-green-edge); color: var(--pg-green-ink);
    box-shadow: var(--pg-shadow); font-size: 12.5px; letter-spacing: 0.02em;
    opacity: 0; pointer-events: none; z-index: 60;
    transition: opacity 200ms ease, transform 200ms ease;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
  .toast svg { width: 14px; height: 14px; }

  /* --- responsive ----------------------------------------------------- */
  @media (max-width: 640px) {
    body { padding: 16px 14px 92px; }
    header { margin-bottom: 18px; gap: 12px; }
    .brand { font-size: 16px; }
    main.narrow { max-width: 100%; }
    .card, .card--payment { padding: 20px 16px; }
    .col { padding: 20px 16px; }
    .row2 { grid-template-columns: 1fr; }
    .fab { right: 14px; bottom: 14px; }
    .fab ul { min-width: min(252px, calc(100vw - 36px)); }
    .toast { bottom: 84px; }
  }
  @media (max-width: 380px) {
    .tools { width: 100%; justify-content: flex-end; }
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="word">N<img class="on-light" src="/assets/logo/noapay-black.png" alt="O" /><img class="on-dark" src="/assets/logo/noapay-white.png" alt="O" />A</span>
    <span>Pay</span>
    <span class="demo">Demo</span>
  </div>
  <div class="tools">
    <div class="menu" id="langMenu">
      <button class="iconbtn" onclick="toggleMenu(event,'langMenu')">
        <img id="langFlag" src="/assets/flag/${LANG_FLAG[DEFAULT_LANG]}.svg" alt="" /><span id="langName">${t(DEFAULT_LANG, "langName")}</span>
        <span class="chev">${ICON_CHEVRON}</span>
      </button>
      <ul id="langList"></ul>
    </div>
    <button class="iconbtn square" onclick="toggleTheme()" id="themeBtn" aria-label="Toggle theme">${ICON_MOON}</button>
  </div>
</header>

<main id="shell" class="narrow"><div id="view">${INITIAL_VIEW}</div></main>

<div class="fab" id="fab">
  <ul>
    <li class="fab-title" id="fabTitle" style="cursor:default">${t(DEFAULT_LANG, "chooseFlow")}</li>
    <li id="fabCharge" onclick="setFlow('charge')">${ICON_CHARGE}<span>${t(DEFAULT_LANG, "flowCharge")}<small>${t(DEFAULT_LANG, "flowChargeHint")}</small></span></li>
    <li id="fabPay" onclick="setFlow('pay')">${ICON_CARD}<span>${t(DEFAULT_LANG, "flowPay")}<small>${t(DEFAULT_LANG, "flowPayHint")}</small></span></li>
    <li id="fabCheckout" onclick="setFlow('checkout')">${ICON_STORE}<span>${t(DEFAULT_LANG, "flowCheckout")}<small>${t(DEFAULT_LANG, "flowCheckoutHint")}</small></span></li>
  </ul>
  <button onclick="toggleMenu(event,'fab')" aria-label="Switch flow">${ICON_FLOWS}</button>
</div>

<div class="toast" id="toast" role="status" aria-live="polite">${ICON_CHECK}<span id="toastText"></span></div>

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
      // A picker is one column of choices and stays narrow. A storefront and
      // a payment screen are both two-column layouts, so they get the page.
      shell.className = (state.flow === 'checkout' || state.reference) ? '' : 'narrow';
      bindInputs();
    }, 160);
  }

  /** The amount/email fields live inside the swapped markup, so they're re-bound after every paint. */
  function bindInputs() {
    cancelQuote();
    var email = document.getElementById('email');
    if (email) {
      email.value = state.email || '';
      email.addEventListener('input', function () { state.email = email.value; });
    }
    var amount = document.getElementById('amount');
    if (amount) {
      if (state.amount != null) amount.value = state.amount;
      amount.addEventListener('input', function () {
        state.amount = amount.value === '' ? null : Number(amount.value);
        scheduleQuote();
      });
    }
  }

  // --- the quote line ------------------------------------------------------
  //
  // Re-priced only once the amount has SAT STILL for QUOTE_DELAY. Typing
  // "17500" is five values, four of which nobody meant; quoting each would
  // spend four CoinGecko calls to render numbers that are gone before they
  // arrive. The old figure stays on screen, dimmed, until the new one lands.

  var QUOTE_DELAY = 3000;
  var quoteTimer = null;

  function cancelQuote() {
    if (quoteTimer) { clearTimeout(quoteTimer); quoteTimer = null; }
  }


  function scheduleQuote() {
    cancelQuote();
    var line = document.getElementById('quoteLine');
    if (line) line.classList.add('stale');
    quoteTimer = setTimeout(function () {
      quoteTimer = null;
      post('quote').then(function (r) {
        var el = document.getElementById('quoteLine');
        if (!el || !r || typeof r.html !== 'string') return;
        el.outerHTML = r.html;
      }).catch(function () {
        var el = document.getElementById('quoteLine');
        if (el) el.classList.remove('stale');
      });
    }, QUOTE_DELAY);
  }

  /**
   * Paint, and start polling if the answer came back with a payment on it.
   *
   * The payer flow's last pick creates the charge on the spot (there is no
   * confirmation step), so any action can be the one that lands on a
   * payment — not just the buttons that say so.
   */
  function landed(r) {
    if (r && r.state && r.state.reference) startPolling();
    paint(r);
  }

  function refresh() { post('view').then(paint); }
  function pick(field, value) { post('pick', { field: field, value: value }).then(landed); }
  function set(field, value) { post('set', { field: field, value: value }).then(paint); }
  function back() { stopPolling(); post('back').then(paint); }

  function charge() {
    var amount = document.getElementById('amount');
    if (amount) state.amount = amount.value === '' ? null : Number(amount.value);
    var email = document.getElementById('email');
    if (email) state.email = email.value;

    cancelQuote();
    var btn = document.getElementById('payBtn');
    if (btn) { btn.disabled = true; btn.textContent = lang().creating; }
    post('charge').then(landed).catch(function () { if (btn) btn.disabled = false; });
  }

  function reset() {
    stopPolling();
    post('flow').then(landed);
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
    cancelQuote();
    state.flow = flow;
    document.getElementById('fab').classList.remove('open');
    markActiveFlow();
    // 'flow', not 'view': switching flows is the one re-render that starts
    // over. 'view' now keeps the payment on screen, which is what makes the
    // language and theme switches non-destructive.
    post('flow').then(landed);
  }
  function markActiveFlow() {
    ['charge', 'pay', 'checkout'].forEach(function (f) {
      var el = document.getElementById('fab' + f.charAt(0).toUpperCase() + f.slice(1));
      if (el) el.classList.toggle('active', state.flow === f);
    });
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
    document.getElementById('fabTitle').textContent = l.chooseFlow;
    [['fabCharge', 'flowCharge', 'flowChargeHint'], ['fabPay', 'flowPay', 'flowPayHint'], ['fabCheckout', 'flowCheckout', 'flowCheckoutHint']]
      .forEach(function (row) {
        document.querySelector('#' + row[0] + ' span').innerHTML =
          l[row[1]] + '<small>' + l[row[2]] + '</small>';
      });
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
    // The design system is dark-first — its ground, surface and accent are
    // the dark roles, and the light ones are derived from the same ramps.
    // So dark is the default here too, and only an explicit choice (stored)
    // overrides it. The system preference isn't consulted: it would show
    // most visitors a theme the system doesn't actually specify.
    var saved = null;
    try { saved = localStorage.getItem('noa-theme'); } catch (e) {}
    applyTheme(saved ? saved === 'dark' : true);
  })();

  // --- copy / print / share ------------------------------------------------
  //
  // The buttons DetailRow and PaymentConfirmation render are plain markup
  // (this page is server-rendered, never hydrated), so one delegated
  // listener wires them all.

  var toastTimer = null;

  /** Confirm an action that leaves no trace of its own. */
  function toast(message) {
    var el = document.getElementById('toast');
    document.getElementById('toastText').textContent = message;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 1800);
  }

  /**
   * Copy, whatever the page is being served over.
   *
   * 'navigator.clipboard' only exists in a secure context — localhost counts,
   * but the same demo opened from a phone on the LAN (plain http over an IP)
   * doesn't, and a copy button that silently does nothing there is worse
   * than no button. The textarea is the fallback that still works.
   */
  function writeClipboard(value) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(value);
    return new Promise(function (resolve, reject) {
      var field = document.createElement('textarea');
      field.value = value;
      field.setAttribute('readonly', '');
      field.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(field);
      field.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(field);
      ok ? resolve() : reject(new Error('copy failed'));
    });
  }

  /** Tick on the button, toast under the page — the eye is on the value, not the icon. */
  function copyFrom(btn) {
    writeClipboard(btn.getAttribute('data-copy-value') || '').then(function () {
      btn.setAttribute('data-copied', '');
      if (btn.noaCopyTimer) clearTimeout(btn.noaCopyTimer);
      btn.noaCopyTimer = setTimeout(function () { btn.removeAttribute('data-copied'); }, 1800);
      toast(lang().copied);
    }).catch(function () {});
  }

  document.addEventListener('click', function (event) {
    var btn = event.target.closest ? event.target.closest('[data-noa-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-noa-action');
    if (action === 'copy') copyFrom(btn);
    if (action === 'print') window.print();
    if (action === 'share' && navigator.share) navigator.share({ text: btn.getAttribute('data-share-text') || '' });
  });

  renderLangMenu();
  markActiveFlow();
  bindInputs();
</script>
</body>
</html>`;

/**
 * Keep the rate book warm in the background.
 *
 * `rates()` would refresh lazily on the first request that finds it stale,
 * but that request then WAITS for CoinGecko — the one screen in a minute
 * that happens to be unlucky renders slower than every other. Refreshing on
 * a timer means every render is served from a snapshot that's at most a
 * minute old and nobody pays for it. `unref` so the timer never holds the
 * process open, and a swallowed rejection because a missed refresh is not a
 * reason to take the demo down.
 */
const rateTimer = setInterval(() => void rates(), RATE_TTL_MS);
rateTimer.unref();
void rates();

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
