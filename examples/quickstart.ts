/**
 * Quickstart: charge someone through Mercado Pago and check whether they paid.
 *
 * Run with: npx tsx examples/quickstart.ts
 * Env vars: MP_AR_ACCESS_TOKEN and/or MP_BR_ACCESS_TOKEN in .env
 *           MP_AR_WEBHOOK_SECRET / MP_BR_WEBHOOK_SECRET (optional, verifies the x-signature header)
 */

import "dotenv/config";
import { NoaPay, FiatCurrency } from "../src/index";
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

const noa = new NoaPay({
  mercadopago: {
    accessToken,
    webhookSecret,
    notificationUrl: "https://myapp.com/webhooks/mercadopago",
    // Explicit, not inferred from the token — see README, "Sandbox vs. production".
    sandbox: true,
  },
});

async function main() {
  const payment = await noa.createPayment({
    amount: currency === FiatCurrency.ARS ? randomArsAmount() : randomBrlAmount(),
    currency,
    description: "noa-pay quickstart",
  });

  console.log("Reference: ", payment.reference); // yours — match webhooks against this
  console.log("Pay here:  ", payment.link);
  await printQr(payment.qr, "Payment QR");

  // Whether they've paid. In production the webhook tells you first (see
  // examples/mercadopago/webhook-server.ts); this same call is the backstop
  // for when the notification is slow or your endpoint was unreachable.
  const state = await noa.findPayment(payment.reference);
  console.log("Status:    ", state?.status ?? "nobody has paid yet");
}

main().catch(console.error);
