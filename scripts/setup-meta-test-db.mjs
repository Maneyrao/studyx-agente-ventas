// Self-contained local PostgreSQL cluster, exclusively for the Meta test number.
// Never uses the shell DATABASE_URL, a shared Supabase project or an existing postgres service.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
const root = fileURLToPath(new URL('../', import.meta.url));
const home = path.join(root, '.local-evidence', 'meta-test-pg'),
  data = path.join(home, 'data');
const sock = path.join(
  os.tmpdir().length > 45 ? '/tmp' : os.tmpdir(),
  'sx-meta-' + createHash('sha256').update(root).digest('hex').slice(0, 10),
);
const port = process.env.META_TEST_PG_PORT || '55583',
  name = process.env.META_TEST_DB_NAME || 'studyx_whatsapp_preview';
if (!['55583', '55432', '55433', '55434', '55435'].includes(port)
  || !/^(studyx_whatsapp_preview|studyx_pilot_[a-z_]+)$/.test(name))
  throw new Error('Explicit disposable local database and approved loopback port required');
const bin =
  process.env.META_TEST_PG_BIN ||
  (fs.existsSync('/opt/homebrew/opt/postgresql@17/bin/initdb') ? '/opt/homebrew/opt/postgresql@17/bin' : '');
const tool = (n) => (bin ? path.join(bin, n) : n);
for (const dir of [home, sock]) {
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('Unsafe permissions on private Meta test directory');
}
const log = path.join(home, 'setup.log');
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--stop')) throw new Error('Expected no argument or --stop');
function run(n, args, env = {}, input) {
  const r = spawnSync(tool(n), args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C', LANG: 'C', ...env },
    input,
  });
  if (r.status !== 0) {
    fs.appendFileSync(log, (r.error?.message ?? r.stderr ?? '') + '\n', { mode: 0o600 });
    throw new Error('Failed ' + n + '; inspect .local-evidence/meta-test-pg/setup.log');
  }
  return r.stdout;
}
if (args[0] === '--stop') {
  if (fs.existsSync(path.join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  console.log('Base de prueba detenida.');
  process.exit(0);
}
const pgver = run('pg_config', ['--version']).trim();
if (
  !/^PostgreSQL (17|18|19)\./.test(pgver) ||
  !fs.existsSync(path.join(run('pg_config', ['--sharedir']).trim(), 'extension/vector.control'))
)
  throw new Error('PostgreSQL 17+ and pgvector are required. Set META_TEST_PG_BIN to the correct bin directory.');
const keyfile = path.join(home, 'admin.key'),
  runtime = path.join(home, 'database-url');
if (!fs.existsSync(keyfile))
  fs.writeFileSync(keyfile, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
if (!fs.existsSync(path.join(data, 'PG_VERSION')))
  run('initdb', [
    '-D',
    data,
    '-U',
    'postgres',
    '--pwfile',
    keyfile,
    '--auth=scram-sha-256',
    '--encoding=UTF8',
    '--locale=C',
  ]);
if (!fs.existsSync(path.join(data, 'postmaster.pid')))
  run('pg_ctl', [
    '-D',
    data,
    '-l',
    path.join(home, 'postgres.log'),
    '-o',
    `-h 127.0.0.1 -p ${port} -k "${sock}"`,
    '-w',
    'start',
  ]);
const env = {
  PGPASSWORD: fs.readFileSync(keyfile, 'utf8').trim(),
  PGCONNECT_TIMEOUT: '3',
  PGOPTIONS: '-c search_path=public,extensions',
};
const psql = (dbname, extra, input) =>
  run(
    'psql',
    ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', sock, '-p', port, '-U', 'postgres', '-d', dbname, ...extra],
    env,
    input,
  );
if (!psql('postgres', ['-c', `SELECT 1 FROM pg_database WHERE datname='${name}'`]).trim())
  psql('postgres', ['-c', `CREATE DATABASE ${name}`]);
psql(
  name,
  [],
  `DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF; END $$;
  CREATE SCHEMA IF NOT EXISTS meta_test_setup; CREATE TABLE IF NOT EXISTS meta_test_setup.applied(name text PRIMARY KEY);`,
);
const past = new Set(psql(name, ['-c', 'select name from meta_test_setup.applied']).trim().split('\n'));
const files = [
  'supabase/roles.sql',
  ...fs
    .readdirSync(path.join(root, 'supabase/migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => 'supabase/migrations/' + f),
  'supabase/seed.sql',
];
for (const file of files) {
  if (past.has(file)) continue;
  run(
    'psql',
    ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', sock, '-p', port, '-U', 'postgres', '-d', name, '-f', file],
    env,
  );
  psql(name, ['-c', `INSERT INTO meta_test_setup.applied VALUES ('${file}')`]);
}
if (name === 'studyx_whatsapp_preview') {
  for (const f of ['meta-test-queue', 'meta-test-delivery', 'meta-test-catalog'])
    psql(name, ['-f', 'scripts/sql/' + f + '.sql']);
}
const markerFile=path.join(home,`database-marker-${name}`);
if (!fs.existsSync(markerFile)) fs.writeFileSync(markerFile,randomUUID()+'\n',{flag:'wx',mode:0o600});
const marker=fs.readFileSync(markerFile,'utf8').trim();
if (!/^[0-9a-f-]{36}$/i.test(marker)) throw new Error('Invalid local database marker');
psql(name,[],`CREATE TABLE IF NOT EXISTS meta_test_setup.identity(database_name text PRIMARY KEY,marker uuid NOT NULL,synthetic_credentials boolean NOT NULL CHECK(synthetic_credentials));
  INSERT INTO meta_test_setup.identity VALUES(current_database(),'${marker}',true) ON CONFLICT(database_name) DO NOTHING;
  GRANT USAGE ON SCHEMA meta_test_setup TO orchestrator_role;
  GRANT SELECT ON meta_test_setup.identity TO orchestrator_role;`);
const appKey = fs.existsSync(runtime)
  ? new URL(fs.readFileSync(runtime, 'utf8').trim()).password
  : randomBytes(32).toString('hex');
if (!/^[a-f0-9]{64}$/i.test(appKey)) throw new Error('Local synthetic application credential required');
if (psql(name,['-c',`SELECT marker='${marker}'::uuid FROM meta_test_setup.identity WHERE database_name=current_database()`]).trim()!=='t')
  throw new Error('Local database marker mismatch');
psql(name, [], `ALTER ROLE orchestrator_role LOGIN PASSWORD '${appKey}';`);
fs.writeFileSync(runtime, `postgresql://orchestrator_role:${appKey}@127.0.0.1:${port}/${name}\n`, { mode: 0o600 });
console.log('Base local preparada para el número de prueba. No se conectó a Meta.');
