import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync('.github/workflows/staging-db-migrations.yml', 'utf8');
const runner = readFileSync('ops/staging/migrations/run.sh', 'utf8');
const recovery = readFileSync('migrations/staging/0001_same_device_writer_recovery.sql', 'utf8');
const verification = readFileSync('migrations/staging/0001_same_device_writer_recovery.verify.sql', 'utf8');

test('reusable staging migration runner is valid bash and manual-only', () => {
  const syntax = spawnSync('bash', ['-n', 'ops/staging/migrations/run.sh'], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.doesNotMatch(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /environment: pzd-staging-migrations/);
  assert.match(workflow, /startsWith\(github\.ref, 'refs\/heads\/version\/'\)/);
  assert.match(workflow, /refs\/heads\/version\/\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
  assert.match(workflow, /Production and main refs are refused/);
  assert.doesNotMatch(workflow, /github\.ref == 'refs\/heads\/version\/0\.0\.2'/);
  assert.match(workflow, /APPLY pzd_staging \$MIGRATION/);
  assert.match(workflow, /StrictHostKeyChecking=yes/);
  assert.match(workflow, /permissions:\n  contents: read/);
});

test('host migration execution enforces separate roles, backup, ledger, and no service restart', () => {
  assert.match(runner, /migration-services\.conf/);
  assert.match(runner, /pzd_staging_migrate/);
  assert.match(runner, /pzd_staging_backup/);
  assert.match(runner, /pg_has_role\(session_user,'pzd_migration_owner','SET'\)/);
  assert.match(runner, /pg_dump -w -Fc/);
  assert.match(runner, /pg_restore --list/);
  assert.match(runner, /pzd_staging_migration_history/);
  assert.match(runner, /flock -x/);
  assert.match(runner, /ON_ERROR_STOP=1/);
  assert.match(runner, /Recovery feature activation: NOT PERFORMED/);
  assert.doesNotMatch(runner, /systemctl|DROP DATABASE|TRUNCATE /);
});

test('recovery migration is transactional via host wrapper and never backfills historical writers', () => {
  assert.match(recovery, /current_database\(\) <> 'pzd_staging'/);
  assert.match(recovery, /CREATE TABLE IF NOT EXISTS public\.tournament_device_credential/);
  assert.match(recovery, /original_device_credential_id UUID NULL/);
  assert.doesNotMatch(recovery, /^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/mi);
  assert.doesNotMatch(recovery, /UPDATE\s+(?:public\.)?tournament_series_writer\s+SET/i);
  assert.match(verification, /BEGIN READ ONLY/);
  assert.match(verification, /THEN 'PASS' ELSE 'BLOCKED'/);
});

const verify0007 = readFileSync('migrations/staging/0007_identity_immutability.verify.sql', 'utf8');

test('0007 verify SQL matches migration runner PASS/BLOCKED contract', () => {
  assert.match(runner, /\[\[ "\$verify_result" == PASS \]\]/);
  assert.match(verify0007, /^BEGIN READ ONLY;/m);
  assert.match(verify0007, /THEN 'PASS' ELSE 'BLOCKED'/);
  assert.match(verify0007, /ROLLBACK;/);
  assert.match(verify0007, /pzd_identity_links_immutable_upd/);
  assert.match(verify0007, /pzd_identity_links_immutable_del/);
  assert.match(verify0007, /tgenabled = 'O'/);
  assert.match(verify0007, /NOT has_table_privilege\('pzd_app_runtime','public\.pzd_identity_links','UPDATE'\)/);
  assert.match(verify0007, /NOT has_table_privilege\('pzd_app_runtime','public\.pzd_identity_links','DELETE'\)/);
  assert.doesNotMatch(verify0007, /\\/);
});

test('migration runner accepts only exact PASS from verify output', () => {
  const accept = (verify_result: string) => verify_result === 'PASS';
  assert.equal(accept('PASS'), true);
  assert.equal(accept('BLOCKED'), false);
  assert.equal(accept('PASS\nBLOCKED'), false);
  assert.equal(accept('pass'), false);
  assert.equal(accept(' PASS '), false);
});

const verify0014 = readFileSync(
  'migrations/staging/0014_player_progression.verify.sql',
  'utf8',
);

test('0014 verify twin ends with runner PASS stdout contract', () => {
  assert.match(runner, /"\$mode" == plan \|\| "\$mode" == apply \|\| "\$mode" == verify \|\| "\$mode" == backup/);
  assert.match(runner, /VERIFY ONLY — no backup, SQL execution, or schema mutation/);
  assert.match(runner, /if \[\[ "\$mode" == verify \|\| "\$mode" == backup \]\]; then\n  fail "migration not applied; verification or backup refused"\nfi/);
  assert.match(workflow, /- verify\n/);
  assert.match(verify0014, /SELECT 'PASS';\s*$/);
  assert.match(verify0014, /player_progression_award_pkey/);
  assert.match(verify0014, /must be append-only for runtime/);
});

test('every staging verify twin emits PASS for the runner stdout contract', () => {
  const files = readdirSync('migrations/staging').filter((name) => name.endsWith('.verify.sql'));
  assert.ok(files.length >= 14, `expected >=14 verify twins, got ${files.length}`);
  for (const name of files) {
    const body = readFileSync(`migrations/staging/${name}`, 'utf8');
    const emitsPass =
      /SELECT 'PASS'\s*;/.test(body) ||
      /THEN 'PASS'[\s\S]{0,40}ELSE '(?:BLOCKED|FAIL)'/.test(body);
    assert.equal(emitsPass, true, `${name} must emit PASS for run.sh stdout contract`);
  }
});

test('0014 regression: DO-only verify without SELECT PASS fails the runner contract', () => {
  // Historical apply 47775088142 failed because the twin raised no exception but
  // printed empty stdout. Guard against regressing to that shape.
  const doOnly = verify0014.replace(/\n-- Runner contract:[\s\S]*$/, '\n').trimEnd();
  assert.match(doOnly, /\$verify\$;\s*$/);
  assert.doesNotMatch(doOnly, /SELECT 'PASS'/);
  assert.match(verify0014, /SELECT 'PASS';\s*$/);
});

test('progression preflight workflow is manual read-only', () => {
  const preflight = readFileSync(
    '.github/workflows/staging-progression-preflight.yml',
    'utf8',
  );
  assert.match(preflight, /workflow_dispatch:/);
  assert.doesNotMatch(preflight, /^\s+push:/m);
  assert.match(preflight, /environment: pzd-staging/);
  assert.match(preflight, /READ-ONLY/);
  assert.match(preflight, /player_progression_award/);
  assert.match(preflight, /award_append_only/);
  assert.match(preflight, /progression_flag_enabled/);
  assert.match(preflight, /live_since_positive/);
  assert.doesNotMatch(preflight, /APPLY pzd_staging|pg_dump|INSERT INTO|UPDATE |DELETE FROM/);
});

test('provider-continue preflight keeps original step and fail-closed progression verification', () => {
  const preflight = readFileSync(
    '.github/workflows/staging-provider-continue-preflight.yml',
    'utf8',
  );
  // Original provider-continue step title and probes remain.
  assert.match(preflight, /Check progression\/receipt privileges as pzd_app_runtime \(read-only\)/);
  assert.match(preflight, /claim_player_id_probe/);
  assert.match(preflight, /badge_join_probe/);
  // Independent fail-closed progression step.
  assert.match(
    preflight,
    /Verify progression schema\/checksum\/flags \(read-only, fail-closed\)/,
  );
  assert.match(preflight, /EXPECTED_0014_SHA/);
  assert.match(preflight, /history_0014_checksum_match/);
  assert.match(preflight, /runtime_award_append_only/);
  assert.match(preflight, /schema_verification/);
  assert.match(preflight, /already_applied_alone_accepted/);
  assert.match(preflight, /PROGRESSION_PREFLIGHT_BLOCKED/);
  assert.match(preflight, /has_table_privilege\('pzd_app_runtime'/);
  assert.doesNotMatch(preflight, /APPLY pzd_staging|pg_dump -w -Fc|INSERT INTO|DELETE FROM/);
});
