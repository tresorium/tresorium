import { existsSync, readFileSync } from "node:fs";
import nodemailer, { type SendMailOptions } from "nodemailer";

export interface SentMailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface SmtpTransportLike {
  sendMail(message: SendMailOptions): Promise<unknown>;
  close?(): void;
}

export interface SmtpMailerConfig {
  readonly host?: string;
  readonly port?: number;
  readonly secure?: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly from: string;
  readonly transport?: SmtpTransportLike;
}

export interface VerificationEmailParams {
  readonly to: string;
  readonly url: string;
  readonly locale?: string | null;
  readonly name?: string | null;
}

export interface PasswordResetEmailParams {
  readonly to: string;
  readonly url: string;
  readonly locale?: string | null;
  readonly name?: string | null;
}

export interface TrialLifecycleEmailParams {
  readonly to: string;
  readonly expiresAt: string;
  readonly graceUntil?: string | null;
  readonly locale?: string | null;
  readonly name?: string | null;
  readonly appUrl?: string | null;
}

export interface SmtpMailer {
  sendVerificationEmail(params: VerificationEmailParams): Promise<void>;
  sendPasswordResetEmail(params: PasswordResetEmailParams): Promise<void>;
  sendTrialExpiry14dNotice(params: TrialLifecycleEmailParams): Promise<void>;
  sendPurgeNotice30d(params: TrialLifecycleEmailParams): Promise<void>;
  sendPurgeNotice7d(params: TrialLifecycleEmailParams): Promise<void>;
  close(): void;
}

function readSecretFile(
  filePath: string | undefined,
  envName: string,
): string | undefined {
  if (filePath === undefined) return undefined;
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new Error(`${envName} is set but empty`);
  }
  if (!existsSync(trimmedPath)) {
    throw new Error(`${envName} points to a missing file: ${trimmedPath}`);
  }
  const value = readFileSync(trimmedPath, "utf8").trim();
  if (value.length === 0) {
    throw new Error(
      `${envName} points to an empty secret file: ${trimmedPath}`,
    );
  }
  return value;
}

function sanitizeHeaderValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\u0000]/.test(trimmed)) {
    throw new Error(`Invalid email ${label} header value`);
  }
  return trimmed;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveTemplateLocale(locale: string | null | undefined): "pl" | "en" {
  const normalized = (locale ?? "").trim().toLowerCase();
  if (normalized === "pl" || normalized.startsWith("pl-")) {
    return "pl";
  }
  return "en";
}

function formatIsoDate(iso: string | null | undefined, locale: "pl" | "en"): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat(locale === "pl" ? "pl-PL" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "UTC",
  }).format(new Date(ms));
}

function renderEmailShell(params: {
  lang: "pl" | "en";
  title: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footerText: string;
}): string {
  const safeTitle = escapeHtml(params.title);
  const safeFooter = escapeHtml(params.footerText);
  const ctaBlock =
    params.ctaLabel && params.ctaUrl
      ? `<p style="margin:24px 0"><a href="${escapeHtml(params.ctaUrl)}" style="display:inline-block;padding:12px 20px;background:#0f766e;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600">${escapeHtml(params.ctaLabel)}</a></p>
<p style="font-size:12px;color:#475569;word-break:break-all">${escapeHtml(params.ctaUrl)}</p>`
      : "";

  return `<!doctype html>
<html lang="${params.lang}">
<head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <h1 style="margin:0 0 16px;font-size:20px;color:#0f172a">${safeTitle}</h1>
    ${params.bodyHtml}
    ${ctaBlock}
    <hr style="margin:24px 0;border:none;border-top:1px solid #e2e8f0" />
    <p style="margin:0;font-size:12px;color:#64748b">${safeFooter}</p>
  </div>
</body>
</html>`;
}

export function resolveSmtpConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SmtpMailerConfig | null {
  const host = env.TRESORIUM_SMTP_HOST?.trim();
  if (!host) {
    return null;
  }

  const rawPort = env.TRESORIUM_SMTP_PORT?.trim();
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 587;
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;

  const rawSecure = env.TRESORIUM_SMTP_SECURE?.trim().toLowerCase();
  const secure =
    rawSecure === "true" || rawSecure === "1"
      ? true
      : rawSecure === "false" || rawSecure === "0"
        ? false
        : port === 465;

  const user = env.TRESORIUM_SMTP_USER?.trim() || undefined;
  const pass =
    env.TRESORIUM_SMTP_PASS?.trim() ||
    readSecretFile(env.TRESORIUM_SMTP_PASS_FILE, "TRESORIUM_SMTP_PASS_FILE");

  const from =
    env.TRESORIUM_SMTP_FROM?.trim() || "Tresorium <no-reply@tresorium.org>";

  return {
    host,
    port,
    secure,
    ...(user ? { user } : {}),
    ...(pass ? { pass } : {}),
    from,
  };
}

export function createSmtpMailerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SmtpMailer | null {
  const config = resolveSmtpConfigFromEnv(env);
  if (!config) return null;
  return createSmtpMailer(config);
}

export function createSmtpMailer(config: SmtpMailerConfig): SmtpMailer {
  const from = sanitizeHeaderValue(config.from, "from");

  const transport: SmtpTransportLike =
    config.transport ??
    (() => {
      const host = config.host?.trim();
      if (!host) {
        throw new Error(
          "SMTP mailer requires either an injected transport or a non-empty host",
        );
      }
      const port = config.port ?? 587;
      const secure = config.secure ?? port === 465;
      return nodemailer.createTransport({
        host,
        port,
        secure,
        ...(config.user !== undefined || config.pass !== undefined
          ? {
              auth: {
                user: config.user ?? "",
                pass: config.pass ?? "",
              },
            }
          : {}),
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
    })();

  const send = async (message: {
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<void> => {
    const to = sanitizeHeaderValue(message.to, "to");
    const subject = sanitizeHeaderValue(message.subject, "subject");
    await transport.sendMail({
      from,
      to,
      subject,
      text: message.text,
      html: message.html,
    });
  };

  return {
    async sendVerificationEmail(params: VerificationEmailParams): Promise<void> {
      const lang = resolveTemplateLocale(params.locale);
      const greetingName = params.name?.trim();
      if (lang === "pl") {
        const subject = "Potwierdź adres e-mail — Tresorium";
        const greeting = greetingName
          ? `Cześć ${greetingName},`
          : "Cześć,";
        const text = [
          greeting,
          "",
          "Potwierdź swój adres e-mail, aby aktywować konto w Tresorium.",
          `Link jest ważny przez 24 godziny: ${params.url}`,
          "",
          "Jeśli to nie Ty zakładałeś(-aś) konto, zignoruj tę wiadomość.",
        ].join("\n");
        const html = renderEmailShell({
          lang,
          title: "Potwierdź swój adres e-mail",
          bodyHtml: `<p>${escapeHtml(greeting)}</p>
<p>Potwierdź swój adres e-mail, aby aktywować konto w Tresorium. Link jest ważny przez 24 godziny.</p>`,
          ctaLabel: "Potwierdź adres e-mail",
          ctaUrl: params.url,
          footerText:
            "Jeśli to nie Ty zakładałeś(-aś) konto, możesz bezpiecznie zignorować tę wiadomość.",
        });
        await send({ to: params.to, subject, text, html });
        return;
      }

      const subject = "Verify your email address — Tresorium";
      const greeting = greetingName ? `Hi ${greetingName},` : "Hi,";
      const text = [
        greeting,
        "",
        "Please verify your email address to activate your Tresorium account.",
        `This link expires in 24 hours: ${params.url}`,
        "",
        "If you did not create this account, you can safely ignore this email.",
      ].join("\n");
      const html = renderEmailShell({
        lang,
        title: "Verify your email address",
        bodyHtml: `<p>${escapeHtml(greeting)}</p>
<p>Please verify your email address to activate your Tresorium account. This link expires in 24 hours.</p>`,
        ctaLabel: "Verify email",
        ctaUrl: params.url,
        footerText:
          "If you did not create this account, you can safely ignore this email.",
      });
      await send({ to: params.to, subject, text, html });
    },

    async sendPasswordResetEmail(
      params: PasswordResetEmailParams,
    ): Promise<void> {
      const lang = resolveTemplateLocale(params.locale);
      const greetingName = params.name?.trim();
      if (lang === "pl") {
        const subject = "Reset hasła — Tresorium";
        const greeting = greetingName
          ? `Cześć ${greetingName},`
          : "Cześć,";
        const text = [
          greeting,
          "",
          "Otrzymaliśmy prośbę o zresetowanie hasła do Twojego konta Tresorium.",
          `Aby ustawić nowe hasło, otwórz ten link: ${params.url}`,
          "",
          "Po zmianie hasła wszystkie aktywne sesje zostaną wylogowane.",
          "Jeśli to nie Ty wysłałeś(-aś) prośbę, zignoruj tę wiadomość.",
        ].join("\n");
        const html = renderEmailShell({
          lang,
          title: "Reset hasła do konta Tresorium",
          bodyHtml: `<p>${escapeHtml(greeting)}</p>
<p>Otrzymaliśmy prośbę o zresetowanie hasła do Twojego konta. Po zmianie hasła wszystkie aktywne sesje zostaną wylogowane.</p>`,
          ctaLabel: "Ustaw nowe hasło",
          ctaUrl: params.url,
          footerText:
            "Jeśli to nie Ty wysłałeś(-aś) tę prośbę, zignoruj tę wiadomość.",
        });
        await send({ to: params.to, subject, text, html });
        return;
      }

      const subject = "Reset your password — Tresorium";
      const greeting = greetingName ? `Hi ${greetingName},` : "Hi,";
      const text = [
        greeting,
        "",
        "We received a request to reset your Tresorium account password.",
        `Use this link to set a new password: ${params.url}`,
        "",
        "All active sessions will be signed out after the password is changed.",
        "If you did not request a reset, you can safely ignore this email.",
      ].join("\n");
      const html = renderEmailShell({
        lang,
        title: "Reset your Tresorium password",
        bodyHtml: `<p>${escapeHtml(greeting)}</p>
<p>We received a request to reset your Tresorium account password. All active sessions will be signed out after the password is changed.</p>`,
        ctaLabel: "Reset password",
        ctaUrl: params.url,
        footerText:
          "If you did not request a password reset, you can safely ignore this email.",
      });
      await send({ to: params.to, subject, text, html });
    },

    async sendTrialExpiry14dNotice(
      params: TrialLifecycleEmailParams,
    ): Promise<void> {
      const lang = resolveTemplateLocale(params.locale);
      const expiresDate = formatIsoDate(params.expiresAt, lang);
      const graceDate = formatIsoDate(params.graceUntil, lang);
      const appUrl = params.appUrl?.trim() || undefined;

      if (lang === "pl") {
        const subject = `Twój okres próbny Tresorium wygaśnie ${expiresDate}`;
        const text = [
          `Twój okres próbny w Tresorium wygaśnie ${expiresDate}.`,
          "",
          graceDate
            ? `Po tej dacie konto przejdzie w tryb tylko do odczytu do ${graceDate}. W każdej chwili możesz pobrać pełny eksport danych ZIP.`
            : "Po tej dacie konto przejdzie w tryb tylko do odczytu. W każdej chwili możesz pobrać pełny eksport danych ZIP.",
          ...(appUrl ? ["", `Otwórz Tresorium: ${appUrl}`] : []),
        ].join("\n");
        const html = renderEmailShell({
          lang,
          title: "Zbliża się koniec okresu próbnego",
          bodyHtml: `<p>Twój okres próbny w Tresorium wygaśnie <strong>${escapeHtml(expiresDate)}</strong>.</p>
<p>${
            graceDate
              ? `Po tej dacie konto przejdzie w tryb tylko do odczytu do <strong>${escapeHtml(graceDate)}</strong>. W każdej chwili możesz zalogować się i pobrać pełny eksport ZIP.`
              : "Po tej dacie konto przejdzie w tryb tylko do odczytu. W każdej chwili możesz zalogować się i pobrać pełny eksport ZIP."
          }</p>`,
          ...(appUrl
            ? { ctaLabel: "Otwórz Tresorium", ctaUrl: appUrl }
            : {}),
          footerText:
            "Wiadomość transakcyjna dotycząca statusu Twojego konta Tresorium.",
        });
        await send({ to: params.to, subject, text, html });
        return;
      }

      const subject = `Your Tresorium trial expires on ${expiresDate}`;
      const text = [
        `Your Tresorium trial period will expire on ${expiresDate}.`,
        "",
        graceDate
          ? `After expiry, your account stays available in read-only mode until ${graceDate}. Full portable ZIP export remains available at any time.`
          : "After expiry, your account stays available in read-only mode. Full portable ZIP export remains available at any time.",
        ...(appUrl ? ["", `Open Tresorium: ${appUrl}`] : []),
      ].join("\n");
      const html = renderEmailShell({
        lang,
        title: "Your trial period is ending soon",
        bodyHtml: `<p>Your Tresorium trial period will expire on <strong>${escapeHtml(expiresDate)}</strong>.</p>
<p>${
          graceDate
            ? `After expiry, your account remains accessible in read-only mode until <strong>${escapeHtml(graceDate)}</strong>. Full portable ZIP export always remains available.`
            : "After expiry, your account remains accessible in read-only mode. Full portable ZIP export always remains available."
        }</p>`,
        ...(appUrl ? { ctaLabel: "Open Tresorium", ctaUrl: appUrl } : {}),
        footerText:
          "Transactional account lifecycle notice from Tresorium.",
      });
      await send({ to: params.to, subject, text, html });
    },

    async sendPurgeNotice30d(params: TrialLifecycleEmailParams): Promise<void> {
      const lang = resolveTemplateLocale(params.locale);
      const graceDate = formatIsoDate(
        params.graceUntil ?? params.expiresAt,
        lang,
      );
      const appUrl = params.appUrl?.trim() || undefined;

      if (lang === "pl") {
        const subject = `Przypomnienie: 30 dni na eksport danych przed usunięciem (${graceDate})`;
        const text = [
          `Okres tylko do odczytu Twojego konta Tresorium zakończy się ${graceDate}.`,
          "",
          "Do tego dnia możesz się zalogować i pobrać pełny eksport danych ZIP bez żadnych ograniczeń.",
          ...(appUrl ? ["", `Eksportuj dane: ${appUrl}`] : []),
        ].join("\n");
        const html = renderEmailShell({
          lang,
          title: "30 dni na eksport danych z konta",
          bodyHtml: `<p>Okres tylko do odczytu Twojego konta Tresorium zakończy się <strong>${escapeHtml(graceDate)}</strong>.</p>
<p>Do tego dnia możesz zalogować się w dowolnym momencie i pobrać pełny, przenośny eksport ZIP swoich danych.</p>`,
          ...(appUrl ? { ctaLabel: "Otwórz Tresorium", ctaUrl: appUrl } : {}),
          footerText:
            "Wiadomość transakcyjna dotycząca okresu przechowywania danych.",
        });
        await send({ to: params.to, subject, text, html });
        return;
      }

      const subject = `Reminder: 30 days left to export your Tresorium data (${graceDate})`;
      const text = [
        `Your Tresorium read-only grace period ends on ${graceDate}.`,
        "",
        "You can sign in and download a complete portable ZIP export of your data at any time before scheduled deletion.",
        ...(appUrl ? ["", `Open Tresorium: ${appUrl}`] : []),
      ].join("\n");
      const html = renderEmailShell({
        lang,
        title: "30 days left to export your data",
        bodyHtml: `<p>Your Tresorium read-only grace period ends on <strong>${escapeHtml(graceDate)}</strong>.</p>
<p>You can sign in and download a complete portable ZIP export of your data at any time before scheduled deletion.</p>`,
        ...(appUrl ? { ctaLabel: "Open Tresorium", ctaUrl: appUrl } : {}),
        footerText:
          "Transactional data retention notice from Tresorium.",
      });
      await send({ to: params.to, subject, text, html });
    },

    async sendPurgeNotice7d(params: TrialLifecycleEmailParams): Promise<void> {
      const lang = resolveTemplateLocale(params.locale);
      const graceDate = formatIsoDate(
        params.graceUntil ?? params.expiresAt,
        lang,
      );
      const appUrl = params.appUrl?.trim() || undefined;

      if (lang === "pl") {
        const subject = `Ostateczne przypomnienie: za 7 dni usunięcie wygasłego konta (${graceDate})`;
        const text = [
          `To ostateczne przypomnienie: okres tylko do odczytu Twojego konta Tresorium zakończy się ${graceDate}.`,
          "",
          "Po tej dacie konto i zapisane dane mogą zostać trwale usunięte. Zaloguj się teraz, aby pobrać pełny eksport ZIP.",
          ...(appUrl ? ["", `Pobierz eksport ZIP: ${appUrl}`] : []),
        ].join("\n");
        const html = renderEmailShell({
          lang,
          title: "Ostateczne przypomnienie przed usunięciem danych",
          bodyHtml: `<p>Okres tylko do odczytu Twojego konta Tresorium zakończy się <strong>${escapeHtml(graceDate)}</strong>.</p>
<p>Po tej dacie konto i zapisane dane mogą zostać trwale usunięte. Zaloguj się teraz, aby pobrać pełny eksport ZIP.</p>`,
          ...(appUrl ? { ctaLabel: "Otwórz Tresorium", ctaUrl: appUrl } : {}),
          footerText:
            "Ostateczna wiadomość transakcyjna dotycząca przechowywania danych.",
        });
        await send({ to: params.to, subject, text, html });
        return;
      }

      const subject = `Final reminder: 7 days before expired Tresorium account deletion (${graceDate})`;
      const text = [
        `Final reminder: your Tresorium read-only grace period ends on ${graceDate}.`,
        "",
        "After this date, your expired account and stored data are eligible for permanent deletion. Sign in now to download your full ZIP export.",
        ...(appUrl ? ["", `Download ZIP export: ${appUrl}`] : []),
      ].join("\n");
      const html = renderEmailShell({
        lang,
        title: "Final reminder before data deletion",
        bodyHtml: `<p>Your Tresorium read-only grace period ends on <strong>${escapeHtml(graceDate)}</strong>.</p>
<p>After this date, your expired account and stored data are eligible for permanent deletion. Sign in now to download your full ZIP export.</p>`,
        ...(appUrl ? { ctaLabel: "Open Tresorium", ctaUrl: appUrl } : {}),
        footerText:
          "Final transactional data retention notice from Tresorium.",
      });
      await send({ to: params.to, subject, text, html });
    },

    close(): void {
      transport.close?.();
    },
  };
}
