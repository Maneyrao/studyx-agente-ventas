/** Explicit operator action only. No environment-file loading or external provider operations. */
import {readFileSync} from 'node:fs';
import postgres from 'postgres';
const args=process.argv.slice(2);
const apply=args.includes('--apply');
const allowed=new Set(['--scope-file','--approve','--apply']);
let file:string|undefined,approve:string|undefined;
for(let i=0;i<args.length;i++){
  if(!allowed.has(args[i]))throw new Error('REPAIR_INVALID_ARGUMENTS');
  if(args[i]==='--apply')continue;
  const value=args[++i];if(!value||value.startsWith('--'))throw new Error('REPAIR_INVALID_ARGUMENTS');
  if(args[i-1]==='--scope-file'){if(file)throw new Error('REPAIR_DUPLICATE_ARGUMENT');file=value;}
  else{if(approve)throw new Error('REPAIR_DUPLICATE_ARGUMENT');approve=value;}
}
if(!file||(!apply&&approve))throw new Error('REPAIR_SCOPE_FILE_REQUIRED');
const target=process.env.STUDYX_REPAIR_DATABASE_URL;
if(!target||!['postgres:','postgresql:'].includes(new URL(target).protocol))throw new Error('REPAIR_EXPLICIT_DATABASE_REQUIRED');
// Business modules use the same explicit connection if imported. Never inherit a different DATABASE_URL.
process.env.DATABASE_URL=target;
const {controlledWhatsAppRepair}=await import('../src/features/messaging/application/controlled-whatsapp-repair.ts');
const db=postgres(target,{max:1,connect_timeout:3,connection:{application_name:'studyx-controlled-repair'}});
try{console.log(JSON.stringify(await controlledWhatsAppRepair(db,JSON.parse(readFileSync(file,'utf8')),{apply,approve}),null,2));}
catch(error){console.error(error instanceof Error&&/^REPAIR_[A-Z_]+$/u.test(error.message)?error.message:'REPAIR_FAILED_NO_RETRY');process.exitCode=1;}
finally{await db.end({timeout:3});}
