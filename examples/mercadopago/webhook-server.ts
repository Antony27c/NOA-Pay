/**
 * Webhook server for Mercado Pago notifications — plain Node, no framework.
 *
 * Point your Mercado Pago application's webhook URL to this endpoint
 * (e.g. https://myapp.com/webhooks/mercadopago). `noa.handleWebhook` does
 * the rest: verifies the x-signature header, re-fetches the payment from the
 * API (the body is never trusted for the outcome), and hands you its real
 * state.
 *
 * Run with: npx tsx examples/mercadopago/webhook-server.ts
 * Env vars: MP_AR_ACCESS_TOKEN and/or MP_BR_ACCESS_TOKEN in .env
 *           MP_AR_WEBHOOK_SECRET / MP_BR_WEBHOOK_SECRET (optional, verifies the x-signature header)
 */

import { createServer } from "node:http";
import { NoaPay, FiatCurrency, WebhookSignatureError } from "../../src/index";

const noa = new NoaPay({
  mercadopago: {
    // Multi-account: a notification's signature picks which account
    // verifies/handles it, so this one server can receive both AR and BR
    // payments — see README, "Mercado Pago multi-account".
    accounts: {
      [FiatCurrency.ARS]: {
        accessToken: process.env.MP_AR_ACCESS_TOKEN!,
        webhookSecret: process.env.MP_AR_WEBHOOK_SECRET,
      },
      [FiatCurrency.BRL]: {
        accessToken: process.env.MP_BR_ACCESS_TOKEN!,
        webhookSecret: process.env.MP_BR_WEBHOOK_SECRET,
      },
    },
    // Set this explicitly for your deployment — never inferred from the
    // token's format. See README, "Sandbox vs. production".
    sandbox: false,
  },
});

const server = createServer((req, res) => {
  if (req.method !== "POST" || !req.url?.startsWith("/webhooks/mercadopago")) {
    res.writeHead(404).end();
    return;
  }

  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    try {
      const result = await noa.handleWebhook({ body, headers: req.headers, url: req.url });

      if (result.ignored) {
        // A test ping or a topic that isn't about a payment. Ack it anyway —
        // a non-2xx here just makes Mercado Pago retry something we already
        // know we don't care about.
        res.writeHead(200).end();
        return;
      }

      const payment = result.payment!;
      console.log(`webhook: ${payment.reference ?? payment.id} → ${payment.status}`);
      if (payment.status === "approved") {
        // Your side of the deal. Key it off `payment.reference` (the id YOU
        // chose at creation) and make it idempotent: Mercado Pago can deliver
        // the same notification more than once.
        console.log(`✓ fulfil order ${payment.reference} — ${payment.amount} ${payment.currency}`);
      }
      res.writeHead(200).end();
    } catch (error) {
      // A forged (or misconfigured) notification. 401 so it's visible in the
      // Mercado Pago dashboard rather than silently swallowed.
      const forged = error instanceof WebhookSignatureError;
      console.error(forged ? "✘ rejected: bad signature" : error);
      res.writeHead(forged ? 401 : 500).end();
    }
  });
});

server.listen(3000, () => console.log("Listening on http://localhost:3000/webhooks/mercadopago"));
