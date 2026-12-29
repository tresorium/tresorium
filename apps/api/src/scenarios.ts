import {
  type CompareScenariosBodyDto,
  CompareScenariosBodySchema,
  type CompareScenariosResponseDto,
  CompareScenariosResponseSchema,
} from "@tresorium/contracts";
import {
  type BudgetPath,
  breakEven,
  compareScenarios,
  type Day,
  evaluateDefaultScenario,
  type Ratio,
  type Strategy,
} from "@tresorium/core";
import type { FastifyInstance } from "fastify";
import { registerV1Route } from "./routes.js";

export interface RegisterScenarioRoutesOptions {
  readonly auditEnabled?: boolean;
}

export function runScenarioComparison(
  body: CompareScenariosBodyDto,
): CompareScenariosResponseDto {
  const path: BudgetPath = {
    initial: BigInt(body.path.initialMinor),
    monthly: body.path.monthlyMinor.map((m) => BigInt(m)),
    release: body.path.release,
    coupons: body.path.coupons,
    benefits: body.path.benefits,
  };
  const rate: Ratio = { n: BigInt(body.rate.n), d: BigInt(body.rate.d) };
  const inflation: Ratio = {
    n: BigInt(body.inflation.n),
    d: BigInt(body.inflation.d),
  };
  const feeBps = BigInt(body.feeBps);
  const loanPrincipal = body.loanPrincipalMinor
    ? BigInt(body.loanPrincipalMinor)
    : 0n;
  const loanRate: Ratio = body.loanRate
    ? { n: BigInt(body.loanRate.n), d: BigInt(body.loanRate.d) }
    : { n: 0n, d: 10000n };

  const evalOne = (kind: Strategy, p: BudgetPath, r: Ratio) =>
    evaluateDefaultScenario({
      kind,
      path: p,
      start: body.startDay as Day,
      rate: r,
      inflation,
      feeBps,
      loanPrincipal,
      loanRate,
      ...(body.loanTermMonths !== undefined
        ? { loanTermMonths: body.loanTermMonths }
        : {}),
      releaseOn: (body.releaseOn?.[kind] as Day | undefined) ?? null,
      okiQualified: body.okiQualified ?? null,
      applyTaxes: true,
    });

  const baseScenarios = compareScenarios(path, evalOne, rate);
  const referenceScenario = baseScenarios.find(
    (s) => s.kind === body.reference,
  )!;

  const allGaps: string[] = [];
  const enriched = baseScenarios.map((s) => {
    const sGaps = [...(s.gaps ?? [])];
    for (const g of sGaps) {
      if (!allGaps.includes(g)) allGaps.push(g);
    }
    let be: bigint | null = null;
    if (s.kind !== body.reference && s.kind !== "shorten" && s.kind !== "reduce") {
      be = breakEven((bps) => {
        const candidate = evalOne(s.kind, path, { n: bps, d: 10_000n });
        return candidate.net - referenceScenario.net;
      });
    }
    return {
      kind: s.kind,
      paidMinor: s.paid.toString(),
      netMinor: s.net.toString(),
      realMinor: s.real.toString(),
      savedInterestMinor: s.savedInterest.toString(),
      taxes: s.taxes.map((tx) => ({
        day: tx.day,
        kind: tx.kind,
        amountMinor: tx.amount.toString(),
      })),
      liquidOn: s.liquidOn,
      breakEvenBps: be !== null ? be.toString() : null,
      status: (s.status ?? "complete") as "complete" | "partial",
      gaps: sGaps,
    };
  });

  return {
    status: allGaps.length > 0 ? "partial" : "complete",
    currency: (body.currency ?? "PLN") as CompareScenariosResponseDto["currency"],
    startDay: body.startDay,
    reference: body.reference,
    noAffiliateRanking: true,
    gaps: allGaps,
    scenarios: enriched,
  };
}

export function registerScenarioRoutes(
  app: FastifyInstance,
  _options: RegisterScenarioRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "POST",
    path: "/portfolio-plans/compare",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "portfolio_planning",
    idempotent: false,
    summary:
      "Compare 9 equal-budget instrument and loan-overpayment scenarios with exact break-even rate and OKI qualification gating",
    tags: ["portfolio-planning"],
    bodySchema: CompareScenariosBodySchema,
    responseSchema: CompareScenariosResponseSchema,
    handler: async ({ withScope: runScoped, body }) => {
      const result = await runScoped(async () => runScenarioComparison(body));
      return { statusCode: 200, body: result };
    },
  });
}
