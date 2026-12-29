-- 031_opening_balances.sql: Explicit opening balance state (known vs unknown) on ledger accounts (M3v2-05).

ALTER TABLE public.accounts
  ADD COLUMN opening_state text NOT NULL DEFAULT 'known'
    CONSTRAINT accounts_opening_state_check
      CHECK (opening_state IN ('known', 'unknown')),
  ADD CONSTRAINT accounts_opening_unknown_zero_check
    CHECK (opening_state = 'known' OR opening_balance_minor = 0);
