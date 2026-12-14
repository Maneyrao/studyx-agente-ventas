import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentAChatFollowupComposer } from '@/features/calls/adapters/agent-a-post-call-narrative';
import { sendChatFollowups, type ChatFollowupStore, type DueChatFollowup } from '@/features/conversation/application/send-chat-followups';
import { CHAT_FOLLOWUP_WINDOW_MARGIN_MS, chatFollowupsEnabled, isChatFollowupTimeAllowed } from '@/shared/conversation/chat-followup';
import { ChatFollowupCapabilitySchema as BackendCapability } from '@/features/conversation/adapters/agent-a-brain-schema';
import { ChatFollowupCapabilitySchema as BotCapability } from '../../../botpress-agent/src/schemas/agent-a-brain';

const row: DueChatFollowup = {
  id: 'booking', workspace_id: 'workspace', contact_id: 'contact', conversation_id: 'chat',
  thread_id: 'thread', lease_token: 'lease', topic: 'comparar los niveles de inglés', resume_text: null,
};
const destination = { address: 'whatsapp-original', academyName: 'Studyx', firstName: 'Sol' };
function setup(due = [row]) {
  const store = {
    expire: vi.fn(async () => undefined),
    claimDue: vi.fn(async () => due),
    destination: vi.fn<ChatFollowupStore['destination']>().mockResolvedValue(destination),
    prepare: vi.fn(async () => true),
    finish: vi.fn(async () => undefined),
    defer: vi.fn(async () => undefined),
  };
  const compose = vi.fn(async () => 'Hola, Sol! Retomamos lo de los niveles de inglés?');
  const send = vi.fn().mockResolvedValue({ outcome: 'sent', channel: 'whatsapp', deliveryId: 'delivery', reason: null });
  const sender = vi.fn(() => send);
  return { store, compose, send, sender };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('scheduled Agent A chat follow-ups', () => {
  it('caps a follow-up one hour before the 24 h window closes (23 h after the last inbound)', () => {
    expect(CHAT_FOLLOWUP_WINDOW_MARGIN_MS).toBe(60 * 60 * 1000);
    const lastInbound = Date.parse('2026-12-03T16:00:00Z');
    const before = new Date(lastInbound + 24 * 3_600_000 - CHAT_FOLLOWUP_WINDOW_MARGIN_MS).toISOString();
    const now = new Date(lastInbound).toISOString();
    expect(isChatFollowupTimeAllowed('2026-12-04T14:59:00Z', now, before)).toBe(true);
    expect(isChatFollowupTimeAllowed('2026-12-04T15:00:00Z', now, before)).toBe(false);
    expect(isChatFollowupTimeAllowed('2026-12-04T15:30:00Z', now, before)).toBe(false);
  });

  it('only exposes a slot strictly inside the current window and shares both wire schemas', () => {
    const now = '2026-12-03T16:00:00Z';
    const before = '2026-12-04T11:58:00Z';
    const capability = { now, before, pending_offer: null, scheduled_at: null, reply_is_chat_only: false };
    for (const schema of [BackendCapability, BotCapability]) {
      expect(schema.parse(capability)).toEqual(capability);
      expect(schema.safeParse({ ...capability, before: '2026-12-04T11:58:00' }).success).toBe(false);
    }
    expect(isChatFollowupTimeAllowed('2026-12-03T18:00:00-03:00', now, before)).toBe(true);
    expect(isChatFollowupTimeAllowed(now, now, before)).toBe(false);
    expect(isChatFollowupTimeAllowed(before, now, before)).toBe(false);
    expect(isChatFollowupTimeAllowed('no date', now, before)).toBe(false);
    expect(chatFollowupsEnabled({ STUDYX_CALL_APPOINTMENTS_ENABLED: 'true' })).toBe(false);
    expect(chatFollowupsEnabled({ STUDYX_CHAT_FOLLOWUPS_ENABLED: 'true' })).toBe(true);
  });

  it('sends Emma’s new message once through the original WhatsApp thread with no call adapter', async () => {
    const f = setup();
    expect(await sendChatFollowups(f)).toEqual({ sent: 1, blocked: 0, retryable: 0 });
    expect(f.compose).toHaveBeenCalledWith({ academyName: 'Studyx', firstName: 'Sol', topic: row.topic });
    expect(f.sender).toHaveBeenCalledExactlyOnceWith(destination.address);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      preferredChannel: 'whatsapp', conversationId: row.conversation_id,
      idempotencyKey: 'agent-a-chat-followup:booking', text: await f.compose.mock.results[0]?.value,
    }));
    expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(row, 'delivery', null);
  });

  it('hands the composed message to the system lane instead of sending when the lane flag is on and the route is Meta', async () => {
    vi.stubEnv('STUDYX_LANE_CHAT_FOLLOWUP', 'true');
    try {
      const f = setup();
      const enqueue = vi.fn(async () => true);
      const windowExpiresAt = new Date('2026-12-04T12:00:00Z');
      f.store.destination.mockResolvedValue({ ...destination, route: { revision: 3, wabaId: 'w', phoneNumberId: 'p' },
        quietHours: { phoneE164: null, workspaceTimezone: 'UTC', windowExpiresAt } });
      expect(await sendChatFollowups({ ...f, store: { ...f.store, enqueue }, now: () => new Date('2026-12-03T16:00:00Z') }))
        .toEqual({ sent: 0, blocked: 0, retryable: 0, queued: 1 });
      expect(f.send).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(row, expect.objectContaining({ revision: 3, windowExpiresAt,
        payload: expect.objectContaining({ address: destination.address, text: 'Hola, Sol! Retomamos lo de los niveles de inglés?' }) }));
      expect(f.store.finish).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  describe('quiet hours', () => {
    const quiet = (windowExpiresAt: string) => ({
      ...destination,
      quietHours: { phoneE164: '+5491155550000', workspaceTimezone: 'America/Argentina/Buenos_Aires', windowExpiresAt: new Date(windowExpiresAt) },
    });
    const at0323 = () => new Date('2026-12-13T06:23:00Z'); // 03:23 in Buenos Aires

    it('defers an Argentine contact at 03:23 local to 09:00 local without composing or sending', async () => {
      const f = setup();
      f.store.destination.mockResolvedValue(quiet('2026-12-13T20:00:00Z'));
      expect(await sendChatFollowups({ ...f, now: at0323 })).toEqual({ sent: 0, blocked: 0, retryable: 1 });
      expect(f.store.defer).toHaveBeenCalledExactlyOnceWith(row, new Date('2026-12-13T12:00:00Z'));
      expect(f.compose).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.store.finish).not.toHaveBeenCalled();
    });

    it('finishes with QUIET_HOURS_WINDOW_CLOSED when the reply window ends before the next 09:00', async () => {
      const f = setup();
      f.store.destination.mockResolvedValue(quiet('2026-12-13T10:00:00Z'));
      expect(await sendChatFollowups({ ...f, now: at0323 })).toEqual({ sent: 0, blocked: 1, retryable: 0 });
      expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(row, null, 'QUIET_HOURS_WINDOW_CLOSED');
      expect(f.send).not.toHaveBeenCalled();
    });

    it('does not defer past the 23 h cap: 09:00 local inside the last hour of the window closes it', async () => {
      const f = setup();
      // Next open is 12:00Z (09:00 local); the window ends 30 min later, inside the 1 h margin.
      f.store.destination.mockResolvedValue(quiet('2026-12-13T12:30:00Z'));
      expect(await sendChatFollowups({ ...f, now: at0323 })).toEqual({ sent: 0, blocked: 1, retryable: 0 });
      expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(row, null, 'QUIET_HOURS_WINDOW_CLOSED');
      expect(f.store.defer).not.toHaveBeenCalled();
    });

    it('sends inside the contact-local hours', async () => {
      const f = setup();
      f.store.destination.mockResolvedValue(quiet('2026-12-14T20:00:00Z'));
      const result = await sendChatFollowups({ ...f, now: () => new Date('2026-12-13T18:00:00Z') });
      expect(result).toMatchObject({ sent: 1 });
      expect(f.store.defer).not.toHaveBeenCalled();
    });
  });

  it('does not compose or send without a due and authorized booking', async () => {
    const f = setup([]);
    await sendChatFollowups(f);
    expect(f.compose).not.toHaveBeenCalled();
    expect(f.sender).not.toHaveBeenCalled();
  });

  it('does not send if the window or original thread stops qualifying during composition', async () => {
    const f = setup();
    f.store.destination.mockResolvedValueOnce(destination).mockResolvedValueOnce(null);
    expect(await sendChatFollowups(f)).toEqual({ sent: 0, blocked: 1, retryable: 0 });
    expect(f.sender).not.toHaveBeenCalled();
    expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(row, null, 'WHATSAPP_INELIGIBLE');
  });

  it('does not regenerate text on retry and keeps the same delivery key', async () => {
    const f = setup([{ ...row, resume_text: 'Sol, retomamos lo de Inglés por acá?' }]);
    f.send.mockResolvedValue({ outcome: 'retryable', channel: 'whatsapp', deliveryId: null, reason: 'BOTPRESS_HTTP_429' });
    expect(await sendChatFollowups(f)).toEqual({ sent: 0, blocked: 0, retryable: 1 });
    expect(f.compose).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Sol, retomamos lo de Inglés por acá?', idempotencyKey: 'agent-a-chat-followup:booking',
    }));
    expect(f.store.finish).not.toHaveBeenCalled();
  });

  it('uses the Agent A voice in a standalone generation with no call inputs', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      output_text: JSON.stringify({ schema_version: 1, text: 'Sol, seguimos con los niveles de inglés?' }),
    }));
    const compose = createAgentAChatFollowupComposer({
      environment: { DEEPSEEK_API_KEY: 'test', AGENT_A_ADVISOR_NAME: 'Emma' }, fetch: fetcher,
    });
    expect(await compose({ academyName: 'Studyx', firstName: 'Sol', topic: row.topic }))
      .toBe('Sol, seguimos con los niveles de inglés?');
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.instructions).toContain('Do not offer or imply a call');
    expect(JSON.parse(body.input)).toEqual({ firstName: 'Sol', topic: row.topic });
    expect(body.model).toBe('deepseek-v4-flash');
  });
});
