/**
 * Mobile device registration and push preference management.
 */

import { GraphQLError } from 'graphql';
import { z } from 'zod';

const registerDeviceSchema = z.object({
  expoPushToken: z.string().min(1, 'Token-ul push este obligatoriu'),
  platform: z.enum(['ios', 'android']),
  deviceName: z.string().max(200).optional(),
  appVersion: z.string().max(50).optional(),
  locale: z.string().max(20).optional(),
});

const pushPreferencesSchema = z.object({
  instantAlerts: z.boolean().optional(),
  dailyDigest: z.boolean().optional(),
  breakingNews: z.boolean().optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});

export class DeviceService {
  constructor(deviceRepository, userRepository, supabaseClient) {
    this.deviceRepository = deviceRepository;
    this.userRepository = userRepository;
    this.supabase = supabaseClient;
  }

  _toGraphQLDevice(device) {
    return {
      id: device.id,
      platform: device.platform,
      deviceName: device.deviceName,
      appVersion: device.appVersion,
      locale: device.locale,
      lastSeenAt: device.lastSeenAt,
      createdAt: device.createdAt,
      disabledAt: device.disabledAt,
    };
  }

  async registerDevice(userId, input) {
    const validated = registerDeviceSchema.parse(input);
    const device = await this.deviceRepository.upsertDevice(userId, validated);
    return this._toGraphQLDevice(device);
  }

  async unregisterDevice(userId, token) {
    if (!token) {
      throw new GraphQLError('Token-ul push este obligatoriu', {
        extensions: { code: 'VALIDATION_ERROR' },
      });
    }
    return this.deviceRepository.unregisterDevice(userId, token);
  }

  async getUserDevices(userId) {
    const devices = await this.deviceRepository.getUserDevices(userId);
    return devices.map((d) => this._toGraphQLDevice(d));
  }

  async updatePushPreferences(userId, input) {
    const validated = pushPreferencesSchema.parse(input || {});

    const pushPatch = {};
    if (validated.instantAlerts !== undefined) pushPatch.instantAlerts = validated.instantAlerts;
    if (validated.dailyDigest !== undefined) pushPatch.dailyDigest = validated.dailyDigest;
    if (validated.breakingNews !== undefined) pushPatch.breakingNews = validated.breakingNews;

    if (
      validated.quietHoursEnabled !== undefined
      || validated.quietHoursStart !== undefined
      || validated.quietHoursEnd !== undefined
    ) {
      pushPatch.quietHours = {};
      if (validated.quietHoursEnabled !== undefined) {
        pushPatch.quietHours.enabled = validated.quietHoursEnabled;
      }
      if (validated.quietHoursStart !== undefined) {
        pushPatch.quietHours.start = validated.quietHoursStart;
      }
      if (validated.quietHoursEnd !== undefined) {
        pushPatch.quietHours.end = validated.quietHoursEnd;
      }
    }

    const existing = await this.userRepository.getUserPreferences(userId);
    const currentSettings = existing?.notification_settings || {};

    const { data, error } = await this.supabase.rpc('merge_push_preferences', {
      existing_settings: currentSettings,
      push_patch: pushPatch,
    });

    let mergedSettings = currentSettings;
    if (error) {
      const push = {
        ...(currentSettings.push || {
          instantAlerts: true,
          dailyDigest: true,
          breakingNews: true,
          quietHours: { enabled: false, start: '22:00', end: '07:00' },
        }),
        ...pushPatch,
      };
      if (pushPatch.quietHours) {
        push.quietHours = { ...(currentSettings.push?.quietHours || {}), ...pushPatch.quietHours };
      }
      mergedSettings = { ...currentSettings, push };
    } else {
      mergedSettings = data;
    }

    const updated = await this.userRepository.updateUserPreferences(userId, {
      preferredCategories: existing?.preferred_categories || [],
      notificationSettings: mergedSettings,
    });

    return {
      preferredCategories: updated.preferred_categories || [],
      notificationSettings: updated.notification_settings || mergedSettings,
      professionPackId: updated.profession_pack_id || null,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at,
    };
  }

  getMobileConfig() {
    const paymentsEnabled = String(process.env.PAYMENTS_ENABLED || '').toLowerCase() === 'true'
      || (process.env.NODE_ENV !== 'production' && process.env.PAYMENTS_ENABLED !== 'false');

    const paymentChannelRaw = String(process.env.MOBILE_PAYMENT_CHANNEL || 'iap').toLowerCase();
    const paymentChannel = paymentChannelRaw === 'stripe' ? 'stripe' : 'iap';

    return {
      paymentChannel,
      paymentsEnabled,
      minAppVersion: process.env.MIN_APP_VERSION || '1.0.0',
    };
  }
}

export default DeviceService;
