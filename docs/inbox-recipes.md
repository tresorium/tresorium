# Private Financial Inbox — Webhook Contract & Integration Recipes

> **Official documentation verified on:** `2026-12-17`

Tresorium's optional **Financial Inbox** (`inbox`) accepts minimal transaction proposals from your own devices or self-hosted automations into your **private** waiting room before they ever touch your ledger or balances.

Every integration follows three strict security rules:

1. **Local-only extraction:** Parse notifications or Wallet events **on your device** and transmit only the 7 required minimal fields. **Never** forward full bank notification bodies, SMS texts, OTP/3-D Secure/BLIK codes, card numbers (PAN), CVV/CVC/PIN values, URLs, or file attachments.
2. **Isolated write-only token (`write:inbox`):** Each source uses its own expiring Personal Access Token bound to a single workspace, user, and `source`. That token cannot read balances, inspect accounts/transactions, call MCP, export data, or approve proposals.
3. **Private account aliases only:** The webhook accepts only a local `accountAlias` configured via an interactive browser session (`PUT /api/v1/inbox/aliases/:alias`) pointing to your own active **private** account. Webhooks can never target `shared` accounts or pass raw `accountId` / `scopeId` / `workspaceId` / `userId` values.

---

## 1. Prerequisites

1. Enable the opt-in **Financial Inbox** (`inbox`) module in **Settings → Modules**.
2. In **Security → Private Account Aliases**, map a short lowercase alias (for example `personal-card`) to one of your active **private** accounts (session-only, CSRF-protected).
3. In **Security → Private Inbox Webhook Tokens**, mint a dedicated `write:inbox` token bound to your integration's `source` (for example `android_macrodroid`, `android_tasker`, `ios_shortcuts`, or `telegram_bot`) and set an explicit expiration date. Store the token in your device's secret/variable store — it is shown only once.

---

## 2. Minimal Webhook Contract (`POST /api/v1/inbox`)

### Request

- **Method & Path:** `POST https://<your-tresorium-host>/api/v1/inbox`
- **Headers:**
  - `Authorization: Bearer <YOUR_INBOX_PAT>`
  - `Idempotency-Key: <unique-key-per-event>` (required; missing or blank returns `400`; technical keys are retained for **30 days** by default, configurable via `TRESORIUM_INBOX_IDEMPOTENCY_TTL_SECONDS`)
  - `Content-Type: application/json`
- **Maximum payload size:** `8192` bytes (`8 KiB`, configurable via `TRESORIUM_INBOX_BODY_LIMIT_BYTES`; `8193` bytes returns `413`).
- **Default rate limits (PostgreSQL-backed, configurable):**
  - `30 / min` per token (`TRESORIUM_INBOX_RATE_LIMIT_TOKEN_MAX`)
  - `60 / min` per user (`TRESORIUM_INBOX_RATE_LIMIT_USER_MAX`)
  - `120 / min` per IP (`TRESORIUM_INBOX_RATE_LIMIT_IP_MAX`)

### Body (strictly these 7 fields — no extra properties)

```json
{
  "amountMinor": "-4299",
  "currency": "PLN",
  "occurredAt": "2026-12-15T12:34:00Z",
  "merchant": "Biedronka",
  "accountAlias": "personal-card",
  "source": "android_notification",
  "externalEventId": "local-event-42"
}
```

| Field | Constraints |
|---|---|
| `amountMinor` | Canonical non-zero base-10 integer string in minor units (negative for expenses, positive for inflows; e.g. `"-4299"` for `-42.99 PLN`). No decimals, `+` sign, spaces, or leading zeros. |
| `currency` | Canonical 3-letter uppercase ISO-4217 code (e.g. `PLN`, `EUR`, `USD`). |
| `occurredAt` | Strict UTC ISO-8601 timestamp ending with `Z` (e.g. `"2026-12-15T12:34:00Z"`). |
| `merchant` | Short single-line merchant name (`1–160` chars, no control chars/newlines, no PAN/CVV/OTP/URL/base64). |
| `accountAlias` | Pre-configured private alias (`^[a-z0-9][a-z0-9._-]{0,63}$`). |
| `source` | Must exactly match the `source` bound to the `write:inbox` PAT. |
| `externalEventId` | Controlled short identifier (`1–128` chars, `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`) unique per real purchase for this source. |

### Responses

- **`202 Accepted`:** Strictly `{ "accepted": true }` — never returns account balances, account names, or event IDs.
- **Idempotent replay:** Sending the same `Idempotency-Key` with the identical canonical payload returns `202 { "accepted": true }` and keeps a single `pending` proposal.
- **Conflicts (`409`):** Reusing an `Idempotency-Key` with a different payload, or sending a different payload under the same `(source, externalEventId)`, returns `409`.
- **Two real purchases of the same amount:** Generate a distinct `Idempotency-Key` and distinct `externalEventId` for each purchase so both are stored as separate `pending` proposals.
- **Rejected content (`422`):** Unknown or foreign alias (identical generic error without account metadata), PAN/CVV/PIN, OTP/auth codes, URLs, attachments/multipart/base64, foreign IDs (`accountId`, `scopeId`, `workspaceId`, `userId`), extra fields, zero/non-canonical amounts, or non-UTC timestamps.

---

## 3. Recipe: Android — MacroDroid

- **Official references (verified `2026-12-17`):**
  - MacroDroid home: [https://macrodroid.com/](https://macrodroid.com/)
  - Notification trigger & Magic Text reference: [https://macrodroidforum.com/wiki/index.php/Trigger:_Notification](https://macrodroidforum.com/wiki/index.php/Trigger:_Notification)
  - HTTP Request action reference: [https://macrodroidforum.com/wiki/index.php/Action:_HTTP_Request](https://macrodroidforum.com/wiki/index.php/Action:_HTTP_Request)
- **Recommended token `source`:** `android_macrodroid` (or `android_notification`)

### Setup steps

1. **Trigger:** Add **Device Events → Notification Received**.
   - Select **Select Applications → Include** and pick only your specific banking app(s).
   - Enable **Prevent multiple triggers** to suppress rapid status-bar re-posts.
   - Add a **Text Filtering → Excludes** rule (regex or keywords) so login confirmations, 3-D Secure, and OTP/BLIK alerts never trigger the macro. *(Note: on Android 15+, Enhanced Notifications also blocks OTP notifications from triggers by default — keep that protection enabled.)*
2. **Local extraction actions (never transmit `{notification}` verbatim):**
   - Use **Text Manipulation → Extract Text (Regex)** locally on `{not_title}` / `{notification}` to populate local variables:
     - `merchant` (short merchant substring, stripped of newlines/URLs/card digits)
     - `amount_minor` (signed integer minor units, e.g. `-4299`)
     - `currency` (`PLN`)
     - `occurred_at_utc` (current UTC ISO-8601 timestamp ending in `Z`)
     - `event_id` (unique per notification, e.g. `md-{not_timestamp}-{not_id}`)
   - Add an **If** guard that stops the macro immediately if `amount_minor` or `merchant` could not be extracted cleanly.
3. **Action — Connectivity → HTTP Request:**
   - **Request method:** `POST`
   - **URL:** `https://<your-tresorium-host>/api/v1/inbox`
   - **Header Params:**
     - `Authorization`: `Bearer {v=tresorium_inbox_pat}`
     - `Idempotency-Key`: `{lv=event_id}`
     - `Content-Type`: `application/json`
   - **Content Body (`application/json`):**
     ```json
     {
       "amountMinor": "{lv=amount_minor}",
       "currency": "{lv=currency}",
       "occurredAt": "{lv=occurred_at_utc}",
       "merchant": "{lv=merchant}",
       "accountAlias": "personal-card",
       "source": "android_macrodroid",
       "externalEventId": "{lv=event_id}"
     }
     ```
   - **Response:** Select **Don't save HTTP response** (optionally check **Save HTTP return code in integer variable** for `202`).
   - Keep **Allow any certificate** disabled in production so TLS certificates are strictly verified.

---

## 4. Recipe: Android — Tasker

- **Official references (verified `2026-12-17`):**
  - Notification event (`eh_new_notification.html`): [https://tasker.joaoapps.com/userguide/en/help/eh_new_notification.html](https://tasker.joaoapps.com/userguide/en/help/eh_new_notification.html)
  - HTTP Request action (`ah_http_request.html`, replaces deprecated HTTP Post): [https://tasker.joaoapps.com/userguide/en/help/ah_http_request.html](https://tasker.joaoapps.com/userguide/en/help/ah_http_request.html)
- **Recommended token `source`:** `android_tasker` (or `android_notification`)

### Setup steps

1. **Profile:** **Event → UI → Notification**.
   - Set **Owner Application** to your banking app only.
   - Check **New Only** (Android 6+) so status-bar updates to an existing notification do not re-fire.
2. **Task — Local parsing only:**
   - Tasker populates `%evtprm1` (owner package), `%evtprm2` (title), and `%evtprm3` (text).
   - First check if `%evtprm2` / `%evtprm3` matches OTP / auth / login keywords; if so, **Stop** immediately.
   - Use **Variable Search Replace** on `%evtprm3` (or `%evtprm2`) locally to extract only the short merchant name into `%merchant` and decimal amount into `%amount_dec`, then compute `%amount_minor` via **Variable Set** (`Do Maths`, integer minor units, e.g. `-4299`).
   - Build a UTC timestamp (`%occurred_utc`, ending with `Z`) and a unique event key (`%event_id`, e.g. `tasker-%TIMEMS-%RANDOM`).
   - Clear any temporary variables holding `%evtprm3` before making the network request.
3. **Action — Net → HTTP Request:**
   - **Method:** `POST`
   - **URL:** `https://<your-tresorium-host>/api/v1/inbox`
   - **Headers** (one `Key:Value` per line, no extra spaces around `:`):
     ```text
     Content-Type:application/json
     Authorization:Bearer %TRESORIUM_INBOX_PAT
     Idempotency-Key:%event_id
     ```
   - **Body:**
     ```json
     {
       "amountMinor": "%amount_minor",
       "currency": "PLN",
       "occurredAt": "%occurred_utc",
       "merchant": "%merchant",
       "accountAlias": "personal-card",
       "source": "android_tasker",
       "externalEventId": "%event_id"
     }
     ```
   - Leave **File To Send** empty and **Trust Any Certificate** unchecked in production.

---

## 5. Recipe: iOS — Apple Shortcuts (Wallet Transaction + Manual Fallback)

- **Official references (verified `2026-12-17`):**
  - Shortcuts User Guide (iOS): [https://support.apple.com/en-ie/guide/shortcuts/welcome/ios](https://support.apple.com/en-ie/guide/shortcuts/welcome/ios)
  - Intro to automation shortcuts: [https://support.apple.com/en-ie/guide/shortcuts/apd690170742/ios](https://support.apple.com/en-ie/guide/shortcuts/apd690170742/ios)
  - Web APIs & `Get Contents of URL`: [https://support.apple.com/en-ie/guide/shortcuts/apd58d46713f/ios](https://support.apple.com/en-ie/guide/shortcuts/apd58d46713f/ios)
  - Shortcuts User Guide entry reference: [https://support.apple.com/en-ie/guide/shortcuts/apd65c67538a/ios](https://support.apple.com/en-ie/guide/shortcuts/apd65c67538a/ios)
- **Recommended token `source`:** `ios_shortcuts`

> **Important iOS Wallet caveat (verify on your device):**
> - Tresorium **does not** promise access to your full Apple Pay history or notifications from third-party banking apps on iOS.
> - Apple Shortcuts automations are **device-specific** (when backed up to iCloud, they sync to other devices disabled).
> - Which fields Apple Wallet exposes in the **Transaction** automation trigger (`Amount`, `Merchant`, `Card`, `Name`) depends on iOS version, region, issuer, and card. **Always test a real tap on your own iPhone and supported card first**, and keep the manual amount prompt below enabled whenever `Amount` is empty or unavailable.

### Setup steps

1. **Create Personal Automation:**
   - Open **Shortcuts → Automation → + → Transaction** (Wallet).
   - Select the supported Wallet card(s) you want to link to `personal-card`.
   - Choose **Run Immediately** (or **Run After Confirmation** if you prefer prompting for manual amount entry).
2. **Read Wallet fields & allow manual amount input:**
   - Read `Merchant` and `Amount` from **Shortcut Input** (`Transaction`).
   - Add an **If** action: if `Amount` has no value (or for a standalone manual expense shortcut):
     - Add **Ask for Input** (`Number`, prompt e.g. *"Amount spent (PLN)"*) so you can enter the amount manually.
   - Multiply the positive expense amount by `-100` and round to an integer (`Calculate` + `Round Number` to Ones) to obtain canonical `amountMinor` as text (e.g. `"-4299"`).
   - Format **Current Date** in UTC (`yyyy-MM-dd'T'HH:mm:ss'Z'`) and generate a unique key using current epoch milliseconds or UUID (e.g. `ios-20261215T123400Z-<random>`).
3. **Send minimal JSON with `Get Contents of URL`:**
   - Add **URL**: `https://<your-tresorium-host>/api/v1/inbox`
   - Add **Get Contents of URL**, tap **Show More**:
     - **Method:** `POST`
     - **Headers:**
       - `Authorization`: `Bearer <YOUR_INBOX_PAT>`
       - `Idempotency-Key`: `<generated_event_id>`
       - `Content-Type`: `application/json`
     - **Request Body:** `JSON` with the 7 minimal keys (`amountMinor`, `currency`, `occurredAt`, `merchant`, `accountAlias`, `source` = `"ios_shortcuts"`, `externalEventId`).

---

## 6. Recipe: Self-Hosted Personal Telegram Bot

- **Official reference (verified `2026-12-17`):**
  - Telegram Bot API: [https://core.telegram.org/bots/api](https://core.telegram.org/bots/api)
- **Recommended token `source`:** `telegram_bot`

Use your **own** private bot (created via `@BotFather` with `/newbot`) running on your own host to capture quick cash/manual expenses (for example sending `-42.99 PLN Biedronka` in your private chat).

### Architecture & security rules

1. **Strict sender allowlist:** Check `message.from.id` and `message.chat.id` against your own numeric Telegram user ID; drop all other chats and groups immediately.
2. **Choose one update mode:** Use either local long-polling (`getUpdates`) or an HTTPS push endpoint (`setWebhook`). Per the Telegram Bot API specification, `getUpdates` cannot be used while a webhook is active (call `deleteWebhook` first to switch back).
3. **Parse only minimal text — reject secrets and attachments:**
   - Ignore photos, documents, voice notes, and forwarded bank alerts.
   - Reject messages containing URLs, OTP codes, or Telegram `bank_card_number` entities.
   - Accept only a strict local command/line syntax (e.g. `^-?\d+(?:[.,]\d{1,2})?\s+[A-Z]{3}\s+[^\r\n]{1,160}$`), convert the decimal to canonical integer minor units (`"-4299"`), and build a deterministic key `tg-<chat_id>-<message_id>` for both `Idempotency-Key` and `externalEventId`.
4. **Forward minimal JSON to Tresorium:**

```bash
# Minimal reference POST (replace placeholders via environment variables; never hardcode tokens)
curl --fail-with-body -X POST "https://<your-tresorium-host>/api/v1/inbox" \
  -H "Authorization: Bearer ${TRESORIUM_INBOX_PAT}" \
  -H "Idempotency-Key: tg-${CHAT_ID}-${MESSAGE_ID}" \
  -H "Content-Type: application/json" \
  -d '{
    "amountMinor": "-4299",
    "currency": "PLN",
    "occurredAt": "2026-12-15T12:34:00Z",
    "merchant": "Biedronka",
    "accountAlias": "personal-card",
    "source": "telegram_bot",
    "externalEventId": "tg-123456789-42"
  }'
```

---

## 7. Other Self-Hosted Automations

Any tool capable of sending an authenticated HTTPS `POST` (Home Assistant REST command, n8n HTTP Request node, cron/CLI script) can use the exact same `POST /api/v1/inbox` contract:

- Create a dedicated `write:inbox` PAT with a matching custom `source` (for example `home_assistant`).
- Reuse the same `Idempotency-Key` **only** when retrying the identical event after a network timeout; generate a fresh `Idempotency-Key` and `externalEventId` for every new purchase.
- Always treat `202 { "accepted": true }` as queued for private human review — nothing is posted to the ledger until you explicitly approve it inside Tresorium.
