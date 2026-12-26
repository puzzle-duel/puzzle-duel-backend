import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const deploy = read('ops/staging/deploy-remote.sh');
const probe = deploy.split('# PZD-79 Wombo replay readiness probe (begin)\n')[1]
  ?.split('# PZD-79 Wombo replay readiness probe (end)')[0];
assert.ok(probe);

test('Caddy allows the exact Wombo replay path but not a Wombo wildcard', () => {
  const routeLine = read('ops/staging/Caddyfile.example').split('\n')
    .find((line) => line.trimStart().startsWith('path '));
  assert.ok(routeLine);
  const paths = routeLine.trim().split(/\s+/);
  assert.equal(paths.filter((path) => path === '/v1/wombo/replay').length, 1);
  assert.deepEqual(paths.filter((path) => path.startsWith('/v1/wombo/')), ['/v1/wombo/replay']);
});

test('Inspector recognizes the existing safe replay route category', () => {
  const allowed = read('.github/workflows/staging-diagnostic-status.yml')
    .match(/allowed_routes=set\('([^']+)'\.split\(\)\)/);
  const allowedRoutes = allowed?.[1];
  assert.ok(allowedRoutes);
  assert.equal(allowedRoutes.split(' ').filter((route) => route === 'wombo_replay').length, 1);
  assert.match(read('src/diagnostics/http-correlation.mts'),
    /if \(path === '\/v1\/wombo\/replay'\) return 'wombo_replay';/);
});

test('deploy verification includes Wombo contract and probe before healthy marker', () => {
  assert.match(read('.github/workflows/staging-cd.yml'), /test\/staging\/staging-wombo-deploy-contract\.test\.mts/);
  assert.ok(deploy.indexOf('# PZD-79 Wombo replay readiness probe (end)') <
    deploy.indexOf('echo "PZD staging deployment healthy: $sha"'));
});

const stub = [
  'set -euo pipefail',
  'public_origin=https://staging.example.invalid/',
  'rollback_release() { echo "$2" >&2; exit "$1"; }',
  'curl() {',
  '  local endpoint="" verb="" payload=""',
  '  while (( $# )); do',
  '    case "$1" in',
  '      -X) verb="$2"; shift 2;;',
  '      -d) payload="$2"; shift 2;;',
  '      -H) [[ "$2" == "content-type: application/json" ]] || exit 90; shift 2;;',
  '      -k|--insecure) exit 90;;',
  '      http://*|https://*) endpoint="$1"; shift;;',
  '      *) shift;;',
  '    esac',
  '  done',
  '  [[ "$verb" == POST && "$payload" == "{}" ]] || exit 90',
  '  case "$endpoint" in',
  '    http://127.0.0.1:8787/v1/wombo/replay) printf "%s" "$INTERNAL";;',
  '    https://staging.example.invalid/v1/wombo/replay) printf "%s" "$EXTERNAL";;',
  '    *) exit 90;;',
  '  esac',
  '}',
].join('\n');

for (const [internal, external, expected] of [
  ['401', '401', 0],
  ['404', '401', 15],
  ['401', '404', 16],
  ['401', '503', 16],
  ['000', '401', 15],
] as const) {
  test(`deployment probe: ${internal}/${external} -> ${expected}`, () => {
    const result = spawnSync('bash', ['-c', stub + '\n' + probe],
      { encoding: 'utf8', env: { ...process.env, INTERNAL: internal, EXTERNAL: external } });
    assert.equal(result.status, expected, result.stderr);
  });
}
