import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve('.');
const gate = 'ops/staging/migrations/verify-deploy-readiness.sh';
const manifest = 'ops/staging/migrations/required-for-deploy.txt';
const prerequisite = '0019_wombo_completion';
const migration = '0020_wombo_final_replay_fence';
const extended = '0021_wombo_extended_replay_fence';
const requiredMigrations = [
  prerequisite, migration, extended,
  '0022_tournament_verification_queue',
  '0023_tournament_verification_worker_grants',
  '0024_tournament_verification_protocol',
  '0025_wombo_durable_verification',
  '0026_league_indexed_hot_path',
  '0027_wombo_upload_capacity',
  '0028_ranked_queue_admission',
  '0029_league_evidence_revision',
] as const;
const sql = `migrations/staging/${migration}.sql`;
const verify = `migrations/staging/${migration}.verify.sql`;
const canonical = readFileSync('.github/workflows/staging-cd.yml', 'utf8');
const sha = 'a'.repeat(40);
const ref = 'refs/heads/version/0.0.10';
const repo = 'puzzle-duel/puzzle-duel-backend';

test('staging deployment depends on successful fresh live migration verification', () => {
  const readiness = canonical.split('\n  migration-readiness:\n')[1]!.split('\n  deploy:\n')[0]!;
  const deploy = canonical.split('\n  deploy:\n')[1]!;
  assert.match(canonical, /types: \[opened, synchronize, reopened, edited\]/);
  assert.match(readiness, /needs: verify/);
  assert.match(readiness, /environment: pzd-staging-migrations/);
  assert.match(readiness, /github\.run_attempt == 1/);
  assert.match(readiness, /inputs\.confirmation == 'DEPLOY VERIFIED PZD STAGING'/);
  assert.match(readiness, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(readiness, /verify-deploy-readiness\.sh/);
  assert.doesNotMatch(readiness, /PZD_STAGING_SSH_PRIVATE_KEY|continue-on-error|always\(\)/);
  assert.match(deploy, /needs: \[verify, migration-readiness\]/);
  assert.match(deploy, /needs\.verify\.result == 'success'/);
  assert.match(deploy, /needs\.migration-readiness\.result == 'success'/);
  assert.match(deploy, /github\.run_attempt == 1/);
  assert.match(deploy, /inputs\.confirmation == 'DEPLOY VERIFIED PZD STAGING'/);
  assert.match(deploy, /environment: pzd-staging\n/);
  assert.match(deploy, /gh api "repos\/\$GITHUB_REPOSITORY\/git\/ref\/heads\//);
  assert.doesNotMatch(deploy, /PZD_MIGRATION_SSH_PRIVATE_KEY|continue-on-error|always\(\)/);
  assert.match(canonical, /node --experimental-strip-types --test test\/staging\/staging-deploy-migration-gate\.test\.mts/);
});

test('required migration is additive, staging-only and verifies valid unique index in a read-only transaction', () => {
  assert.deepEqual(readFileSync(manifest, 'utf8').trim().split('\n'), requiredMigrations);
  for (const id of requiredMigrations) {
    const apply = readFileSync(`migrations/staging/${id}.sql`, 'utf8');
    const check = readFileSync(`migrations/staging/${id}.verify.sql`, 'utf8');
    assert.match(apply, /pzd_staging/);
    assert.match(check, /^BEGIN READ ONLY;/);
    assert.match(check, /SELECT 'PASS';\s*ROLLBACK;\s*$/);
  }
  const prerequisiteTwin = readFileSync(`migrations/staging/${prerequisite}.verify.sql`, 'utf8');
  assert.match(prerequisiteTwin, /^BEGIN READ ONLY;/);
  assert.match(prerequisiteTwin, /i\.indisunique AND i\.indisvalid AND i\.indisready/);
  assert.match(prerequisiteTwin, /wombo_completion runtime append-only grants/);
  assert.match(readFileSync(sql, 'utf8'), /CREATE UNIQUE INDEX IF NOT EXISTS/);
  const twin = readFileSync(verify, 'utf8');
  assert.match(twin, /^BEGIN READ ONLY;/);
  assert.match(twin, /current_database\(\) <> 'pzd_staging'/);
  assert.match(twin, /i\.indisunique AND i\.indisvalid AND i\.indisready/);
  assert.match(twin, /SELECT 'PASS';\s*ROLLBACK;\s*$/);
  const extendedSql = readFileSync(`migrations/staging/${extended}.sql`, 'utf8');
  assert.match(extendedSql, /CREATE UNIQUE INDEX IF NOT EXISTS/);
  assert.match(extendedSql, /core-001\.wombo\.v5/);
  const extendedTwin = readFileSync(`migrations/staging/${extended}.verify.sql`, 'utf8');
  assert.match(extendedTwin, /^BEGIN READ ONLY;/);
  assert.match(extendedTwin, /i\.indisunique AND i\.indisvalid AND i\.indisready/);
  assert.match(extendedTwin, /SELECT 'PASS';\s*ROLLBACK;\s*$/);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pzd-deploy-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of [gate, manifest,
    ...requiredMigrations.flatMap(id => [`migrations/staging/${id}.sql`, `migrations/staging/${id}.verify.sql`]),
    'ops/staging/migrations/run.sh', 'ops/staging/migrations/validate-sql.py']) {
    const dest = join(dir, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(root, file), dest);
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const trace = join(dir, 'trace');
  const summary = join(dir, 'summary');
  const fakeGit = '#!/usr/bin/env bash\nprintf "%s\\n" "$PZD_TEST_CHECKOUT_SHA"\n';
  const fakeSsh = [
    '#!/usr/bin/env bash',
    'printf "ssh %s\\n" "$*" >> "$PZD_TEST_TRACE"',
    'case "$*" in',
    '  *runner.sh*)',
    '    case "$*" in',
    ...requiredMigrations.map(id => `      *${id}*) id=${id};;`),
    '      *) exit 2;;',
    '    esac',
    '    if [[ "${PZD_TEST_OVERRIDE_ID:-}" == "$id" ]]; then',
    '      printf "%s\\n" "$PZD_TEST_REMOTE_OUTPUT"; exit "$PZD_TEST_REMOTE_STATUS"',
    '    fi',
    '    if [[ "$*" == *"\x27backup\x27"* ]]; then',
    '      if [[ "${PZD_TEST_BACKUP_FAIL:-}" == 1 ]]; then exit 1; fi',
    '      printf "Post-migration verification: PASS\\nOn-host backup archive and checksum: CREATED and ARCHIVE LIST VALID\\nStaging pre-deploy backup: PASS\\n"; exit 0',
    '    fi',
    '    printf "Migration %s: ALREADY APPLIED (checksum matches)\\nPost-migration verification: PASS\\n" "$id";;',

    'esac',
  ].join('\n') + '\n';
  const fakeScp = '#!/usr/bin/env bash\nprintf "scp %s\\n" "$*" >> "$PZD_TEST_TRACE"\n';
  for (const [name, content] of Object.entries({ git: fakeGit, ssh: fakeSsh, scp: fakeScp })) {
    const dest = join(bin, name);
    writeFileSync(dest, content);
    chmodSync(dest, 0o755);
  }
  const env = {
    PATH: bin + ':' + process.env.PATH,
    GITHUB_REPOSITORY: repo,
    GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/staging-cd.yml@${ref}`,
    GITHUB_SHA: sha,
    GITHUB_EVENT_NAME: 'push',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '12345',
    GITHUB_STEP_SUMMARY: summary,
    PZD_MIGRATION_HOST: 'staging.example.invalid',
    PZD_MIGRATION_USER: 'migration-test',
    PZD_TEST_TRACE: trace,
    PZD_TEST_CHECKOUT_SHA: sha,
    PZD_TEST_REMOTE_OUTPUT: '',
    PZD_TEST_OVERRIDE_ID: '',
    PZD_TEST_REMOTE_STATUS: '0',
  };
  function run(overrides: Record<string, string> = {}) {
    rmSync(trace, { force: true });
    rmSync(summary, { force: true });
    return spawnSync('bash', [gate], {
      cwd: dir,
      env: { ...env, ...overrides },
      encoding: 'utf8',
    });
  }
  return { dir, trace, summary, run };
}

test('readiness verifies exact reviewed checksum with pinned SSH, never applies or deploys', (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Staging deployment migration readiness: PASS/);
  const trace = readFileSync(f.trace, 'utf8');
  let previous = -1;
  const summary = readFileSync(f.summary, 'utf8');
  for (const id of requiredMigrations) {
    const digest = createHash('sha256').update(readFileSync(`migrations/staging/${id}.sql`)).digest('hex');
    const position = trace.indexOf(`'verify' '${id}' '${digest}' '12345-1${id.slice(0,4)}'`);
    assert.ok(position > previous, `missing or out of order: ${id}`);
    assert.ok(summary.includes(digest), `missing checksum evidence: ${id}`);
    previous = position;
  }
  assert.ok(trace.indexOf(`'backup' '${requiredMigrations.at(-1)}'`) > previous);
  assert.match(result.stdout, /Staging pre-deploy backup: PASS/);
  assert.match(trace, /StrictHostKeyChecking=yes/);
  assert.doesNotMatch(trace, /'apply'|'plan'|systemctl|pg_dump|deploy-remote\.sh/);
  assert.ok(readFileSync(f.summary, 'utf8').includes(sha));
});

test('missing history, checksum drift, invalid index, transport failure and false success all block deploy', (t) => {
  const f = fixture(t);
  for (const [output, status] of [
    ['History: NOT APPLIED\nBLOCKED: migration not applied; verify refused', '1'],
    ['BLOCKED: migration ID already applied with a different checksum', '1'],
    ['BLOCKED: post-migration verification failed', '1'],
    ['', '255'],
    ['History: NOT APPLIED', '0'],
    [`Migration ${migration}: ALREADY APPLIED (checksum matches)`, '0'],
    ['Post-migration verification: PASS', '0'],
  ]) {
    for (const id of requiredMigrations) {
      const result = f.run({ PZD_TEST_OVERRIDE_ID: id, PZD_TEST_REMOTE_OUTPUT: output!, PZD_TEST_REMOTE_STATUS: status! });
      assert.notEqual(result.status, 0, output);
      assert.doesNotMatch(result.stdout, /Staging deployment migration readiness: PASS/);
      if (id === prerequisite) {
        assert.equal(existsSync(f.summary), false);
        assert.doesNotMatch(readFileSync(f.trace, 'utf8'), /'verify' '0020_wombo_final_replay_fence'/);
      }
    }
  }
});

test('nonrelease, PR, wrong workflow, stale SHA, rerun and unconfirmed dispatch stop before SSH', (t) => {
  const f = fixture(t);
  const rejectedContexts: Record<string, string>[] = [
    { GITHUB_REF: 'refs/heads/main' },
    { GITHUB_REF: 'refs/heads/version/0.0.10-test' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_WORKFLOW_REF: 'wrong-workflow' },
    { PZD_TEST_CHECKOUT_SHA: 'b'.repeat(40) },
    { GITHUB_RUN_ATTEMPT: '2' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_REPOSITORY: 'fork/backend' },
    { PZD_MIGRATION_HOST: '' },
  ];
  for (const change of rejectedContexts) {
    const result = f.run(change);
    assert.notEqual(result.status, 0, JSON.stringify(change));
    assert.equal(existsSync(f.trace), false);
  }
  const allowed = f.run({
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    PZD_DEPLOY_CONFIRMATION: 'DEPLOY VERIFIED PZD STAGING',
  });
  assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
});

test('empty, malformed, duplicate-number or missing migration requirements fail before SSH', (t) => {
  const f = fixture(t);
  const file = join(f.dir, manifest);
  for (const body of ['', '../outside\n', `${migration}\n0020_duplicate\n`, `${migration}\n${prerequisite}\n`, '9999_missing\n']) {
    writeFileSync(file, body);
    const result = f.run();
    assert.notEqual(result.status, 0, body);
    assert.equal(existsSync(f.trace), false);
  }
});

test('a missing staging backup blocks deployment even after all migration checks pass', (t) => {
  const f = fixture(t);
  const result = f.run({PZD_TEST_BACKUP_FAIL:'1'});
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /Staging deployment migration readiness: PASS/);
});
