/**
 * Local Stellar Horizon simulator for the runnable examples.
 *
 * Implements just the one endpoint `UsdcProvider` reads — the account's
 * payment feed (`GET /accounts/{address}/payments?join=transactions`) — over
 * an in-memory list, so the USDC rail can be walked end to end with no
 * network, no account and no real USDC.
 *
 * `pay(reference, amount)` simulates a payer sending the transfer: it
 * appends a credit memo'd with `reference`, exactly as Horizon would report
 * it. Anything else 404s, so a call this mock doesn't cover fails loudly
 * rather than looking like "nobody paid".
 */

export interface MockHorizonOptions {
  /** The receiving account the feed belongs to. */
  address: string;
  /** Asset issuer credits are reported under. */
  issuer: string;
  /** Asset code. Default: "USDC". */
  assetCode?: string;
}

interface MockPaymentRecord {
  type: string;
  amount: string;
  asset_code: string;
  asset_issuer: string;
  from: string;
  to: string;
  transaction_hash: string;
  created_at: string;
  transaction: { memo: string; memo_type: string; successful: boolean };
}

export function createMockHorizon({ address, issuer, assetCode = "USDC" }: MockHorizonOptions) {
  /** Newest first, the order Horizon returns with `order=desc`. */
  const records: MockPaymentRecord[] = [];
  let nextHash = 1;

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const expected = `/accounts/${address}/payments`;

    if (url.pathname === expected || url.pathname === encodeURI(expected)) {
      return new Response(JSON.stringify({ _embedded: { records } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ title: `mock horizon has no route for ${url.pathname}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  /** Simulate a payer sending `amount` USDC with `reference` as the memo. */
  function pay(reference: string, amount: number | string): void {
    records.unshift({
      type: "payment",
      amount: Number(amount).toFixed(7),
      asset_code: assetCode,
      asset_issuer: issuer,
      from: "GDEMOPAYER00000000000000000000000000000000000000000000000",
      to: address,
      transaction_hash: `mock-tx-${nextHash++}`,
      created_at: new Date().toISOString(),
      transaction: { memo: reference, memo_type: "text", successful: true },
    });
  }

  return { fetchImpl, pay };
}
