import {
  parseLocaleDecimalToMinor,
  parsePercentageToBps,
} from "@tresorium/ui/formatMoney";

export interface AllowanceFormConversionInput {
  readonly amountText: string;
  readonly currency: string;
  readonly spendPct: string;
  readonly savePct: string;
  readonly sharePct: string;
}

export type AllowanceFormConversionResult =
  | {
      readonly ok: true;
      readonly amountMinor: string;
      readonly spendBps: number;
      readonly saveBps: number;
      readonly shareBps: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "INVALID_AMOUNT"
        | "INVALID_PERCENTAGE"
        | "PERCENTAGE_SUM_MISMATCH";
    };

export function convertAllowanceFormToPayload(
  input: AllowanceFormConversionInput,
): AllowanceFormConversionResult {
  const minor = parseLocaleDecimalToMinor(input.amountText, input.currency);
  if (minor === null || minor < 0n) {
    return { ok: false, reason: "INVALID_AMOUNT" };
  }
  const spendBps = parsePercentageToBps(input.spendPct);
  const saveBps = parsePercentageToBps(input.savePct);
  const shareBps = parsePercentageToBps(input.sharePct);
  if (spendBps === null || saveBps === null || shareBps === null) {
    return { ok: false, reason: "INVALID_PERCENTAGE" };
  }
  if (spendBps + saveBps + shareBps !== 10_000) {
    return { ok: false, reason: "PERCENTAGE_SUM_MISMATCH" };
  }
  return {
    ok: true,
    amountMinor: minor.toString(10),
    spendBps,
    saveBps,
    shareBps,
  };
}
