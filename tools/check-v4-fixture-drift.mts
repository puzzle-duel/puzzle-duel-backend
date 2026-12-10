#!/usr/bin/env node
/**
 * Fail closed if backend mirrored ENG fixtures diverge from client canonical corpus,
 * or if the companion client checkout / fixture tree is missing.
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
  if (!existsSync(aDir)) {
    errors.push(`client ${rel}/ missing at ${aDir}`);
    return errors;
  }
  if (!existsSync(bDir)) {
    errors.push(`backend ${rel}/ missing at ${bDir}`);
    return errors;
  }
  const aFiles = new Set(listJson(aDir));
  const bFiles = new Set(listJson(bDir));
  if (aFiles.size === 0) {
    errors.push(`client ${rel}/ has zero JSON fixtures`);
  }
  if (bFiles.size === 0) {
    errors.push(`backend ${rel}/ has zero JSON fixtures`);
  }
  for (const name of aFiles) {
    if (!bFiles.has(name)) {
      errors.push(`${rel}/${name} exists on client only (backend mirror required)`);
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
    }
  }
  return errors;
}

if (!existsSync(clientV4)) {
  console.error(`PZD_CLIENT_V4 missing (fail closed): ${clientV4}`);
  process.exit(2);
}

const errors = [...compareDir('fixtures'), ...compareDir('invalid')];
if (errors.length > 0) {
  console.error('v4 fixture drift detected:');
  for (const err of errors) console.error(` - ${err}`);
  process.exit(1);
}
console.log('v4 fixture drift check PASS (mirrored files byte-identical)');
