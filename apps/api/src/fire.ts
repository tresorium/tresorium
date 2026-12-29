import {
  type FireSimulationBodyDto,
  FireSimulationBodySchema,
  type FireSimulationResponseDto,
  FireSimulationResponseSchema,
} from "@tresorium/contracts";
import {
  type Day,
  type FireAccount,
  type FireMonth,
  simulateFire,
  ValidationError,
} from "@tresorium/core";
import type { FastifyInstance } from "fastify";
import { registerV1Route } from "./routes.js";

export interface RegisterFireRoutesOptions {
  readonly auditEnabled?: boolean;
}

export function runFireSimulation(
  body: FireSimulationBodyDto,
): FireSimulationResponseDto {
  if (body.months.length !== body.horizonMonths) {
    throw new ValidationError(
      `months length (${body.months.length}) must match horizonMonths (${body.horizonMonths})`,
    );
  }

  const accounts: FireAccount[] = body.accounts.map((a) => ({
    ...(a.id ? { id: a.id } : {}),
    kind: a.kind,
    value: BigInt(a.valueMinor),
    available: a.availableDay as Day,
  }));

  const months: FireMonth[] = body.months.map((m) => ({
    income: BigInt(m.incomeMinor),
    expense: BigInt(m.expenseMinor),
    debt: BigInt(m.debtMinor),
    contribution: BigInt(m.contributionMinor),
    pension: BigInt(m.pensionMinor),
    growth: { n: BigInt(m.growth.n), d: BigInt(m.growth.d) },
    inflation: { n: BigInt(m.inflation.n), d: BigInt(m.inflation.d) },
    tax: BigInt(m.taxMinor),
    fees: BigInt(m.feesMinor),
  }));

  const result = simulateFire({
    preset: body.preset,
    start: body.startDay as Day,
    annualGap: BigInt(body.annualGapMinor),
    withdrawal: {
      n: BigInt(body.withdrawalRate.n),
      d: BigInt(body.withdrawalRate.d),
    },
    accounts,
    months,
    ...(body.stressMonth !== undefined ? { stressMonth: body.stressMonth } : {}),
    ...(body.stressDrop
      ? {
          stressDrop: {
            n: BigInt(body.stressDrop.n),
            d: BigInt(body.stressDrop.d),
          },
        }
      : {}),
    ...(body.presetReturnDelta
      ? {
          presetReturnDelta: {
            n: BigInt(body.presetReturnDelta.n),
            d: BigInt(body.presetReturnDelta.d),
          },
        }
      : {}),
  });

  const rentalMode = body.rentalMode ?? "none";

  return {
    preset: body.preset,
    currency: (body.currency ?? "PLN") as FireSimulationResponseDto["currency"],
    startDay: body.startDay,
    horizonMonths: body.horizonMonths,
    ownerOccupiedHomeExcluded: true,
    rentalMode,
    targetMinor: result.target.toString(),
    coverage: result.coverage
      ? { n: result.coverage.n.toString(), d: result.coverage.d.toString() }
      : null,
    goalYear: result.goalYear,
    extraMonthlyMinor:
      result.extraMonthly !== null ? result.extraMonthly.toString() : null,
    bridgeMinor: result.bridge.toString(),
    depletionDay: result.depletion,
    debtFreeDay: result.debtFreeDay,
    nominalMinor: result.nominal.map((v) => v.toString()),
    realMinor: result.real.map((v) => v.toString()),
    assumptions: [...result.assumptions],
  };
}

export function registerFireRoutes(
  app: FastifyInstance,
  _options: RegisterFireRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "POST",
    path: "/portfolio-plans/fire",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "portfolio_planning",
    idempotent: false,
    summary:
      "Simulate deterministic FIRE, retirement account access (IKE/IKZE/PPK/OKI), inflation deflation, and liquidity bridge",
    tags: ["portfolio-planning"],
    bodySchema: FireSimulationBodySchema,
    responseSchema: FireSimulationResponseSchema,
    handler: async ({ withScope: runScoped, body }) => {
      const result = await runScoped(async () => runFireSimulation(body));
      return { statusCode: 200, body: result };
    },
  });
}
