# noa-pay

Toolkit pequeno e agnóstico de provedor para **receber pagamentos** na América Latina. **Um único cliente, `NoaPay`**, monta os trilhos que você usa — links de pagamento do Mercado Pago, PIX, QR presencial, USDC na Stellar, ou qualquer outro processador via `createCustomProvider` — e oferece quatro chamadas: criar um pagamento, ler seu estado, tratar o webhook e cotá-lo em cripto.

Essa é toda a superfície. Esta biblioteca recebe dinheiro; ela nunca movimenta fundos depois, e nunca guarda uma chave.

**Documentação em outros idiomas:** [English](../README.md) · [Español](./README.es.md)

## Conteúdo

- [Instalação](#instalação)
- [Início rápido](#início-rápido)
- [As quatro chamadas](#as-quatro-chamadas)
- [Recursos](#recursos)
- [Configuração](#configuração)
- [Teste localmente (sem credenciais)](#teste-localmente-sem-credenciais)
- [Mercado Pago](#mercado-pago)
  - [Sandbox vs. produção](#sandbox-vs-produção)
  - [Multiconta: um lojista por país](#multiconta-um-lojista-por-país)
  - [Link de pagamento vs. PIX](#link-de-pagamento-vs-pix)
  - [Verificação de webhooks](#verificação-de-webhooks)
- [Como saber se alguém pagou](#como-saber-se-alguém-pagou)
- [Receber em USDC](#receber-em-usdc)
- [Provedores próprios](#provedores-próprios)
- [Emitir seus próprios webhooks](#emitir-seus-próprios-webhooks)
- [Cotar um pagamento em cripto](#cotar-um-pagamento-em-cripto)
- [QR PIX independentes](#qr-pix-independentes)
- [Kit de UI em React](#kit-de-ui-em-react)
- [Modelo de segurança](#modelo-de-segurança)
- [Identificadores padrão](#identificadores-padrão)
- [Erros](#erros)
- [Scripts](#scripts)
- [Licença](#licença)

## Instalação

```bash
npm install noa-pay
```

Node ≥ 18, ESM e CJS, tipos TypeScript incluídos. Sem SDK de nenhum provedor: tudo fala a API REST crua com `fetch`.

## Início rápido

```ts
import { NoaPay, FiatCurrency } from "noa-pay";

const noa = new NoaPay({
  mercadopago: {
    accessToken: "SEU_ACCESS_TOKEN_DO_MERCADO_PAGO", // do painel de desenvolvedores
    sandbox: true, // veja "Sandbox vs. produção" para entender por que é explícito
  },
});

const payment = await noa.createPayment({
  amount: 199.9,
  currency: FiatCurrency.BRL,
  description: "Pedido #1234",
});

console.log("Pague aqui:", payment.link);
console.log("Referência:", payment.reference); // sua — é contra isso que os webhooks batem
```

`payment.link` é uma URL real do Checkout Pro. `payment.qrImage` é um data URL pronto para `<img src>`: sempre presente quando há algo escaneável, seja porque o trilho devolveu seu próprio QR (PIX) ou porque o link precisou ser codificado em um.

## As quatro chamadas

```ts
// 1. Receber
const payment = await noa.createPayment({ amount: 199.9, currency: "BRL" });

// 2. Pagou? (pela SUA referência — funciona em todos os trilhos)
const state = await noa.findPayment(payment.reference);

// 3. O trilho avisa que algo aconteceu
const result = await noa.handleWebhook({ body: rawBody, headers, query });
if (result.payment?.status === "approved") entregar(result.payment.reference);

// 4. Quanto é isso em USDC? (só preço — sem carteiras nem redes)
const quote = await noa.quoteCrypto({ amount: 199.9, currency: "BRL", asset: "USDC" });
```

## Recursos

- **Um único cliente.** `NoaPay` constrói e guarda cada trilho configurado; `noa.providers` é a lista e `noa.providersFor("BRL")` filtra para um seletor de meios de pagamento.
- **Mercado Pago**, os sete mercados (AR, BR, MX, CL, CO, PE, UY): links do Checkout Pro, PIX (BRL), QR dinâmico presencial, verificação de `x-signature`, payouts. Uma instância pode ter uma conta por país.
- **USDC na Stellar** — cote um carrinho em fiat, entregue endereço + memo e um URI SEP-0007 escaneável, e leia se a transferência chegou direto do Horizon. Sem chave, sem assinar, sem SDK.
- **Qualquer outro processador** com `createCustomProvider` — você fornece as chamadas de API e os apelidos comuns (`init_point`, `qr_code`, `transaction_amount`, `external_reference`…) e os status (`paid`/`succeeded`/`accredited` → `approved`) são mapeados sozinhos.
- **Resultados normalizados.** Todos os trilhos devolvem o mesmo `Payment` e `PaymentState`, com `qr`/`qrImage` preenchidos tenha o trilho um QR nativo ou não.
- **Webhooks nos dois sentidos.** Verifique o que chega (sem nunca confiar no corpo para o resultado) e assine e entregue seus próprios eventos `payment.*`, com retentativas.
- **QR PIX independente** (BR Code EMV) — monte, valide e faça parse de um "copia e cola" sem processador nenhum.
- **Preço em cripto** via CoinGecko, com seu próprio spread — para anunciar em fiat e cobrar em USDC (ou o contrário). Somente preço.
- **Kit React presentacional** (`noa-pay/react`) com mappers de servidor (`noa-pay/react/server`).
- **Isomórfico**, leve (só `qrcode`) e tipado.

## Configuração

```ts
const noa = new NoaPay({
  // Mercado Pago — uma conta, ou uma por país (veja "Multiconta").
  mercadopago: { accessToken: "...", sandbox: true, webhookSecret: "..." },

  // Qualquer outro trilho.
  providers: [meuProvedorStripe, meuProvedorBanco],

  // Usado quando a chamada não nomeia um trilho e há mais de um configurado.
  defaultProvider: "mercadopago",

  // Preço em cripto. Uma instância de RateOracle, ou opções do CoinGecko.
  oracle: { apiKey: process.env.COINGECKO_API_KEY },
  spread: 0.02, // margem padrão para quoteCrypto (2%)

  // Seus webhooks de saída, assinados e entregues a cada pagamento resolvido.
  webhooks: { endpoints: [{ url: "https://meuapp.com/hooks", secret: "..." }] },

  // Como as referências são geradas quando o pedido não traz uma.
  reference: () => `pedido-${Date.now()}`,
});
```

Tudo é opcional. Um `NoaPay` sem trilhos ainda oferece `quoteCrypto`.

## Teste localmente (sem credenciais)

```bash
npm run demo:ui
```

Abre um checkout completo em `http://localhost:4000` — carrinho, seletor de meio de pagamento, QR/link, polling de status ao vivo e comprovante — construído com este SDK e os componentes reais de `noa-pay/react`. Com um `.env.test` vazio cada trilho roda sobre um simulador do Mercado Pago em memória: nada externo é chamado e nada é cobrado. Preencha um `MP_*_ACCESS_TOKEN` real e aquele trilho fala com o sandbox do Mercado Pago de verdade. Veja [`.env.test.example`](../.env.test.example).

`npm run demo:ui:prod` é o mesmo demo contra `.env.production`, onde `MP_SANDBOX="false"` permite criar preferências genuinamente cobráveis. Ali ele nunca cai no simulador.

## Mercado Pago

### Sandbox vs. produção

`sandbox` é um valor de configuração explícito, nunca inferido nem lido de um arquivo de ambiente:

```ts
new NoaPay({ mercadopago: { accessToken: "...", sandbox: true } });
```

O Mercado Pago emite o mesmo prefixo `APP_USR-...` para contas reais **e** para cada "usuário de teste", então o prefixo não prova nada. Isso importa porque um checkout de sandbox precisa ser aberto pelo `sandbox_init_point`: um link de produção com credenciais de teste renderiza um checkout inutilizável, e vice-versa. O `noa-pay` escolhe o certo a partir dessa flag.

Se você omitir, o provedor cai na detecção do prefixo `TEST-...`.

### Multiconta: um lojista por país

O Mercado Pago dá uma conta (e um access token) por país. Um token argentino não processa uma cobrança brasileira. Em vez de um cliente por país, passe todas de uma vez:

```ts
const noa = new NoaPay({
  mercadopago: {
    accounts: {
      ARS: { accessToken: process.env.MP_AR_ACCESS_TOKEN!, webhookSecret: process.env.MP_AR_WEBHOOK_SECRET },
      BRL: { accessToken: process.env.MP_BR_ACCESS_TOKEN!, webhookSecret: process.env.MP_BR_WEBHOOK_SECRET },
    },
  },
});

await noa.createPayment({ amount: 50000, currency: "ARS" }); // → conta AR
await noa.createPayment({ amount: 100, currency: "BRL" });   // → conta BR
```

Cada conta resolve seu próprio modo sandbox, segredo de webhook, URL de notificação e base URL de forma independente.

`getCharge`/`verifyWebhook` não recebem dica de moeda — o payload do Mercado Pago não a carrega — então testam cada conta configurada e usam a que reconhecer o pagamento ou a assinatura. Isso é inequívoco, não um chute: um id de pagamento só existe na própria conta, e um HMAC só valida contra o segredo que o produziu.

### Link de pagamento vs. PIX

São trilhos genuinamente diferentes, então são métodos diferentes:

| | `method: "link"` | `method: "qr"` (BRL) |
|---|---|---|
| Endpoint | Preferência do Checkout Pro | `POST /v1/payments`, `payment_method_id: "pix"` |
| Mercados | os sete | somente Brasil |
| Sandbox | ✅ funciona | ❌ só contas de produção |
| Resultado | `payment.link` | `payment.qr` (copia e cola) + `payment.qrImage` |

`method: "auto"` (o padrão) escolhe PIX para BRL e link de pagamento no resto.

O Mercado Pago concede o escopo da Payments API (PIX) apenas a contas reais de produção, então `noa.mercadopago!.createPixCharge(...)` lança erro de imediato numa conta sandbox em vez de deixar a API falhar com um 401 confuso.

### Verificação de webhooks

```ts
app.post("/webhooks/mercadopago", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const result = await noa.handleWebhook({
      body: req.body.toString("utf8"),
      headers: req.headers,
      url: req.originalUrl,
    });

    if (!result.ignored && result.payment?.status === "approved") {
      await entregar(result.payment.reference); // torne isso idempotente — o MP reenvia
    }
    res.sendStatus(200);
  } catch (error) {
    res.sendStatus(error instanceof WebhookSignatureError ? 401 : 500);
  }
});
```

`handleWebhook` verifica o header `x-signature` (`ts=...,v1=...`, HMAC-SHA256 sobre `id:{id};request-id:{req};ts:{ts};`), faz parse dos **dois** formatos que o Mercado Pago envia — Webhooks v2 (`data.id`) e o IPN antigo (`topic=payment&id=...`, que é o que um `notification_url` do Checkout Pro realmente recebe) —, resolve `topic=merchant_order` até o pagamento que foi concluído, e então **busca esse pagamento de novo na API**. O corpo nunca decide o resultado.

Configure `webhookSecret` por conta. Sem ele a verificação fica desligada: ok para testar local, nunca para produção.

Para exercitar todo o caminho sem URL pública:

```ts
const request = await noa.mercadopago!.buildTestWebhook(paymentId);
await noa.handleWebhook(request);
```

## Como saber se alguém pagou

```ts
const state = await noa.findPayment(payment.reference); // null até alguém pagar
state?.status; // "pending" | "approved" | "rejected" | "refunded" | "canceled" | "expired"
```

**Use `findPayment(reference)`, não `getPayment(id)`, para checkouts hospedados.** O `id` de uma cobrança do Checkout Pro é um id de *preferência*; o pagamento que o comprador de fato faz tem outro id, e `GET /v1/payments/<preferenceId>` sempre dá 404 por mais que ele tenha pago. Sua `reference` cobre os dois, e ainda resolve o caso do comprador que tenta de novo após uma recusa (o pagamento aprovado vence os anteriores).

`getPayment(id)` é a chamada certa quando você já tem um id de pagamento real do provedor — de um webhook, por exemplo.

O redirect de volta do checkout traz `?status=approved&payment_id=...`. São parâmetros de query: qualquer um digita. Pergunte à API — veja [`examples/mercadopago/confirm-order-on-return.ts`](../examples/mercadopago/confirm-order-on-return.ts).

## Receber em USDC

`UsdcProvider` é um trilho como qualquer outro: você anuncia um preço em reais, ele cota em USDC, entrega ao pagador um endereço mais um memo, e lê a rede para dizer se a transferência chegou.

```ts
import { NoaPay, UsdcProvider, CoinGeckoOracle } from "noa-pay";

const noa = new NoaPay({
  providers: [
    new UsdcProvider({
      address: "GA...SUA_CONTA_RECEBEDORA", // sua; isto nunca guarda uma chave
      oracle: new CoinGeckoOracle(),
      spread: 0.01,
      currencies: ["ARS", "BRL", "MXN"],
    }),
  ],
});

const payment = await noa.createPayment({ amount: 199.9, currency: "BRL" });

payment.deposit;  // { network: "stellar", asset: "USDC", accountNumber, reference, amount: "36.15" }
payment.qr;       // web+stellar:pay?destination=…&amount=…&memo=… (SEP-0007)
payment.qrImage;  // o mesmo, renderizado — qualquer carteira Stellar escaneia

await noa.findPayment(payment.reference); // "pending" até a transferência chegar
```

**O memo é a referência.** Depósitos num mesmo endereço são distinguidos por memo, então a `reference` do pagamento vai como `MEMO_TEXT` da Stellar — que tem um teto de **28 bytes**. Uma referência maior é recusada na criação em vez de ser truncada em silêncio num memo que creditaria o pagamento errado. A gerada por padrão (`noa-<tempo>-<random>`) cabe.

**Uma transferência só conta quando cobre o que foi cotado.** Esse número em USDC é congelado na criação, a uma cotação que já mudou, então não dá para recalcular depois: uma transferência parcial fica `pending`, nunca `approved`. O provider lembra o que cotou em memória, o suficiente para um processo; ligue `expectedAmount` a onde você persistiu o pagamento para sobreviver a um restart:

```ts
new UsdcProvider({
  address, oracle,
  expectedAmount: async (reference) => (await db.pagamentos.find(reference))?.valorUsdc,
});
```

Perguntado sobre uma referência que nem o seu lookup nem a memória dele conhecem, ele **lança erro** em vez de adivinhar — dizer `approved` com uma expectativa desconhecida aprovaria uma transferência de um centavo contra um pedido de mil reais.

**Sem webhooks.** Uma blockchain não te liga, então `handleWebhook` devolve `{ ignored: true }` para este trilho em vez de um erro de assinatura por uma notificação que nunca ia chegar. Consulte com `findPayment`.

O padrão é o USDC da Circle na mainnet via `https://horizon.stellar.org`; passe `issuer`, `horizonUrl`, `assetCode`, `tolerance` (padrão `0.01` USDC) ou `maxPages` (quanto o feed de pagamentos é varrido para trás, padrão 2 páginas de 200) para mudar qualquer um deles. `CIRCLE_USDC_ISSUER` e `CIRCLE_USDC_ISSUER_TESTNET` são exportados.

## Provedores próprios

Conecte qualquer processador sem implementar toda a interface `PaymentProvider`. Você escreve as chamadas; o adaptador normaliza o resto.

```ts
import { NoaPay, createCustomProvider } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: ["BRL"],

  createCharge: async (request) => {
    const response = await fetch("https://api.acme.test/charges", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        amount: request.amount,
        currency: request.currency,
        external_reference: request.reference,
      }),
    });
    return response.json(); // cru — o adaptador mapeia
  },

  getCharge: async (id) => (await fetch(`https://api.acme.test/charges/${id}`)).json(),

  // Opcional mas recomendado: habilita `noa.findPayment(reference)` neste trilho.
  findChargeByReference: async (reference) =>
    (await fetch(`https://api.acme.test/charges?ref=${reference}`)).json(),

  statusMap: { liquidado: "approved" },
  webhook: { hmac: { secret: process.env.ACME_SECRET!, header: "x-acme-signature" } },
});

const noa = new NoaPay({ providers: [acme] });
```

Três camadas de adaptação, de esforço zero a controle total:

1. **Auto-mapeamento** — `init_point`, `checkout_url`, `payment_url`, `qr_code`, `br_code`, `transaction_amount`, `external_reference`, `expires_at`… são pegos sozinhos, inclusive de aninhamentos comuns (`data`, `payment`, `result`, `point_of_interaction.transaction_data`).
2. **`statusMap`** — mesclado sobre uma tabela de apelidos grande já embutida.
3. **Hooks `adapt.*`** — mappers completos para formatos incomuns; o que devolverem ainda é normalizado e validado.

Um status desconhecido resolve para `"pending"`, nunca para uma aprovação falsa.

## Emitir seus próprios webhooks

```ts
const noa = new NoaPay({
  mercadopago: { accessToken: "...", sandbox: true },
  webhooks: {
    endpoints: [{ url: "https://meuapp.com/hooks/noa", secret: "segredo", events: ["payment.approved"] }],
  },
});
```

Cada pagamento que `handleWebhook` resolve é reemitido aos seus endpoints como `payment.<status>`, assinado:

```
x-noa-signature: t={segundos_unix},v1={hmac_sha256_hex}
```

sobre `{t}.{rawBody}`, com retentativas e backoff exponencial. Do lado receptor:

```ts
import { verifyNoaSignature } from "noa-pay";

const ok = await verifyNoaSignature(rawBody, req.get("x-noa-signature"), secret);
```

`WebhookEmitter` também funciona sozinho para seus próprios tipos de evento.

## Cotar um pagamento em cripto

Para um catálogo anunciado em fiat que você quer cobrar (ou receber) em USDC:

```ts
const quote = await noa.quoteCrypto({ amount: 199.9, currency: "BRL", asset: "USDC", spread: 0.02 });

quote.rate;          // mid-market, do CoinGecko
quote.effectiveRate; // rate * (1 + spread) — a margem é sua
quote.cryptoAmount;  // o que o pagador envia
```

Passe `cryptoAmount` em vez de `amount` para converter no sentido inverso. As cotações são cacheadas por um tempo para que uma rajada não bata na API a cada chamada, e a key é opcional.

Isto é **somente preço**: sem carteira, sem rede, sem transferência. O que você faz com `cryptoAmount` é seu.

## QR PIX independentes

Sem processador, sem API key, sem backend:

```ts
import { Pix } from "noa-pay";

const qr = Pix.create({
  pixKey: "pagamentos@minhaempresa.com.br",
  merchantName: "Minha Empresa",
  merchantCity: "Sao Paulo",
  amount: 99.9,
  txid: "PEDIDO42",
});

qr.toString();         // o payload "copia e cola"
await qr.toDataURL();  // data URL PNG
await qr.toSVG();      // SVG escalável
await qr.toTerminal(); // escaneável direto do terminal

Pix.validate(code); // checagem de CRC16
Pix.parse(code);    // decodifica chave, nome, cidade, valor, txid
Pix.fromCode(code); // envolve um payload que um processador devolveu, para renderizar
```

## Kit de UI em React

```tsx
import { ReceivePayment, PaymentMethodCard, CartItemRow, SummaryRow } from "noa-pay/react";
import { paymentToDetailRows, paymentToQrProps } from "noa-pay/react/server";

// Servidor: transforme respostas do SDK em props simples.
const rows = paymentToDetailRows(payment);

// Cliente: pura apresentação, sem rede nem chaves.
<ReceivePayment amount="R$ 199,80" qr={{ src: payment.qrImage }} paymentLink={payment.link} rows={rows} />;
```

`noa-pay/react` é seguro no cliente: os componentes recebem props simples e não fazem chamadas de rede. `noa-pay/react/server` contém os mappers que transformam `Payment`, `PaymentState`, `Charge` e `CryptoQuote` nessas props, então as chaves ficam no servidor. As cores vêm de custom properties `--noa-*` (com fallbacks de modo claro), então uma página que defina overrides de modo escuro re-tematiza o kit inteiro. Microcopy em inglês, espanhol e português via `locale`.

## Modelo de segurança

- **O corpo de um webhook é um aviso, nunca a verdade.** `handleWebhook` verifica a assinatura e depois busca o pagamento de novo na API do provedor, e reporta *isso*.
- **Assinatura inválida lança erro.** `handleWebhook` levanta `WebhookSignatureError` em vez de devolver um campo falsy que você poderia esquecer de checar. Passe `{ throwOnInvalid: false }` se preferir tratar como resultado.
- **Nada é adivinhado.** Mais de um trilho configurado e nenhum nomeado? Erro. Uma moeda que o trilho não suporta? Erro, antes de enviar a requisição. Um status desconhecido do provedor? `"pending"` — nunca uma aprovação falsa.
- **Sandbox é explícito**, nunca inferido de um prefixo de token que não distingue os dois casos.
- **Sem chaves no navegador.** O kit React é presentacional; os mappers que tocam tipos do SDK vivem atrás de `noa-pay/react/server`.

## Identificadores padrão

```ts
import { FiatCurrency, Country, Asset, PaymentStatuses } from "noa-pay";

FiatCurrency.BRL; // "BRL"  — os sete mercados do Mercado Pago
Country.BR;       // "BR"
Asset.USDC;       // "USDC" — só para quoteCrypto
PaymentStatuses.Approved; // "approved"
```

Cada um é um objeto const congelado **e**, com o mesmo nome, um tipo união dos seus valores — então `FiatCurrency` serve como namespace (`FiatCurrency.BRL`) e como anotação de tipo (`currency: FiatCurrency`). Em runtime são strings comuns, então um `"BRL"` cru continua funcionando; isto só adiciona uma porta tipada onde um typo vira erro de compilação em vez de um 400.

Um provedor próprio pode aceitar qualquer outro código — `currencies: []` significa sem restrição.

## Erros

Tudo herda de `NoaError`:

| Erro | Quando |
|---|---|
| `ProviderError` | Uma chamada à API de um provedor falhou (traz `provider`, `status`, `body`) |
| `WebhookSignatureError` | Um webhook recebido não passou na verificação |
| `OracleError` | O oráculo não conseguiu produzir um preço |
| `PixError` | Um payload PIX não pôde ser montado ou parseado |
| `NoaError` | Erros de configuração e uso (sem provedor, trilho ambíguo, valor inválido…) |

## Scripts

| Script | O que faz |
|---|---|
| `npm run build` | Build ESM + CJS + tipos com tsup |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Roda os testes |
| `npm run quickstart` | O script de início rápido |
| `npm run demo:ui` | Demo de checkout em `:4000` (simulador por padrão) |
| `npm run demo:ui:prod` | Demo de checkout em `:4001`, contra `.env.production` |
| `npm run demo:link` / `demo:pix` | Os trilhos do Mercado Pago, separadamente |
| `npm run demo:webhook` | Exemplo de servidor de webhooks |
| `npm run demo:return` | Exemplo de confirmação ao voltar do checkout |

## Licença

MIT
