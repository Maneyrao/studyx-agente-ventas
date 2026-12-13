import type { DbClient } from '@/lib/db/types';
import { systemJobHandlers, systemJobSettlers } from '../run-whatsapp-system-job';

// Registration only: the handler module and the database load on first use, so importing the drain needs no database.
const lazyDb = async () => (await import('@/lib/db/orchestrator')).sql as unknown as DbClient;
const lane = () => import('./silence-offer');
systemJobHandlers.silence_offer = async job => (await lane()).createSilenceOfferHandler(await lazyDb())(job);
systemJobSettlers.silence_offer = async (job, settlement) => (await lane()).createSilenceOfferSettler(await lazyDb())(job, settlement);
