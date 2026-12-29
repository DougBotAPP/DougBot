import { describe, expect, test } from "bun:test";
import { formatFunnelMoney, formatFunnelWhen } from "@/components/whatsapp/funnel-words";

describe("WhatsApp funnel cached Intl formatters", () => {
  test("formatFunnelMoney matches toLocaleString BRL output across locales", () => {
    for (const locale of ["pt-BR", "en"]) {
      for (const cents of [0, 1, 99, 12345, 987654321]) {
        expect(formatFunnelMoney(locale, cents)).toBe(
          (cents / 100).toLocaleString(locale, { style: "currency", currency: "BRL" }),
        );
      }
    }
  });

  test("formatFunnelWhen matches toLocaleString short date/time output across locales", () => {
    const samples = ["2026-01-15T09:05:00.000Z", "2026-12-26T23:59:00.000Z"];
    for (const locale of ["pt-BR", "en"]) {
      for (const iso of samples) {
        expect(formatFunnelWhen(locale, iso)).toBe(
          new Date(iso).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }),
        );
      }
    }
  });
});
