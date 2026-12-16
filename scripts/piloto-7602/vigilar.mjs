// Manual sessions only. Always target the pilot, never follow redirects or print bodies.
import { setTimeout as delay } from 'node:timers/promises';

const base = 'https://studyx-emma-piloto-7602.vercel.app';
const [commit, count] = process.argv.slice(2);
const minutes = Number(count);
const secret = process.env.CRON_SECRET;

async function request(path, token) {
  const response = await fetch(base + path, {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(token ? 52000 : 5000),
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  if (response.status !== 200) throw Error('Unexpected response');
  return response.json();
}

async function run() {
  if (!secret || !/^[a-f0-9]{40}$/.test(commit ?? '') || !Number.isInteger(minutes) || minutes < 1 || minutes > 120)
    throw Error('Missing parameters');
  for (let i = 0; i < minutes; i++) {
    const start = Date.now();
    const health = await request('/api/health');
    if (health.commit !== commit || health.status !== 'ok' || health.service !== 'studyx-agente-ventas')
      throw Error('Unexpected release');
    const result = await request('/api/cron/whatsapp-recovery', secret);
    if (result.failed !== 0) throw Error('Incomplete recovery');
    const readiness = await request('/api/ready/whatsapp', secret);
    if (!readiness.ready) throw Error('Not ready');
    console.log(new Date().toISOString(), '7602 OK', i + 1, '/', minutes);
    if (i + 1 < minutes) await delay(Math.max(0, start + 60000 - Date.now()));
  }
}
run().catch(() => {
  console.error('7602 detenido. Revisar el SHA, los parámetros, el estado de recuperación y la disponibilidad del piloto.');
  process.exitCode = 1;
});
