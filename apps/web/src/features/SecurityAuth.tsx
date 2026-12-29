import { passkeyClient } from "@better-auth/passkey/client";
import {
  BrandMark,
  formatUiLocaleOptionText,
  TechNote,
  UI_LOCALE_OPTIONS,
  type UiLocaleId,
} from "@tresorium/ui";
import { twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Eye,
  EyeOff,
  Fingerprint,
  Globe,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { changeUiLocale } from "../i18n.js";

export interface SecurityUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly twoFactorEnabled?: boolean | null;
}

export interface SecurityAuthProps {
  readonly embedded?: boolean;
  readonly locale?: UiLocaleId;
  readonly inviteToken?: string | null;
  readonly onLocaleChange?: (locale: UiLocaleId) => void;
  readonly onAuthChange?: (user: SecurityUser | null) => void;
}

type AuthTab = "signin" | "signup";
type AuthFlow = "default" | "forgot" | "reset";
type ChallengeMode = "totp" | "recovery";

interface PublicAuthCapabilities {
  readonly passwordResetEnabled: boolean;
  readonly emailVerificationRequired: boolean;
  readonly turnstileSiteKey: string | null;
  readonly termsRequired: boolean;
  readonly termsUrl: string | null;
  readonly termsVersion: string | null;
  readonly privacyUrl: string | null;
  readonly updatesOptInEnabled: boolean;
}

const DEFAULT_AUTH_CAPABILITIES: PublicAuthCapabilities = {
  passwordResetEnabled: false,
  emailVerificationRequired: false,
  turnstileSiteKey: null,
  termsRequired: false,
  termsUrl: null,
  termsVersion: null,
  privacyUrl: null,
  updatesOptInEnabled: false,
};

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      readonly sitekey: string;
      readonly callback: (token: string) => void;
      readonly "expired-callback"?: () => void;
      readonly "error-callback"?: () => void;
      readonly theme?: "light" | "dark" | "auto";
    },
  ): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

interface AuthFieldErrors {
  signInEmail?: string;
  signInPassword?: string;
  signUpName?: string;
  signUpEmail?: string;
  signUpPassword?: string;
  termsAccepted?: string;
  turnstile?: string;
  totpCode?: string;
  recoveryCode?: string;
  forgotEmail?: string;
  resetPassword?: string;
  resetPasswordConfirm?: string;
}

function getWindowTurnstile(): TurnstileApi | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { turnstile?: TurnstileApi })
    .turnstile;
  return candidate && typeof candidate.render === "function" ? candidate : null;
}

function sanitizeSafeLegalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function readInitialResetState(): {
  readonly token: string | null;
  readonly invalidError: boolean;
} {
  if (typeof window === "undefined") {
    return { token: null, invalidError: false };
  }
  const url = new URL(window.location.href);
  const resetToken = url.searchParams.get("resetToken")?.trim() || null;
  const genericToken = url.searchParams.get("token")?.trim() || null;
  const errorParam = url.searchParams.get("error")?.trim() || null;
  const isResetPath = url.pathname === "/reset-password";

  const resolvedToken = resetToken ?? genericToken;
  const invalidError =
    !resolvedToken &&
    isResetPath &&
    Boolean(errorParam && /invalid|expired/i.test(errorParam));

  return { token: resolvedToken, invalidError };
}

function scrubResetParamsFromLocation(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  const hasResetToken = url.searchParams.has("resetToken");
  const hasGenericToken = url.searchParams.has("token");
  const isResetPath = url.pathname === "/reset-password";
  const errorParam = url.searchParams.get("error")?.trim() || null;
  const hasInvalidError =
    !hasResetToken &&
    !hasGenericToken &&
    isResetPath &&
    Boolean(errorParam && /invalid|expired/i.test(errorParam));

  if (!hasResetToken && !hasGenericToken && !hasInvalidError) {
    return;
  }
  url.searchParams.delete("resetToken");
  url.searchParams.delete("token");
  if (hasInvalidError) {
    url.searchParams.delete("error");
  }
  const nextSearch = url.searchParams.toString();
  const nextPath = isResetPath ? "/" : url.pathname;
  window.history.replaceState(
    {},
    "",
    `${nextPath}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`,
  );
}

function extractFallbackInviteToken(): string | null {
  if (typeof window === "undefined") return null;
  const rawHash = window.location.hash.replace(/^#/, "");
  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    const fromHash = hashParams.get("invite")?.trim();
    if (fromHash) return fromHash;
  }
  const searchParams = new URLSearchParams(window.location.search);
  return searchParams.get("invite")?.trim() || null;
}

const authClient = createAuthClient({
  baseURL:
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:3000",
  plugins: [passkeyClient(), twoFactorClient()],
});

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; error?: unknown };
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      return rec.message;
    }
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      return rec.error;
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

function isLikelyEmail(value: string): boolean {
  const trimmed = value.trim();
  const atIndex = trimmed.indexOf("@");
  return atIndex > 0 && trimmed.indexOf(".", atIndex + 2) > atIndex + 1;
}

/**
 * Lightweight unauthenticated authentication view (Sign In, Create Account,
 * Passkey Sign-In, TOTP & Recovery Code challenge).
 * Authenticated security administration (passkey management, TOTP setup,
 * sessions, PATs, inbox aliases) lives in lazy-loaded `Security.tsx`.
 */
export function SecurityAuth({
  embedded = false,
  locale,
  inviteToken = null,
  onLocaleChange,
  onAuthChange,
}: SecurityAuthProps = {}) {
  const { t, i18n } = useTranslation();
  const [initialResetState] = useState(readInitialResetState);

  const [capabilities, setCapabilities] = useState<PublicAuthCapabilities>(
    DEFAULT_AUTH_CAPABILITIES,
  );
  const [authTab, setAuthTab] = useState<AuthTab>("signin");
  const [authFlow, setAuthFlow] = useState<AuthFlow>(() =>
    initialResetState.token ? "reset" : "default",
  );
  const [pendingTwoFactor, setPendingTwoFactor] = useState(false);
  const [challengeMode, setChallengeMode] = useState<ChallengeMode>("totp");
  const [verificationPendingEmail, setVerificationPendingEmail] = useState<
    string | null
  >(null);

  const [signInEmail, setSignInEmail] = useState("");
  const [signInPassword, setSignInPassword] = useState("");
  const [showSignInPassword, setShowSignInPassword] = useState(false);
  const [signUpName, setSignUpName] = useState("");
  const [signUpEmail, setSignUpEmail] = useState("");
  const [signUpPassword, setSignUpPassword] = useState("");
  const [showSignUpPassword, setShowSignUpPassword] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [updatesOptIn, setUpdatesOptIn] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileReloadKey, setTurnstileReloadKey] = useState(0);
  const [turnstileLoadError, setTurnstileLoadError] = useState(false);
  const [totpChallengeCode, setTotpChallengeCode] = useState("");
  const [recoveryCodeInput, setRecoveryCodeInput] = useState("");

  const [forgotEmail, setForgotEmail] = useState("");
  const [resetTokenValue, setResetTokenValue] = useState<string | null>(
    () => initialResetState.token,
  );
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [resetConfirmPassword, setResetConfirmPassword] = useState("");
  const [showResetPassword, setShowResetPassword] = useState(false);

  const [busyAction, setBusyAction] = useState<
    | null
    | "signin"
    | "passkey"
    | "signup"
    | "verify"
    | "resend"
    | "forgot"
    | "reset"
  >(null);
  const busy = busyAction !== null;
  const [errorMessage, setErrorMessage] = useState<string | null>(() =>
    initialResetState.invalidError
      ? t("security.errors.invalidResetToken")
      : null,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});

  const signInTabRef = useRef<HTMLButtonElement | null>(null);
  const signUpTabRef = useRef<HTMLButtonElement | null>(null);
  const totpTabRef = useRef<HTMLButtonElement | null>(null);
  const recoveryTabRef = useRef<HTMLButtonElement | null>(null);

  const signInEmailRef = useRef<HTMLInputElement | null>(null);
  const signInPasswordRef = useRef<HTMLInputElement | null>(null);
  const signUpNameRef = useRef<HTMLInputElement | null>(null);
  const signUpEmailRef = useRef<HTMLInputElement | null>(null);
  const signUpPasswordRef = useRef<HTMLInputElement | null>(null);
  const termsCheckboxRef = useRef<HTMLInputElement | null>(null);
  const totpCodeRef = useRef<HTMLInputElement | null>(null);
  const recoveryCodeRef = useRef<HTMLInputElement | null>(null);
  const forgotEmailRef = useRef<HTMLInputElement | null>(null);
  const resetNewPasswordRef = useRef<HTMLInputElement | null>(null);
  const resetConfirmPasswordRef = useRef<HTMLInputElement | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  useEffect(() => {
    scrubResetParamsFromLocation();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/public/auth-capabilities", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as Partial<
          PublicAuthCapabilities
        > | null;
        if (!json || typeof json !== "object") return;
        const rawTermsPresent =
          typeof json.termsUrl === "string" && json.termsUrl.trim().length > 0;
        setCapabilities({
          passwordResetEnabled: json.passwordResetEnabled === true,
          emailVerificationRequired: json.emailVerificationRequired === true,
          turnstileSiteKey:
            typeof json.turnstileSiteKey === "string" &&
            json.turnstileSiteKey.trim().length > 0
              ? json.turnstileSiteKey.trim()
              : null,
          termsRequired: rawTermsPresent,
          termsUrl: sanitizeSafeLegalUrl(json.termsUrl),
          termsVersion:
            typeof json.termsVersion === "string" &&
            json.termsVersion.trim().length > 0
              ? json.termsVersion.trim()
              : null,
          privacyUrl: sanitizeSafeLegalUrl(json.privacyUrl),
          updatesOptInEnabled: json.updatesOptInEnabled === true,
        });
      })
      .catch(() => {
        // Keep self-host defaults when capabilities endpoint is unreachable
      });
    return () => {
      controller.abort();
    };
  }, []);

  const showTurnstileWidget =
    Boolean(capabilities.turnstileSiteKey) &&
    authFlow === "default" &&
    !pendingTwoFactor &&
    verificationPendingEmail === null &&
    authTab === "signup";

  useEffect(() => {
    if (!showTurnstileWidget || !capabilities.turnstileSiteKey) {
      setTurnstileToken(null);
      return;
    }

    let cancelled = false;
    const siteKey = capabilities.turnstileSiteKey;

    const mountWidget = () => {
      if (cancelled) return;
      const container = turnstileContainerRef.current;
      const api = getWindowTurnstile();
      if (!container || !api) return;
      setTurnstileLoadError(false);
      if (turnstileWidgetIdRef.current !== null) {
        try {
          api.remove(turnstileWidgetIdRef.current);
        } catch {
          // Ignore stale widget removal failure
        }
        turnstileWidgetIdRef.current = null;
      }
      turnstileWidgetIdRef.current = api.render(container, {
        sitekey: siteKey,
        theme: "auto",
        callback: (token: string) => {
          if (!cancelled) {
            setTurnstileToken(token);
            setTurnstileLoadError(false);
            setFieldErrors((prev) => ({ ...prev, turnstile: undefined }));
          }
        },
        "expired-callback": () => {
          if (!cancelled) {
            setTurnstileToken(null);
          }
        },
        "error-callback": () => {
          if (!cancelled) {
            setTurnstileToken(null);
          }
        },
      });
    };

    if (getWindowTurnstile()) {
      mountWidget();
    } else if (typeof document !== "undefined") {
      let script = document.querySelector<HTMLScriptElement>(
        'script[data-tresorium-turnstile="1"]',
      );
      const handleLoad = () => {
        mountWidget();
      };
      const handleError = () => {
        script?.remove();
        if (!cancelled) {
          setTurnstileToken(null);
          setTurnstileLoadError(true);
          setFieldErrors((prev) => ({
            ...prev,
            turnstile: t("security.errors.turnstileFailed"),
          }));
        }
      };
      if (!script) {
        script = document.createElement("script");
        script.src =
          "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.defer = true;
        script.dataset.tresoriumTurnstile = "1";
        script.addEventListener("load", handleLoad, { once: true });
        script.addEventListener("error", handleError, { once: true });
        document.head.appendChild(script);
      } else {
        script.addEventListener("load", handleLoad, { once: true });
        script.addEventListener("error", handleError, { once: true });
      }
      return () => {
        cancelled = true;
        script?.removeEventListener("load", handleLoad);
        script?.removeEventListener("error", handleError);
        if (turnstileWidgetIdRef.current !== null) {
          try {
            getWindowTurnstile()?.remove(turnstileWidgetIdRef.current);
          } catch {
            // Ignore widget cleanup failure
          }
          turnstileWidgetIdRef.current = null;
        }
      };
    }

    return () => {
      cancelled = true;
      if (turnstileWidgetIdRef.current !== null) {
        try {
          getWindowTurnstile()?.remove(turnstileWidgetIdRef.current);
        } catch {
          // Ignore widget cleanup failure
        }
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [showTurnstileWidget, capabilities.turnstileSiteKey, turnstileReloadKey, t]);

  const activeLocale: UiLocaleId =
    locale ??
    ((UI_LOCALE_OPTIONS.find((opt) => opt.id === i18n.language)?.id ??
      "en") as UiLocaleId);

  const handleLocaleSwitch = (nextLocale: UiLocaleId) => {
    if (onLocaleChange) {
      onLocaleChange(nextLocale);
      return;
    }
    void changeUiLocale(nextLocale);
  };

  const clearFeedback = () => {
    setErrorMessage(null);
    setStatusMessage(null);
    setFieldErrors({});
  };

  const refreshSession = useCallback(async () => {
    const sessionRes = await authClient.getSession();
    const sessionUser = sessionRes.data?.user as SecurityUser | undefined;
    if (sessionUser) {
      onAuthChange?.(sessionUser);
    } else {
      onAuthChange?.(null);
    }
  }, [onAuthChange]);

  const handleAuthTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const next: AuthTab =
      event.key === "Home"
        ? "signin"
        : event.key === "End"
          ? "signup"
          : authTab === "signin"
            ? "signup"
            : "signin";
    setAuthTab(next);
    clearFeedback();
    if (next === "signin") {
      signInTabRef.current?.focus();
    } else {
      signUpTabRef.current?.focus();
    }
  };

  const handleChallengeTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const next: ChallengeMode =
      event.key === "Home"
        ? "totp"
        : event.key === "End"
          ? "recovery"
          : challengeMode === "totp"
            ? "recovery"
            : "totp";
    setChallengeMode(next);
    clearFeedback();
    if (next === "totp") {
      totpTabRef.current?.focus();
    } else {
      recoveryTabRef.current?.focus();
    }
  };

  const localizeAuthErrorCode = (
    code: unknown,
    fallback: string,
    rawErr?: unknown,
  ): string => {
    const normalized = typeof code === "string" ? code.toUpperCase() : "";
    switch (normalized) {
      case "REGISTRATION_CAP_REACHED":
        return t("security.errors.registrationCapReached");
      case "REGISTRATION_CLOSED":
        return t("security.errors.registrationClosed");
      case "TERMS_ACCEPTANCE_REQUIRED":
        return t("security.auth.validation.termsRequired");
      case "TURNSTILE_REQUIRED":
        return t("security.auth.validation.turnstileRequired");
      case "TURNSTILE_FAILED":
        return t("security.errors.turnstileFailed");
      case "EMAIL_NOT_VERIFIED":
        return t("security.errors.emailNotVerified");
      case "INVALID_TOKEN":
      case "EXPIRED_TOKEN":
        return t("security.errors.invalidResetToken");
      default:
        return extractErrorMessage(rawErr, fallback);
    }
  };

  const resetTurnstileWidget = () => {
    setTurnstileToken(null);
    if (turnstileWidgetIdRef.current !== null) {
      try {
        getWindowTurnstile()?.reset(turnstileWidgetIdRef.current);
      } catch {
        // Ignore Turnstile reset failure
      }
    }
  };

  const handleSignUp = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const errors: AuthFieldErrors = {};
    if (!signUpName.trim()) {
      errors.signUpName = t("security.auth.validation.nameRequired");
    }
    if (!isLikelyEmail(signUpEmail)) {
      errors.signUpEmail = t("security.auth.validation.emailRequired");
    }
    if (signUpPassword.length < 8) {
      errors.signUpPassword = t("security.auth.validation.passwordTooShort");
    }
    if (capabilities.termsRequired && !termsAccepted) {
      errors.termsAccepted = t("security.auth.validation.termsRequired");
    }
    if (capabilities.turnstileSiteKey && !turnstileToken) {
      errors.turnstile = t("security.auth.validation.turnstileRequired");
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (errors.signUpName) {
        signUpNameRef.current?.focus();
      } else if (errors.signUpEmail) {
        signUpEmailRef.current?.focus();
      } else if (errors.signUpPassword) {
        signUpPasswordRef.current?.focus();
      } else if (errors.termsAccepted) {
        termsCheckboxRef.current?.focus();
      }
      return;
    }

    const effectiveInviteToken = inviteToken ?? extractFallbackInviteToken();
    const useExtendedSignUp = Boolean(
      capabilities.termsRequired ||
        capabilities.turnstileSiteKey ||
        capabilities.updatesOptInEnabled ||
        capabilities.emailVerificationRequired ||
        effectiveInviteToken,
    );

    setBusyAction("signup");
    try {
      const normalizedEmail = signUpEmail.trim();
      if (useExtendedSignUp) {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (turnstileToken) {
          headers["x-turnstile-token"] = turnstileToken;
        }
        const payload: Record<string, unknown> = {
          name: signUpName.trim(),
          email: normalizedEmail,
          password: signUpPassword,
          locale: activeLocale,
        };
        if (capabilities.termsRequired) {
          payload.termsAccepted = termsAccepted;
          if (capabilities.termsVersion) {
            payload.termsVersion = capabilities.termsVersion;
          }
        }
        if (capabilities.updatesOptInEnabled) {
          payload.updatesOptIn = updatesOptIn;
        }
        if (turnstileToken) {
          payload.turnstileToken = turnstileToken;
        }
        if (effectiveInviteToken) {
          payload.inviteToken = effectiveInviteToken;
        }
        const res = await fetch("/api/auth/sign-up/email", {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify(payload),
        });
        const json = (await res.json().catch(() => null)) as {
          code?: string;
          message?: string;
          error?: string;
        } | null;
        if (!res.ok) {
          resetTurnstileWidget();
          setErrorMessage(
            localizeAuthErrorCode(
              json?.code,
              t("security.errors.signUpFailed"),
              json,
            ),
          );
          return;
        }
        setSignUpPassword("");
        setTurnstileToken(null);
        if (capabilities.emailVerificationRequired) {
          const sessionRes = await authClient.getSession();
          const sessionUser = sessionRes.data?.user as SecurityUser | undefined;
          if (sessionUser) {
            onAuthChange?.(sessionUser);
            setStatusMessage(t("security.status.accountCreated"));
          } else {
            setVerificationPendingEmail(normalizedEmail);
          }
          return;
        }
        await refreshSession();
        setStatusMessage(t("security.status.accountCreated"));
        return;
      }

      const res = await authClient.signUp.email({
        name: signUpName.trim(),
        email: normalizedEmail,
        password: signUpPassword,
      });
      if (res.error) {
        setErrorMessage(
          localizeAuthErrorCode(
            (res.error as { code?: unknown }).code,
            t("security.errors.signUpFailed"),
            res.error,
          ),
        );
        return;
      }
      setSignUpPassword("");
      await refreshSession();
      setStatusMessage(t("security.status.accountCreated"));
    } catch (err) {
      resetTurnstileWidget();
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.signUpFailed")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleResendVerification = async () => {
    if (!verificationPendingEmail) return;
    clearFeedback();
    setBusyAction("resend");
    try {
      const res = await fetch("/api/auth/send-verification-email", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: verificationPendingEmail,
          callbackURL:
            typeof window !== "undefined" ? `${window.location.origin}/` : "/",
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        setErrorMessage(
          localizeAuthErrorCode(
            json?.code,
            t("security.errors.resendVerificationFailed"),
            json,
          ),
        );
        return;
      }
      setStatusMessage(t("security.auth.verification.resentStatus"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.resendVerificationFailed")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleForgotPassword = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (!isLikelyEmail(forgotEmail)) {
      setFieldErrors({
        forgotEmail: t("security.auth.validation.emailRequired"),
      });
      forgotEmailRef.current?.focus();
      return;
    }
    setBusyAction("forgot");
    try {
      const redirectTo =
        typeof window !== "undefined"
          ? `${window.location.origin}/reset-password`
          : "/reset-password";
      const res = await fetch("/api/auth/request-password-reset", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: forgotEmail.trim(),
          redirectTo,
          locale: activeLocale,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        setErrorMessage(
          localizeAuthErrorCode(
            json?.code,
            t("security.errors.passwordResetRequestFailed"),
            json,
          ),
        );
        return;
      }
      setStatusMessage(t("security.auth.forgot.sentStatus"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(
          err,
          t("security.errors.passwordResetRequestFailed"),
        ),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const errors: AuthFieldErrors = {};
    if (resetNewPassword.length < 8) {
      errors.resetPassword = t("security.auth.validation.passwordTooShort");
    }
    if (resetConfirmPassword !== resetNewPassword) {
      errors.resetPasswordConfirm = t(
        "security.auth.validation.passwordMismatch",
      );
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (errors.resetPassword) {
        resetNewPasswordRef.current?.focus();
      } else if (errors.resetPasswordConfirm) {
        resetConfirmPasswordRef.current?.focus();
      }
      return;
    }
    if (!resetTokenValue) {
      setErrorMessage(t("security.errors.invalidResetToken"));
      return;
    }

    setBusyAction("reset");
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: resetTokenValue,
          newPassword: resetNewPassword,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        setErrorMessage(
          localizeAuthErrorCode(
            json?.code,
            t("security.errors.passwordResetFailed"),
            json,
          ),
        );
        return;
      }
      setResetTokenValue(null);
      setResetNewPassword("");
      setResetConfirmPassword("");
      setAuthFlow("default");
      setAuthTab("signin");
      setStatusMessage(t("security.auth.reset.successStatus"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.passwordResetFailed")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignIn = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const errors: AuthFieldErrors = {};
    if (!isLikelyEmail(signInEmail)) {
      errors.signInEmail = t("security.auth.validation.emailRequired");
    }
    if (!signInPassword) {
      errors.signInPassword = t("security.auth.validation.passwordRequired");
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (errors.signInEmail) {
        signInEmailRef.current?.focus();
      } else if (errors.signInPassword) {
        signInPasswordRef.current?.focus();
      }
      return;
    }

    setBusyAction("signin");
    try {
      const res = await authClient.signIn.email({
        email: signInEmail.trim(),
        password: signInPassword,
      });
      if (res.error) {
        const errCode = (res.error as { code?: unknown }).code;
        if (
          typeof errCode === "string" &&
          errCode.toUpperCase() === "EMAIL_NOT_VERIFIED"
        ) {
          setVerificationPendingEmail(signInEmail.trim());
          setErrorMessage(t("security.errors.emailNotVerified"));
          return;
        }
        setErrorMessage(
          localizeAuthErrorCode(
            errCode,
            t("security.errors.invalidCredentials"),
            res.error,
          ),
        );
        return;
      }
      setSignInPassword("");
      const payload = res.data as { twoFactorRedirect?: boolean } | null;
      if (payload?.twoFactorRedirect) {
        setPendingTwoFactor(true);
        setChallengeMode("totp");
        setTotpChallengeCode("");
        setRecoveryCodeInput("");
        setStatusMessage(t("security.status.twoFactorRequired"));
        return;
      }
      await refreshSession();
      setStatusMessage(t("security.status.signedIn"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.signInFailed")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePasskeySignIn = async () => {
    clearFeedback();
    setBusyAction("passkey");
    try {
      const res = await authClient.signIn.passkey();
      if (res.error) {
        setErrorMessage(
          extractErrorMessage(res.error, t("security.errors.passkeyFailed")),
        );
        return;
      }
      await refreshSession();
      setStatusMessage(t("security.status.signedInPasskey"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.passkeyFailed")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyTotpChallenge = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (!totpChallengeCode.trim()) {
      setFieldErrors({ totpCode: t("security.auth.validation.codeRequired") });
      totpCodeRef.current?.focus();
      return;
    }
    setBusyAction("verify");
    try {
      const res = await authClient.twoFactor.verifyTotp({
        code: totpChallengeCode.trim(),
      });
      if (res.error) {
        setErrorMessage(
          extractErrorMessage(res.error, t("security.errors.invalidTotp")),
        );
        return;
      }
      setTotpChallengeCode("");
      setPendingTwoFactor(false);
      await refreshSession();
      setStatusMessage(t("security.status.twoFactorVerified"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.invalidTotp")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyRecoveryChallenge = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (!recoveryCodeInput.trim()) {
      setFieldErrors({
        recoveryCode: t("security.auth.validation.codeRequired"),
      });
      recoveryCodeRef.current?.focus();
      return;
    }
    setBusyAction("verify");
    try {
      const res = await authClient.twoFactor.verifyBackupCode({
        code: recoveryCodeInput.trim(),
      });
      if (res.error) {
        setErrorMessage(
          extractErrorMessage(res.error, t("security.errors.invalidRecovery")),
        );
        return;
      }
      setRecoveryCodeInput("");
      setPendingTwoFactor(false);
      await refreshSession();
      setStatusMessage(t("security.status.signedInRecovery"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.invalidRecovery")),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const ContentContainer = embedded ? "div" : "main";
  const inputBaseClass =
    "mt-1.5 min-h-[48px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] px-3.5 py-2.5 text-base text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition focus:border-[var(--tr-accent)] sm:min-h-[44px] sm:text-sm";
  const inputInvalidClass = "border-[var(--tr-danger)]";

  const isSignUpMode =
    !pendingTwoFactor &&
    verificationPendingEmail === null &&
    authFlow === "default" &&
    authTab === "signup";
  const heroTitle = isSignUpMode
    ? t("security.auth.heroTitleSignUp")
    : t("security.auth.heroTitle");
  const heroDescription = isSignUpMode
    ? t("security.auth.heroDescriptionSignUp")
    : t("security.auth.heroDescription");
  const cardHeading = pendingTwoFactor
    ? t("security.auth.twoFactorTitle")
    : verificationPendingEmail !== null
      ? t("security.auth.verification.title")
      : authFlow === "forgot"
        ? t("security.auth.forgot.title")
        : authFlow === "reset"
          ? t("security.auth.reset.title")
          : authTab === "signup"
            ? t("security.auth.signUpHeading")
            : t("security.auth.signInHeading");

  return (
    <div
      className={
        embedded
          ? "text-[var(--tr-fg)]"
          : "min-h-dvh bg-[var(--tr-bg)] text-[var(--tr-fg)]"
      }
    >
      {!embedded ? (
        <header className="border-b border-[var(--tr-border)] bg-[var(--tr-surface)]">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 sm:py-4">
            <div className="flex min-w-0 items-center gap-3">
              <BrandMark size={36} />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold tracking-tight text-[var(--tr-fg)]">
                  {t("brand.name")}
                </p>
                <p className="hidden truncate text-xs text-[var(--tr-fg-muted)] sm:block">
                  {t("security.header.subtitle")}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative flex items-center">
                <Globe
                  className="pointer-events-none absolute left-2.5 h-4 w-4 text-[var(--tr-fg-muted)]"
                  aria-hidden="true"
                />
                <select
                  aria-label={t("common.switchLanguage")}
                  data-testid="auth-locale-select"
                  value={activeLocale}
                  onChange={(e) =>
                    handleLocaleSwitch(e.target.value as UiLocaleId)
                  }
                  className="min-h-[44px] max-w-[170px] cursor-pointer appearance-none rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] py-2 pl-8 pr-7 text-xs font-semibold text-[var(--tr-fg)] sm:max-w-[210px]"
                >
                  {UI_LOCALE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {formatUiLocaleOptionText(opt)}
                    </option>
                  ))}
                </select>
              </div>

              <span className="hidden items-center gap-1.5 rounded-full border border-[var(--tr-border)] bg-[var(--tr-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--tr-accent-soft-fg)] sm:inline-flex">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                {t("security.header.protectedBadge")}
              </span>
            </div>
          </div>
        </header>
      ) : null}

      <ContentContainer
        className={
          embedded
            ? "mx-auto max-w-5xl py-2"
            : "mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-12"
        }
      >
        <div className="mx-auto grid max-w-4xl items-start gap-8 lg:grid-cols-12">
          {/* Form card renders FIRST on mobile (order-1), right column on desktop (lg:order-2) */}
          <div className="order-1 rounded-[var(--tr-radius)] border border-[var(--tr-border-strong)]/60 bg-[var(--tr-surface)] p-5 shadow-[var(--tr-elev-2)] sm:p-8 lg:order-2 lg:col-span-7">
            <h1 className="tr-heading text-xl font-bold tracking-tight text-[var(--tr-fg)] sm:text-2xl">
              {cardHeading}
            </h1>

            {errorMessage ? (
              <div
                role="alert"
                data-testid="security-error"
                className="mt-4 flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger-fg)]"
              >
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-danger)]"
                  aria-hidden="true"
                />
                <span>{errorMessage}</span>
              </div>
            ) : null}

            {statusMessage ? (
              <div
                role="status"
                data-testid="security-status"
                className="mt-4 flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)]/40 bg-[var(--tr-success-soft)] px-4 py-3 text-sm text-[var(--tr-success-fg)]"
              >
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-success)]"
                  aria-hidden="true"
                />
                <span>{statusMessage}</span>
              </div>
            ) : null}

            {pendingTwoFactor ? (
              <div data-testid="two-factor-challenge" className="mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setPendingTwoFactor(false);
                    clearFeedback();
                  }}
                  className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  {t("security.auth.backToSignIn")}
                </button>

                <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
                  {t("security.auth.twoFactorDescription")}
                </p>

                <div
                  role="tablist"
                  aria-label={t("security.auth.twoFactorTabsLabel")}
                  className="mt-5 grid grid-cols-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-1"
                >
                  <button
                    ref={totpTabRef}
                    id="auth-tab-totp"
                    type="button"
                    role="tab"
                    aria-selected={challengeMode === "totp"}
                    aria-controls="auth-panel-totp"
                    tabIndex={challengeMode === "totp" ? 0 : -1}
                    data-testid="totp-mode-btn"
                    onKeyDown={handleChallengeTabKeyDown}
                    onClick={() => {
                      setChallengeMode("totp");
                      clearFeedback();
                    }}
                    className={`min-h-[44px] rounded-[var(--tr-radius-xs)] px-3 py-2 text-xs font-semibold transition ${
                      challengeMode === "totp"
                        ? "bg-[var(--tr-surface)] text-[var(--tr-fg)] shadow-2xs"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t("security.auth.totpModeTab")}
                  </button>
                  <button
                    ref={recoveryTabRef}
                    id="auth-tab-recovery"
                    type="button"
                    role="tab"
                    aria-selected={challengeMode === "recovery"}
                    aria-controls="auth-panel-recovery"
                    tabIndex={challengeMode === "recovery" ? 0 : -1}
                    data-testid="recovery-mode-btn"
                    onKeyDown={handleChallengeTabKeyDown}
                    onClick={() => {
                      setChallengeMode("recovery");
                      clearFeedback();
                    }}
                    className={`min-h-[44px] rounded-[var(--tr-radius-xs)] px-3 py-2 text-xs font-semibold transition ${
                      challengeMode === "recovery"
                        ? "bg-[var(--tr-surface)] text-[var(--tr-fg)] shadow-2xs"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t("security.auth.recoveryModeTab")}
                  </button>
                </div>

                {challengeMode === "totp" ? (
                  <div
                    id="auth-panel-totp"
                    role="tabpanel"
                    aria-labelledby="auth-tab-totp"
                  >
                    <form
                      onSubmit={handleVerifyTotpChallenge}
                      noValidate
                      className="mt-5 space-y-4"
                    >
                      <div>
                        <label
                          htmlFor="totp-challenge-input"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.totpCodeLabel")}
                        </label>
                        <input
                          ref={totpCodeRef}
                          id="totp-challenge-input"
                          type="text"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          required
                          aria-invalid={Boolean(fieldErrors.totpCode)}
                          aria-describedby={
                            fieldErrors.totpCode
                              ? "totp-challenge-error"
                              : undefined
                          }
                          value={totpChallengeCode}
                          onChange={(e) => {
                            setTotpChallengeCode(e.target.value);
                            if (fieldErrors.totpCode) {
                              setFieldErrors((prev) => ({
                                ...prev,
                                totpCode: undefined,
                              }));
                            }
                          }}
                          placeholder="123456"
                          data-testid="totp-code-input"
                          className={`${inputBaseClass} font-mono tracking-widest tabular-nums ${fieldErrors.totpCode ? inputInvalidClass : ""}`}
                        />
                        {fieldErrors.totpCode ? (
                          <p
                            id="totp-challenge-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.totpCode}
                          </p>
                        ) : null}
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        aria-busy={busyAction === "verify"}
                        data-testid="totp-verify-submit"
                        className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                      >
                        {busyAction === "verify"
                          ? t("security.auth.verifyingCode")
                          : t("security.auth.verifyTotpAction")}
                      </button>
                    </form>
                  </div>
                ) : (
                  <div
                    id="auth-panel-recovery"
                    role="tabpanel"
                    aria-labelledby="auth-tab-recovery"
                  >
                    <form
                      onSubmit={handleVerifyRecoveryChallenge}
                      noValidate
                      className="mt-5 space-y-4"
                    >
                      <div>
                        <label
                          htmlFor="recovery-challenge-input"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.recoveryCodeLabel")}
                        </label>
                        <input
                          ref={recoveryCodeRef}
                          id="recovery-challenge-input"
                          type="text"
                          required
                          aria-invalid={Boolean(fieldErrors.recoveryCode)}
                          aria-describedby={
                            fieldErrors.recoveryCode
                              ? "recovery-challenge-error"
                              : undefined
                          }
                          value={recoveryCodeInput}
                          onChange={(e) => {
                            setRecoveryCodeInput(e.target.value);
                            if (fieldErrors.recoveryCode) {
                              setFieldErrors((prev) => ({
                                ...prev,
                                recoveryCode: undefined,
                              }));
                            }
                          }}
                          placeholder="xxxxx-xxxxx"
                          data-testid="recovery-code-input"
                          className={`${inputBaseClass} font-mono tabular-nums ${fieldErrors.recoveryCode ? inputInvalidClass : ""}`}
                        />
                        {fieldErrors.recoveryCode ? (
                          <p
                            id="recovery-challenge-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.recoveryCode}
                          </p>
                        ) : null}
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        aria-busy={busyAction === "verify"}
                        data-testid="recovery-verify-submit"
                        className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                      >
                        {busyAction === "verify"
                          ? t("security.auth.verifyingCode")
                          : t("security.auth.verifyRecoveryAction")}
                      </button>
                    </form>
                  </div>
                )}
              </div>
            ) : verificationPendingEmail !== null ? (
              <div
                data-testid="verification-pending"
                className="mt-4 space-y-5"
              >
                <div className="flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4">
                  <Mail
                    className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <p className="text-sm leading-6 text-[var(--tr-fg-muted)]">
                    {t("security.auth.verification.description", {
                      email: verificationPendingEmail,
                    })}
                  </p>
                </div>

                <div className="flex flex-col gap-2.5 sm:flex-row">
                  <button
                    type="button"
                    disabled={busy}
                    aria-busy={busyAction === "resend"}
                    data-testid="resend-verification-btn"
                    onClick={() => void handleResendVerification()}
                    className="tr-btn tr-btn-primary min-h-[48px] flex-1 px-4 py-2.5 text-sm sm:min-h-[44px]"
                  >
                    {busyAction === "resend"
                      ? t("security.auth.verification.resending")
                      : t("security.auth.verification.resendAction")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="verification-back-to-signin"
                    onClick={() => {
                      setVerificationPendingEmail(null);
                      setAuthTab("signin");
                      clearFeedback();
                    }}
                    className="tr-btn tr-btn-secondary inline-flex min-h-[48px] items-center justify-center gap-1.5 px-4 py-2.5 text-sm sm:min-h-[44px]"
                  >
                    <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                    {t("security.auth.backToSignIn")}
                  </button>
                </div>
              </div>
            ) : authFlow === "forgot" ? (
              <div data-testid="forgot-password-panel" className="mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setAuthFlow("default");
                    clearFeedback();
                  }}
                  className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  {t("security.auth.backToSignIn")}
                </button>

                <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
                  {t("security.auth.forgot.description")}
                </p>

                <form
                  onSubmit={handleForgotPassword}
                  noValidate
                  className="mt-5 space-y-4"
                >
                  <div>
                    <label
                      htmlFor="forgot-email"
                      className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                    >
                      {t("security.auth.emailLabel")}
                    </label>
                    <input
                      ref={forgotEmailRef}
                      id="forgot-email"
                      type="email"
                      autoComplete="email"
                      required
                      aria-invalid={Boolean(fieldErrors.forgotEmail)}
                      aria-describedby={
                        fieldErrors.forgotEmail
                          ? "forgot-email-error"
                          : undefined
                      }
                      value={forgotEmail}
                      onChange={(e) => {
                        setForgotEmail(e.target.value);
                        if (fieldErrors.forgotEmail) {
                          setFieldErrors((prev) => ({
                            ...prev,
                            forgotEmail: undefined,
                          }));
                        }
                      }}
                      placeholder={t("security.auth.emailPlaceholder")}
                      data-testid="forgot-email-input"
                      className={`${inputBaseClass} ${fieldErrors.forgotEmail ? inputInvalidClass : ""}`}
                    />
                    {fieldErrors.forgotEmail ? (
                      <p
                        id="forgot-email-error"
                        role="alert"
                        className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                      >
                        {fieldErrors.forgotEmail}
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    aria-busy={busyAction === "forgot"}
                    data-testid="forgot-submit-btn"
                    className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                  >
                    {busyAction === "forgot"
                      ? t("security.auth.forgot.submitting")
                      : t("security.auth.forgot.submitAction")}
                  </button>
                </form>
              </div>
            ) : authFlow === "reset" ? (
              <div data-testid="reset-password-form" className="mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setResetTokenValue(null);
                    setResetNewPassword("");
                    setResetConfirmPassword("");
                    setAuthFlow("default");
                    clearFeedback();
                  }}
                  className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  {t("security.auth.backToSignIn")}
                </button>

                <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
                  {t("security.auth.reset.description")}
                </p>

                <form
                  onSubmit={handleResetPassword}
                  noValidate
                  className="mt-5 space-y-4"
                >
                  <div>
                    <label
                      htmlFor="reset-new-password"
                      className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                    >
                      {t("security.auth.reset.newPasswordLabel")}
                    </label>
                    <div className="relative mt-1.5">
                      <input
                        ref={resetNewPasswordRef}
                        id="reset-new-password"
                        type={showResetPassword ? "text" : "password"}
                        autoComplete="new-password"
                        minLength={8}
                        required
                        aria-invalid={Boolean(fieldErrors.resetPassword)}
                        aria-describedby={
                          fieldErrors.resetPassword
                            ? "reset-new-password-error"
                            : undefined
                        }
                        value={resetNewPassword}
                        onChange={(e) => {
                          setResetNewPassword(e.target.value);
                          if (fieldErrors.resetPassword) {
                            setFieldErrors((prev) => ({
                              ...prev,
                              resetPassword: undefined,
                            }));
                          }
                        }}
                        placeholder={t("security.auth.newPasswordPlaceholder")}
                        data-testid="reset-new-password"
                        className={`min-h-[48px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] py-2.5 pl-3.5 pr-12 text-base text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition focus:border-[var(--tr-accent)] sm:min-h-[44px] sm:text-sm ${fieldErrors.resetPassword ? inputInvalidClass : ""}`}
                      />
                      <button
                        type="button"
                        aria-label={
                          showResetPassword
                            ? t("security.auth.hidePassword")
                            : t("security.auth.showPassword")
                        }
                        aria-pressed={showResetPassword}
                        onClick={() => setShowResetPassword((v) => !v)}
                        className="absolute right-0.5 top-1/2 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-[var(--tr-radius-xs)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                      >
                        {showResetPassword ? (
                          <EyeOff className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Eye className="h-4 w-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    {fieldErrors.resetPassword ? (
                      <p
                        id="reset-new-password-error"
                        role="alert"
                        className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                      >
                        {fieldErrors.resetPassword}
                      </p>
                    ) : null}
                  </div>
                  <div>
                    <label
                      htmlFor="reset-confirm-password"
                      className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                    >
                      {t("security.auth.reset.confirmPasswordLabel")}
                    </label>
                    <input
                      ref={resetConfirmPasswordRef}
                      id="reset-confirm-password"
                      type={showResetPassword ? "text" : "password"}
                      autoComplete="new-password"
                      minLength={8}
                      required
                      aria-invalid={Boolean(fieldErrors.resetPasswordConfirm)}
                      aria-describedby={
                        fieldErrors.resetPasswordConfirm
                          ? "reset-confirm-password-error"
                          : undefined
                      }
                      value={resetConfirmPassword}
                      onChange={(e) => {
                        setResetConfirmPassword(e.target.value);
                        if (fieldErrors.resetPasswordConfirm) {
                          setFieldErrors((prev) => ({
                            ...prev,
                            resetPasswordConfirm: undefined,
                          }));
                        }
                      }}
                      placeholder={t("security.auth.newPasswordPlaceholder")}
                      data-testid="reset-confirm-password"
                      className={`${inputBaseClass} ${fieldErrors.resetPasswordConfirm ? inputInvalidClass : ""}`}
                    />
                    {fieldErrors.resetPasswordConfirm ? (
                      <p
                        id="reset-confirm-password-error"
                        role="alert"
                        className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                      >
                        {fieldErrors.resetPasswordConfirm}
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    aria-busy={busyAction === "reset"}
                    data-testid="reset-password-submit"
                    className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                  >
                    {busyAction === "reset"
                      ? t("security.auth.reset.submitting")
                      : t("security.auth.reset.submitAction")}
                  </button>
                </form>
              </div>
            ) : (
              <>
                <div
                  role="tablist"
                  aria-label={t("security.auth.authTabsLabel")}
                  className="mt-5 grid grid-cols-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-1"
                >
                  <button
                    ref={signInTabRef}
                    id="auth-tab-signin"
                    type="button"
                    role="tab"
                    aria-selected={authTab === "signin"}
                    aria-controls="auth-panel-signin"
                    tabIndex={authTab === "signin" ? 0 : -1}
                    data-testid="tab-signin"
                    onKeyDown={handleAuthTabKeyDown}
                    onClick={() => {
                      setAuthTab("signin");
                      clearFeedback();
                    }}
                    className={`min-h-[44px] rounded-[var(--tr-radius-xs)] px-3 py-2 text-sm font-semibold transition ${
                      authTab === "signin"
                        ? "bg-[var(--tr-surface)] text-[var(--tr-fg)] shadow-2xs"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t("security.auth.signInTab")}
                  </button>
                  <button
                    ref={signUpTabRef}
                    id="auth-tab-signup"
                    type="button"
                    role="tab"
                    aria-selected={authTab === "signup"}
                    aria-controls="auth-panel-signup"
                    tabIndex={authTab === "signup" ? 0 : -1}
                    data-testid="tab-signup"
                    onKeyDown={handleAuthTabKeyDown}
                    onClick={() => {
                      setAuthTab("signup");
                      clearFeedback();
                    }}
                    className={`min-h-[44px] rounded-[var(--tr-radius-xs)] px-3 py-2 text-sm font-semibold transition ${
                      authTab === "signup"
                        ? "bg-[var(--tr-surface)] text-[var(--tr-fg)] shadow-2xs"
                        : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {t("security.auth.signUpTab")}
                  </button>
                </div>

                {authTab === "signin" ? (
                  <div
                    id="auth-panel-signin"
                    role="tabpanel"
                    aria-labelledby="auth-tab-signin"
                    className="mt-6 space-y-5"
                  >
                    <form
                      onSubmit={handleSignIn}
                      noValidate
                      className="space-y-4"
                    >
                      <div>
                        <label
                          htmlFor="signin-email"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.emailLabel")}
                        </label>
                        <input
                          ref={signInEmailRef}
                          id="signin-email"
                          type="email"
                          autoComplete="username webauthn"
                          required
                          aria-invalid={Boolean(fieldErrors.signInEmail)}
                          aria-describedby={
                            fieldErrors.signInEmail
                              ? "signin-email-error"
                              : undefined
                          }
                          value={signInEmail}
                          onChange={(e) => {
                            setSignInEmail(e.target.value);
                            if (fieldErrors.signInEmail) {
                              setFieldErrors((prev) => ({
                                ...prev,
                                signInEmail: undefined,
                              }));
                            }
                          }}
                          placeholder={t("security.auth.emailPlaceholder")}
                          data-testid="signin-email"
                          className={`${inputBaseClass} ${fieldErrors.signInEmail ? inputInvalidClass : ""}`}
                        />
                        {fieldErrors.signInEmail ? (
                          <p
                            id="signin-email-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.signInEmail}
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor="signin-password"
                            className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                          >
                            {t("security.auth.passwordLabel")}
                          </label>
                          {capabilities.passwordResetEnabled ? (
                            <button
                              type="button"
                              data-testid="forgot-password-btn"
                              onClick={() => {
                                setForgotEmail(signInEmail.trim());
                                setAuthFlow("forgot");
                                clearFeedback();
                              }}
                              className="text-xs font-medium text-[var(--tr-accent)] hover:underline"
                            >
                              {t("security.auth.forgotPasswordLink")}
                            </button>
                          ) : null}
                        </div>
                        <div className="relative mt-1.5">
                          <input
                            ref={signInPasswordRef}
                            id="signin-password"
                            type={showSignInPassword ? "text" : "password"}
                            autoComplete="current-password"
                            required
                            aria-invalid={Boolean(fieldErrors.signInPassword)}
                            aria-describedby={
                              fieldErrors.signInPassword
                                ? "signin-password-error"
                                : undefined
                            }
                            value={signInPassword}
                            onChange={(e) => {
                              setSignInPassword(e.target.value);
                              if (fieldErrors.signInPassword) {
                                setFieldErrors((prev) => ({
                                  ...prev,
                                  signInPassword: undefined,
                                }));
                              }
                            }}
                            placeholder={t("security.auth.passwordPlaceholder")}
                            data-testid="signin-password"
                            className={`min-h-[48px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] py-2.5 pl-3.5 pr-12 text-base text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition focus:border-[var(--tr-accent)] sm:min-h-[44px] sm:text-sm ${fieldErrors.signInPassword ? inputInvalidClass : ""}`}
                          />
                          <button
                            type="button"
                            data-testid="signin-password-toggle"
                            aria-label={
                              showSignInPassword
                                ? t("security.auth.hidePassword")
                                : t("security.auth.showPassword")
                            }
                            aria-pressed={showSignInPassword}
                            onClick={() => setShowSignInPassword((v) => !v)}
                            className="absolute right-0.5 top-1/2 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-[var(--tr-radius-xs)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                          >
                            {showSignInPassword ? (
                              <EyeOff className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <Eye className="h-4 w-4" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                        {fieldErrors.signInPassword ? (
                          <p
                            id="signin-password-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.signInPassword}
                          </p>
                        ) : null}
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        aria-busy={busyAction === "signin"}
                        data-testid="signin-submit"
                        className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                      >
                        {busyAction === "signin"
                          ? t("security.auth.signingIn")
                          : t("security.auth.signInPasswordAction")}
                      </button>
                    </form>

                    <div className="relative flex items-center">
                      <div className="flex-1 border-t border-[var(--tr-border)]" />
                      <span className="px-3 text-xs text-[var(--tr-fg-subtle)]">
                        {t("security.auth.orSeparator")}
                      </span>
                      <div className="flex-1 border-t border-[var(--tr-border)]" />
                    </div>

                    <button
                      type="button"
                      onClick={handlePasskeySignIn}
                      disabled={busy}
                      aria-busy={busyAction === "passkey"}
                      data-testid="passkey-signin-btn"
                      className="tr-btn tr-btn-secondary inline-flex min-h-[48px] w-full items-center justify-center gap-2 px-4 py-2.5 text-sm sm:min-h-[44px]"
                    >
                      <Fingerprint
                        className="h-4 w-4 text-[var(--tr-accent)]"
                        aria-hidden="true"
                      />
                      {busyAction === "passkey"
                        ? t("security.auth.signingInPasskey")
                        : t("security.auth.signInPasskeyAction")}
                    </button>
                  </div>
                ) : (
                  <div
                    id="auth-panel-signup"
                    role="tabpanel"
                    aria-labelledby="auth-tab-signup"
                  >
                    <form
                      onSubmit={handleSignUp}
                      noValidate
                      className="mt-6 space-y-4"
                    >
                      <div>
                        <label
                          htmlFor="signup-name"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.fullNameLabel")}
                        </label>
                        <input
                          ref={signUpNameRef}
                          id="signup-name"
                          type="text"
                          autoComplete="name"
                          required
                          aria-invalid={Boolean(fieldErrors.signUpName)}
                          aria-describedby={
                            fieldErrors.signUpName
                              ? "signup-name-error"
                              : undefined
                          }
                          value={signUpName}
                          onChange={(e) => {
                            setSignUpName(e.target.value);
                            if (fieldErrors.signUpName) {
                              setFieldErrors((prev) => ({
                                ...prev,
                                signUpName: undefined,
                              }));
                            }
                          }}
                          placeholder={t("security.auth.fullNamePlaceholder")}
                          data-testid="signup-name"
                          className={`${inputBaseClass} ${fieldErrors.signUpName ? inputInvalidClass : ""}`}
                        />
                        {fieldErrors.signUpName ? (
                          <p
                            id="signup-name-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.signUpName}
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label
                          htmlFor="signup-email"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.emailLabel")}
                        </label>
                        <input
                          ref={signUpEmailRef}
                          id="signup-email"
                          type="email"
                          autoComplete="email"
                          required
                          aria-invalid={Boolean(fieldErrors.signUpEmail)}
                          aria-describedby={
                            fieldErrors.signUpEmail
                              ? "signup-email-error"
                              : undefined
                          }
                          value={signUpEmail}
                          onChange={(e) => {
                            setSignUpEmail(e.target.value);
                            if (fieldErrors.signUpEmail) {
                              setFieldErrors((prev) => ({
                                ...prev,
                                signUpEmail: undefined,
                              }));
                            }
                          }}
                          placeholder={t("security.auth.emailPlaceholder")}
                          data-testid="signup-email"
                          className={`${inputBaseClass} ${fieldErrors.signUpEmail ? inputInvalidClass : ""}`}
                        />
                        {fieldErrors.signUpEmail ? (
                          <p
                            id="signup-email-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.signUpEmail}
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label
                          htmlFor="signup-password"
                          className="block text-xs font-semibold text-[var(--tr-fg-muted)]"
                        >
                          {t("security.auth.newPasswordLabel")}
                        </label>
                        <div className="relative mt-1.5">
                          <input
                            ref={signUpPasswordRef}
                            id="signup-password"
                            type={showSignUpPassword ? "text" : "password"}
                            autoComplete="new-password"
                            minLength={8}
                            required
                            aria-invalid={Boolean(fieldErrors.signUpPassword)}
                            aria-describedby={
                              fieldErrors.signUpPassword
                                ? "signup-password-error"
                                : undefined
                            }
                            value={signUpPassword}
                            onChange={(e) => {
                              setSignUpPassword(e.target.value);
                              if (fieldErrors.signUpPassword) {
                                setFieldErrors((prev) => ({
                                  ...prev,
                                  signUpPassword: undefined,
                                }));
                              }
                            }}
                            placeholder={t(
                              "security.auth.newPasswordPlaceholder",
                            )}
                            data-testid="signup-password"
                            className={`min-h-[48px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] py-2.5 pl-3.5 pr-12 text-base text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition focus:border-[var(--tr-accent)] sm:min-h-[44px] sm:text-sm ${fieldErrors.signUpPassword ? inputInvalidClass : ""}`}
                          />
                          <button
                            type="button"
                            data-testid="signup-password-toggle"
                            aria-label={
                              showSignUpPassword
                                ? t("security.auth.hidePassword")
                                : t("security.auth.showPassword")
                            }
                            aria-pressed={showSignUpPassword}
                            onClick={() => setShowSignUpPassword((v) => !v)}
                            className="absolute right-0.5 top-1/2 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-[var(--tr-radius-xs)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                          >
                            {showSignUpPassword ? (
                              <EyeOff className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <Eye className="h-4 w-4" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                        {fieldErrors.signUpPassword ? (
                          <p
                            id="signup-password-error"
                            role="alert"
                            className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {fieldErrors.signUpPassword}
                          </p>
                        ) : null}
                      </div>
                      {capabilities.termsRequired ? (() => {
                        const safeTermsHref = sanitizeSafeLegalUrl(
                          capabilities.termsUrl,
                        );
                        const safePrivacyHref = sanitizeSafeLegalUrl(
                          capabilities.privacyUrl,
                        );
                        return (
                          <div>
                            <label className="flex cursor-pointer items-start gap-2.5 text-xs leading-5 text-[var(--tr-fg-muted)]">
                              <input
                                ref={termsCheckboxRef}
                                id="signup-terms"
                                type="checkbox"
                                checked={termsAccepted}
                                aria-invalid={Boolean(
                                  fieldErrors.termsAccepted,
                                )}
                                aria-describedby={
                                  fieldErrors.termsAccepted
                                    ? "signup-terms-error"
                                    : undefined
                                }
                                onChange={(e) => {
                                  setTermsAccepted(e.target.checked);
                                  if (fieldErrors.termsAccepted) {
                                    setFieldErrors((prev) => ({
                                      ...prev,
                                      termsAccepted: undefined,
                                    }));
                                  }
                                }}
                                data-testid="signup-terms-checkbox"
                                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
                              />
                              <span>
                                {t("security.auth.termsAcceptPrefix")}{" "}
                                {safeTermsHref ? (
                                  <a
                                    href={safeTermsHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="font-medium text-[var(--tr-accent)] underline"
                                  >
                                    {t("security.auth.termsLinkLabel")}
                                  </a>
                                ) : (
                                  <span className="font-medium text-[var(--tr-fg)]">
                                    {t("security.auth.termsLinkLabel")}
                                  </span>
                                )}
                                {safePrivacyHref ? (
                                  <>
                                    {" "}
                                    {t("security.auth.termsAndSeparator")}{" "}
                                    <a
                                      href={safePrivacyHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="font-medium text-[var(--tr-accent)] underline"
                                    >
                                      {t("security.auth.privacyLinkLabel")}
                                    </a>
                                  </>
                                ) : null}
                              </span>
                            </label>
                            {fieldErrors.termsAccepted ? (
                              <p
                                id="signup-terms-error"
                                role="alert"
                                className="mt-1.5 text-xs font-medium text-[var(--tr-danger)]"
                              >
                                {fieldErrors.termsAccepted}
                              </p>
                            ) : null}
                          </div>
                        );
                      })() : null}
                      {capabilities.updatesOptInEnabled ? (
                        <label className="flex cursor-pointer items-start gap-2.5 text-xs leading-5 text-[var(--tr-fg-muted)]">
                          <input
                            id="signup-updates"
                            type="checkbox"
                            checked={updatesOptIn}
                            onChange={(e) => setUpdatesOptIn(e.target.checked)}
                            data-testid="signup-updates-checkbox"
                            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
                          />
                          <span>{t("security.auth.updatesOptInLabel")}</span>
                        </label>
                      ) : null}
                      {capabilities.turnstileSiteKey ? (
                        <div>
                          <div
                            ref={turnstileContainerRef}
                            data-testid="turnstile-widget"
                            className="min-h-[65px]"
                          />
                          {fieldErrors.turnstile ? (
                            <div className="mt-1.5 flex flex-wrap items-center gap-2">
                              <p
                                role="alert"
                                className="text-xs font-medium text-[var(--tr-danger)]"
                              >
                                {fieldErrors.turnstile}
                              </p>
                              {turnstileLoadError ? (
                                <button
                                  type="button"
                                  data-testid="turnstile-retry"
                                  onClick={() => {
                                    setTurnstileLoadError(false);
                                    setFieldErrors((prev) => ({
                                      ...prev,
                                      turnstile: undefined,
                                    }));
                                    setTurnstileReloadKey((prev) => prev + 1);
                                  }}
                                  className="text-xs font-medium text-[var(--tr-accent)] underline underline-offset-2 hover:opacity-80"
                                >
                                  {t("common.retry")}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      <button
                        type="submit"
                        disabled={busy}
                        aria-busy={busyAction === "signup"}
                        data-testid="signup-submit"
                        className="tr-btn tr-btn-primary min-h-[48px] w-full px-4 py-2.5 text-sm sm:min-h-[44px]"
                      >
                        {busyAction === "signup"
                          ? t("security.auth.creatingAccount")
                          : t("security.auth.createAccountAction")}
                      </button>
                    </form>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Value & privacy column renders BELOW form on mobile (order-2), left on desktop (lg:order-1) */}
          <div className="order-2 flex flex-col justify-center lg:order-1 lg:col-span-5 lg:py-4">
            <p className="text-xs font-semibold text-[var(--tr-accent)]">
              {t("brand.name")}
            </p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight text-[var(--tr-fg)] sm:text-3xl">
              {heroTitle}
            </h2>
            <p className="mt-3 text-sm leading-6 text-[var(--tr-fg-muted)]">
              {heroDescription}
            </p>
            <dl className="mt-6 space-y-3 text-xs text-[var(--tr-fg-muted)]">
              <div className="flex items-center gap-2.5">
                <Fingerprint
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <span>{t("security.auth.bulletPasskey")}</span>
              </div>
              <div className="flex items-center gap-2.5">
                <KeyRound
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <span>{t("security.auth.bulletTwoFactor")}</span>
              </div>
              <div className="flex items-center gap-2.5">
                <ShieldCheck
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <span>{t("security.auth.bulletPrivacy")}</span>
              </div>
            </dl>
            <div className="mt-4">
              <TechNote summary={t("techNote.securityDetails")}>
                <p>{t("security.auth.techArchitecture")}</p>
              </TechNote>
            </div>
          </div>
        </div>
      </ContentContainer>
    </div>
  );
}
