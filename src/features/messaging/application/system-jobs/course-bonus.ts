import { systemJobHandlers, systemJobSettlers } from '../run-whatsapp-system-job';
import { sendQueuedCourseBonusFollowupV1, settleQueuedCourseBonusFollowupV1 } from '@/features/promotions/application/commercial-followup-service';

systemJobHandlers.course_bonus = (job) => sendQueuedCourseBonusFollowupV1(job);
systemJobSettlers.course_bonus = (job, settlement) => settleQueuedCourseBonusFollowupV1(job, settlement);
