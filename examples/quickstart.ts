/**
 * Quickstart: put an article behind a Mercado Pago paywall.
 *
 * Run with: npx tsx examples/quickstart.ts
 * Env vars: MP_AR_ACCESS_TOKEN and/or MP_BR_ACCESS_TOKEN in .env
 *           MP_AR_WEBHOOK_SECRET / MP_BR_WEBHOOK_SECRET (optional, verifies the x-signature header)
 */

import { NoaPay, MercadoPagoProvider, FiatCurrency } from "../src/index";
import { randomArsAmount, randomBrlAmount } from "./helpers/random";
import { printQr } from "./helpers/qr";

const arToken = process.env.MP_AR_ACCESS_TOKEN;
const brToken = process.env.MP_BR_ACCESS_TOKEN;
const accessToken = arToken || brToken;
if (!accessToken) {
  console.log("Skipped: set MP_AR_ACCESS_TOKEN or MP_BR_ACCESS_TOKEN in .env to run this example.");
  process.exit(0);
}
const currency = arToken ? FiatCurrency.ARS : FiatCurrency.BRL;
const webhookSecret = arToken ? process.env.MP_AR_WEBHOOK_SECRET : process.env.MP_BR_WEBHOOK_SECRET;

const pay = new NoaPay({
  providers: [
    new MercadoPagoProvider({
      accessToken,
      webhookSecret,
      notificationUrl: "https://myapp.com/webhooks/mercadopago",
      // Explicit, not inferred from the token — see README, "Sandbox vs. production".
      sandbox: true,
    }),
  ],
  // Every payment unlocks its resource for 30 days unless it says otherwise.
  defaults: { accessDuration: 30 * 24 * 60 * 60 * 1000 },
});

const USER = "user-1";
const ARTICLE = "article-42";

async function main() {
  // Nobody has access until they've paid for it.
  console.log("access before:", await pay.hasAccess(USER, ARTICLE));

  const payment = await pay.createPayment({
    provider: "mercadopago",
    amount: currency === FiatCurrency.ARS ? randomArsAmount() : randomBrlAmount(),
    currency,
    subject: USER,
    resource: ARTICLE,
    method: "link",
    description: "Unlock: The Full Story",
  });

  console.log("Pay here:  ", payment.charge?.link);
  console.log("Payment id:", payment.id, `(${payment.status})`);
  await printQr(payment.charge?.qr ?? payment.charge?.link, "Payment link QR");

  // From here on it's automatic: when Mercado Pago notifies the payment (see
  // examples/mercadopago/webhook-server.ts), the engine verifies the
  // signature, re-reads the payment from the API, checks the amount, and
  // unlocks ARTICLE for USER. Your route guard is then just:
  //
  //   if (!(await pay.hasAccess(userId, articleId))) return res.status(402).send(...)
}

main().catch(console.error);
