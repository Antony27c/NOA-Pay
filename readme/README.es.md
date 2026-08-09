# noa-pay

Toolkit chico y agnóstico de proveedor para **cobrar pagos** en Latinoamérica. **Un solo cliente, `NoaPay`**, arma los rieles que uses — links de pago de Mercado Pago, PIX, QR presencial, USDC en Stellar, o cualquier otro procesador vía `createCustomProvider` — y te da cuatro llamadas: crear un pago, leer su estado, procesar el webhook, y cotizarlo en cripto.

Esa es toda la superficie. Esta librería cobra plata; nunca mueve fondos después, y nunca toca una clave privada.

**Documentación en otros idiomas:** [English](../README.md) · [Português](./README.pt-BR.md)

## Contenido

- [Instalación](#instalación)
- [Inicio rápido](#inicio-rápido)
- [Las cuatro llamadas](#las-cuatro-llamadas)
- [Características](#características)
- [Configuración](#configuración)
- [Probalo localmente (sin credenciales)](#probalo-localmente-sin-credenciales)
- [Mercado Pago](#mercado-pago)
  - [Sandbox vs. producción](#sandbox-vs-producción)
  - [Multicuenta: un comercio por país](#multicuenta-un-comercio-por-país)
  - [Link de pago vs. PIX](#link-de-pago-vs-pix)
  - [Verificación de webhooks](#verificación-de-webhooks)
- [Cómo saber si alguien pagó](#cómo-saber-si-alguien-pagó)
- [Cobrar en USDC](#cobrar-en-usdc)
- [Proveedores propios](#proveedores-propios)
- [Emitir tus propios webhooks](#emitir-tus-propios-webhooks)
- [Cotizar un pago en cripto](#cotizar-un-pago-en-cripto)
- [QR PIX independientes](#qr-pix-independientes)
- [Kit de UI en React](#kit-de-ui-en-react)
- [Modelo de seguridad](#modelo-de-seguridad)
- [Identificadores estándar](#identificadores-estándar)
- [Errores](#errores)
- [Scripts](#scripts)
- [Licencia](#licencia)

## Instalación

```bash
npm install noa-pay
```

Node ≥ 18, ESM y CJS, tipos de TypeScript incluidos. Sin SDK de ningún proveedor: todo habla la API REST cruda con `fetch`.

## Inicio rápido

```ts
import { NoaPay, FiatCurrency } from "noa-pay";

const noa = new NoaPay({
  mercadopago: {
    accessToken: "TU_ACCESS_TOKEN_DE_MERCADO_PAGO", // del panel de desarrolladores
    sandbox: true, // ver "Sandbox vs. producción" para entender por qué es explícito
  },
});

const payment = await noa.createPayment({
  amount: 5000,
  currency: FiatCurrency.ARS,
  description: "Pedido #1234",
});

console.log("Pagá acá:", payment.link);
console.log("Referencia:", payment.reference); // tuya — es contra esto que matchean los webhooks
```

`payment.link` es una URL real de Checkout Pro. `payment.qrImage` es un data URL listo para `<img src>`: siempre está cuando hay algo escaneable, ya sea porque el riel devolvió su propio QR (PIX) o porque hubo que codificar el link en uno.

## Las cuatro llamadas

```ts
// 1. Cobrar
const payment = await noa.createPayment({ amount: 5000, currency: "ARS" });

// 2. ¿Pagó? (por TU referencia — funciona en todos los rieles)
const state = await noa.findPayment(payment.reference);

// 3. El riel avisa que pasó algo
const result = await noa.handleWebhook({ body: rawBody, headers, query });
if (result.payment?.status === "approved") entregar(result.payment.reference);

// 4. ¿Cuánto es eso en USDC? (solo precio — sin wallets ni cadenas)
const quote = await noa.quoteCrypto({ amount: 5000, currency: "ARS", asset: "USDC" });
```

## Características

- **Un solo cliente.** `NoaPay` construye y guarda cada riel que configures; `noa.providers` es la lista y `noa.providersFor("BRL")` la filtra para un selector de medios de pago.
- **Mercado Pago**, los siete mercados (AR, BR, MX, CL, CO, PE, UY): links de pago de Checkout Pro, PIX (BRL), QR dinámico presencial, verificación de `x-signature`, payouts. Una instancia puede tener una cuenta por país.
- **USDC en Stellar** — cotizás un carrito en fiat, entregás dirección + memo y un URI SEP-0007 escaneable, y leés si la transferencia llegó directo de Horizon. Sin clave, sin firmar, sin SDK.
- **Cualquier otro procesador** con `createCustomProvider` — vos ponés las llamadas a la API y se mapean solos los alias comunes (`init_point`, `qr_code`, `transaction_amount`, `external_reference`…) y los estados (`paid`/`succeeded`/`accredited` → `approved`).
- **Resultados normalizados.** Todos los rieles devuelven el mismo `Payment` y `PaymentState`, con `qr`/`qrImage` completos tenga o no el riel un QR nativo.
- **Webhooks en ambas direcciones.** Verificá lo que entra (sin confiar nunca en el cuerpo para el resultado) y firmá y entregá tus propios eventos `payment.*`, con reintentos.
- **QR PIX independiente** (BR Code EMV) — armá, validá y parseá un "copia e cola" sin ningún procesador.
- **Precio en cripto** vía CoinGecko, con tu propio spread — para listar en fiat y cobrar en USDC (o al revés). Solo precio.
- **Kit de React presentacional** (`noa-pay/react`) con mappers de servidor (`noa-pay/react/server`).
- **Isomórfico**, liviano (solo `qrcode`) y tipado.

## Configuración

```ts
const noa = new NoaPay({
  // Mercado Pago — una cuenta, o una por país (ver "Multicuenta").
  mercadopago: { accessToken: "...", sandbox: true, webhookSecret: "..." },

  // Cualquier otro riel.
  providers: [miProveedorStripe, miProveedorBanco],

  // Se usa cuando una llamada no nombra riel y hay más de uno configurado.
  defaultProvider: "mercadopago",

  // Precio en cripto. Una instancia de RateOracle, u opciones de CoinGecko.
  oracle: { apiKey: process.env.COINGECKO_API_KEY },
  spread: 0.02, // margen por defecto para quoteCrypto (2%)

  // Tus webhooks salientes, firmados y entregados en cada pago resuelto.
  webhooks: { endpoints: [{ url: "https://miapp.com/hooks", secret: "..." }] },

  // Cómo se generan las referencias cuando el pedido no trae una.
  reference: () => `pedido-${Date.now()}`,
});
```

Todo es opcional. Un `NoaPay` sin rieles igual te da `quoteCrypto`.

## Probalo localmente (sin credenciales)

```bash
npm run demo:ui
```

Abre un checkout completo en `http://localhost:4000` — carrito, selector de medio de pago, QR/link, polling de estado en vivo y comprobante — construido con este SDK y los componentes reales de `noa-pay/react`. Con un `.env.test` vacío cada riel corre sobre un simulador de Mercado Pago en memoria: no se llama a nada externo y no se cobra nada. Cargá un `MP_*_ACCESS_TOKEN` real y ese riel habla con el sandbox de Mercado Pago de verdad. Ver [`.env.test.example`](../.env.test.example).

`npm run demo:ui:prod` es el mismo demo contra `.env.production`, donde `MP_SANDBOX="false"` le permite crear preferencias genuinamente cobrables. Ahí nunca cae al simulador.

## Mercado Pago

### Sandbox vs. producción

`sandbox` es un valor de configuración explícito, nunca inferido ni leído de un archivo de entorno:

```ts
new NoaPay({ mercadopago: { accessToken: "...", sandbox: true } });
```

Mercado Pago emite el mismo prefijo `APP_USR-...` para cuentas reales **y** para cada "usuario de prueba", así que el prefijo no prueba nada. Importa porque un checkout de sandbox debe abrirse por `sandbox_init_point`: un link de producción con credenciales de prueba renderiza un checkout inutilizable, y viceversa. `noa-pay` elige el correcto a partir de este flag.

Si lo omitís, el proveedor cae en detectar el prefijo `TEST-...`.

### Multicuenta: un comercio por país

Mercado Pago te da una cuenta (y un access token) por país. Un token argentino no puede procesar un cobro brasileño. En vez de un cliente por país, pasalos todos juntos:

```ts
const noa = new NoaPay({
  mercadopago: {
    accounts: {
      ARS: { accessToken: process.env.MP_AR_ACCESS_TOKEN!, webhookSecret: process.env.MP_AR_WEBHOOK_SECRET },
      BRL: { accessToken: process.env.MP_BR_ACCESS_TOKEN!, webhookSecret: process.env.MP_BR_WEBHOOK_SECRET },
    },
  },
});

await noa.createPayment({ amount: 50000, currency: "ARS" }); // → cuenta AR
await noa.createPayment({ amount: 100, currency: "BRL" });   // → cuenta BR
```

Cada cuenta resuelve su propio modo sandbox, secreto de webhook, URL de notificación y base URL de forma independiente.

`getCharge`/`verifyWebhook` no reciben pista de moneda — el payload de Mercado Pago no la trae — así que prueban cada cuenta configurada y usan la que reconozca el pago o la firma. Eso es inequívoco, no una adivinanza: un id de pago solo existe en su propia cuenta, y un HMAC solo valida contra el secreto que lo produjo.

### Link de pago vs. PIX

Son rieles genuinamente distintos, así que son métodos distintos:

| | `method: "link"` | `method: "qr"` (BRL) |
|---|---|---|
| Endpoint | Preferencia de Checkout Pro | `POST /v1/payments`, `payment_method_id: "pix"` |
| Mercados | los siete | solo Brasil |
| Sandbox | ✅ funciona | ❌ solo cuentas de producción |
| Resultado | `payment.link` | `payment.qr` (copia e cola) + `payment.qrImage` |

`method: "auto"` (el default) elige PIX para BRL y link de pago en el resto.

Mercado Pago otorga el scope de la Payments API (PIX) solo a cuentas reales de producción, así que `noa.mercadopago!.createPixCharge(...)` tira error de entrada en una cuenta sandbox en vez de dejar que la API falle con un 401 confuso.

### Verificación de webhooks

```ts
app.post("/webhooks/mercadopago", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const result = await noa.handleWebhook({
      body: req.body.toString("utf8"),
      headers: req.headers,
      url: req.originalUrl,
    });

    if (!result.ignored && result.payment?.status === "approved") {
      await entregar(result.payment.reference); // hacelo idempotente — MP reintenta
    }
    res.sendStatus(200);
  } catch (error) {
    res.sendStatus(error instanceof WebhookSignatureError ? 401 : 500);
  }
});
```

`handleWebhook` verifica el header `x-signature` (`ts=...,v1=...`, HMAC-SHA256 sobre `id:{id};request-id:{req};ts:{ts};`), parsea **los dos** formatos que manda Mercado Pago — Webhooks v2 (`data.id`) e IPN viejo (`topic=payment&id=...`, que es lo que realmente recibe un `notification_url` de Checkout Pro) —, resuelve `topic=merchant_order` hasta el pago que se concretó, y después **vuelve a traer ese pago de la API**. El cuerpo nunca decide el resultado.

Configurá `webhookSecret` por cuenta. Sin él la verificación queda deshabilitada: está bien para probar local, nunca para producción.

Para ejercitar todo el camino sin URL pública:

```ts
const request = await noa.mercadopago!.buildTestWebhook(paymentId);
await noa.handleWebhook(request);
```

## Cómo saber si alguien pagó

```ts
const state = await noa.findPayment(payment.reference); // null hasta que alguien pague
state?.status; // "pending" | "approved" | "rejected" | "refunded" | "canceled" | "expired"
```

**Usá `findPayment(reference)`, no `getPayment(id)`, para checkouts hosteados.** El `id` de un cobro de Checkout Pro es un id de *preferencia*; el pago que finalmente hace el comprador tiene otro id, y `GET /v1/payments/<preferenceId>` siempre da 404 por más que haya pagado. Tu `reference` abarca los dos, y además resuelve el caso del comprador que reintenta tras un rechazo (gana el pago aprobado sobre los anteriores).

`getPayment(id)` es la llamada correcta cuando ya tenés un id de pago real del proveedor — por ejemplo, de un webhook.

El redirect de vuelta del checkout trae `?status=approved&payment_id=...`. Son parámetros de query: cualquiera los escribe. Preguntale a la API — ver [`examples/mercadopago/confirm-order-on-return.ts`](../examples/mercadopago/confirm-order-on-return.ts).

## Cobrar en USDC

`UsdcProvider` es un riel como cualquier otro: listás un precio en pesos, lo cotiza en USDC, le da al pagador una dirección más un memo, y lee la cadena para decir si la transferencia llegó.

```ts
import { NoaPay, UsdcProvider, CoinGeckoOracle } from "noa-pay";

const noa = new NoaPay({
  providers: [
    new UsdcProvider({
      address: "GA...TU_CUENTA_RECEPTORA", // tuya; esto nunca guarda una clave
      oracle: new CoinGeckoOracle(),
      spread: 0.01,
      currencies: ["ARS", "BRL", "MXN"],
    }),
  ],
});

const payment = await noa.createPayment({ amount: 18000, currency: "ARS" });

payment.deposit;  // { network: "stellar", asset: "USDC", accountNumber, reference, amount: "11.8935574" }
payment.qr;       // web+stellar:pay?destination=…&amount=…&memo=… (SEP-0007)
payment.qrImage;  // lo mismo, renderizado — cualquier wallet de Stellar lo escanea

await noa.findPayment(payment.reference); // "pending" hasta que la transferencia llegue
```

**El memo es la referencia.** Los depósitos a una misma dirección se distinguen por memo, así que la `reference` del pago viaja como `MEMO_TEXT` de Stellar — que tiene un tope de **28 bytes**. Una referencia más larga se rechaza al crear el cobro en vez de truncarse en silencio en un memo que acreditaría el pago equivocado. La generada por defecto (`noa-<tiempo>-<random>`) entra.

**Una transferencia solo cuenta cuando cubre lo cotizado.** Ese número en USDC queda congelado al crear el cobro, a un precio que después se movió, así que no se puede recalcular más tarde: una transferencia parcial queda `pending`, nunca `approved`. El provider recuerda lo que cotizó en memoria, suficiente para un proceso; conectá `expectedAmount` a donde hayas persistido el pago para que sobreviva a un reinicio:

```ts
new UsdcProvider({
  address, oracle,
  expectedAmount: async (reference) => (await db.pagos.find(reference))?.montoUsdc,
});
```

Si le preguntás por una referencia que ni tu lookup ni su memoria conocen, **tira error** en vez de adivinar — decir `approved` con una expectativa desconocida aprobaría una transferencia de un centavo contra un pedido de 50.000 pesos.

**Sin webhooks.** Una blockchain no te llama, así que `handleWebhook` devuelve `{ ignored: true }` para este riel en vez de un error de firma por una notificación que nunca iba a llegar. Consultá con `findPayment`.

Por defecto es el USDC de Circle en mainnet sobre `https://horizon.stellar.org`; pasá `issuer`, `horizonUrl`, `assetCode`, `tolerance` (por defecto `0.01` USDC) o `maxPages` (cuánto se recorre hacia atrás el feed de pagos, por defecto 2 páginas de 200) para cambiar cualquiera de esas cosas. `CIRCLE_USDC_ISSUER` y `CIRCLE_USDC_ISSUER_TESTNET` están exportados.

## Proveedores propios

Enchufá cualquier procesador sin implementar toda la interfaz `PaymentProvider`. Vos escribís las llamadas; el adaptador normaliza el resto.

```ts
import { NoaPay, createCustomProvider } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: ["ARS"],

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
    return response.json(); // crudo — el adaptador lo mapea
  },

  getCharge: async (id) => (await fetch(`https://api.acme.test/charges/${id}`)).json(),

  // Opcional pero recomendado: habilita `noa.findPayment(reference)` en este riel.
  findChargeByReference: async (reference) =>
    (await fetch(`https://api.acme.test/charges?ref=${reference}`)).json(),

  statusMap: { liquidado: "approved" },
  webhook: { hmac: { secret: process.env.ACME_SECRET!, header: "x-acme-signature" } },
});

const noa = new NoaPay({ providers: [acme] });
```

Tres capas de adaptación, de cero esfuerzo a control total:

1. **Auto-mapeo** — `init_point`, `checkout_url`, `payment_url`, `qr_code`, `br_code`, `transaction_amount`, `external_reference`, `expires_at`… se toman solos, incluso desde anidados comunes (`data`, `payment`, `result`, `point_of_interaction.transaction_data`).
2. **`statusMap`** — se mezcla sobre una tabla de alias grande ya incluida.
3. **Hooks `adapt.*`** — mappers completos para formas raras; lo que devuelvan igual se normaliza y valida.

Un estado desconocido resuelve a `"pending"`, nunca a una aprobación falsa.

## Emitir tus propios webhooks

```ts
const noa = new NoaPay({
  mercadopago: { accessToken: "...", sandbox: true },
  webhooks: {
    endpoints: [{ url: "https://miapp.com/hooks/noa", secret: "secreto", events: ["payment.approved"] }],
  },
});
```

Cada pago que resuelve `handleWebhook` se reemite a tus endpoints como `payment.<status>`, firmado:

```
x-noa-signature: t={segundos_unix},v1={hmac_sha256_hex}
```

sobre `{t}.{rawBody}`, con reintentos y backoff exponencial. Del lado receptor:

```ts
import { verifyNoaSignature } from "noa-pay";

const ok = await verifyNoaSignature(rawBody, req.get("x-noa-signature"), secret);
```

`WebhookEmitter` también sirve suelto para tus propios tipos de evento.

## Cotizar un pago en cripto

Para un catálogo listado en fiat que querés cobrar (o recibir) en USDC:

```ts
const quote = await noa.quoteCrypto({ amount: 5000, currency: "ARS", asset: "USDC", spread: 0.02 });

quote.rate;          // mid-market, de CoinGecko
quote.effectiveRate; // rate * (1 + spread) — el margen es tuyo
quote.cryptoAmount;  // lo que manda el pagador
```

Pasá `cryptoAmount` en vez de `amount` para convertir al revés. Las cotizaciones se cachean un rato para que una ráfaga no pegue a la API en cada llamada, y la key es opcional.

Esto es **solo precio**: sin wallet, sin cadena, sin transferencia. Qué hacés con `cryptoAmount` es tuyo.

## QR PIX independientes

Sin procesador, sin API key, sin backend:

```ts
import { Pix } from "noa-pay";

const qr = Pix.create({
  pixKey: "pagos@miempresa.com.br",
  merchantName: "Mi Empresa",
  merchantCity: "Sao Paulo",
  amount: 99.9,
  txid: "PEDIDO42",
});

qr.toString();         // el payload "copia e cola"
await qr.toDataURL();  // data URL PNG
await qr.toSVG();      // SVG escalable
await qr.toTerminal(); // escaneable desde la terminal

Pix.validate(code); // chequeo de CRC16
Pix.parse(code);    // decodifica clave, nombre, ciudad, monto, txid
Pix.fromCode(code); // envuelve un payload que te dio un procesador, para renderizarlo
```

## Kit de UI en React

```tsx
import { ReceivePayment, PaymentMethodCard, CartItemRow, SummaryRow } from "noa-pay/react";
import { paymentToDetailRows, paymentToQrProps } from "noa-pay/react/server";

// Servidor: convertí respuestas del SDK en props planas.
const rows = paymentToDetailRows(payment);

// Cliente: pura presentación, sin red ni claves.
<ReceivePayment amount="R$ 199,80" qr={{ src: payment.qrImage }} paymentLink={payment.link} rows={rows} />;
```

`noa-pay/react` es seguro en el cliente: los componentes toman props planas y no hacen llamadas de red. `noa-pay/react/server` tiene los mappers que convierten `Payment`, `PaymentState`, `Charge` y `CryptoQuote` en esas props, así las claves quedan en el servidor. Los colores salen de custom properties `--noa-*` (con fallbacks de modo claro), así que una página que defina overrides de modo oscuro re-tematiza todo el kit. Microcopy en inglés, español y portugués vía `locale`.

## Modelo de seguridad

- **El cuerpo de un webhook es un aviso, nunca la verdad.** `handleWebhook` verifica la firma y después vuelve a traer el pago de la API del proveedor, y reporta *eso*.
- **Una firma inválida tira error.** `handleWebhook` lanza `WebhookSignatureError` en vez de devolver un campo falsy que podrías olvidarte de mirar. Pasá `{ throwOnInvalid: false }` si preferís manejarlo como resultado.
- **Nada se adivina.** ¿Más de un riel configurado y ninguno nombrado? Error. ¿Una moneda que el riel no soporta? Error, antes de mandar el request. ¿Un estado desconocido del proveedor? `"pending"` — nunca una aprobación falsa.
- **Sandbox es explícito**, nunca inferido de un prefijo de token que no distingue una cosa de la otra.
- **Sin claves en el navegador.** El kit de React es presentacional; los mappers que tocan tipos del SDK viven detrás de `noa-pay/react/server`.

## Identificadores estándar

```ts
import { FiatCurrency, Country, Asset, PaymentStatuses } from "noa-pay";

FiatCurrency.ARS; // "ARS"  — los siete mercados de Mercado Pago
Country.BR;       // "BR"
Asset.USDC;       // "USDC" — solo para quoteCrypto
PaymentStatuses.Approved; // "approved"
```

Cada uno es un objeto const congelado **y**, con el mismo nombre, un tipo unión de sus valores — así `FiatCurrency` sirve como namespace (`FiatCurrency.ARS`) y como anotación de tipo (`currency: FiatCurrency`). En runtime son strings comunes, así que un `"ARS"` crudo sigue andando; esto solo agrega una puerta tipada donde un typo pasa a ser error de compilación en vez de un 400.

Un proveedor propio puede aceptar cualquier otro código — `currencies: []` significa sin restricción.

## Errores

Todo hereda de `NoaError`:

| Error | Cuándo |
|---|---|
| `ProviderError` | Falló una llamada a la API de un proveedor (trae `provider`, `status`, `body`) |
| `WebhookSignatureError` | Un webhook entrante no pasó la verificación |
| `OracleError` | El oráculo no pudo producir un precio |
| `PixError` | No se pudo armar o parsear un payload PIX |
| `NoaError` | Errores de configuración y uso (sin proveedor, riel ambiguo, monto inválido…) |

## Scripts

| Script | Qué hace |
|---|---|
| `npm run build` | Build ESM + CJS + tipos con tsup |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Corre los tests |
| `npm run quickstart` | El script de inicio rápido |
| `npm run demo:ui` | Demo de checkout en `:4000` (simulador por defecto) |
| `npm run demo:ui:prod` | Demo de checkout en `:4001`, contra `.env.production` |
| `npm run demo:link` / `demo:pix` | Los rieles de Mercado Pago, por separado |
| `npm run demo:webhook` | Ejemplo de servidor de webhooks |
| `npm run demo:return` | Ejemplo de confirmación al volver del checkout |

## Licencia

MIT
