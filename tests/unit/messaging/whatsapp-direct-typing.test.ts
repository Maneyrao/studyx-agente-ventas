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
  it('respects the remaining quiet time and cancels pending and in-flight signals', async () => {
    vi.useFakeTimers();
    try {
      const channel = { signalTyping: vi.fn().mockResolvedValue(undefined) } as unknown as WhatsAppMediaChannel;
      const cancel = startWhatsAppTyping(channel, 'wamid.old', 1000);
      cancel();
      const stop = startWhatsAppTyping(channel, 'wamid.latest', 3000);
      await vi.advanceTimersByTimeAsync(2999);
      expect(channel.signalTyping).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(channel.signalTyping).toHaveBeenCalledTimes(1);
      const [id, signal] = vi.mocked(channel.signalTyping).mock.calls[0];
      expect(id).toBe('wamid.latest');
      stop();
      expect(signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(30000);
      expect(channel.signalTyping).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
