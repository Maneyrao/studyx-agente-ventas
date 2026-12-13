import { systemJobHandlers, systemJobSettlers } from '../run-whatsapp-system-job';

// The ledger and the send live in the post-sale service, which opens the database at import time: load it on use.
const service = () => import('@/features/fulfillment/post-sale/service');

systemJobHandlers.post_sale = async (job) => (await service()).runPostSaleLaneJob(job);
systemJobSettlers.post_sale = async (job, settlement) => (await service()).settlePostSaleLaneJob(job, settlement);
