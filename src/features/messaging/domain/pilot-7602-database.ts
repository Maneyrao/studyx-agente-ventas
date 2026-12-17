// The 7602 release is tied to its own database and a non-administrative role.
// Neither a Sigma URL nor a pooler for another project is an acceptable fallback.
export function isPilotDatabase(raw: string): boolean {
  try {
    const db = new URL(raw);
    return ['postgres:', 'postgresql:'].includes(db.protocol)
      && db.hostname === 'aws-2-us-east-1.pooler.supabase.com'
      && db.username === 'orchestrator_role.ewahsiuyrzsyatqaemer' && !!db.password
      && db.pathname === '/postgres' && db.port === '6543' && !db.hash && db.search === '?sslmode=verify-full';
  } catch { return false; }
}
