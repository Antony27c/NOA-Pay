/** Tests for the standard FiatCurrency/Country/Asset identifiers. */

import { describe, expect, it } from "vitest";
import {
  Asset,
  Country,
  FiatCurrency,
  PaymentMethods,
  PaymentStatuses,
  TERMINAL_PAYMENT_STATUSES,
} from "@/atoms/enums";

describe("FiatCurrency", () => {
  it("covers every Mercado Pago market, plus USD for the market-agnostic rails", () => {
    expect(Object.values(FiatCurrency).sort()).toEqual(
      ["USD", "ARS", "BRL", "CLP", "COP", "MXN", "PEN", "UYU"].sort(),
    );
  });

  it("has no Country counterpart for USD — it isn't one market's currency", () => {
    expect(Object.keys(Country)).not.toContain("US");
  });
});

describe("Country", () => {
  it("mirrors FiatCurrency 1:1 for the same markets (AR, BR, MX, CL, CO, PE, UY)", () => {
    expect(Object.keys(Country).sort()).toEqual(["AR", "BR", "CL", "CO", "MX", "PE", "UY"].sort());
    expect(Country.AR).toBe("AR");
    expect(Country.BR).toBe("BR");
  });
});

describe("Asset", () => {
  it("standardizes the crypto symbols the oracle can price a payment in", () => {
    expect(Asset.USDC).toBe("USDC");
    expect(Asset.XLM).toBe("XLM");
    expect(Object.values(Asset)).toContain("BTC");
  });
});

describe("PaymentMethods / PaymentStatuses", () => {
  it("exposes the four request methods, with `auto` among them", () => {
    expect(Object.values(PaymentMethods).sort()).toEqual(["auto", "link", "qr", "transfer"]);
  });

  it("treats every status except `pending` as terminal", () => {
    const terminal = [...TERMINAL_PAYMENT_STATUSES];
    expect(terminal).not.toContain(PaymentStatuses.Pending);
    expect(terminal.sort()).toEqual(
      Object.values(PaymentStatuses)
        .filter((s) => s !== PaymentStatuses.Pending)
        .sort(),
    );
  });
});
