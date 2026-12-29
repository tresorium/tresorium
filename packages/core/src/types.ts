export type Id = string;
export type Day = string;
export type Instant = string;
export type Currency = string;

export interface Ratio {
  readonly n: bigint;
  readonly d: bigint;
}

export interface Money {
  readonly minor: bigint;
  readonly currency: Currency;
}

export interface Qty {
  readonly atoms: bigint;
  readonly scale: number;
}

export const ROLES = ["owner", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const WORKSPACE_KINDS = ["personal", "household", "business"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export const MEMBERSHIP_STATUSES = ["active", "invited", "revoked"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const VISIBILITIES = ["private", "shared"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const VIEWS = ["mine", "ours", "all"] as const;
export type View = (typeof VIEWS)[number];

export interface Ctx {
  readonly workspace_id: Id;
  readonly user_id: Id;
  readonly role: Role;
}

export interface Scope {
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is Id {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return (
    typeof value === "string" &&
    (WORKSPACE_KINDS as readonly string[]).includes(value)
  );
}

export function isVisibility(value: unknown): value is Visibility {
  return (
    typeof value === "string" &&
    (VISIBILITIES as readonly string[]).includes(value)
  );
}

export function assertValidRatio(ratio: Ratio): Ratio {
  if (ratio.d <= 0n) {
    throw new RangeError("Ratio denominator d must be strictly positive (d > 0)");
  }
  return ratio;
}

export class DomainError extends Error {
  readonly statusCode: number;
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    message: string,
    options: {
      statusCode: number;
      code: string;
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.statusCode = options.statusCode;
    this.status = options.statusCode;
    this.code = options.code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export class UnauthorizedError extends DomainError {
  constructor(
    message = "Unauthorized",
    options: { code?: string; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 401,
      code: options.code ?? "UNAUTHORIZED",
      cause: options.cause,
    });
  }
}

export class ForbiddenError extends DomainError {
  constructor(
    message = "Forbidden",
    options: { code?: string; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 403,
      code: options.code ?? "FORBIDDEN",
      cause: options.cause,
    });
  }
}

export class NotFoundError extends DomainError {
  constructor(
    message = "Not Found",
    options: { code?: string; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 404,
      code: options.code ?? "NOT_FOUND",
      cause: options.cause,
    });
  }
}

export class ConflictError extends DomainError {
  constructor(
    message = "Conflict",
    options: { code?: string; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 409,
      code: options.code ?? "CONFLICT",
      details: options.details,
      cause: options.cause,
    });
  }
}

export class ValidationError extends DomainError {
  constructor(
    message = "Validation failed",
    options: { code?: string; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 422,
      code: options.code ?? "VALIDATION_ERROR",
      details: options.details,
      cause: options.cause,
    });
  }
}

export class NotConfiguredError extends DomainError {
  constructor(
    message = "Provider is not configured",
    options: { code?: string; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 503,
      code: options.code ?? "NOT_CONFIGURED",
      cause: options.cause,
    });
  }
}
