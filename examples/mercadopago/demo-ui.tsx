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
  createCustomProvider,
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
    flowPayHint: "The payer's side: card form, then the receipt",
    flowChargeHint: "The merchant's side: build a charge to send",
    flowCheckoutHint: "The same charge, seen from a storefront",
    subtitlePay: "You're the buyer now. This is what they fill in.",
    stepCard: "Card",
    payTitle: "Card details",
    cardName: "Name on card",
    cardNamePh: "J. Perez",
    cardNumber: "Card number",
    cardExpiry: "Expiry",
    cardCvv: "CVV",
    payNowCard: "Pay {amount}",
    paying: "Processing…",
    payingHint: "Nothing is charged: the card is never sent anywhere. The demo marks the charge paid in its local simulator, which is the same state a real payment would land in.",
    cardRequired: "Complete every field to continue.",
    payReal: "This rail is backed by a real account, so the payment has to be made for real — open the checkout below.",
    amountToPay: "Amount to pay",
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
  },
  es: {
    langName: "Español",
    providerRequired: "Elegí un medio de cobro para continuar.",
    flowPay: "Pagar como cliente",
    flowPayHint: "El lado del pagador: formulario y comprobante",
    flowChargeHint: "El lado del comercio: armar un cobro para enviar",
    flowCheckoutHint: "El mismo cobro, visto desde una tienda",
    subtitlePay: "Ahora sos el comprador. Esto es lo que completa.",
    stepCard: "Tarjeta",
    payTitle: "Datos de la tarjeta",
    cardName: "Nombre en la tarjeta",
    cardNamePh: "J. Perez",
    cardNumber: "Número de tarjeta",
    cardExpiry: "Vencimiento",
    cardCvv: "CVV",
    payNowCard: "Pagar {amount}",
    paying: "Procesando…",
    payingHint: "No se cobra nada: la tarjeta no se manda a ningún lado. El demo marca el cobro como pagado en su simulador local, que es el mismo estado al que llegaría un pago real.",
    cardRequired: "Completá todos los campos para continuar.",
    payReal: "Este medio está respaldado por una cuenta real, así que el pago hay que hacerlo de verdad — abrí el checkout de abajo.",
    amountToPay: "Monto a pagar",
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
    emailLabel: "Email para el comprobante (opcional)",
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
  },
  pt: {
    langName: "Português",
    providerRequired: "Escolha um meio de cobrança para continuar.",
    flowPay: "Pagar como cliente",
    flowPayHint: "O lado do pagador: formulário e comprovante",
    flowChargeHint: "O lado do lojista: montar uma cobrança para enviar",
    flowCheckoutHint: "A mesma cobrança, vista de uma loja",
    subtitlePay: "Agora você é o comprador. É isto que ele preenche.",
    stepCard: "Cartão",
    payTitle: "Dados do cartão",
    cardName: "Nome no cartão",
    cardNamePh: "J. Silva",
    cardNumber: "Número do cartão",
    cardExpiry: "Validade",
    cardCvv: "CVV",
    payNowCard: "Pagar {amount}",
    paying: "Processando…",
    payingHint: "Nada é cobrado: o cartão não é enviado a lugar nenhum. O demo marca a cobrança como paga no simulador local, que é o mesmo estado a que um pagamento real chegaria.",
    cardRequired: "Preencha todos os campos para continuar.",
    payReal: "Este trilho é lastreado por uma conta real, então o pagamento tem de ser feito de verdade — abra o checkout abaixo.",
    amountToPay: "Valor a pagar",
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
    emailLabel: "E-mail para o comprovante (opcional)",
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

const SCARF = { en: "Merino wool scarf", es: "Bufanda de lana merino", pt: "Cachecol de lã merino" };
const HOLDER = { en: "Leather card holder", es: "Tarjetero de cuero", pt: "Porta-cartões de couro" };

const CART: Record<string, Array<{ name: Record<Lang, string>; qty: number; price: number }>> = {
  [FiatCurrency.USD]: [
    { name: SCARF, qty: 1, price: priceIn(FiatCurrency.USD, 0.72) },
    { name: HOLDER, qty: 2, price: priceIn(FiatCurrency.USD, 0.14) },
  ],
  [FiatCurrency.ARS]: [
    { name: SCARF, qty: 1, price: priceIn(FiatCurrency.ARS, 0.72) },
    { name: HOLDER, qty: 2, price: priceIn(FiatCurrency.ARS, 0.14) },
  ],
  [FiatCurrency.BRL]: [
    { name: SCARF, qty: 1, price: priceIn(FiatCurrency.BRL, 0.72) },
    { name: HOLDER, qty: 2, price: priceIn(FiatCurrency.BRL, 0.14) },
  ],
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
 * The classic wizard's steps. `currency` and `method` are auto-skipped when
 * the chosen rail offers only one option — see {@link applicableSteps} — so
 * a single-currency, link-only rail is two screens, not four.
 */
const CHARGE_STEPS = ["provider", "currency", "method", "amount"] as const;
/**
 * The payer flow's steps. It shares the rail/method choices — a buyer picks
 * how they want to pay too — and then swaps the merchant's "how much" for
 * the card form the buyer actually fills in.
 */
const PAY_STEPS = ["provider", "currency", "method", "card"] as const;
type Step = (typeof CHARGE_STEPS)[number] | (typeof PAY_STEPS)[number];

const STEP_LABEL_KEY: Record<Step, string> = {
  provider: "stepProvider",
  currency: "stepCurrency",
  method: "stepMethod",
  amount: "stepAmount",
  card: "stepCard",
};

interface ViewState {
  flow: Flow;
  lang: Lang;
  /** Charge flow only — which wizard screen is showing. */
  step: Step;
  /** `null` until the user picks a rail — nothing is pre-selected for them. */
  provider: string | null;
  currency: string;
  method: Method;
  /** Charge flow only. The checkout flow takes its amount from the cart. */
  amount: number | null;
  email: string;
  /** Payer flow only — what the buyer types into the card form. Never leaves this process. */
  card: { name: string; number: string; expiry: string; cvv: string };
  /** Set once a payment exists — swaps the view for the payment itself. */
  reference: string | null;
  error?: string;
}

/** Steps that actually have a choice to make, for this rail and this flow. */
function applicableSteps(state: ViewState): Step[] {
  const steps: readonly Step[] = state.flow === "pay" ? PAY_STEPS : CHARGE_STEPS;
  // Before a rail is chosen there's nothing to narrow by, so the progress
  // dots show the flow at full length and shrink once the choice is made.
  if (!state.provider) return [...steps];
  const provider = noa.provider(state.provider);
  return steps.filter((step) => {
    if (step === "currency") return currenciesFor(provider).length > 1;
    if (step === "method") return methodsFor(provider, state.currency).length > 1;
    return true;
  });
}

/** One card field off the wire, capped and coerced. */
function str(card: unknown, key: string): string {
  const value = (card as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? value.slice(0, 40) : "";
}

function parseState(raw: unknown): ViewState {
  const input = (raw ?? {}) as Record<string, unknown>;
  const lang = isLang(input.lang) ? input.lang : DEFAULT_LANG;
  const flow: Flow = input.flow === "checkout" ? "checkout" : input.flow === "pay" ? "pay" : "charge";

  // Nothing is chosen for the user: with no rail picked yet, every
  // downstream choice is still open and the wizard can only be on its first
  // step. A stale name (a rail dropped between requests) falls back to null
  // rather than to some other rail's settings.
  const providerName =
    typeof input.provider === "string" && providers.some((p) => p.name === input.provider) ? input.provider : null;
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
    card: {
      name: str(input.card, "name"),
      number: str(input.card, "number"),
      expiry: str(input.card, "expiry"),
      cvv: str(input.card, "cvv"),
    },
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
        { label: "Memo (required)", value: payment.deposit.reference ?? "", copyable: true, valueColor: "var(--pg-green-ink)" },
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
    ${await cryptoLine(state.currency, Number(value), lang)}
    ${error}
    <button id="payBtn" onclick="charge()" class="btn btn-primary btn-block" style="margin-top:22.4px">${t(lang, "chargeNow")}</button>`;
}

/**
 * The payer's screen: what a customer fills in, in the same stepped shell
 * the merchant flow uses.
 *
 * The card never leaves this process — it isn't sent to Mercado Pago, to the
 * bank, or anywhere else. On a rail with no credentials, submitting marks
 * the charge paid in that rail's local simulator, which lands the payment in
 * exactly the state a real one would; on a rail backed by a real account
 * there is nothing to fake, so it hands over the real checkout instead.
 */
function renderCardStep(state: ViewState): string {
  const lang = state.lang;
  const provider = noa.provider(state.provider!);
  const total = cartTotal(state.currency);
  const error = state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : "";

  // A rail this demo can't settle locally can't be "paid" from here.
  if (!isMockBacked(provider.name)) {
    return `<p class="sub" style="text-align:left">${t(lang, "payReal")}</p>
      ${error}
      <button id="payBtn" onclick="payNow()" class="btn btn-primary btn-block">${t(lang, "payNowCard").replace("{amount}", formatFiat(total, state.currency))}</button>`;
  }

  // USDC has no card: the payer sends a transfer, so the charge is created
  // and the transfer screen takes over from here.
  if (isUsdc(provider.name)) {
    return `<p class="sub" style="text-align:left">${t(lang, "methodTransferHint")}</p>
      ${error}
      <button id="payBtn" onclick="payNow()" class="btn btn-primary btn-block">${t(lang, "payNowCard").replace("{amount}", formatFiat(total, state.currency))}</button>`;
  }

  const summary = renderToStaticMarkup(
    <SummaryRow label={t(lang, "amountToPay")} value={formatFiat(total, state.currency)} size={18} weight={600} />,
  );

  return `${summary}
    <div class="rule"></div>
    <label class="field-label">${t(lang, "cardName")}</label>
    <input id="cardName" class="input" value="${escapeHtml(state.card.name)}" placeholder="${t(lang, "cardNamePh")}" autocomplete="off" />
    <label class="field-label" style="margin-top:12px">${t(lang, "cardNumber")}</label>
    <input id="cardNumber" class="input" value="${escapeHtml(state.card.number)}" placeholder="4509 9535 6623 3704" inputmode="numeric" autocomplete="off" />
    <div class="row2" style="margin-top:12px">
      <div>
        <label class="field-label">${t(lang, "cardExpiry")}</label>
        <input id="cardExpiry" class="input" value="${escapeHtml(state.card.expiry)}" placeholder="11/30" autocomplete="off" />
      </div>
      <div>
        <label class="field-label">${t(lang, "cardCvv")}</label>
        <input id="cardCvv" class="input" value="${escapeHtml(state.card.cvv)}" placeholder="123" autocomplete="off" />
      </div>
    </div>
    ${error}
    <button id="payBtn" onclick="payNow()" class="btn btn-primary btn-block" style="margin-top:20px">${t(lang, "payNowCard").replace("{amount}", formatFiat(total, state.currency))}</button>
    <p class="note" style="margin-top:16px"><span style="font-size:11.5px;color:var(--pg-faint);line-height:1.65">${t(lang, "payingHint")}</span></p>`;
}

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
    case "card":
      return wizardShell(state, renderCardStep(state));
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
  const currencies = currenciesFor(state.provider ? noa.provider(state.provider) : null);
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
    <input id="email" type="email" value="${escapeHtml(state.email)}" placeholder="${t(lang, "emailPlaceholder")}" class="input" style="margin-bottom:16.8px" />

    ${error}
    <button id="payBtn" onclick="charge()" class="btn btn-primary btn-block">${t(lang, "payNow")} ${formatFiat(cartTotal(state.currency), state.currency)}</button>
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
    // Nothing is pre-selected, so "no rail chosen" is a real state a request
    // can arrive in — the wizard just can't reach it, since its first step is
    // the picker.
    if (!state.provider) return reply({ ...state, error: t(lang, "providerRequired") });
    const provider = noa.provider(state.provider);
    const email = state.email.trim();

    const amount = state.flow === "checkout" ? cartTotal(state.currency) : Number(state.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return reply({ ...state, error: t(lang, "amountRequired") });
    }
    // The email is OPTIONAL on every rail. Mercado Pago needs some payer
    // address for a PIX charge, and each account carries a
    // `defaultPayerEmail` for exactly that, so leaving the field blank is a
    // supported choice rather than a validation to fail on.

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

  /**
   * The payer submitting the form.
   *
   * Creates the charge the merchant would have created, then — only on a
   * rail with no credentials — settles it in that rail's local simulator.
   * The card is validated for shape and then dropped: it is never sent
   * anywhere, and this demo has no way to charge one for real.
   */
  payNow: async (payload) => {
    const state = parseState(payload);
    const lang = state.lang;
    if (!state.provider) return reply({ ...state, error: t(lang, "providerRequired") });
    const provider = noa.provider(state.provider);
    const mock = isMockBacked(provider.name);
    const card = state.card;

    if (mock && !isUsdc(provider.name)) {
      const filled = card.name.trim() && card.number.trim() && card.expiry.trim() && card.cvv.trim();
      if (!filled) return reply({ ...state, error: t(lang, "cardRequired") });
    }

    try {
      const payment = await noa.createPayment({
        provider: provider.name,
        amount: cartTotal(state.currency),
        currency: state.currency,
        method: state.method,
        description: `${t(lang, "brand")} — ${t(lang, "flowPay")}`,
        payer: card.name.trim() ? { name: card.name.trim() } : undefined,
      });
      orders.set(payment.reference, { payment, provider: provider.name, email: "" });

      // Only a simulator can be told a payment happened. A real account has
      // to be paid for real, and the payment view hands over its checkout.
      if (mock) {
        if (isUsdc(provider.name)) usdcMock.pay(payment.reference, payment.deposit?.amount ?? "0");
        else if (isMacro(provider.name)) macroMock.pay(payment.id);
        else mp.pay(payment.id);
      }
      console.log(`payer checkout [${provider.name}] ${payment.reference}${mock ? " → settled in the local simulator" : " → awaiting a real payment"}`);
      return reply({ ...state, reference: payment.reference, error: undefined });
    } catch (error) {
      console.error("payNow failed:", error);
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

/** Nothing pre-selected: the first screen is the picker, with no rail chosen. */
const INITIAL_STATE: ViewState = {
  flow: "charge",
  lang: DEFAULT_LANG,
  step: "provider",
  provider: null,
  currency: currenciesFor(null)[0]!,
  method: methodsFor(null, currenciesFor(null)[0]!)[0]!,
  amount: null,
  email: "",
  card: { name: "", number: "", expiry: "", cvv: "" },
  reference: null,
};
const INITIAL_VIEW = await renderView(INITIAL_STATE);

/** Inline SVG, not emoji — an emoji renders as a different glyph on every platform and can't take the page's colors. */
const ICON_SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.3A8.6 8.6 0 0 1 9.7 3.5a8.6 8.6 0 1 0 10.8 10.8Z"/></svg>`;
const ICON_CHEVRON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
const ICON_FLOWS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></svg>`;
const ICON_CHARGE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5.5" width="19" height="13" rx="3"/><path d="M2.5 10h19M6 14.5h3"/></svg>`;
const ICON_CARD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M2.5 9.5h19M6 15h4"/></svg>`;
const ICON_STORE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5V19a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19V9.5"/><path d="M3 6.5 4.6 3.5h14.8L21 6.5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z"/></svg>`;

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
    paying: t(lang, "paying"),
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
    max-width: 1080px; margin: 0 auto 24px; display: flex; align-items: center;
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
  .brand img { width: 0.72em; height: 0.72em; margin: 0 0.06em; }
  /* Two files, not one tinted asset: the mark carries its own light and dark
     artwork, so each theme shows the one drawn for it. */
  .brand .on-dark { display: none; }
  html[data-theme="dark"] .brand .on-dark { display: block; }
  html[data-theme="dark"] .brand .on-light { display: none; }
  .brand .sep { color: var(--pg-border); font-weight: 400; }
  .brand .demo { color: var(--pg-faint); font-weight: 400; letter-spacing: 0.06em; }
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
    max-width: 1080px; margin: 0 auto; background: var(--pg-surface);
    border: 1px solid var(--pg-border); border-radius: var(--pg-radius-card);
    box-shadow: var(--pg-shadow); overflow: hidden;
  }
  main.narrow { max-width: 560px; }
  #view { transition: opacity .18s ease, transform .18s ease; }
  #view.swap { opacity: 0; transform: translateY(6px); }
  #view.checkout { display: grid; grid-template-columns: 1fr 1fr; align-items: start; }
  .col { padding: clamp(20px, 3vw, 26px); min-width: 0; }
  .col--order { background: var(--pg-code); border-right: 1px solid var(--pg-border); }
  @media (max-width: 820px) {
    #view.checkout { grid-template-columns: 1fr; }
    .col--order { border-right: none; border-bottom: 1px solid var(--pg-border); }
  }

  .card { padding: clamp(22px, 3.5vw, 30px); }
  .card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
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
  .crypto-note { font-size: 11.5px; color: var(--pg-faint); text-align: right; margin-top: 10px; }
  .error { color: #c2536a; font-size: 12.5px; line-height: 1.65; margin: 12px 0 0; }
  .warn {
    margin: 12px 0 0; padding: 10px 12px; border-radius: var(--pg-radius);
    font-size: 11.5px; line-height: 1.65;
    background: var(--pg-green-wash); border: 1px solid var(--pg-green-edge); color: var(--pg-green-ink);
  }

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
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="word">N<img class="on-light" src="/assets/logo/noapay-black.png" alt="O" /><img class="on-dark" src="/assets/logo/noapay-white.png" alt="O" />A</span>
    <span>Pay</span>
    <span class="sep">|</span>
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
    ['name', 'number', 'expiry', 'cvv'].forEach(function (f) {
      var el = document.getElementById('card' + f.charAt(0).toUpperCase() + f.slice(1));
      if (!el) return;
      el.value = state.card[f] || '';
      el.addEventListener('input', function () { state.card[f] = el.value; });
    });
  }

  function refresh() { post('view').then(paint); }
  function pick(field, value) { post('pick', { field: field, value: value }).then(paint); }
  function set(field, value) { post('set', { field: field, value: value }).then(paint); }
  function back() { post('back').then(paint); }

  function payNow() {
    ['name', 'number', 'expiry', 'cvv'].forEach(function (f) {
      var el = document.getElementById('card' + f.charAt(0).toUpperCase() + f.slice(1));
      if (el) state.card[f] = el.value;
    });
    var btn = document.getElementById('payBtn');
    if (btn) { btn.disabled = true; btn.textContent = lang().paying; }
    post('payNow').then(function (r) {
      if (r.state && r.state.reference) startPolling();
      paint(r);
    }).catch(function () { if (btn) btn.disabled = false; });
  }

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
