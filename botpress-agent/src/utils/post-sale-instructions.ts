import { z } from '@botpress/runtime'

export const PostSaleClaimSchema = z.union([
  z.object({ claimed: z.literal(false) }),
  z.object({ claimed: z.literal(true), claim_token: z.string().uuid(),
    kind: z.enum(['payment_received', 'access_ready', 'access_delayed']),
    delivery_mode: z.enum(['access_template', 'agent_narrative']).optional(),
    academy_name: z.string(), offering_name: z.string(), customer_first_name: z.string(),
    existing_user: z.boolean(), new_user: z.boolean().default(false),
    history: z.array(z.object({ direction: z.string(), content: z.string() })) }),
])

export { usesPostSaleAccessTemplate, fallbackPostSaleNarrative, buildPostSaleInstructions } from '../../../src/shared/conversation/post-sale-instructions'
