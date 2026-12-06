import { createServer, type IncomingMessage } from 'node:http';
import { NextRequest } from 'next/server';
import { WHATSAPP_WEBHOOK_BODY_LIMIT } from '../../src/features/messaging/adapters/whatsapp-webhook';

export function createMetaTestHttp(handlers: {
  GET: (r: NextRequest) => Promise<Response>;
  POST: (r: NextRequest) => Promise<Response>;
}) {
  // Only the callback is published through the HTTPS tunnel, never internal application routes.
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req: IncomingMessage, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/api/webhooks/whatsapp') {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, POST' }).end();
        return;
      }
      const chunks: Buffer[] = [];
      if (req.method === 'POST') {
        let length = 0;
        for await (const buf of req) {
          length += buf.length;
          if (length > WHATSAPP_WEBHOOK_BODY_LIMIT) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(buf);
        }
      }
      const request = new NextRequest(url, {
        method: req.method,
        headers: {
          'x-hub-signature-256': String(req.headers['x-hub-signature-256'] ?? ''),
        },
        ...(req.method === 'POST' ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
      });
      const response = await handlers[req.method](request);
      res
        .writeHead(response.status, Object.fromEntries(response.headers))
        .end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
  });
}
