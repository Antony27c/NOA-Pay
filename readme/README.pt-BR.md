# noa-pay

Adaptador de paywall para a América Latina. Cobre com trilhos de pagamento regionais (QR e links de pagamento do Mercado Pago, PIX, SPEI, ou o seu próprio provedor), confirme o pagamento a partir de um webhook verificado e libere o conteúdo que foi pago — com permissões, expiração e revogação inclusos.

> Esta é uma versão resumida. A documentação completa está no [README em inglês](../README.md).

## Instalação

```bash
npm install noa-pay
```

Node ≥ 18, ESM e CJS, tipos de TypeScript inclusos. Sem SDKs de provedores: tudo fala REST com `fetch`.

## Recursos

- **Um único cliente** — `NoaClient` conecta Mercado Pago, o motor de paywall, o controle de acesso, Etherfuse, Koywe e os helpers SEP a partir de um único objeto de configuração.
- **Cobrar → confirmar → liberar** — gere um QR ou link de pagamento; quando o pagamento é confirmado, o motor o verifica e concede o acesso automaticamente.
- **Controle de acesso de verdade** — permissões com expiração, renovação antecipada que acumula, revogação, e um `check` que diz *por que* o acesso foi negado.
- **Nunca confia no corpo do webhook** — verifica a assinatura, relê o pagamento na API do provedor e concilia o valor antes de liberar qualquer coisa. Duplicatas são idempotentes.
- **Webhooks nos dois sentidos** — consome os do provedor e emite os seus, assinados.

## Teste local (sem credenciais)

```bash
npm run demo   # link → QR → webhook assinado → liberação automática → expiração, renovação, revogação
```

Usa um simulador local do Mercado Pago: simula um pagamento aprovado e monta uma **requisição de webhook assinada com o mesmo esquema HMAC que o Mercado Pago real usa**. Tudo depois da camada HTTP é o pipeline de produção.

## Uso

```ts
import { NoaClient, FiatCurrency } from "noa-pay";

const noa = new NoaClient({
  mercadopago: {
    accessToken: "SEU_ACCESS_TOKEN_DO_MERCADO_PAGO",
    sandbox: true, // explícito de propósito: nunca inferido do formato do token
  },
  defaults: { accessDuration: 30 * 24 * 60 * 60 * 1000 }, // 30 dias
});

// 1. Crie o pagamento. `subject` é quem paga, `resource` é o que ele libera.
const payment = await noa.payments!.createPayment({
  provider: "mercadopago",
  amount: 100,
  currency: FiatCurrency.BRL,
  subject: user.id,
  resource: "artigo-42",
  method: "qr", // PIX
  description: "Liberar: A matéria completa",
});

console.log(payment.charge.qr); // copia e cola do PIX
```

```ts
// 2. Receba o webhook do Mercado Pago. É isso: o motor verifica a assinatura,
// relê o pagamento, confere o valor e libera o acesso.
app.post("/webhooks/mercadopago", express.json(), async (req, res) => {
  const result = await noa.payments!.handleWebhook("mercadopago", {
    body: req.body,
    headers: req.headers,
    url: req.url,
  });
  res.sendStatus(result.status);
});
```

```ts
// 3. Proteja o conteúdo.
app.get("/artigos/:id", async (req, res) => {
  if (!(await noa.hasAccess(req.user.id, req.params.id))) return res.sendStatus(402);
  res.send(artigo);
});
```

**Se o webhook não chegar** (entrega lenta, ou um servidor de desenvolvimento que o Mercado Pago não alcança), `confirmPayment` relê o pagamento no provedor e aplica a mesma conciliação. É seguro chamar várias vezes: um pagamento que já liberou acesso retorna `duplicate` e não concede nada duas vezes.

```ts
const result = await noa.payments!.confirmPayment(payment.id);
```

## Acesso, expiração e revogação

As permissões ficam em `noa.access` e usam os seus próprios ids. Não é preciso ter um pagamento: conceda acesso direto para cortesias, testes gratuitos ou migração de clientes existentes.

```ts
// Liberação permanente (uma compra única que não expira).
await noa.access.grant({ subject: user.id, resource: "artigo-42" });

// Com prazo.
await noa.access.grant({ subject: user.id, resource: "plano-pro", duration: 30 * DIA });

// Renovar antes do fim ACUMULA sobre o tempo já pago, em vez de descartá-lo.
await noa.access.grant({ subject: user.id, resource: "plano-pro", duration: 30 * DIA, extend: true });

// Reembolso, chargeback, abuso. O registro é mantido com `revokedAt`, não apagado.
await noa.access.revoke(entitlement.id);
```

`check` diz *por que* foi negado, para que "sua assinatura expirou" e "isto é conteúdo pago" não virem o mesmo 402:

```ts
const { allowed, reason, entitlement } = await noa.checkAccess(user.id, "plano-pro");
// reason: "not_granted" | "expired" | "revoked"
```

Pagamentos confirmados pelo motor concedem com `extend: true` automaticamente.

## Trilhos cripto

Etherfuse, Koywe e Abroad vêm inclusos, mas são **rampas cripto, não processadores de pagamento**: a cobrança deles é inseparável de uma compra de cripto. Eles mesmos cotam, exigem uma carteira de destino, e o dinheiro chega *nessa carteira*, não numa conta de comerciante. Para uma cobrança de paywall comum use Mercado Pago ou o seu próprio trilho com `CustomProvider`.

```ts
const payment = await noa.payments!.createPayment({
  provider: "abroad",
  amount: 100,
  currency: FiatCurrency.BRL,
  crypto: { destinationAddress: "ENDERECO_STELLAR_DO_USUARIO", asset: Asset.USDC },
});
```

`spread` é sempre `0`: o trilho cota um preço único e esta biblioteca não adiciona nada por cima. Não há nenhum oráculo de preços.

## Provedores próprios

Qualquer gateway se conecta com `createCustomProvider` — você passa suas chamadas HTTP e como verificar o webhook dele:

```ts
import { createCustomProvider, NoaClient } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: ["BRL"],
  createCharge: async (request) => /* seu POST */,
  getCharge: async (id) => /* seu GET */,
  webhook: { hmac: { secret: "SEU_SEGREDO", header: "x-acme-signature" } },
});

const noa = new NoaClient({ customProviders: [acme] });
```

## Emitir seus próprios webhooks

```ts
const noa = new NoaClient({
  mercadopago: { /* ... */ },
  webhooks: { endpoints: [{ url: "https://meuapp.com/hooks/noa", secret: "SEU_SEGREDO" }] },
});
```

Cada entrega é assinada (`x-noa-signature: t=...,v1=...`). Verifique do outro lado com `verifyNoaSignature(rawBody, header, secret)`.

Eventos: `payment.created`, `payment.paid`, `payment.rejected`, `payment.mismatch`, `payment.canceled`, `access.granted`.

## Persistência

Por padrão os pagamentos e as permissões ficam em memória (ok para desenvolvimento, mas um restart perde tudo e todos os usuários perdem o que compraram). Em produção implemente `PaymentStore` (5 métodos) e `AccessStore` (4 métodos) sobre o seu banco:

```ts
const noa = new NoaClient({
  mercadopago: { /* ... */ },
  store: new MeuPaymentStore(),
  accessStore: new MeuAccessStore(),
});
```

## Modelo de segurança

- O corpo do webhook nunca é confiável: o motor relê o pagamento na API do provedor antes de liberar qualquer coisa.
- O valor pago precisa bater com o que foi cobrado (± `defaults.amountTolerance`), ou nada é liberado.
- Webhooks duplicados são idempotentes: um pagamento concede acesso exatamente uma vez.
- Um pagamento que chega a `paid` mas cuja permissão falha permanece `paid` sem `entitlementId`, e o erro é emitido em vez de lançado: o dinheiro já foi cobrado e o webhook ainda precisa ser respondido. A lacuna fica visível e é retentável com `noa.access.grant(...)`.
- A biblioteca nunca lê `process.env` nem nenhum arquivo de configuração por conta própria: cada credencial é um parâmetro explícito do construtor.

## Erros

| Erro | Significado |
|---|---|
| `ProviderError` | Uma chamada à API de um provedor falhou (`.provider`, `.status`, `.body`) |
| `PaymentError` | Não foi possível criar, encontrar ou transicionar um pagamento |
| `AccessError` | Não foi possível conceder, encontrar ou revogar uma permissão |
| `WebhookSignatureError` | Assinatura de webhook inválida |
| `NoaError` | Classe base de todos os anteriores |

## Licença

MIT
