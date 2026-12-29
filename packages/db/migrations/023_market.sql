-- 023_market.sql: M3-06 shared coalesced market quote cache evolution, fencing leases,
-- versioned macro-economic catalog (M3-13-ready), and RLS-isolated per-scope BYOK quote cache.

-- =============================================================================
-- 1. Evolve public.market_quotes (backward-compatible defaults for M1-10 FX)
-- =============================================================================

ALTER TABLE public.market_quotes
  ADD COLUMN license_tier text NOT NULL DEFAULT 'public'
    CONSTRAINT market_quotes_license_tier_check CHECK (length(btrim(license_tier)) BETWEEN 1 AND 64),
  ADD COLUMN mic text NOT NULL DEFAULT ''
    CONSTRAINT market_quotes_mic_check CHECK (
      mic = '' OR (mic = upper(btrim(mic)) AND length(mic) BETWEEN 2 AND 16)
    ),
  ADD COLUMN interval text NOT NULL DEFAULT '1day'
    CONSTRAINT market_quotes_interval_check CHECK (
      interval = lower(btrim(interval)) AND length(interval) BETWEEN 1 AND 32
    ),
  ADD COLUMN revision integer NOT NULL DEFAULT 1
    CONSTRAINT market_quotes_revision_check CHECK (revision >= 1),
  ADD COLUMN is_current boolean NOT NULL DEFAULT true,
  ADD COLUMN delayed_seconds integer NOT NULL DEFAULT 0
    CONSTRAINT market_quotes_delayed_seconds_check CHECK (delayed_seconds >= 0),
  ADD COLUMN fetched_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN superseded_at timestamptz NULL;

ALTER TABLE public.market_quotes
  DROP CONSTRAINT market_quotes_source_inst_ccy_day_basis_unique;

ALTER TABLE public.market_quotes
  ADD CONSTRAINT market_quotes_unique_slot_rev
    UNIQUE (source, license_tier, instrument, mic, currency, basis, interval, quoted_at, revision);

CREATE UNIQUE INDEX market_quotes_current_slot_uidx
  ON public.market_quotes (source, license_tier, instrument, mic, currency, basis, interval, quoted_at)
  WHERE is_current = true;

CREATE UNIQUE INDEX market_quotes_eod_revision_uidx
  ON public.market_quotes (source, license_tier, instrument, mic, currency, basis, interval, effective_day, revision)
  WHERE interval = '1day';

CREATE UNIQUE INDEX market_quotes_eod_current_uidx
  ON public.market_quotes (source, license_tier, instrument, mic, currency, basis, interval, effective_day)
  WHERE is_current = true AND interval = '1day';

CREATE INDEX market_quotes_cache_lookup_idx
  ON public.market_quotes (source, license_tier, instrument, mic, currency, basis, interval, effective_day DESC, revision DESC)
  WHERE is_current = true;

CREATE INDEX market_quotes_spot_lookup_idx
  ON public.market_quotes (source, license_tier, instrument, mic, currency, basis, interval, quoted_at DESC)
  WHERE is_current = true;

-- =============================================================================
-- 2. Evolve public.market_gaps (backward-compatible FX gaps + range/entitlement market gaps)
-- =============================================================================

ALTER TABLE public.market_gaps
  ADD COLUMN gap_kind text NOT NULL DEFAULT 'fx'
    CONSTRAINT market_gaps_gap_kind_check CHECK (gap_kind IN ('fx', 'market')),
  ALTER COLUMN from_currency DROP NOT NULL,
  ALTER COLUMN to_currency DROP NOT NULL,
  ALTER COLUMN requested_day DROP NOT NULL,
  ALTER COLUMN mode DROP NOT NULL,
  ADD COLUMN license_tier text NOT NULL DEFAULT 'public'
    CONSTRAINT market_gaps_license_tier_check CHECK (length(btrim(license_tier)) BETWEEN 1 AND 64),
  ADD COLUMN instrument text NULL
    CONSTRAINT market_gaps_instrument_check CHECK (
      instrument IS NULL OR length(btrim(instrument)) BETWEEN 1 AND 64
    ),
  ADD COLUMN mic text NOT NULL DEFAULT ''
    CONSTRAINT market_gaps_mic_check CHECK (
      mic = '' OR (mic = upper(btrim(mic)) AND length(mic) BETWEEN 2 AND 16)
    ),
  ADD COLUMN currency text NULL
    CONSTRAINT market_gaps_currency_check CHECK (
      currency IS NULL OR currency ~ '^[A-Z]{3}$'
    ),
  ADD COLUMN basis text NULL
    CONSTRAINT market_gaps_basis_check CHECK (
      basis IS NULL OR basis IN ('raw', 'adjusted', 'fixing')
    ),
  ADD COLUMN interval text NOT NULL DEFAULT '1day'
    CONSTRAINT market_gaps_interval_check CHECK (
      interval = lower(btrim(interval)) AND length(interval) BETWEEN 1 AND 32
    ),
  ADD COLUMN range_from date NULL,
  ADD COLUMN range_to date NULL,
  ADD COLUMN entitlement_error text NULL
    CONSTRAINT market_gaps_entitlement_error_check CHECK (
      entitlement_error IS NULL OR length(entitlement_error) <= 256
    ),
  ADD COLUMN http_status integer NULL
    CONSTRAINT market_gaps_http_status_check CHECK (
      http_status IS NULL OR (http_status >= 100 AND http_status <= 599)
    ),
  ADD COLUMN resolved_at timestamptz NULL;

ALTER TABLE public.market_gaps
  DROP CONSTRAINT market_gaps_status_check,
  ADD CONSTRAINT market_gaps_status_check CHECK (
    status IN ('pending', 'resolved', 'entitlement_denied', 'unavailable')
  ),
  DROP CONSTRAINT market_gaps_distinct_currencies_check,
  ADD CONSTRAINT market_gaps_kind_fields_check CHECK (
    (
      gap_kind = 'fx'
      AND from_currency IS NOT NULL
      AND to_currency IS NOT NULL
      AND from_currency <> to_currency
      AND requested_day IS NOT NULL
      AND mode IS NOT NULL
    )
    OR (
      gap_kind = 'market'
      AND instrument IS NOT NULL
      AND currency IS NOT NULL
      AND basis IS NOT NULL
      AND range_from IS NOT NULL
      AND range_to IS NOT NULL
      AND range_from <= range_to
    )
  );

CREATE UNIQUE INDEX market_gaps_market_range_uidx
  ON public.market_gaps (source, license_tier, instrument, mic, currency, basis, interval, range_from, range_to)
  WHERE gap_kind = 'market';

CREATE INDEX market_gaps_market_lookup_idx
  ON public.market_gaps (source, license_tier, instrument, mic, currency, basis, interval, status, range_from, range_to)
  WHERE gap_kind = 'market';

-- =============================================================================
-- 3. public.market_leases (shared fencing leases, zero user/workspace IDs)
-- =============================================================================

CREATE TABLE public.market_leases (
  lease_key text PRIMARY KEY
    CONSTRAINT market_leases_key_check CHECK (length(btrim(lease_key)) BETWEEN 1 AND 512),
  owner_token uuid NOT NULL,
  generation bigint NOT NULL DEFAULT 1
    CONSTRAINT market_leases_generation_check CHECK (generation >= 1),
  lease_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX market_leases_until_idx
  ON public.market_leases (lease_until);

ALTER TABLE public.market_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_leases FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.market_leases
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT, INSERT, UPDATE ON TABLE public.market_leases TO tresorium_app, tresorium_worker;

CREATE POLICY market_leases_select_policy ON public.market_leases
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY market_leases_insert_policy ON public.market_leases
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (true);

CREATE POLICY market_leases_update_policy ON public.market_leases
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 4. public.macro_series (shared versioned macro catalog ready for M3-13)
-- =============================================================================

CREATE TABLE public.macro_series (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  country text NOT NULL
    CONSTRAINT macro_series_country_check CHECK (country ~ '^[A-Z]{2}$'),
  series_kind text NOT NULL
    CONSTRAINT macro_series_series_kind_check CHECK (series_kind ~ '^[a-z][a-z0-9_]{1,63}$'),
  period text NOT NULL
    CONSTRAINT macro_series_period_check CHECK (length(btrim(period)) BETWEEN 4 AND 32),
  published_at timestamptz NOT NULL,
  effective_from date NOT NULL,
  value_n numeric(78,0) NOT NULL,
  value_d numeric(78,0) NOT NULL
    CONSTRAINT macro_series_value_d_check CHECK (value_d > 0),
  value_bps bigint NOT NULL,
  source text NOT NULL
    CONSTRAINT macro_series_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  source_url text NULL
    CONSTRAINT macro_series_source_url_check CHECK (
      source_url IS NULL OR (length(source_url) <= 512 AND source_url ~ '^https://')
    ),
  source_sha256 text NULL
    CONSTRAINT macro_series_source_sha256_check CHECK (
      source_sha256 IS NULL OR source_sha256 ~ '^[0-9a-f]{64}$'
    ),
  revision integer NOT NULL DEFAULT 1
    CONSTRAINT macro_series_revision_check CHECK (revision >= 1),
  is_current boolean NOT NULL DEFAULT true,
  superseded_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT macro_series_country_kind_period_source_rev_unique
    UNIQUE (country, series_kind, period, source, revision)
);

CREATE UNIQUE INDEX macro_series_current_uidx
  ON public.macro_series (country, series_kind, period, source)
  WHERE is_current = true;

CREATE INDEX macro_series_lookup_idx
  ON public.macro_series (country, series_kind, period, published_at DESC, effective_from DESC, revision DESC);

CREATE FUNCTION app_rls.enforce_macro_series_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.country IS DISTINCT FROM OLD.country
     OR NEW.series_kind IS DISTINCT FROM OLD.series_kind
     OR NEW.period IS DISTINCT FROM OLD.period
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
     OR NEW.value_n IS DISTINCT FROM OLD.value_n
     OR NEW.value_d IS DISTINCT FROM OLD.value_d
     OR NEW.value_bps IS DISTINCT FROM OLD.value_bps
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.source_url IS DISTINCT FROM OLD.source_url
     OR NEW.source_sha256 IS DISTINCT FROM OLD.source_sha256
     OR NEW.revision IS DISTINCT FROM OLD.revision
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Recorded macro_series observation fields are immutable'
      USING ERRCODE = '22023';
  END IF;

  IF NOT OLD.is_current AND NEW.is_current THEN
    RAISE EXCEPTION 'Superseded macro_series revision cannot be reactivated'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_macro_series_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER macro_series_immutable_trg
  BEFORE UPDATE ON public.macro_series
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_macro_series_immutability();

ALTER TABLE public.macro_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.macro_series FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.macro_series
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT SELECT ON TABLE public.macro_series TO tresorium_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.macro_series TO tresorium_worker;

CREATE POLICY macro_series_select_policy ON public.macro_series
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (true);

CREATE POLICY macro_series_insert_policy ON public.macro_series
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_worker
  WITH CHECK (true);

CREATE POLICY macro_series_update_policy ON public.macro_series
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 5. public.byok_market_quotes (tenant-isolated BYOK quote cache per scope)
-- =============================================================================

CREATE TABLE public.byok_market_quotes (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT byok_market_quotes_visibility_check CHECK (visibility IN ('private', 'shared')),
  byok_key_fingerprint text NOT NULL
    CONSTRAINT byok_market_quotes_fingerprint_hex_check CHECK (
      byok_key_fingerprint ~ '^[0-9a-f]{64}$'
    ),
  source text NOT NULL
    CONSTRAINT byok_market_quotes_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  table_number text NULL
    CONSTRAINT byok_market_quotes_table_number_check CHECK (
      table_number IS NULL OR length(btrim(table_number)) BETWEEN 1 AND 64
    ),
  license_tier text NOT NULL DEFAULT 'byok'
    CONSTRAINT byok_market_quotes_license_tier_check CHECK (length(btrim(license_tier)) BETWEEN 1 AND 64),
  instrument text NOT NULL
    CONSTRAINT byok_market_quotes_instrument_check CHECK (length(btrim(instrument)) BETWEEN 1 AND 64),
  mic text NOT NULL DEFAULT ''
    CONSTRAINT byok_market_quotes_mic_check CHECK (
      mic = '' OR (mic = upper(btrim(mic)) AND length(mic) BETWEEN 2 AND 16)
    ),
  currency text NOT NULL
    CONSTRAINT byok_market_quotes_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  basis text NOT NULL
    CONSTRAINT byok_market_quotes_basis_check CHECK (basis IN ('raw', 'adjusted', 'fixing')),
  interval text NOT NULL DEFAULT '1day'
    CONSTRAINT byok_market_quotes_interval_check CHECK (
      interval = lower(btrim(interval)) AND length(interval) BETWEEN 1 AND 32
    ),
  effective_day date NOT NULL,
  quoted_at timestamptz NOT NULL,
  value_n numeric(78,0) NOT NULL
    CONSTRAINT byok_market_quotes_value_n_check CHECK (value_n > 0),
  value_d numeric(78,0) NOT NULL
    CONSTRAINT byok_market_quotes_value_d_check CHECK (value_d > 0),
  quote_revision integer NOT NULL DEFAULT 1
    CONSTRAINT byok_market_quotes_quote_revision_check CHECK (quote_revision >= 1),
  is_current boolean NOT NULL DEFAULT true,
  delayed_seconds integer NOT NULL DEFAULT 0
    CONSTRAINT byok_market_quotes_delayed_seconds_check CHECK (delayed_seconds >= 0),
  fetched_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT byok_market_quotes_revision_check CHECK (revision >= 1),
  CONSTRAINT byok_market_quotes_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT byok_market_quotes_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT byok_market_quotes_unique_slot_rev
    UNIQUE (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, quoted_at, quote_revision)
);

CREATE INDEX byok_market_quotes_scope_fk_idx
  ON public.byok_market_quotes (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX byok_market_quotes_current_slot_uidx
  ON public.byok_market_quotes (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, quoted_at)
  WHERE is_current = true;

CREATE UNIQUE INDEX byok_market_quotes_eod_revision_uidx
  ON public.byok_market_quotes (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, effective_day, quote_revision)
  WHERE interval = '1day';

CREATE UNIQUE INDEX byok_market_quotes_eod_current_uidx
  ON public.byok_market_quotes (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, effective_day)
  WHERE is_current = true AND interval = '1day';

CREATE INDEX byok_market_quotes_lookup_idx
  ON public.byok_market_quotes (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, effective_day DESC, quote_revision DESC)
  WHERE is_current = true;

SELECT app_rls.apply_domain_table_policies('public.byok_market_quotes'::regclass);
REVOKE ALL ON TABLE public.byok_market_quotes
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 6. public.byok_market_gaps (tenant-isolated BYOK gap/coverage tracking per scope)
-- =============================================================================

CREATE TABLE public.byok_market_gaps (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT byok_market_gaps_visibility_check CHECK (visibility IN ('private', 'shared')),
  byok_key_fingerprint text NOT NULL
    CONSTRAINT byok_market_gaps_fingerprint_hex_check CHECK (
      byok_key_fingerprint ~ '^[0-9a-f]{64}$'
    ),
  source text NOT NULL
    CONSTRAINT byok_market_gaps_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  license_tier text NOT NULL DEFAULT 'byok'
    CONSTRAINT byok_market_gaps_license_tier_check CHECK (length(btrim(license_tier)) BETWEEN 1 AND 64),
  instrument text NOT NULL
    CONSTRAINT byok_market_gaps_instrument_check CHECK (length(btrim(instrument)) BETWEEN 1 AND 64),
  mic text NOT NULL DEFAULT ''
    CONSTRAINT byok_market_gaps_mic_check CHECK (
      mic = '' OR (mic = upper(btrim(mic)) AND length(mic) BETWEEN 2 AND 16)
    ),
  currency text NOT NULL
    CONSTRAINT byok_market_gaps_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  basis text NOT NULL
    CONSTRAINT byok_market_gaps_basis_check CHECK (basis IN ('raw', 'adjusted', 'fixing')),
  interval text NOT NULL DEFAULT '1day'
    CONSTRAINT byok_market_gaps_interval_check CHECK (
      interval = lower(btrim(interval)) AND length(interval) BETWEEN 1 AND 32
    ),
  range_from date NOT NULL,
  range_to date NOT NULL,
  status text NOT NULL DEFAULT 'resolved'
    CONSTRAINT byok_market_gaps_status_check CHECK (
      status IN ('pending', 'resolved', 'entitlement_denied', 'unavailable')
    ),
  attempts integer NOT NULL DEFAULT 1
    CONSTRAINT byok_market_gaps_attempts_check CHECK (attempts >= 1),
  entitlement_error text NULL
    CONSTRAINT byok_market_gaps_entitlement_error_check CHECK (
      entitlement_error IS NULL OR length(entitlement_error) <= 256
    ),
  last_error text NULL
    CONSTRAINT byok_market_gaps_last_error_check CHECK (
      last_error IS NULL OR length(last_error) <= 512
    ),
  http_status integer NULL
    CONSTRAINT byok_market_gaps_http_status_check CHECK (
      http_status IS NULL OR (http_status >= 100 AND http_status <= 599)
    ),
  resolved_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT byok_market_gaps_revision_check CHECK (revision >= 1),
  CONSTRAINT byok_market_gaps_range_order_check CHECK (range_from <= range_to),
  CONSTRAINT byok_market_gaps_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT byok_market_gaps_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT byok_market_gaps_unique_range
    UNIQUE (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, range_from, range_to)
);

CREATE INDEX byok_market_gaps_scope_fk_idx
  ON public.byok_market_gaps (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX byok_market_gaps_lookup_idx
  ON public.byok_market_gaps (workspace_id, scope_id, byok_key_fingerprint, source, license_tier, instrument, mic, currency, basis, interval, status, range_from, range_to);

SELECT app_rls.apply_domain_table_policies('public.byok_market_gaps'::regclass);
REVOKE ALL ON TABLE public.byok_market_gaps
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
