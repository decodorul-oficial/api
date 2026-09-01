/**
 * Expo Push Notification service with batching and stale token cleanup.
 */

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const BATCH_SIZE = 100;

export class PushNotificationService {
  constructor(supabaseClient, deviceRepository, options = {}) {
    this.supabase = supabaseClient;
    this.deviceRepository = deviceRepository;
    this.fetchImpl = options.fetchImpl || fetch;
  }

  _chunk(array, size) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }

  _buildMessage(token, { title, body, data, href }) {
    const payload = {
      to: token,
      sound: 'default',
      title: title || 'Decodorul Oficial',
      body: body || '',
      data: {
        ...(data || {}),
        ...(href ? { href } : {}),
      },
    };
    return payload;
  }

  async _sendBatch(messages) {
    if (!messages.length) {
      return { sent: 0, invalidTokens: [] };
    }

    const response = await this.fetchImpl(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(messages),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Expo push failed (${response.status}): ${text}`);
    }

    const result = await response.json();
    const tickets = Array.isArray(result?.data) ? result.data : [result?.data].filter(Boolean);
    const invalidTokens = [];

    tickets.forEach((ticket, index) => {
      if (!ticket) return;
      const token = messages[index]?.to;
      const detailsError = ticket.details?.error;
      if (
        ticket.status === 'error'
        && (detailsError === 'DeviceNotRegistered' || ticket.message === 'DeviceNotRegistered')
        && token
      ) {
        invalidTokens.push(token);
      }
    });

    return {
      sent: tickets.filter((t) => t?.status === 'ok').length,
      invalidTokens,
    };
  }

  async _cleanupInvalidTokens(tokens) {
    if (!tokens?.length || !this.deviceRepository) return;
    await Promise.all(tokens.map((token) => this.deviceRepository.disableByToken(token)));
  }

  /**
   * Send push notification to specific Expo tokens.
   * @param {string[]} tokens
   * @param {{ title?: string, body?: string, data?: object, href?: string }} notification
   */
  async sendToTokens(tokens, notification) {
    const uniqueTokens = [...new Set((tokens || []).filter(Boolean))];
    if (!uniqueTokens.length) {
      return { sent: 0, invalidTokens: [] };
    }

    let totalSent = 0;
    const allInvalid = [];

    for (const batch of this._chunk(uniqueTokens, BATCH_SIZE)) {
      const messages = batch.map((token) => this._buildMessage(token, notification));
      const { sent, invalidTokens } = await this._sendBatch(messages);
      totalSent += sent;
      allInvalid.push(...invalidTokens);
    }

    await this._cleanupInvalidTokens(allInvalid);

    return { sent: totalSent, invalidTokens: allInvalid };
  }

  /**
   * Load active device tokens for a user and send push.
   */
  async sendToUser(userId, notification, options = {}) {
    if (!userId || !this.deviceRepository) {
      return { sent: 0, invalidTokens: [] };
    }

    if (options.checkPreferences !== false) {
      const allowed = await this._userAllowsPush(userId, options.preferenceKey || 'instantAlerts');
      if (!allowed) {
        return { sent: 0, skipped: true, invalidTokens: [] };
      }
    }

    const tokens = await this.deviceRepository.getActiveTokensForUser(userId);
    return this.sendToTokens(tokens, notification);
  }

  async _userAllowsPush(userId, preferenceKey) {
    const { data, error } = await this.supabase
      .from('user_preferences')
      .select('notification_settings')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.warn('Push preference lookup failed:', error.message);
      return true;
    }

    const push = data?.notification_settings?.push;
    if (!push || typeof push !== 'object') {
      return true;
    }

    if (push[preferenceKey] === false) {
      return false;
    }

    const quiet = push.quietHours;
    if (quiet?.enabled && this._isWithinQuietHours(quiet.start, quiet.end)) {
      return preferenceKey !== 'instantAlerts';
    }

    return true;
  }

  _isWithinQuietHours(start, end) {
    if (!start || !end) return false;

    const now = new Date();
    const toMinutes = (hhmm) => {
      const [h, m] = String(hhmm).split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };

    const current = now.getHours() * 60 + now.getMinutes();
    const startMin = toMinutes(start);
    const endMin = toMinutes(end);

    if (startMin <= endMin) {
      return current >= startMin && current < endMin;
    }
    return current >= startMin || current < endMin;
  }
}

export default PushNotificationService;
