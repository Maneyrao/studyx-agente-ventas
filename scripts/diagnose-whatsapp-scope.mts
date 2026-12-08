/** No .env loading, mutations, provider calls or application job runners. */
import postgres from 'postgres';
import {inspectWhatsAppScope,parseWhatsAppInspectionInput} from '../src/features/observability/application/inspect-whatsapp-scope.ts';
const args=process.argv.slice(2),pairs=new Map<string,string>();
for(let i=0;i<args.length;i+=2){if(!args[i].startsWith('--')||!args[i+1]||pairs.has(args[i]))throw new Error('DIAGNOSTIC_INVALID_ARGUMENTS');pairs.set(args[i],args[i+1]);}
const names=['--workspace','--waba','--phone-number','--revision','--from','--until','--capture-id','--decision-id','--expected-count'];
if([...pairs.keys()].some(key=>!names.includes(key)))throw new Error('DIAGNOSTIC_READ_ONLY_ARGUMENTS_REQUIRED');
const input=parseWhatsAppInspectionInput({workspaceId:pairs.get('--workspace'),wabaId:pairs.get('--waba'),phoneNumberId:pairs.get('--phone-number'),
 revision:Number(pairs.get('--revision')),from:pairs.get('--from'),until:pairs.get('--until'),
 ...(pairs.has('--capture-id')?{captureId:pairs.get('--capture-id')}:{}),...(pairs.has('--decision-id')?{decisionId:pairs.get('--decision-id')}:{}),
 ...(pairs.has('--expected-count')?{expectedCount:Number(pairs.get('--expected-count'))}:{})});
if(!process.env.DATABASE_URL)throw new Error('DIAGNOSTIC_EXPLICIT_DATABASE_REQUIRED');
const db=postgres(process.env.DATABASE_URL,{max:1,connect_timeout:3,connection:{application_name:'studyx-readonly-scope-diagnostic'}});
try{console.log(JSON.stringify(await inspectWhatsAppScope(db,input),null,2));}
catch{console.error('DIAGNOSTIC_FAILED_OR_SCOPE_MISMATCH');process.exitCode=1;}
finally{await db.end({timeout:3});}
