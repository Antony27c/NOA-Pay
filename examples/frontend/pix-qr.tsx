/**
 * Frontend example (React): render a PIX QR in the browser.
 *
 * NEVER put a processor's API key in the frontend: charges are created in
 * your backend, and the frontend only receives the "copia e cola" code it
 * hands back. Building the QR image from that code is pure client-side work
 * — no key, no network.
 */

import { useEffect, useState } from "react";
import { Pix } from "noa-pay";

export function PixCheckout({ pixCode }: { pixCode: string }) {
  const [qrUrl, setQrUrl] = useState<string>();

  useEffect(() => {
    // The backend created the charge and handed us the copia-e-cola code:
    Pix.fromCode(pixCode, { validate: false }).toDataURL({ width: 280 }).then(setQrUrl);
  }, [pixCode]);

  const parsed = Pix.parse(pixCode);

  return (
    <div>
      <h2>Pay with PIX</h2>
      {qrUrl && <img src={qrUrl} alt="PIX QR" />}
      <p>
        {parsed.merchantName} — R$ {parsed.amount}
      </p>
      <button onClick={() => navigator.clipboard.writeText(pixCode)}>
        Copy PIX code
      </button>
    </div>
  );
}

/** You can also generate your own static charge QRs, no backend and no processor at all: */
export function StaticPixQr() {
  const [svg, setSvg] = useState<string>();

  useEffect(() => {
    Pix.create({
      pixKey: "payments@mycompany.com.br",
      merchantName: "My Company",
      merchantCity: "Sao Paulo",
      amount: 99.9,
      txid: "ORDER42",
    })
      .toSVG({ width: 280 })
      .then(setSvg);
  }, []);

  return svg ? <div dangerouslySetInnerHTML={{ __html: svg }} /> : null;
}
