#!/usr/bin/env node
/**
 * Fail if backend mirrored ENG fixtures diverge from client canonical corpus.
 *
 * Usage:
 *   PZD_CLIENT_V4=<client>/docs/contracts/gameplay/v4 \
 *   node --experimental-strip-types tools/check-v4-fixture-drift.mts
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const backendRoot = join(here, '..');
const backendV4 = join(backendRoot, 'docs/contracts/gameplay/v4');
const clientV4 =
  process.env['PZD_CLIENT_V4'] ??
  join(
    backendRoot,
    '../../../puzzle-duel-client/.worktrees/feature-PZD-64-gameplay-2/docs/contracts/gameplay/v4',
  );

function shaFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function listJson(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
}

function compareDir(rel: string): string[] {
  const errors: string[] = [];
  const aDir = join(clientV4, rel);
  const bDir = join(backendV4, rel);
  const aFiles = new Set(listJson(aDir));
  const bFiles = new Set(listJson(bDir));
  for (const name of aFiles) {
    if (!bFiles.has(name)) {
      // Client-only fixtures are allowed for in-progress drafts, but mirrored
      // names that exist on both must match. Backend-only extras are errors.
      continue;
    }
    const aHash = shaFile(join(aDir, name));
    const bHash = shaFile(join(bDir, name));
    if (aHash !== bHash) {
      errors.push(`${rel}/${name} drift client=${aHash} backend=${bHash}`);
    }
  }
  for (const name of bFiles) {
    if (!aFiles.has(name)) {
      errors.push(`${rel}/${name} exists on backend only`);
    } else {
      // already compared
    }
  }
  return errors;
}

if (!existsSync(clientV4)) {
  console.error(`PZD_CLIENT_V4 missing: ${clientV4}`);
  process.exit(2);
}

const errors = [...compareDir('fixtures'), ...compareDir('invalid')];
if (errors.length > 0) {
  console.error('v4 fixture drift detected:');
  for (const err of errors) console.error(` - ${err}`);
  process.exit(1);
}
console.log('v4 fixture drift check PASS (mirrored files byte-identical)');
