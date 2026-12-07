// Explicitly synthetic, opt-in transport for the local verification command.
// No application code imports this file. Unknown external traffic fails closed.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node --require must install the boundary synchronously before app imports.
const { Socket } = require('node:net');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Synchronous CommonJS preload, not an application module.
const { appendFileSync } = require('node:fs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Synchronous CommonJS preload, not an application module.
const { randomUUID } = require('node:crypto');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0]) ? args[0] : args;
  const options = normalized[0];
  const host = options && typeof options === 'object'
    ? options.host ?? options.hostname ?? 'localhost'
    : typeof normalized[1] === 'string' ? normalized[1] : 'localhost';
  if (!['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(host)) {
    throw new Error('PILOT_EXTERNAL_SOCKET_BLOCKED');
  }
  return connect.apply(this, args);
};
if (process.env.STUDYX_PILOT_SIMULATOR === 'synthetic-only') {
  const original = globalThis.fetch;
  const record = value => appendFileSync(process.env.STUDYX_PILOT_SIMULATOR_LOG, JSON.stringify(value) + '\n', { mode: 0o600 });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return original(input, init);
    if (url.href === 'https://api.deepseek.com/responses') {
      record({ kind: 'model' });
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
        response: { messages: ['Qué te gustaría lograr con lo que aprendas?'], call_offer: null },
        proposed_action: { type: 'none' }, course_mentions: [], profile_updates: [], profile_requests: [],
        used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
      }) }] }] });
    }
    if (url.href === `https://graph.facebook.com/v26.0/${process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID}/messages`) {
      const body = JSON.parse(String(init?.body));
      if (body.typing_indicator) { record({ kind: 'typing' }); return Response.json({ success: true }); }
      if (body.to !== process.env.STUDYX_PILOT_SYNTHETIC_SENDER || body.type !== 'text') throw new Error('PILOT_UNEXPECTED_DESTINATION');
      const id = `wamid.next.${randomUUID()}`;
      record({ kind: 'message', id });
      return Response.json({ messages: [{ id }] });
    }
    record({ kind: 'blocked' });
    throw new Error('PILOT_UNEXPECTED_EXTERNAL_TRANSPORT');
  };
}
