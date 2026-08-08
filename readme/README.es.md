# noa-pay

Adaptador de paywall para Latinoamérica. Cobrá con rieles de pago regionales (QR y links de pago de Mercado Pago, PIX, SPEI, o tu propio proveedor), confirmá el cobro desde un webhook verificado y desbloqueá el contenido que se pagó — con permisos, vencimiento y revocación incluidos.

> Esta es una versión resumida. La documentación completa está en el [README en inglés](../README.md).

## Instalación

```bash
npm install noa-pay
```

Node ≥ 18, ESM y CJS, tipos de TypeScript incluidos. Sin SDKs de proveedores: todo habla REST con `fetch`.

## Características

- **Un solo cliente** — `NoaClient` conecta Mercado Pago, el motor de paywall, el control de acceso, Etherfuse, Koywe y los helpers SEP desde un único objeto de configuración.
- **Cobrar → confirmar → desbloquear** — generás un QR o link de pago; cuando el pago se confirma, el motor lo verifica y otorga el acceso automáticamente.
- **Control de acceso real** — permisos con vencimiento, renovación anticipada que se acumula, revocación, y un `check` que dice *por qué* se denegó el acceso.
- **Nunca confía en el cuerpo del webhook** — verifica la firma, vuelve a leer el pago desde la API del proveedor y concilia el monto antes de desbloquear nada. Los duplicados son idempotentes.
- **Webhooks en ambas direcciones** — consume los del proveedor y emite los tuyos, firmados.

## Probalo local (sin credenciales)

```bash
npm run demo   # link → QR → webhook firmado → desbloqueo automático → vencimiento, renovación, revocación
```

Usa un simulador local de Mercado Pago: falsea un pago aprobado y arma una **petición de webhook firmada con el mismo esquema HMAC que usa Mercado Pago real**. Todo lo que pasa después de la capa HTTP es el pipeline de producción.

## Uso

```ts
import { NoaClient, FiatCurrency } from "noa-pay";

const noa = new NoaClient({
  mercadopago: {
    accessToken: "TU_ACCESS_TOKEN_DE_MERCADO_PAGO",
    sandbox: true, // explícito a propósito: nunca se infiere del formato del token
  },
  defaults: { accessDuration: 30 * 24 * 60 * 60 * 1000 }, // 30 días
});

// 1. Creá el pago. `subject` es quién paga, `resource` es qué desbloquea.
const payment = await noa.payments!.createPayment({
  provider: "mercadopago",
  amount: 5000,
  currency: FiatCurrency.ARS,
  subject: user.id,
  resource: "articulo-42",
  method: "link", // o "qr" para PIX
  description: "Desbloquear: La nota completa",
});

console.log(payment.charge.link); // mandá al usuario acá a pagar
```

```ts
// 2. Recibí el webhook de Mercado Pago. Eso es todo: el motor verifica la
// firma, relee el pago, chequea el monto y desbloquea el acceso.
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
// 3. Protegé el contenido.
app.get("/articulos/:id", async (req, res) => {
  if (!(await noa.hasAccess(req.user.id, req.params.id))) return res.sendStatus(402);
  res.send(articulo);
});
```

**Si el webhook no llega** (entrega lenta, o un servidor de desarrollo al que Mercado Pago no puede llegar), `confirmPayment` relee el pago desde el proveedor y aplica la misma conciliación. Es seguro llamarlo varias veces: un pago que ya desbloqueó acceso devuelve `duplicate` y no otorga nada dos veces.

```ts
const result = await noa.payments!.confirmPayment(payment.id);
```

## Acceso, vencimiento y revocación

Los permisos viven en `noa.access` y usan tus propios ids. No hace falta un pago: podés otorgar acceso directo para regalarlo, hacer una prueba gratis o migrar clientes existentes.

```ts
// Desbloqueo permanente (una compra única que no vence).
await noa.access.grant({ subject: user.id, resource: "articulo-42" });

// Con vencimiento.
await noa.access.grant({ subject: user.id, resource: "plan-pro", duration: 30 * DIA });

// Renovar antes de tiempo SE ACUMULA sobre lo ya pagado, no lo descarta.
await noa.access.grant({ subject: user.id, resource: "plan-pro", duration: 30 * DIA, extend: true });

// Reembolso, contracargo, abuso. El registro se conserva con `revokedAt`, no se borra.
await noa.access.revoke(entitlement.id);
```

`check` dice *por qué* se denegó, para que "tu suscripción venció" y "esto es contenido pago" no colapsen en el mismo 402:

```ts
const { allowed, reason, entitlement } = await noa.checkAccess(user.id, "plan-pro");
// reason: "not_granted" | "expired" | "revoked"
```

Los pagos confirmados por el motor otorgan con `extend: true` automáticamente.

## Rieles cripto

Etherfuse, Koywe y Abroad vienen incluidos, pero son **rampas cripto, no procesadores de pago**: su cobro es inseparable de una compra de cripto. Cotizan ellos mismos, exigen una wallet destino, y el dinero llega *a esa wallet*, no a una cuenta de comercio. Para un cobro de paywall común usá Mercado Pago o tu propio riel con `CustomProvider`.

```ts
const payment = await noa.payments!.createPayment({
  provider: "abroad",
  amount: 100,
  currency: FiatCurrency.BRL,
  crypto: { destinationAddress: "DIRECCION_STELLAR_DEL_USUARIO", asset: Asset.USDC },
});
```

`spread` siempre es `0`: el riel cotiza un precio único y esta librería no agrega nada encima. No hay ningún oráculo de precios.

## Proveedores propios

Cualquier pasarela se conecta con `createCustomProvider` — le pasás tus llamadas HTTP y cómo verificar su webhook:

```ts
import { createCustomProvider, NoaClient } from "noa-pay";

const acme = createCustomProvider({
  name: "acme",
  currencies: ["ARS"],
  createCharge: async (request) => /* tu POST */,
  getCharge: async (id) => /* tu GET */,
  webhook: { hmac: { secret: "TU_SECRETO", header: "x-acme-signature" } },
});

const noa = new NoaClient({ customProviders: [acme] });
```

## Emitir tus propios webhooks

```ts
const noa = new NoaClient({
  mercadopago: { /* ... */ },
  webhooks: { endpoints: [{ url: "https://miapp.com/hooks/noa", secret: "TU_SECRETO" }] },
});
```

Cada entrega va firmada (`x-noa-signature: t=...,v1=...`). Verificala del otro lado con `verifyNoaSignature(rawBody, header, secret)`.

Eventos: `payment.created`, `payment.paid`, `payment.rejected`, `payment.mismatch`, `payment.canceled`, `access.granted`.

## Persistencia

Por defecto los pagos y los permisos viven en memoria (bien para desarrollo, pero un reinicio pierde todo y todos los usuarios pierden lo que compraron). En producción implementá `PaymentStore` (5 métodos) y `AccessStore` (4 métodos) sobre tu base de datos:

```ts
const noa = new NoaClient({
  mercadopago: { /* ... */ },
  store: new MiPaymentStore(),
  accessStore: new MiAccessStore(),
});
```

## Modelo de seguridad

- El cuerpo del webhook nunca se cree: el motor relee el pago desde la API del proveedor antes de desbloquear nada.
- El monto pagado tiene que coincidir con lo cobrado (± `defaults.amountTolerance`), o no se desbloquea nada.
- Los webhooks duplicados son idempotentes: un pago otorga acceso exactamente una vez.
- Un pago que llega a `paid` pero cuyo permiso falla queda en `paid` sin `entitlementId`, y el error se emite en vez de lanzarse: el dinero ya se cobró y el webhook igual hay que responderlo. El hueco queda visible y se reintenta con `noa.access.grant(...)`.
- La librería nunca lee `process.env` ni ningún archivo de configuración por su cuenta: cada credencial es un parámetro explícito del constructor.

## Errores

| Error | Significado |
|---|---|
| `ProviderError` | Falló una llamada a la API de un proveedor (`.provider`, `.status`, `.body`) |
| `PaymentError` | No se pudo crear, encontrar o transicionar un pago |
| `AccessError` | No se pudo otorgar, encontrar o revocar un permiso |
| `WebhookSignatureError` | Firma de webhook inválida |
| `NoaError` | Clase base de todos los anteriores |

## Licencia

MIT
