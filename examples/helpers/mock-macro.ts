/**
 * Local stand-in for Banco Macro's "Click de Pago" payment button.
 *
 * Click de Pago has no public sandbox and no self-service credentials — it's
 * commercially onboarded per company — so this is an in-memory fake of the
 * shape such a button exposes: create a charge, get a hosted URL back, read
 * its status, and look it up by the merchant's own reference.
 *
 * It exists so the rail is walkable in the demo and so the wiring is real
 * where it can be: everything here is plugged in through
 * `createCustomProvider`, exactly as a real integration would be. Swap these
 * three functions for HTTP calls once you have credentials and nothing else
 * about the integration changes.
 */

export interface MockMacroCharge {
  id: string;
  status: string;
  amount: number;
  currency: string;
  external_reference: string;
  checkout_url: string;
}

export function createMockMacro() {
  const charges = new Map<string, MockMacroCharge>();
  let nextId = 5001;

  /** Create the charge. Mirrors a payment-button "generate link" call. */
  async function createCharge(request: { amount: number; currency: string; reference: string }): Promise<MockMacroCharge> {
    const id = `macro-${nextId++}`;
    const charge: MockMacroCharge = {
      id,
      status: "pendiente",
      amount: request.amount,
      currency: request.currency,
      external_reference: request.reference,
      checkout_url: `https://botonpp.macroclickpago.example/checkout/${id}`,
    };
    charges.set(id, charge);
    return charge;
  }

  async function getCharge(id: string): Promise<MockMacroCharge | null> {
    return charges.get(id) ?? null;
  }

  async function findChargeByReference(reference: string): Promise<MockMacroCharge | null> {
    for (const charge of charges.values()) {
      if (charge.external_reference === reference) return charge;
    }
    return null;
  }

  /** Simulate the payer completing the payment on the bank's hosted page. */
  function pay(id: string): void {
    const charge = charges.get(id);
    if (!charge) throw new Error(`Unknown Macro charge ${id}`);
    charge.status = "acreditado";
  }

  return { createCharge, getCharge, findChargeByReference, pay };
}
