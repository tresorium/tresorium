# Child Role Access & Privacy Gate (`M3v2-54`)

## Gate Status: **CLOSED in Tresorium M3v2**

The `child` role is **not implemented, not enabled, and not invitable** in Tresorium M3v2:

- `ROLES` remains strictly `['owner', 'member', 'viewer']` (`isRole('child') === false`).
- Database CHECK constraints in `001_base.sql` / `011_household.sql` (`public.memberships`, `public.workspace_invites`) and `app_rls.ctx_role()` in `002_policies.sql` fail closed for any `'child'` value.
- HTTP invitation (`POST /api/v1/household/invites`) and member role-change (`PATCH /api/v1/household/members/:userId`) routes reject `role: "child"` with `422 Unprocessable Entity`.
- Family allowances (`057_allowances.sql`, `M3v2-53`) operate purely as a guardian-managed virtual ledger **without child login credentials**.
- Only a **test-only** surface allowlist contract (`ChildSurface` and `allowedChildFields(surface)` in `tests/rls/child.test.ts`) exists in M3v2; it is never imported or activated in production code.

---

## §14.3 Target Access Matrix (Mandatory for Any Future Activation)

Simply adding `'child'` to `ROLES` is **explicitly forbidden** because legacy `shared` RLS policies across the schema grant read access to active workspace members. Any future implementation MUST enforce the full §14.3 isolation matrix below:

| Capability / Surface (§14.3) | `child` access |
|---|---|
| Own allowance balance (`balance`) | **Yes** (strictly own assigned program only) |
| Own jars and savings goals (`jars`, `goals`) | **Yes** (strictly own assigned program only) |
| Own allowance history (`history`) | **Yes** (strictly own assigned program only, without bank `transaction_id` / `split_id`) |
| Propose own expense draft (`propose`) | **Optional** (guardian-configurable, draft state only until guardian approves) |
| Other shared accounts / balances | **No** (`0` rows, `0` aggregates, `403`/`404`) |
| Other children's / siblings' allowance programs | **No** (`0` rows, `0` aggregates, `403`/`404`) |
| Parents' wealth, net worth, and debt | **No** (`0` rows, `0` aggregates, `403`/`404`) |
| Documents, insurance policies, and taxes | **No** (`0` rows, `403`/`404`) |
| Household member & invite management | **No** (`403`) |
| PAT, MCP, AI assistant, and external integrations | **No** (`403`, zero token issuance, zero MCP/AI access) |
| Full workspace export or Emergency Vault | **No** (`403`, `0` bytes) |

---

## Mandatory Prerequisites to Open This Gate (Post-M3v2)

Opening the `child` role requires a **separate, dedicated change** approved explicitly on **RLS architecture, privacy, and product security** before writing production code:

1. **Dedicated Migration Number & Schema Isolation**
   - Never alter migrations `001`–`060`. Open a new migration introducing an explicit child-to-program assignment table (binding a specific user principal to a single `allowance_programs` row and active guardian governance).
   - Overhaul RLS policies across **all legacy `shared` domain tables** (`accounts`, `transactions`, `splits`, `documents`, `contracts`, `loans`, `properties`, `portfolios`, `budgets`, `rules`, `categories`, `emergency_items`, `job_*`, etc.) to **deny-by-default** for `app_rls.ctx_role() = 'child'`, rather than relying on `057_allowances.sql` alone.
2. **Strict Positive & Negative Test Suites**
   - **Positive tests** verifying a `child` session can read strictly its own assigned program's `balance`, `jars`, `goals`, `history`, and optional `propose` draft flow, returning **only** the allowlisted fields defined by `allowedChildFields(surface)` (zero parent/sibling/bank-transaction/guardian PII leaks).
   - **Negative tests** verifying the entire §14.3 matrix returns `0` rows, `0` aggregates, and `403`/`404` across SQL (`tresorium_app` and `tresorium_worker`), REST endpoints, PAT creation, MCP, AI tools, broker integrations, and full workspace export.
   - **Immediate session invalidation tests** proving that revoking child access increments membership `epoch` / revokes sessions immediately while preserving historical ledger rows for assigned guardians.
3. **Privacy & Lifecycle Guarantees (§14.4)**
   - **Data minimization:** alias-only identity inside the allowance program, no unnecessary personal data.
   - **Zero ads, zero behavioral profiling, and zero external AI** in the child-facing UI.
   - **Independent workspace isolation:** a guardian MUST NEVER gain access to an independent `personal` workspace created or owned by the child through the allowance feature.
   - **Deliberate role transition:** transitioning a child upon reaching maturity/age of consent requires an explicit, auditable decision — never silent privilege escalation.
4. **Separate Legal Assessment Before Managed Cloud**
   - Enabling standalone minor logins in any hosted / Managed Cloud offering requires a dedicated legal review (e.g., GDPR Art. 8 digital consent age, verifiable parental consent, and data-retention obligations) independent of self-hosted approval.
