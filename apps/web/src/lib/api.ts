import type {
  AccrueSubscriptionSplitBodyDto,
  AccrueSubscriptionSplitResponseDto,
  ListLocalPartiesResponseDto,
  ListSubscriptionSplitsResponseDto,
  PersonalLoanReminderItemDto,
  PersonalLoanRemindersResponseDto,
  SubscriptionSplitDto,
  SubscriptionSplitResponseDto,
  UpsertSubscriptionSplitBodyDto,
} from "@tresorium/contracts";
import type { View } from "@tresorium/core";
import {
  fetchUserPreferences,
  saveUserPreferences,
  type UserUiPreferencesDto,
} from "../preferencesClient.js";

export type {
  AccrueSubscriptionSplitBodyDto,
  AccrueSubscriptionSplitResponseDto,
  ListLocalPartiesResponseDto,
  ListSubscriptionSplitsResponseDto,
  PersonalLoanReminderItemDto,
  PersonalLoanRemindersResponseDto,
  SubscriptionSplitDto,
  SubscriptionSplitResponseDto,
  UpsertSubscriptionSplitBodyDto,
  UserUiPreferencesDto,
};

export { fetchUserPreferences, saveUserPreferences };

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new ApiClientError(
      res.status,
      "CSRF_FETCH_FAILED",
      "Could not fetch CSRF token",
    );
  }
  const data = (await res.json().catch(() => ({}))) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new ApiClientError(500, "CSRF_MISSING", "Missing CSRF token");
  }
  return data.csrfToken;
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const body = (await res.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
  };
  const code =
    typeof body.code === "string" && body.code.length > 0
      ? body.code
      : `HTTP_${res.status}`;
  const message =
    typeof body.message === "string" && body.message.length > 0
      ? body.message
      : `Request failed (${code})`;
  return new ApiClientError(res.status, code, message);
}

export async function listSubscriptionSplits(
  view: View = "all",
  signal?: AbortSignal,
): Promise<ListSubscriptionSplitsResponseDto> {
  const qs = new URLSearchParams({ view }).toString();
  const res = await fetch(`/api/v1/subscriptions/splits?${qs}`, {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as ListSubscriptionSplitsResponseDto;
}

export async function getSubscriptionSplit(
  subscriptionId: string,
  signal?: AbortSignal,
): Promise<SubscriptionSplitResponseDto> {
  const res = await fetch(
    `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/split`,
    {
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as SubscriptionSplitResponseDto;
}

export async function upsertSubscriptionSplit(
  subscriptionId: string,
  body: UpsertSubscriptionSplitBodyDto,
): Promise<SubscriptionSplitResponseDto> {
  const csrfToken = await fetchCsrfToken();
  const res = await fetch(
    `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/split`,
    {
      method: "PUT",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("sub-split-put"),
      },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as SubscriptionSplitResponseDto;
}

export async function deleteSubscriptionSplit(
  subscriptionId: string,
  options?:
    | string
    | {
        readonly expectedRevision?: string;
        readonly expectedSplitId?: string;
      },
): Promise<void> {
  const csrfToken = await fetchCsrfToken();
  const params = new URLSearchParams();
  if (typeof options === "string") {
    if (options) params.set("expectedRevision", options);
  } else if (options) {
    if (options.expectedRevision) {
      params.set("expectedRevision", options.expectedRevision);
    }
    if (options.expectedSplitId) {
      params.set("expectedSplitId", options.expectedSplitId);
    }
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await fetch(
    `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/split${qs}`,
    {
      method: "DELETE",
      credentials: "include",
      headers: {
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("sub-split-del"),
      },
    },
  );
  if (!res.ok) throw await parseErrorResponse(res);
}

export async function accrueSubscriptionSplit(
  subscriptionId: string,
  body: AccrueSubscriptionSplitBodyDto = {},
): Promise<AccrueSubscriptionSplitResponseDto> {
  const csrfToken = await fetchCsrfToken();
  const res = await fetch(
    `/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}/split/accrue`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("sub-split-accrue"),
      },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as AccrueSubscriptionSplitResponseDto;
}

export async function listPersonalLoanReminders(
  params: {
    readonly view?: View;
    readonly windowDays?: number;
    readonly asOf?: string;
    readonly partyId?: string;
  } = {},
  signal?: AbortSignal,
): Promise<PersonalLoanRemindersResponseDto> {
  const qs = new URLSearchParams();
  if (params.view) qs.set("view", params.view);
  if (params.windowDays !== undefined) {
    qs.set("windowDays", String(params.windowDays));
  }
  if (params.asOf) qs.set("asOf", params.asOf);
  if (params.partyId) qs.set("partyId", params.partyId);
  const queryStr = qs.toString();
  const res = await fetch(
    `/api/v1/personal-loans/reminders${queryStr ? `?${queryStr}` : ""}`,
    {
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as PersonalLoanRemindersResponseDto;
}

export async function listLocalParties(
  view: View = "all",
  signal?: AbortSignal,
): Promise<ListLocalPartiesResponseDto> {
  const qs = new URLSearchParams({ view }).toString();
  const res = await fetch(`/api/v1/local-parties?${qs}`, {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw await parseErrorResponse(res);
  return (await res.json()) as ListLocalPartiesResponseDto;
}

export async function updateBlikPhonePreference(
  blikPhone: string | null,
): Promise<UserUiPreferencesDto> {
  return await saveUserPreferences({ blikPhone });
}
