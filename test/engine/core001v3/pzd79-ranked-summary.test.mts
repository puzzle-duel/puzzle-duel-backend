import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const tool = fileURLToPath(new URL('../../../tools/pzd79-ranked-summary.mts', import.meta.url));

function run(diverge: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'pzd79-summary-'));
  try {
    const rows = [];
    for (const difficulty of ['easy', 'medium', 'hard']) {
      for (const cohort of ['paired-seed-full-generator', 'paired-seed-common-start']) {
        for (let seed = 0; seed < 2; seed++) {
          for (const bot of ['random', 'greedy']) {
            const oldScore = bot === 'random' ? 300 : 600;
            const candidateScore = bot === 'random' ? 500 : seed === 0 ? 400 : 700;
            const game = (score: number, boardFingerprint: string) => ({
              status: 'completed', score, turns: 15, end: 'move_limit_reached', boardFingerprint,
            });
            rows.push({ difficulty, cohort, seed, bot, digest: 'a'.repeat(64),
              old: game(oldScore, 'old'),
              candidate: game(candidateScore, diverge && bot === 'greedy' && cohort === 'paired-seed-full-generator' ? 'wrong' : 'old'),
            });
          }
        }
      }
    }
    writeFileSync(join(dir, 'data.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
    return spawnSync(process.execPath, ['--experimental-strip-types', tool, dir, '2'], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('ranked fairness measures same-seed skill reversals without auto-approval', () => {
  const result = run(false);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.dataIntegrity, 'PASS');
  assert.equal(summary.rankedAcceptance, 'OWNER_REVIEW_REQUIRED');
  const skill = summary.pairedSkill['paired-seed-full-generator'].easy;
  assert.equal(skill.pairedCompleted, 2);
  assert.equal(skill.old.wins, 2);
  assert.equal(skill.candidate.wins, 1);
  assert.equal(skill.candidate.losses, 1);
  assert.equal(skill.oldWinToCandidateLoss, 1);
  assert.equal(skill.candidate.winRate, .5);
});

test('ranked fairness rejects different initial boards for the same seed and engine', () => {
  const result = run(true);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bot start diverged/);
});
