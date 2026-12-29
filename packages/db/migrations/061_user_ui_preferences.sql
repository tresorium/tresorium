-- 061_user_ui_preferences.sql: Per-user RLS-protected UI preferences
-- (nav_mode, motion_mode, treso_muted, collapsed_nav_groups, dismissed_treso_tips,
-- hidden_retirement_wrappers, and optional personal locale/theme/color_mode/layout overrides).
-- Strictly excluded from financial export/restore round-trips (EXPORT_EXCLUDED_TABLES).

CREATE TABLE public.user_ui_preferences (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL,
  nav_mode text NULL
    CONSTRAINT user_ui_preferences_nav_mode_check CHECK (
      nav_mode IS NULL OR nav_mode IN ('simple', 'full')
    ),
  motion_mode text NOT NULL DEFAULT 'full'
    CONSTRAINT user_ui_preferences_motion_mode_check CHECK (
      motion_mode IN ('full', 'reduced', 'off')
    ),
  treso_muted boolean NOT NULL DEFAULT false,
  collapsed_nav_groups jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT user_ui_preferences_collapsed_nav_groups_check CHECK (
      jsonb_typeof(collapsed_nav_groups) = 'array'
      AND jsonb_array_length(collapsed_nav_groups) <= 64
    ),
  dismissed_treso_tips jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT user_ui_preferences_dismissed_treso_tips_check CHECK (
      jsonb_typeof(dismissed_treso_tips) = 'array'
      AND jsonb_array_length(dismissed_treso_tips) <= 256
    ),
  hidden_retirement_wrappers jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT user_ui_preferences_hidden_retirement_wrappers_check CHECK (
      jsonb_typeof(hidden_retirement_wrappers) = 'array'
      AND jsonb_array_length(hidden_retirement_wrappers) <= 16
    ),
  locale_override text NULL
    CONSTRAINT user_ui_preferences_locale_override_check CHECK (
      locale_override IS NULL OR locale_override IN (
        'en', 'pl', 'pt-BR', 'cs', 'sk', 'hu', 'ro', 'uk',
        'de', 'fr', 'es', 'it', 'nl', 'sv',
        'zh-CN', 'zh-TW', 'ja', 'ko', 'tr', 'hi', 'id', 'vi'
      )
    ),
  theme_override text NULL
    CONSTRAINT user_ui_preferences_theme_override_check CHECK (
      theme_override IS NULL OR theme_override IN (
        'emerald', 'cobalt', 'swiss', 'nordic', 'terminal', 'organic'
      )
    ),
  color_mode_override text NULL
    CONSTRAINT user_ui_preferences_color_mode_override_check CHECK (
      color_mode_override IS NULL OR color_mode_override IN ('light', 'dark', 'system')
    ),
  layout_override text NULL
    CONSTRAINT user_ui_preferences_layout_override_check CHECK (
      layout_override IS NULL OR layout_override IN ('sidebar', 'top-nav')
    ),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT user_ui_preferences_revision_check CHECK (revision >= 1),
  PRIMARY KEY (workspace_id, user_id),
  CONSTRAINT user_ui_preferences_membership_fk
    FOREIGN KEY (workspace_id, user_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT
);

CREATE FUNCTION app_rls.enforce_user_ui_preferences_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'User UI preferences workspace_id and user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_user_ui_preferences_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER user_ui_preferences_immutable_identity_trg
  BEFORE UPDATE ON public.user_ui_preferences
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_user_ui_preferences_immutability();

ALTER TABLE public.user_ui_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_ui_preferences FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_ui_preferences
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_ui_preferences
  TO tresorium_app, tresorium_worker;

CREATE POLICY user_ui_preferences_select_policy ON public.user_ui_preferences
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY user_ui_preferences_insert_policy ON public.user_ui_preferences
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY user_ui_preferences_update_policy ON public.user_ui_preferences
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );

CREATE POLICY user_ui_preferences_delete_policy ON public.user_ui_preferences
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND user_id = (SELECT app_rls.ctx_user_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
  );
