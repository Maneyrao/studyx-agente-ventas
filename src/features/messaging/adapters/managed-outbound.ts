import { isPilotConversationAllowed, isPilotOutboundQuarantined } from './postgres-whatsapp-pilot-policy';
import { loadDeploymentLine } from '../domain/deployment-line';
import { resolveOwnedWhatsAppRoute, ownedWhatsAppIdentities, sendOnOwnedWhatsAppRoute, ownedRouteHold } from './whatsapp-owned-outbound';
import type { ChannelIdentityStore } from '../ports/channel-identity-store';
import type postgres from 'postgres';
import {
  loadBotpressManagedMessagingConfig,
  loadMessagingChannelsConfig,
} from '@/lib/config';
import {
  sendOutboundMessage,
  type SendOutboundMessageInput,
  type SendOutboundMessageResult,
} from '../application/send-outbound-message';
import { AuthorizedEgressContentAuthorizer } from './authorized-egress-content-authorizer';
import { BotpressManagedChannel } from './botpress-managed.channel';
import { BotpressManagedIdentityStore } from './botpress-managed-identity-store';
import { PostgresChannelIdentityStore } from './postgres-channel-identity-store';
import { MetaAppointmentTemplateChannel } from './meta-appointment-template.channel';
import { WhatsAppCloudChannel } from './whatsapp-cloud.channel';
import { TelegramMessageChannel } from './telegram-message.channel';
import { TelegramBotApiClient } from '@/features/calls/adapters/telegram-bot-api.client';
import type { MessageChannel, MessagingChannelName } from '../ports/message-channel';
import { BotpressAppointmentTemplateChannel, type AppointmentTemplateTarget } from './botpress-appointment-template.channel';

export type ManagedOutboundSender = (
  input: SendOutboundMessageInput,
) => Promise<SendOutboundMessageResult>;

/**
 * One route-selection boundary for every asynchronous Agent A send.
 *
 * Registered WhatsApp numbers follow their persisted conversation owner.
 * Numbers never registered retain credential-based legacy behavior; Telegram
 * remains independent. Paused, ambiguous and stale routes hold the send.
 * `systemInitiated` writers (crons, follow-ups) also hold while the contact has an unprocessed inbound.
 */
export function createManagedOutboundSender(db: postgres.Sql, pinnedDestination?: string,
  appointmentTemplate?: AppointmentTemplateTarget, whatsappOnly = false, beforeSend?: () => Promise<boolean>, systemInitiated = false): ManagedOutboundSender {
  const botpress = loadBotpressManagedMessagingConfig();
  const messaging = botpress ? null : loadMessagingChannelsConfig();
  const channels: Partial<Record<MessagingChannelName, MessageChannel>> = {};
  const identities = botpress
    ? new BotpressManagedIdentityStore(db)
    : new PostgresChannelIdentityStore(db);

  if (botpress) {
    const managed = {
      apiUrl: botpress.apiUrl,
      token: botpress.token,
      botId: botpress.botId,
      timeoutMs: botpress.requestTimeoutMs,
    };
    channels.whatsapp = appointmentTemplate
      ? new BotpressAppointmentTemplateChannel(managed, appointmentTemplate)
      : new BotpressManagedChannel(managed, 'whatsapp');
    if (!appointmentTemplate && !whatsappOnly) channels.telegram = new BotpressManagedChannel(managed, 'telegram');
  } else {
    if (messaging?.whatsapp) {
      channels.whatsapp = new WhatsAppCloudChannel({
        ...messaging.whatsapp,
        timeoutMs: messaging.whatsapp.requestTimeoutMs,
      });
    }
    if (messaging?.telegram && !whatsappOnly) {
      channels.telegram = new TelegramMessageChannel(
        new TelegramBotApiClient({
          token: messaging.telegram.botToken,
          timeoutMs: messaging.telegram.requestTimeoutMs,
        }),
        messaging.telegram.integrationId,
      );
    }
  }

  const routedIdentities: ChannelIdentityStore = pinnedDestination ? {
    loadEligibilityFacts: (...args) => identities.loadEligibilityFacts(...args),
    listUsableIdentities: async (...args) => (await identities.listUsableIdentities(...args))
      .filter(identity => identity.destination === pinnedDestination),
    markIdentityUnusable: (...args) => identities.markIdentityUnusable(...args),
    closeReplyWindow: (...args) => identities.closeReplyWindow(...args),
  } : identities;
  const legacySender: ManagedOutboundSender = (input) => sendOutboundMessage(input, {
    identities: routedIdentities,
    beforeSend,
    channels,
    preferenceOrder: messaging?.channelPreference ?? ['whatsapp', 'telegram'],
    contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
    sideEffectAuthorizer: {
      authorize: async ({ destination, channel }) => channels[channel]?.provider === 'whatsapp_cloud' ? {allowed:false as const,reason:'PILOT_VERIFIED_SCOPE_REQUIRED'} : pinnedDestination && destination !== pinnedDestination
        ? { allowed: false as const, reason: 'POST_SALE_WRONG_CONVERSATION' }
        : { allowed: true as const, reason: null },
    },
    db,
  });
  return async input => {
    if(await isPilotOutboundQuarantined(db,input))return ownedRouteHold('PILOT_SCOPE_DENIED');
    if (input.preferredChannel === 'telegram') return legacySender(input);
    const owned = await resolveOwnedWhatsAppRoute(db, input);
    // Durable schedule ownership survives provider events and recovery. Never reassign at send time.
    if (/^(?:call-appointment:|agent-a-chat-followup:|course-bonus-followup:|post-call:)/u.test(input.idempotencyKey)) {
      const [job] = await db<Array<{ route: { owner: string; revision?: number } | null }>>`
        SELECT studyx_private.scheduled_whatsapp_route(${input.idempotencyKey}) AS route`;
      if (job?.route && (job.route.owner === 'legacy' ? !!owned
        : !owned || owned === 'hold' || job.route.owner !== owned.owner || Number(job.route.revision) !== owned.revision))
        return ownedRouteHold('WHATSAPP_SCHEDULE_OWNER_CHANGED');
    }
    if (input.expectedWhatsAppRoute && (!owned || owned === 'hold' || owned.owner !== input.expectedWhatsAppRoute.owner
      || owned.revision !== input.expectedWhatsAppRoute.revision)) return ownedRouteHold('WHATSAPP_SCHEDULE_OWNER_CHANGED');
    if (!owned) {
      // A contact living on another Meta line is never reached from this deployment's line.
      const line = loadDeploymentLine();
      const [elsewhere] = line.phoneNumberId ? await db`SELECT 1 FROM studyx_private.whatsapp_scoped_identities si
        JOIN studyx_private.whatsapp_routes r ON r.workspace_id=si.workspace_id AND r.waba_id=si.waba_id AND r.phone_number_id=si.phone_number_id AND r.owner='meta'
        WHERE si.workspace_id=${input.workspaceId}::uuid AND si.contact_id=${input.contactId}::uuid AND si.phone_number_id<>${line.phoneNumberId} LIMIT 1` : [];
      return elsewhere ? ownedRouteHold('WHATSAPP_OTHER_LINE') : legacySender(input);
    }
    if (owned === 'hold') return ownedRouteHold('WHATSAPP_MIGRATED_SCOPE_UNAVAILABLE');
    // Resolve provider from conversation owner even when both credentials are configured.
    let ownedChannel: MessageChannel | undefined;
    if (owned.owner === 'meta') {
      if (process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true') return ownedRouteHold('DIRECT_DISABLED');
      const direct = loadMessagingChannelsConfig().whatsapp;
      if (!direct || direct.phoneNumberId !== owned.scope.phoneNumberId) return ownedRouteHold('META_SCOPE_NOT_CONFIGURED');
      if (appointmentTemplate && (process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID?.trim() !== owned.scope.wabaId
        || appointmentTemplate.botPhoneNumberId !== owned.scope.phoneNumberId)) return ownedRouteHold('META_TEMPLATE_SCOPE_MISMATCH');
      const config = { ...direct, timeoutMs: direct.requestTimeoutMs, integrationId: `${owned.scope.wabaId}:${owned.scope.phoneNumberId}` };
      ownedChannel = appointmentTemplate ? new MetaAppointmentTemplateChannel(config, { ...appointmentTemplate, destination: owned.senderId })
        : new WhatsAppCloudChannel(config);
    } else if (owned.owner === 'botpress' && botpress && channels.whatsapp?.provider === 'botpress') ownedChannel = channels.whatsapp;
    if (!ownedChannel) return ownedRouteHold('WHATSAPP_OWNER_NOT_CONFIGURED');
    if (pinnedDestination && ![owned.senderId, '+' + owned.senderId, owned.destination].includes(pinnedDestination))
      return ownedRouteHold('POST_SALE_WRONG_CONVERSATION');
    return sendOnOwnedWhatsAppRoute(db, input, owned, onFailure => sendOutboundMessage({ ...input,
      conversationId: owned.conversationId, preferredChannel: 'whatsapp' }, {
      beforeSend, identities: ownedWhatsAppIdentities(db, owned), channels: { whatsapp: {channel:ownedChannel.channel,provider:ownedChannel.provider,integrationId:ownedChannel.integrationId,
        maxTextLength:ownedChannel.maxTextLength,approvedOutsideWindowTemplate:ownedChannel.approvedOutsideWindowTemplate,
        sendText:async value=>{try{return await ownedChannel.sendText(value);}catch(error){onFailure(error);throw error;}}} }, preferenceOrder: ['whatsapp'],
      contentAuthorizer: new AuthorizedEgressContentAuthorizer(),
      sideEffectAuthorizer: { authorize: async ({destination}) => await isPilotOutboundQuarantined(db,input) || owned.owner==='meta' && !await isPilotConversationAllowed(db,{workspaceId:input.workspaceId,contactId:input.contactId,conversationId:owned.conversationId},destination,'message')
        ? {allowed:false as const,reason:'PILOT_SCOPE_DENIED'} : { allowed: true as const, reason: null } }, db,
    }), {approvedOutsideWindowTemplate:ownedChannel.approvedOutsideWindowTemplate,systemInitiated});
  };
}
