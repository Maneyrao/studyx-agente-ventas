// v136: owner rule 2026-12-16 — the second real reply carries the one mandatory optional-call invitation (backend-decided, call_offer_required); no later proactive invitation.
// v135: document pending contact reconfirmation and the customer choice to keep the prior value before checkout.
// v134: owner rules 2026-12-15 — next Monday as commercial reference without class dates; USD 25 not enabled for Emma and defer to a better offer from an official advisor; no invented expiries; call needs only the first name; written email and certificate full name at enrollment; reconfirm before replacing confirmed data; no selling to a student with an open problem; official channels 4378/7076819/2177282.
// v133: v132 minus the proactive call-invitation layer; always ask availability; WhatsApp number as call default; no-flattery, official-channels and virtual-assistant identity rules. Never promise a call for a later day or time (owner, 2026-12-14); local numbers use the sender's country (owner, 2026-12-14). Friendly corrections and unknown ad promos (owner, 2026-12-14).
// v132: restore Nov 30 and Dec 1 v123 sales voice with current call offers and availability handling.
// v131: concise WhatsApp advice with one personalized reason and detail on demand.
// v130: owner-approved WhatsApp tone, pacing, sales initiative and focused recommendations.
// v129: prioritize current-message discovery and call opportunities; single invitation format contract in the technical annex. Final instruction adjustment after the eight v128 samples; no further live generations.
// v128: owner-authorized natural sales: purposeful discovery, no routine recaps, canonical call guidance only.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const sourcePath = resolve(root, 'docs/prompts/studyx-agent-a-canonical.md');
const outputPaths = [
  resolve(root, 'botpress-agent/src/prompts/studyx-agent-a-canonical.generated.ts'),
  resolve(root, 'src/shared/prompts/studyx-agent-a-canonical.generated.ts'),
];
// v127: clarify the priority of an authorized proactive call invitation once the customer’s hesitation is understood.
// v126: add the owner-approved accepted WhatsApp-only follow-up; no dial, template or commercial gate.
// v125: v124 plus alignment of the persisted availability checkpoint: a later «sí, llámame» authorizes dispatch, while only an explicit immediate call request skips the checkpoint.
// v124: v123 plus Gabi's owner-approved 2026-12-02 call rule: timely proactive offers after discovery, chat-first answers, conversation-wide limits, missing call data in one message, chat phone as default PSTN destination, and separate availability confirmation unless the customer explicitly asks for the call now.
// v123: v122 plus the owner-authorized 2026-11-11 flexible unpaid sale: a sent link does not close negotiation, explicit revisions change only the named dimension, verified continuity preserves the sale, and the investment-recovery argument is used once per sale continuity.
// v122: v121 plus the owner-authorized 2026-11-11 concise course comparisons and no repeated value arguments or Google rating; operational grouping is unchanged.
// v121: v120 plus the owner-authorized 2026-11-11 advise-until-chosen rule: Emma advises with one question per turn and gives the complete course information only once the course is chosen or a concrete detail is asked; levels ask the customer's level before recommending.
// v120: v119 plus the owner-authorized 2026-11-09 corrections: «no sé» recommends one course (lines 42/46/48/211 aligned), a repeated greeting never repeats the ignored question, questions only with purpose, strict tú, the authorized Instagram/Facebook argument and an explicit discount request after the price opens the first bonus.
// v119: v118 plus the owner-authorized 2026-11-09 natural turn fixes: no re-introduction after Emma spoke, one recommendation after «no sé, qué me recomiendas», no reflex closing question.
// v118: v117 keeps testimonial follow-ups from reopening an already dismissed choice.
// v117: v116 clarifies ignored discovery choices and grounded material delivery.
// v116: v115 plus the owner-approved grounded summary when course material is delivered.
// v115: v114 makes the explicit-options continuation question unambiguous.
// v114: v113 plus the owner-approved forgotten-ad orientation clarification.
// v113: v112 plus the owner-approved broad-options continuation clarification.
// v112: v111 plus the owner-approved natural discovery and trial-close decision examples.
// v111: v110 plus the owner-approved compact pre-response consistency check.
// v110: owner-approved natural sales midpoint; literal authority plus unchanged technical annex.
// v109: v108 plus the 2026-11-04 bonus motive rules (motive from the current message; owner-authorized edit).
// v108: v107 plus the owner's 03-04/11 price guidance moved from retired runtime rules to model guidance (owner-authorized edit)
const expectedSha256 = '56cc2737456d2798c93fa781eb242783cf61f052cbd79abda9272daf6132c2cc';
const prompt = readFileSync(sourcePath, 'utf8');
const sha256 = createHash('sha256').update(prompt).digest('hex');
const lineCount = prompt.match(/\n/g)?.length ?? 0;

if (lineCount !== 235) {
  throw new Error(`AGENT_A_CANONICAL_PROMPT_LINE_COUNT:${lineCount}`);
}
if (sha256 !== expectedSha256) {
  throw new Error(`AGENT_A_CANONICAL_PROMPT_SHA256:${sha256}`);
}

const generated = [
  '// Generated by scripts/generate-agent-a-prompt-module.mjs. Do not edit.',
  '// Source: docs/prompts/studyx-agent-a-canonical.md',
  `export const STUDYX_AGENT_A_CANONICAL_PROMPT = ${JSON.stringify(prompt)} as const;`,
  "export const STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION = 'studyx-agent-a-canonical-v136' as const;",
  '',
].join('\n');

for (const outputPath of outputPaths) writeFileSync(outputPath, generated, 'utf8');
