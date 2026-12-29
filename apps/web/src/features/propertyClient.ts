export type AssetHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export function buildIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Builds request headers for Property & Debts API calls.
 * All non-GET requests (including read-only POST simulations without
 * `idempotencyPrefix`) attach `x-csrf-token` and JSON content-type.
 */
export async function buildAssetRequestHeaders(params: {
  readonly method: AssetHttpMethod;
  readonly idempotencyPrefix?: string;
  readonly getCsrfToken: () => Promise<string>;
}): Promise<Record<string, string>> {
  if (params.method === "GET") {
    return {};
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-csrf-token": await params.getCsrfToken(),
  };
  if (params.idempotencyPrefix) {
    headers["idempotency-key"] = buildIdempotencyKey(params.idempotencyPrefix);
  }
  return headers;
}
