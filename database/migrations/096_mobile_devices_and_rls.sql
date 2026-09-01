-- =====================================================
-- 096: Mobile push devices + RLS hardening
-- =====================================================

-- Default push notification preferences (merged into user_preferences.notification_settings.push)
CREATE OR REPLACE FUNCTION public.default_push_preferences()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'instantAlerts', true,
    'dailyDigest', true,
    'breakingNews', true,
    'quietHours', jsonb_build_object(
      'enabled', false,
      'start', '22:00',
      'end', '07:00'
    )
  );
$$;

COMMENT ON FUNCTION public.default_push_preferences() IS
  'Default push notification preferences for mobile devices';

-- Merge push preferences into notification_settings JSONB
CREATE OR REPLACE FUNCTION public.merge_push_preferences(
  existing_settings JSONB,
  push_patch JSONB
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_set(
    COALESCE(existing_settings, '{}'::jsonb),
    '{push}',
    COALESCE(existing_settings->'push', public.default_push_preferences()) || COALESCE(push_patch, '{}'::jsonb),
    true
  );
$$;

-- Mobile device registry (Expo push tokens)
CREATE TABLE IF NOT EXISTS public.user_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expo_push_token TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  device_name TEXT,
  app_version TEXT,
  locale TEXT DEFAULT 'ro-RO',
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (expo_push_token)
);

CREATE INDEX IF NOT EXISTS idx_user_devices_user_id
  ON public.user_devices(user_id);

CREATE INDEX IF NOT EXISTS idx_user_devices_active
  ON public.user_devices(user_id)
  WHERE disabled_at IS NULL;

COMMENT ON TABLE public.user_devices IS 'Registered mobile devices for Expo push notifications';

ALTER TABLE public.user_devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_devices_select_own ON public.user_devices;
CREATE POLICY user_devices_select_own ON public.user_devices
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS user_devices_insert_own ON public.user_devices;
CREATE POLICY user_devices_insert_own ON public.user_devices
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_devices_update_own ON public.user_devices;
CREATE POLICY user_devices_update_own ON public.user_devices
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_devices_delete_own ON public.user_devices;
CREATE POLICY user_devices_delete_own ON public.user_devices
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_devices TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_devices TO service_role;

DROP TRIGGER IF EXISTS update_user_devices_updated_at ON public.user_devices;
CREATE TRIGGER update_user_devices_updated_at
  BEFORE UPDATE ON public.user_devices
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- Allow comment anonymization on account deletion (preserve thread, drop user link)
ALTER TABLE public.comments DROP CONSTRAINT IF EXISTS comments_user_id_fkey;
ALTER TABLE public.comments ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.comments
  ADD CONSTRAINT comments_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

-- =====================================================
-- Enable RLS on 5 previously exposed tables
-- =====================================================

-- public.profession_packs — read-only catalogue
ALTER TABLE public.profession_packs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS profession_packs_read_all ON public.profession_packs;
CREATE POLICY profession_packs_read_all ON public.profession_packs
  FOR SELECT TO authenticated, anon
  USING (true);

-- public.thematic_hub_dictionary — read-only catalogue
ALTER TABLE public.thematic_hub_dictionary ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS thematic_hub_dictionary_read_all ON public.thematic_hub_dictionary;
CREATE POLICY thematic_hub_dictionary_read_all ON public.thematic_hub_dictionary
  FOR SELECT TO authenticated, anon
  USING (true);

-- payments.instant_alert_logs — service role only
ALTER TABLE payments.instant_alert_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS instant_alert_logs_service_role ON payments.instant_alert_logs;
CREATE POLICY instant_alert_logs_service_role ON payments.instant_alert_logs
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- payments.oblio_invoice_queue — service role only
ALTER TABLE payments.oblio_invoice_queue ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS oblio_invoice_queue_service_role ON payments.oblio_invoice_queue;
CREATE POLICY oblio_invoice_queue_service_role ON payments.oblio_invoice_queue
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- payments.newsletter_weekly_runs — service role only
ALTER TABLE payments.newsletter_weekly_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS newsletter_weekly_runs_service_role ON payments.newsletter_weekly_runs;
CREATE POLICY newsletter_weekly_runs_service_role ON payments.newsletter_weekly_runs
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- RevenueCat subscription id on payments.subscriptions (IAP reconciliation)
ALTER TABLE payments.subscriptions
  ADD COLUMN IF NOT EXISTS revenuecat_subscription_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_subscriptions_revenuecat_sub_id
  ON payments.subscriptions (revenuecat_subscription_id)
  WHERE revenuecat_subscription_id IS NOT NULL;

COMMENT ON COLUMN payments.subscriptions.revenuecat_subscription_id IS
  'RevenueCat subscription identifier for mobile IAP';

CREATE OR REPLACE VIEW public.subscriptions AS
SELECT
  id,
  user_id,
  tier_id,
  status,
  payment_provider_reference,
  payment_method_token,
  current_period_start,
  current_period_end,
  cancel_at_period_end,
  canceled_at,
  cancel_requested_at,
  cancel_effective_at,
  auto_renew,
  trial_start,
  trial_end,
  metadata,
  created_at,
  updated_at,
  stripe_subscription_id,
  trial_reminder_sent_at,
  revenuecat_subscription_id
FROM payments.subscriptions;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscriptions TO service_role;
GRANT SELECT ON public.subscriptions TO authenticated;
GRANT SELECT ON public.subscriptions TO anon;

GRANT EXECUTE ON FUNCTION public.default_push_preferences() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.merge_push_preferences(JSONB, JSONB) TO authenticated, service_role;
