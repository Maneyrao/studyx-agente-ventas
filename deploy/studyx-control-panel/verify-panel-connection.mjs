import postgres from 'postgres';

if (process.env.STUDYX_REVIEW_LIVE_ENABLED === '1') {
  if (!['preview','production'].includes(process.env.VERCEL_ENV)) throw new Error('Live review validation requires a hosted panel environment');
  const { STUDYX_REVIEW_DATABASE_URL: databaseUrl, STUDYX_REVIEW_SUPABASE_URL: authUrl, STUDYX_REVIEW_SUPABASE_PUBLISHABLE_KEY: authKey, STUDYX_REVIEW_MEMBERS: allowlist } = process.env;
  if (!databaseUrl || !authUrl || !authKey || !Object.keys(JSON.parse(allowlist || '{}')).length) throw new Error('Panel configuration is incomplete');
  const sslmode = new URL(databaseUrl).searchParams.get('sslmode');
  if (sslmode !== 'require') throw new Error('TLS is required for the review database');
  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 6, prepare: false });
  try {
    const [check] = await sql`SELECT
      current_user = 'studyx_review_panel_login' AS scoped,
      not has_table_privilege(current_user, 'public.messages', 'SELECT,INSERT,UPDATE,DELETE') AS isolated,
      exists(select 1 from studyx_review.conversation_index) AS has_conversations,
      exists(select 1 from studyx_review.messages) AS has_messages`;
    if (!check?.scoped || !check?.isolated || typeof check?.has_conversations !== 'boolean' || typeof check?.has_messages !== 'boolean') throw new Error('Review data access boundary not verified');
    const res = await fetch(new URL('/auth/v1/settings', authUrl), { headers: { apikey: authKey }, signal: AbortSignal.timeout(6500) });
    if (!res.ok || !(await res.json()).external?.email) throw new Error('Review authentication not verified');
    // The panel no longer installs anything on bot tables; it needs its own
    // objects from migrations 20261216150000 and 20261216160000. Fail the build
    // (keeping the current deployment live) until they are applied.
    const [schema] = await sql`SELECT
      to_regclass('studyx_review.activity_mark') IS NOT NULL AS activity,
      to_regclass('studyx_review.outcome_reasons') IS NOT NULL AS reasons,
      EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'studyx_review' AND table_name = 'conversation_index' AND column_name = 'outcome') AS outcome`;
    if (!schema?.activity || !schema?.reasons || !schema?.outcome) {
      console.error('StudyX: apply review migrations 20261216150000, 20261216150100 and 20261216160000 before deploying.');
      throw new Error('Review schema is not up to date');
    }
    console.log('StudyX: isolated review data and authentication are reachable.');
  } catch {
    throw new Error('StudyX: verification of review connections failed.');
  } finally {
    await sql.end({ timeout: 2 });
  }
}
