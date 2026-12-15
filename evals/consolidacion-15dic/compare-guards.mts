// Offline synthetic comparison only: no model, database, credentials or external transport.
import { writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import ts from 'typescript';
const baselineSha = 'f9d618382f21ac0e1086da4f8b8988d781bd86cd';
async function baselineSource(sourcePath: string) {
 const source = execFileSync('git', ['show', `${baselineSha}:${sourcePath}`], { encoding: 'utf8' });
 const { outputText } = ts.transpileModule(source, { compilerOptions: {
   target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
 } });
 return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}
const beforeHard = await baselineSource('src/shared/conversation/hard-claims.ts');
const beforeOps = await baselineSource('src/features/conversation/domain/operational-promise-guard.ts');
const beforeCalls = await baselineSource('src/shared/conversation/call-dispatch-claim.ts');
import * as afterHard from '../../src/shared/conversation/hard-claims.ts';
import * as afterOps from '../../src/features/conversation/domain/operational-promise-guard.ts';
import * as afterCalls from '../../src/shared/conversation/call-dispatch-claim.ts';
const cases = [
 ['deadline', 'Tienes hasta el lunes.', true], ['deadline', 'La promoción vence el lunes.', true],
 ['deadline', 'Puedes inscribirte antes del próximo lunes para empezar con el próximo inicio.', false],
 ['contact', 'Te van a contactar.', true], ['contact', 'Asistencia al alumno responde en 24 horas.', true],
 ['contact', 'Te aviso por este chat cuando se confirme el pago.', false], ['contact', 'Estoy disponible 24/7.', false],
 ['call', 'Queda agendada.', true], ['call', 'Queda para el lunes a las 6.', true],
 ['call', 'El próximo inicio queda para el lunes.', false],
] as const;
const detect = (kind: string, text: string, variant: 'before'|'after') => kind === 'deadline'
 ? (variant === 'before' ? beforeHard : afterHard).hardClaimsInTextV1(text).some(c=>c.kind==='invented_deadline')
 : kind === 'contact' ? (variant === 'before' ? beforeOps : afterOps).dropUnsupportedStateAssertionsV1(text,new Set()) !== text
 : (variant === 'before' ? beforeCalls : afterCalls).claimsImmediateCallDispatchV1(text);
const rows = cases.map(([kind,text,expected])=>({kind,text,expected,baseline:detect(kind,text,'before'),candidate:detect(kind,text,'after')}));
if(rows.some(row=>row.candidate!==row.expected))throw new Error('CANDIDATE_GUARD_EXPECTATION_MISMATCH');
const report={baseline_sha:'f9d618382f21ac0e1086da4f8b8988d781bd86cd',candidate_checkout_sha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),scope:'Only three deterministic factual guards; synthetic sentences; no model or full runtime comparison',candidate_source_hashes:Object.fromEntries(['src/shared/conversation/hard-claims.ts','src/features/conversation/domain/operational-promise-guard.ts','src/shared/conversation/call-dispatch-claim.ts'].map(path=>[path,createHash('sha256').update(readFileSync(path)).digest('hex')])),rows};
writeFileSync(process.argv[2] ?? '/private/tmp/studyx-guard-comparison.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({cases:rows.length,candidate_matches:rows.filter(r=>r.candidate===r.expected).length,baseline_matches:rows.filter(r=>r.baseline===r.expected).length,improved:rows.filter(r=>r.candidate===r.expected&&r.baseline!==r.expected).length}));
