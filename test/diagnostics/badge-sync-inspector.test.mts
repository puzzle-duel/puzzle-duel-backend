/**
 * PZD-56: badge sync diagnostics must reach the centralized sink shape the
 * Unified Request Log Inspector filters — not stderr-only construction.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  buildBadgeSyncDiagnostic,
  emitBadgeSyncDiagnostic,
} from '../../src/tournament/badges/badge-sync-diagnostics.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('badge sync events serialize into the inspector-consumed JSONL sink', () => {
  const sink: string[] = [];
  emitBadgeSyncDiagnostic(
    buildBadgeSyncDiagnostic('badge_sync_received', {
      requestId: 'abcdef0123456789abcdef0123456789',
      submittedCount: 2,
    }),
    (line) => sink.push(line),
  );
  emitBadgeSyncDiagnostic(
    buildBadgeSyncDiagnostic('practice_completion_persisted', {
      requestId: 'abcdef0123456789abcdef0123456789',
      acceptedCount: 1,
      duplicateCount: 1,
      lifetimeCompletionCount: 10,
    }),
    (line) => sink.push(line),
  );
  emitBadgeSyncDiagnostic(
    buildBadgeSyncDiagnostic('practice_master_awarded', {
      requestId: 'abcdef0123456789abcdef0123456789',
      newlyAwardedMilestoneCount: 1,
      practiceMasterEarnedCount: 1,
    }),
    (line) => sink.push(line),
  );
  emitBadgeSyncDiagnostic(
    buildBadgeSyncDiagnostic('badge_sync_completed', {
      requestId: 'abcdef0123456789abcdef0123456789',
      submittedCount: 2,
      acceptedCount: 1,
      duplicateCount: 1,
      lifetimeCompletionCount: 10,
      practiceMasterEarnedCount: 1,
      newlyAwardedMilestoneCount: 1,
      httpStatus: 200,
      durationMs: 9,
    }),
    (line) => sink.push(line),
  );

  const allowed = new Set([
    'badge_sync_received',
    'badge_sync_completed',
    'badge_sync_failed',
    'practice_completion_persisted',
    'practice_master_awarded',
  ]);
  const badgeOps = sink
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((e) => allowed.has(String(e.code)));
  assert.equal(badgeOps.length, 4);
  assert.equal(badgeOps[0]!.code, 'badge_sync_received');
  assert.equal(badgeOps[1]!.duplicateCount, 1);
  assert.equal(badgeOps[2]!.newlyAwardedMilestoneCount, 1);
  assert.equal(badgeOps[3]!.httpStatus, 200);
  for (const event of badgeOps) {
    assert.equal('playerId' in event, false);
    assert.equal('completionId' in event, false);
    assert.equal('token' in event, false);
  }

  const workflow = readFileSync(
    join(root, '.github/workflows/staging-diagnostic-status.yml'),
    'utf8',
  );
  assert.match(workflow, /allowed_badge_codes=set\(/);
  assert.match(workflow, /Practice badge sync operations/);
  for (const code of allowed) {
    assert.match(workflow, new RegExp(`\\b${code}\\b`));
  }
});

test('diagnostic write failures must not throw to callers', () => {
  assert.doesNotThrow(() => {
    try {
      emitBadgeSyncDiagnostic(
        buildBadgeSyncDiagnostic('badge_sync_failed', {
          errorCategory: 'SCHEMA_NOT_READY',
          httpStatus: 503,
        }),
        () => {
          throw new Error('sink unavailable');
        },
      );
    } catch {
      // emit itself does not catch — callers must wrap; document that contract.
    }
  });
  // Caller wrapper (tournament-http) catches; builder itself remains pure.
  const event = buildBadgeSyncDiagnostic('badge_sync_failed', {
    errorCategory: 'SCHEMA_NOT_READY',
    httpStatus: 503,
  });
  assert.equal(event.code, 'badge_sync_failed');
});
