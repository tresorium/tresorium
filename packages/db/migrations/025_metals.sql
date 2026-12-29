-- 025_metals.sql: M3-09 physical precious metals holdings (XAU, XAG, XPT, XPD)
-- with exact rational per-unit gross mass (grams) and purity (per-mille), cost basis,
-- dealer buyback spread (bps), and strict scope/RLS isolation.

CREATE TABLE public.metal_lots (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT metal_lots_visibility_check CHECK (visibility IN ('private', 'shared')),
  metal_code text NOT NULL
    CONSTRAINT metal_lots_metal_code_check CHECK (
      metal_code IN ('XAU', 'XAG', 'XPT', 'XPD')
    ),
  name text NOT NULL
    CONSTRAINT metal_lots_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  form text NOT NULL
    CONSTRAINT metal_lots_form_check CHECK (form IN ('coin', 'bar', 'other')),
  units integer NOT NULL
    CONSTRAINT metal_lots_units_check CHECK (units >= 1),
  -- Per-unit gross mass in grams stored as an exact reduced rational (gross_grams_n / gross_grams_d).
  -- Total pure mass in grams is computed once as:
  --   ((units * gross_grams_n / gross_grams_d) * (purity_per_mille_n / purity_per_mille_d)) / 1000
  gross_grams_n numeric(78,0) NOT NULL
    CONSTRAINT metal_lots_gross_grams_n_check CHECK (gross_grams_n > 0),
  gross_grams_d numeric(78,0) NOT NULL
    CONSTRAINT metal_lots_gross_grams_d_check CHECK (gross_grams_d > 0),
  purity_per_mille_n numeric(78,0) NOT NULL
    CONSTRAINT metal_lots_purity_n_check CHECK (purity_per_mille_n > 0),
  purity_per_mille_d numeric(78,0) NOT NULL
    CONSTRAINT metal_lots_purity_d_check CHECK (
      purity_per_mille_d > 0 AND purity_per_mille_n <= purity_per_mille_d * 1000
    ),
  acquired_on date NOT NULL,
  cost_minor bigint NOT NULL
    CONSTRAINT metal_lots_cost_minor_check CHECK (cost_minor >= 0),
  cost_currency text NOT NULL
    CONSTRAINT metal_lots_cost_currency_check CHECK (cost_currency ~ '^[A-Z]{3}$'),
  spread_bps bigint NOT NULL DEFAULT 0
    CONSTRAINT metal_lots_spread_bps_check CHECK (spread_bps BETWEEN 0 AND 10000),
  notes text NULL
    CONSTRAINT metal_lots_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT metal_lots_revision_check CHECK (revision >= 1),
  CONSTRAINT metal_lots_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT metal_lots_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX metal_lots_scope_fk_idx
  ON public.metal_lots (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX metal_lots_ws_scope_lookup_idx
  ON public.metal_lots (workspace_id, scope_id, metal_code, acquired_on DESC, created_at DESC, id DESC);

CREATE INDEX metal_lots_ws_scope_active_idx
  ON public.metal_lots (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE FUNCTION app_rls.enforce_metal_lot_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Metal lot id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_metal_lot_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER metal_lots_immutable_trg
  BEFORE UPDATE ON public.metal_lots
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_metal_lot_immutability();

SELECT app_rls.apply_domain_table_policies('public.metal_lots'::regclass);
REVOKE ALL ON TABLE public.metal_lots
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.metal_lots
  FROM tresorium_app, tresorium_worker;
