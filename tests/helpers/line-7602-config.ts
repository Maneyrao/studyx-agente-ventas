// Synthetic credentials. The runner uses only the separate, loopback TEST_DATABASE_URL.
const ref = 'ewahsiuyrzsyatqaemer';
const scope = { workspaceId: 'b0000000-0000-4000-8000-000000000001', wabaId: '1587924856341647', phoneNumberId: '1313661885166209',
  participantPhoneE164: '+12025550110', allowedEffects: ['turn','message','media'] };
const env = {
  STUDYX_7602_GUARD:'7602', VERCEL_PROJECT_ID:'prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD',
  BUSINESS_WORKSPACE_SLUG:'studyx', STUDYX_WHATSAPP_CAPTURE_ENABLED:'true', STUDYX_WHATSAPP_DIRECT_ENABLED:'true',
  STUDYX_WHATSAPP_PUBLIC_ENABLED:'false', STUDYX_LEGACY_ROUTES_OWNER:'false', PAYMENT_LINK_ENVIRONMENT:'test',
  WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID:scope.wabaId, WHATSAPP_CLOUD_PHONE_NUMBER_ID:scope.phoneNumberId,
  STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify(scope), STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION:'1',
  DATABASE_URL:'postgresql://orchestrator_role.'+ref+':example@aws-2-us-east-1.pooler.supabase.com:6543/postgres?sslmode=verify-full',
  PAYMENT_LINK_SANDBOX_12M:'https://buy.stripe.com/test_a', PAYMENT_LINK_SANDBOX_6M:'https://buy.stripe.com/test_b',
  PAYMENT_LINK_SANDBOX_CONTADO:'https://buy.stripe.com/test_c', AGENT_A_BRAIN_V1_ENABLED:'true',AGENT_A_PLANNERLESS_V2:'true',
  STUDYX_PUBLIC_ASSET_BASE_URL:'https://studyx-emma-piloto-7602.vercel.app', WHATSAPP_CLOUD_APP_SECRET:'fixture',
  WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN:'fixture', WHATSAPP_CLOUD_ACCESS_TOKEN:'fixture', WHATSAPP_CLOUD_GRAPH_API_VERSION:'v26.0',
  CRON_SECRET:'fixture',DEEPSEEK_API_KEY:'fixture',ORCHESTRATOR_API_KEY:'fixture', ORCHESTRATOR_KEY_ID:'fixture', STUDYX_SIGNING_SECRET:'fixture',
};
export { scope, env, ref };
