/**
 * Repository for mobile device registration (Expo push tokens).
 */

import { GraphQLError } from 'graphql';

export class DeviceRepository {
  constructor(supabaseClient) {
    this.supabase = supabaseClient;
    this.tableName = 'user_devices';
  }

  _mapDevice(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      expoPushToken: row.expo_push_token,
      platform: row.platform,
      deviceName: row.device_name,
      appVersion: row.app_version,
      locale: row.locale,
      lastSeenAt: row.last_seen_at,
      disabledAt: row.disabled_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async upsertDevice(userId, payload) {
    try {
      const now = new Date().toISOString();
      const row = {
        user_id: userId,
        expo_push_token: payload.expoPushToken,
        platform: payload.platform,
        device_name: payload.deviceName || null,
        app_version: payload.appVersion || null,
        locale: payload.locale || 'ro-RO',
        last_seen_at: now,
        disabled_at: null,
        updated_at: now,
      };

      const { data, error } = await this.supabase
        .from(this.tableName)
        .upsert(row, { onConflict: 'expo_push_token' })
        .select()
        .single();

      if (error) {
        throw new GraphQLError(`Eroare la înregistrarea dispozitivului: ${error.message}`, {
          extensions: { code: 'DATABASE_ERROR' },
        });
      }

      return this._mapDevice(data);
    } catch (error) {
      if (error instanceof GraphQLError) throw error;
      throw new GraphQLError('Eroare internă la înregistrarea dispozitivului', {
        extensions: { code: 'INTERNAL_ERROR' },
      });
    }
  }

  async disableByToken(expoPushToken) {
    const { error } = await this.supabase
      .from(this.tableName)
      .update({
        disabled_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('expo_push_token', expoPushToken);

    if (error) {
      console.warn('Failed to disable device token:', error.message);
      return false;
    }
    return true;
  }

  async unregisterDevice(userId, expoPushToken) {
    try {
      const { data, error } = await this.supabase
        .from(this.tableName)
        .update({
          disabled_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', userId)
        .eq('expo_push_token', expoPushToken)
        .select('id')
        .maybeSingle();

      if (error) {
        throw new GraphQLError(`Eroare la dezînregistrarea dispozitivului: ${error.message}`, {
          extensions: { code: 'DATABASE_ERROR' },
        });
      }

      return Boolean(data?.id);
    } catch (error) {
      if (error instanceof GraphQLError) throw error;
      throw new GraphQLError('Eroare internă la dezînregistrarea dispozitivului', {
        extensions: { code: 'INTERNAL_ERROR' },
      });
    }
  }

  async deleteAllForUser(userId) {
    const { error } = await this.supabase
      .from(this.tableName)
      .delete()
      .eq('user_id', userId);

    if (error) {
      throw new GraphQLError(`Eroare la ștergerea dispozitivelor: ${error.message}`, {
        extensions: { code: 'DATABASE_ERROR' },
      });
    }
  }

  async getUserDevices(userId) {
    try {
      const { data, error } = await this.supabase
        .from(this.tableName)
        .select('*')
        .eq('user_id', userId)
        .is('disabled_at', null)
        .order('last_seen_at', { ascending: false });

      if (error) {
        throw new GraphQLError(`Eroare la preluarea dispozitivelor: ${error.message}`, {
          extensions: { code: 'DATABASE_ERROR' },
        });
      }

      return (data || []).map((row) => this._mapDevice(row));
    } catch (error) {
      if (error instanceof GraphQLError) throw error;
      throw new GraphQLError('Eroare internă la preluarea dispozitivelor', {
        extensions: { code: 'INTERNAL_ERROR' },
      });
    }
  }

  async getActiveTokensForUser(userId) {
    const { data, error } = await this.supabase
      .from(this.tableName)
      .select('expo_push_token')
      .eq('user_id', userId)
      .is('disabled_at', null);

    if (error) {
      console.warn('getActiveTokensForUser failed:', error.message);
      return [];
    }

    return (data || []).map((row) => row.expo_push_token).filter(Boolean);
  }
}

export default DeviceRepository;
