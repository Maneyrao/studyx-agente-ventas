import { private7602, isolated7602, tester7602 } from '@/features/messaging/domain/pilot-7602-commerce';
import {inspectWhatsAppPilotScope,loadWhatsAppPilotScope} from '@/features/messaging/domain/whatsapp-pilot-policy';
import {loadWhatsAppStabilizationScope} from '@/features/messaging/domain/whatsapp-stabilization-policy';
import {agentARequiredEnvironment,isValidPaymentLinkSelector} from '@/lib/config';
import {loadCentralCargaConfig} from '@/features/fulfillment/central-carga/config';
export type WhatsAppCapabilityCheck={name:string;required:boolean;ready:boolean;reason:string|null;configured:boolean};
/** Presence/coherence only. No values, endpoint URLs, participant phones or credentials leave this function. */
export function inspectWhatsAppDirectEnvironment(env:Readonly<Record<string,string|undefined>>=process.env) {
 const present=(names:string[])=>names.every(name=>!!env[name]?.trim());
 const checks:WhatsAppCapabilityCheck[]=[];
 const check=(name:string,required:boolean,ready:boolean,reason:string,configured=ready)=>checks.push({name,required,ready,reason:ready?null:reason,configured});
 check('channel_enabled',true,env.STUDYX_WHATSAPP_CAPTURE_ENABLED==='true'&&env.STUDYX_WHATSAPP_DIRECT_ENABLED==='true','DIRECT_CHANNEL_PAUSED');
 check('plannerless_model',true,env.AGENT_A_BRAIN_V1_ENABLED==='true'&&env.AGENT_A_BRAIN_V1_SHADOW!=='true'
   &&env.AGENT_A_PLANNERLESS_V2==='true'&&(!env.DEEPSEEK_MODEL||env.DEEPSEEK_MODEL==='deepseek-v4-flash')&&present(['DEEPSEEK_API_KEY']),'DIRECT_MODEL_NOT_READY');
 check('base_configuration',true,present(['DATABASE_URL','BUSINESS_WORKSPACE_SLUG','CRON_SECRET','STUDYX_SIGNING_SECRET','ORCHESTRATOR_API_KEY','ORCHESTRATOR_KEY_ID']),'BASE_CONFIGURATION_MISSING');
 check('meta_configuration',true,present(['WHATSAPP_CLOUD_APP_SECRET','WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN','WHATSAPP_CLOUD_ACCESS_TOKEN'])
   &&/^\d+$/u.test(env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID??'')&&/^\d+$/u.test(env.WHATSAPP_CLOUD_PHONE_NUMBER_ID??''),'META_CONFIGURATION_INVALID');
 const scope=loadWhatsAppPilotScope(env),stabilization=loadWhatsAppStabilizationScope(env);
 const scopeConfig=inspectWhatsAppPilotScope(env);
 check('channel_scope',true,!!scope&&scope.wabaId===env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID&&scope.phoneNumberId===env.WHATSAPP_CLOUD_PHONE_NUMBER_ID,
  scopeConfig.status==='invalid'?`CHANNEL_SCOPE_INVALID_${scopeConfig.reason}`:'CHANNEL_SCOPE_MISMATCH');
 check('stabilization_scope',false,!!scope&&!!stabilization&&stabilization.workspaceId===scope.workspaceId&&stabilization.wabaId===scope.wabaId
   &&stabilization.phoneNumberId===scope.phoneNumberId&&Date.parse(stabilization.enabledAt)<=Date.now(),'STABILIZATION_CONTINUATIONS_CLOSED',!!stabilization);
 const audio=[env.AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER,env.AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER].filter(Boolean);
 check('audio',false,audio.length>0&&audio.every(provider=>provider==='groq'?present(['GROQ_API_KEY']):provider==='gemini'?present(['GEMINI_API_KEY']):false),'AUDIO_PROVIDER_NOT_READY');
 check('image',false,present(['GEMINI_API_KEY']) || (!!tester7602(env) && present(['GROQ_API_KEY'])),'IMAGE_PROVIDER_NOT_READY');
 check('public_materials',false,present(['STUDYX_PUBLIC_ASSET_BASE_URL']),'PUBLIC_MATERIAL_ORIGIN_MISSING');
 check('calls',false,env.VOICE_PROVIDER==='xendra'?present(['XENDRA_CALL_URL','XENDRA_ORCHESTRATOR_SECRET','RETELL_TOOLS_SECRET']):env.VOICE_PROVIDER==='retell'&&present(['RETELL_API_KEY','RETELL_AGENT_ID','RETELL_FROM_NUMBER','RETELL_TOOLS_SECRET']),'VOICE_PROVIDER_NOT_READY');
 check('appointments',false,env.STUDYX_CALL_APPOINTMENTS_ENABLED==='true','APPOINTMENTS_DISABLED');
 check('stripe',false,isValidPaymentLinkSelector(env.PAYMENT_LINK_ENVIRONMENT)&&present([private7602(env)?'STRIPE_SANDBOX_WEBHOOK_SECRET':'STRIPE_WEBHOOK_SECRET',...agentARequiredEnvironment(name=>env[name]).filter(name=>name.startsWith('PAYMENT_LINK_'))]),'STRIPE_CONFIGURATION_MISSING');
 let central=false;try{central=loadCentralCargaConfig(env).enabled && (!private7602(env) || Date.now()<Date.parse(isolated7602.until));}catch{/* capability reason remains value-free */}
 check('central',false,central,'CENTRAL_CONFIGURATION_NOT_READY',env.CENTRAL_CARGA_ENABLED==='true');
 check('post_sale',false,env.POST_SALE_ENABLED==='true'&&central&&present(['POST_SALE_CAMPUS_URL','CENTRAL_CARGA_INITIAL_PASSWORD','POST_SALE_ADMIN_EMAIL']),'POST_SALE_CONFIGURATION_NOT_READY',env.POST_SALE_ENABLED==='true');
 check('sheets',false,present(['GOOGLE_SHEETS_CLIENT_EMAIL','GOOGLE_SHEETS_PRIVATE_KEY','GOOGLE_SHEETS_SPREADSHEET_ID','GOOGLE_SHEETS_TAB_NAME']),'SHEETS_CONFIGURATION_MISSING');
 check('memory_embeddings',false,present(['GEMINI_API_KEY']),'MEMORY_EMBEDDING_CONFIGURATION_MISSING');
 return {ready:checks.filter(c=>c.required).every(c=>c.ready),checks,scope,stabilizationMode:stabilization&&checks.some(c=>c.name==='stabilization_scope'&&c.ready)?('mode' in stabilization?'public':'pilot'):'closed',stabilizationBlocks:stabilization?.blocks??[]};
}
