import type { Currency, Day, Id } from "./types.js";

export interface Period {
  readonly from: Day;
  readonly to: Day;
}

export interface CalculationReportSource {
  readonly id: string;
  readonly day: Day;
  readonly version: string;
}

export interface CalculationReport<T> {
  readonly value: T | null;
  readonly period: Period;
  readonly currency: Currency;
  readonly complete: boolean;
  readonly missing: string[];
  readonly sources: CalculationReportSource[];
  readonly asOf: Day;
  readonly version: string;
  readonly assumptions: string[];
}

export interface SourcePart {
  readonly transactionId: Id;
  readonly splitId: Id | null;
  readonly minor: bigint;
}
