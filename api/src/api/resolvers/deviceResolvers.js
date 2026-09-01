/**
 * GraphQL resolvers for mobile device registration and config.
 */

import { GraphQLError } from 'graphql';
import { z } from 'zod';
import { validateGraphQLData } from '../../middleware/security.js';

const registerDeviceInputSchema = z.object({
  expoPushToken: z.string().min(1),
  platform: z.enum(['ios', 'android']),
  deviceName: z.string().max(200).optional(),
  appVersion: z.string().max(50).optional(),
  locale: z.string().max(20).optional(),
});

const pushPreferencesInputSchema = z.object({
  instantAlerts: z.boolean().optional(),
  dailyDigest: z.boolean().optional(),
  breakingNews: z.boolean().optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});

async function requireAuth(context) {
  if (!context.user) {
    throw new GraphQLError('Utilizator neautentificat', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  return context.user;
}

export function createDeviceResolvers({ deviceService, userService }) {
  return {
    Query: {
      getMobileConfig: async () => deviceService.getMobileConfig(),
    },

    Mutation: {
      registerDevice: async (_parent, { input }, context) => {
        const user = await requireAuth(context);
        const validated = validateGraphQLData(input, registerDeviceInputSchema);
        return deviceService.registerDevice(user.id, validated);
      },

      unregisterDevice: async (_parent, { token }, context) => {
        const user = await requireAuth(context);
        if (!token) {
          throw new GraphQLError('Token-ul push este obligatoriu', {
            extensions: { code: 'VALIDATION_ERROR' },
          });
        }
        return deviceService.unregisterDevice(user.id, token);
      },

      updatePushPreferences: async (_parent, { input }, context) => {
        const user = await requireAuth(context);
        const validated = validateGraphQLData(input || {}, pushPreferencesInputSchema);
        return deviceService.updatePushPreferences(user.id, validated);
      },

      deleteMyAccount: async (_parent, { confirmation }, context) => {
        const user = await requireAuth(context);
        if (confirmation !== 'DELETE') {
          throw new GraphQLError('Confirmarea trebuie să fie exact "DELETE"', {
            extensions: { code: 'VALIDATION_ERROR' },
          });
        }
        return userService.deleteMyAccount(user.id);
      },
    },
  };
}

export default createDeviceResolvers;
