import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const node = process.execPath;

function run(env: NodeJS.ProcessEnv) {
  return spawnSync(node, [
    '--experimental-strip-types',
    'scripts/pzd61-backfill-public-identities.mts',
  ], { env, encoding: 'utf8' });
}

test('backfill script refuses without an explicit plan or apply token', () => {
  const result = run({ PATH: process.env.PATH });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /REFUSED/);
});

test('backfill script refuses production and staging URLs without the staging target', () => {
  for (const databaseUrl of [
    'postgres://localhost/pzd_prod',
    'postgres://localhost/postgres',
    'postgres://localhost/pzd_staging',
  ]) {
    const result = run({
      PATH: process.env.PATH,
      PZD_BACKFILL_CONFIRM: 'historical-public-identity-plan',
      PZD_BACKFILL_DATABASE_URL: databaseUrl,
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
  }
});

test('migration workflow accepts only exact release branches', () => {
  const text = readFileSync('.github/workflows/staging-db-migrations.yml', 'utf8');
  assert.equal(text.includes("github.ref == 'refs/heads/version/0.0.2'"), false);
  assert.match(text, /startsWith\(github\.ref, 'refs\/heads\/version\/'\)/);
  assert.match(text, /refs\/heads\/version\/\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
  assert.match(text, /environment: pzd-staging-migrations/);
  assert.match(text, /APPLY pzd_staging \$MIGRATION/);
  assert.match(text, /Production and main refs are refused/);
});
