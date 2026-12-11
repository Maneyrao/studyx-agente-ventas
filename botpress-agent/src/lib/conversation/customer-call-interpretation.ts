import { AgentATurnProposalV1Schema, type AgentAContextV1, type AgentATurnProposalV1 } from '../../schemas/agent-a-brain'
import type { ClaimedTurn } from '../../schemas/contracts'
import { supportsCallRequestV1, supportsChatPreferenceV1 } from './channel-preference-evidence'

export type CustomerCallInterpretationV1 = AgentATurnProposalV1['move']
const CALL_CONTROLS = new Set(['request_call', 'decline_call', 'continue_by_chat'])

/** A prose/effect repair does not reinterpret the same customer's channel
 * choice. Keep only those controls/vetoes from the initial model reading;
 * course references, factual corrections and other classifications stay free.
 * Actual customer revocation remains an independent authoritative boundary. */
export function bindCustomerCallInterpretationV1(
  original: CustomerCallInterpretationV1,
  proposal: AgentATurnProposalV1,
  context: AgentAContextV1,
): AgentATurnProposalV1 {
  if (context.turn_rejection?.rejections.some(reason => reason.subject === 'call_consent_revoked')) return proposal
  const controls = new Set([original.move, ...original.secondary_moves].filter(move => CALL_CONTROLS.has(move)))
  const text = context.turn.batch_messages.map(message => message.text).join('\n')
  const pending = context.commercial_state.awaiting_reply === 'call_or_chat'
  const groundedRequest = supportsCallRequestV1(text, pending)
  const groundedChat = supportsChatPreferenceV1(text, pending || controls.has('request_call'))
  if (groundedChat) return proposal
  const allowed = new Set(controls)
  if (groundedRequest) allowed.add('request_call')
  const primary = CALL_CONTROLS.has(proposal.move.move) && !allowed.has(proposal.move.move)
    ? original.move : proposal.move.move
  const secondary = [...new Set([
    ...proposal.move.secondary_moves.filter(move => !CALL_CONTROLS.has(move)
      || (move === 'request_call' && groundedRequest) || (move === 'continue_by_chat' && groundedChat)),
    ...controls,
  ])].filter(move => move !== primary)
  const vetoes = [...proposal.move.vetoes.filter(veto => veto !== 'call'),
    ...(original.vetoes.includes('call') ? ['call' as const] : [])]
  if (primary === proposal.move.move && JSON.stringify(secondary) === JSON.stringify(proposal.move.secondary_moves)
    && JSON.stringify(vetoes) === JSON.stringify(proposal.move.vetoes)) return proposal
  return { ...proposal, move: { ...proposal.move, move: primary, secondary_moves: secondary, vetoes } }
}

/** Ephemeral evidence from a schema-valid candidate, scoped to this exact turn.
 * It deliberately contains no action, destination, availability or permission. */
export type CallRecoveryInterpretationV1 = {
  readonly turn_id: string
  readonly batch_id: string
  readonly claim_token: string
  readonly messages: readonly { readonly id: string; readonly content: string }[]
  readonly request_call: true
}

export function captureCallRecoveryInterpretationV1(
  claimed: ClaimedTurn, candidate: unknown,
): CallRecoveryInterpretationV1 | undefined {
  const parsed = AgentATurnProposalV1Schema.safeParse(candidate)
  if (!parsed.success) return undefined
  const move = parsed.data.move
  const controls = [move.move, ...move.secondary_moves]
  if (!controls.includes('request_call') || controls.includes('decline_call')
    || controls.includes('continue_by_chat') || move.vetoes.includes('call')) return undefined
  return { turn_id: claimed.turn_id, batch_id: claimed.batch.id, claim_token: claimed.batch.claim_token,
    messages: claimed.context.batch_messages.map(({ id, content }) => ({ id, content })), request_call: true }
}

export function matchesCallRecoveryInterpretationV1(
  claimed: ClaimedTurn, evidence: CallRecoveryInterpretationV1 | undefined,
): boolean {
  return evidence !== undefined && evidence.turn_id === claimed.turn_id
    && evidence.batch_id === claimed.batch.id && evidence.claim_token === claimed.batch.claim_token
    && evidence.messages.length === claimed.context.batch_messages.length
    && evidence.messages.every((message, index) => message.id === claimed.context.batch_messages[index]?.id
      && message.content === claimed.context.batch_messages[index]?.content)
}
