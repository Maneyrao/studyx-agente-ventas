import { describe,it,expect,vi } from 'vitest';
import { startWhatsAppTyping } from '@/features/messaging/adapters/whatsapp-cloud.channel';
import type { WhatsAppMediaChannel } from '@/features/messaging/ports/message-channel';
describe('direct typing timer',()=>{
  it('starts immediately, refreshes before25s and stops without blocking generation',async()=>{
    vi.useFakeTimers();
    try {
      const channel={signalTyping:vi.fn().mockResolvedValue(undefined)} as unknown as WhatsAppMediaChannel;
      const stop=startWhatsAppTyping(channel,'wamid.inbound');expect(channel.signalTyping).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20_000);expect(channel.signalTyping).toHaveBeenCalledTimes(2);
      stop();await vi.advanceTimersByTimeAsync(30_000);expect(channel.signalTyping).toHaveBeenCalledTimes(2);
    } finally {vi.useRealTimers();}
  });
});
