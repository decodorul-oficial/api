/**
 * RevenueCat webhook handler — syncs mobile IAP into payments.subscriptions.
 */

import express from 'express';
import { createClient } from '@supabase/supabase-js';
import SubscriptionService from '../core/services/SubscriptionService.js';

const router = express.Router();

const PRODUCT_TIER_MAP = {
  pro_monthly_ron: 'pro-monthly',
  pro_yearly_ron: 'pro-yearly',
  'pro-monthly': 'pro-monthly',
  'pro-yearly': 'pro-yearly',
};

function verifyRevenueCatAuth(req) {
  const expected = process.env.REVENUECAT_WEBHOOK_SECRET;
  if (!expected) {
    return process.env.NODE_ENV !== 'production';
  }

  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.replace(/^Bearer\s+/i, '');
  const headerSecret = req.headers['x-revenuecat-webhook-secret'];
  return bearer === expected || headerSecret === expected;
}

function getSupabase() {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

function mapEventType(event) {
  const type = event?.type || event?.event?.type;
  return String(type || '').toUpperCase();
}

function extractPayload(body) {
  const event = body?.event || body;
  return {
    type: mapEventType(body),
    appUserId: event?.app_user_id || event?.original_app_user_id,
    productId: event?.product_id || event?.new_product_id || event?.product?.identifier,
    expirationAtMs: event?.expiration_at_ms,
    purchasedAtMs: event?.purchased_at_ms || event?.event_timestamp_ms,
    store: event?.store,
    subscriptionId: event?.id || event?.transaction_id || event?.original_transaction_id,
    cancelReason: event?.cancel_reason,
  };
}

async function resolveTierId(supabase, productId) {
  const tierName = PRODUCT_TIER_MAP[productId];
  if (!tierName) return null;

  const { data } = await supabase
    .from('subscription_tiers')
    .select('id, name')
    .eq('name', tierName)
    .eq('is_active', true)
    .maybeSingle();

  return data || null;
}

async function findActiveStripeSubscription(supabase, userId) {
  const { data } = await supabase
    .from('subscriptions')
    .select('id, stripe_subscription_id, status')
    .eq('user_id', userId)
    .in('status', ['ACTIVE', 'TRIALING', 'PAST_DUE'])
    .not('stripe_subscription_id', 'is', null)
    .limit(1)
    .maybeSingle();

  return data;
}

async function upsertRevenueCatSubscription(supabase, subscriptionService, payload) {
  const { appUserId, productId, expirationAtMs, purchasedAtMs, subscriptionId, type } = payload;
  if (!appUserId) {
    return { ok: false, reason: 'missing_app_user_id' };
  }

  const tier = await resolveTierId(supabase, productId);
  if (!tier && (type === 'INITIAL_PURCHASE' || type === 'RENEWAL')) {
    return { ok: false, reason: 'unknown_product', productId };
  }

  if (type === 'INITIAL_PURCHASE') {
    const existingStripe = await findActiveStripeSubscription(supabase, appUserId);
    if (existingStripe?.stripe_subscription_id) {
      return { ok: false, reason: 'active_stripe_subscription_exists' };
    }
  }

  const periodStart = purchasedAtMs
    ? new Date(Number(purchasedAtMs)).toISOString()
    : new Date().toISOString();
  const periodEnd = expirationAtMs
    ? new Date(Number(expirationAtMs)).toISOString()
    : null;

  let status = 'ACTIVE';
  let cancelAtPeriodEnd = false;
  let profileTier = tier?.name || 'pro-monthly';

  if (type === 'CANCELLATION') {
    cancelAtPeriodEnd = true;
  } else if (type === 'EXPIRATION') {
    status = 'CANCELED';
    profileTier = 'free';
  }

  const { data: existing } = await supabase
    .from('subscriptions')
    .select('id')
    .eq('user_id', appUserId)
    .eq('revenuecat_subscription_id', subscriptionId)
    .maybeSingle();

  const subPayload = {
    user_id: appUserId,
    tier_id: tier?.id,
    status,
    current_period_start: periodStart,
    current_period_end: periodEnd,
    cancel_at_period_end: cancelAtPeriodEnd,
    revenuecat_subscription_id: subscriptionId,
    auto_renew: type !== 'EXPIRATION',
    metadata: {
      payment_processor: 'revenuecat',
      product_id: productId,
      store: payload.store,
      last_event: type,
    },
    updated_at: new Date().toISOString(),
  };

  if (existing?.id) {
    const { error } = await supabase
      .from('subscriptions')
      .update(subPayload)
      .eq('id', existing.id);

    if (error) {
      return { ok: false, reason: error.message };
    }
  } else if (tier?.id) {
    const { error } = await supabase
      .from('subscriptions')
      .insert({
        ...subPayload,
        created_at: new Date().toISOString(),
      });

    if (error) {
      return { ok: false, reason: error.message };
    }
  }

  await supabase
    .from('profiles')
    .update({
      subscription_tier: profileTier,
      updated_at: new Date().toISOString(),
    })
    .eq('id', appUserId);

  if (type === 'EXPIRATION') {
    await subscriptionService.logPaymentEvent?.({
      subscriptionId: existing?.id,
      eventType: 'SUBSCRIPTION_EXPIRED',
      rawPayload: payload,
    });
  }

  return { ok: true, userId: appUserId, status, tier: profileTier };
}

router.post('/', async (req, res) => {
  if (!verifyRevenueCatAuth(req)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  try {
    const body = req.body || {};
    const payload = extractPayload(body);
    const supported = ['INITIAL_PURCHASE', 'RENEWAL', 'CANCELLATION', 'EXPIRATION'];

    if (!supported.includes(payload.type)) {
      return res.status(200).json({ ok: true, ignored: true, type: payload.type });
    }

    const supabase = getSupabase();
    const subscriptionService = new SubscriptionService(supabase);
    const result = await upsertRevenueCatSubscription(supabase, subscriptionService, payload);

    if (!result.ok) {
      console.warn('RevenueCat webhook skipped:', result);
      return res.status(200).json({ ok: true, skipped: true, ...result });
    }

    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error('RevenueCat webhook error:', error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

export default router;
