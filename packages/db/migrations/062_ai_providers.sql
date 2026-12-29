-- 062_ai_providers.sql: Multi-provider BYOK support (Anthropic, Gemini, OpenAI, OpenAI-compatible)
-- with explicit cloud_protocol_profile and strict DB-level native host pinning
-- (anthropic and gemini strictly forbid custom cloud_base_url).

ALTER TABLE public.ai_settings
  DROP CONSTRAINT IF EXISTS ai_settings_cloud_provider_check;

ALTER TABLE public.ai_settings
  ADD CONSTRAINT ai_settings_cloud_provider_check CHECK (
    cloud_provider IS NULL
    OR cloud_provider IN ('openai', 'anthropic', 'gemini', 'openai_compatible')
  );

ALTER TABLE public.ai_settings
  ADD COLUMN IF NOT EXISTS cloud_protocol_profile text NULL;

-- Preserve explicit Responses API semantics for existing cloud_byok / OpenAI rows (zero silent reinterpretation)
UPDATE public.ai_settings
SET cloud_protocol_profile = 'openai_responses'
WHERE cloud_protocol_profile IS NULL
  AND (
    provider_mode = 'cloud_byok'
    OR cloud_provider IN ('openai', 'openai_compatible')
  );

ALTER TABLE public.ai_settings
  DROP CONSTRAINT IF EXISTS ai_settings_cloud_protocol_profile_check;

ALTER TABLE public.ai_settings
  ADD CONSTRAINT ai_settings_cloud_protocol_profile_check CHECK (
    cloud_protocol_profile IS NULL
    OR cloud_protocol_profile IN (
      'openai_responses',
      'openai_chat_completions',
      'anthropic_messages',
      'gemini_generate_content'
    )
  );

ALTER TABLE public.ai_settings
  DROP CONSTRAINT IF EXISTS ai_settings_native_provider_base_url_check;

ALTER TABLE public.ai_settings
  ADD CONSTRAINT ai_settings_native_provider_base_url_check CHECK (
    cloud_provider IS NULL
    OR cloud_provider NOT IN ('anthropic', 'gemini')
    OR cloud_base_url IS NULL
  );

ALTER TABLE public.ai_settings
  DROP CONSTRAINT IF EXISTS ai_settings_cloud_protocol_profile_compat_check;

ALTER TABLE public.ai_settings
  ADD CONSTRAINT ai_settings_cloud_protocol_profile_compat_check CHECK (
    cloud_protocol_profile IS NULL
    OR (
      (cloud_provider = 'anthropic' AND cloud_protocol_profile = 'anthropic_messages')
      OR (cloud_provider = 'gemini' AND cloud_protocol_profile = 'gemini_generate_content')
      OR (
        (cloud_provider IN ('openai', 'openai_compatible') OR cloud_provider IS NULL)
        AND cloud_protocol_profile IN ('openai_responses', 'openai_chat_completions')
      )
    )
  );
