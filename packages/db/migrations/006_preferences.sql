-- 006_preferences.sql: Durable workspace UI, locale, and onboarding preferences.

ALTER TABLE public.workspaces
  ADD COLUMN ui_preferences jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT workspaces_ui_preferences_is_object CHECK (jsonb_typeof(ui_preferences) = 'object');
