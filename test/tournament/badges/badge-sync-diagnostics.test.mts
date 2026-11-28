/**
 * PZD-56: privacy-safe badge sync diagnostic sanitization.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBadgeSyncDiagnostic,
  emitBadgeSyncDiagnostic,
} from '../../../src/tournament/badges/badge-sync-diagnostics.mts';

describe('PZD-56 badge sync diagnostics', () => {
  it('keeps only allowlisted aggregate fields', () => {
    const event = buildBadgeSyncDiagnostic('badge_sync_failed', {
      requestId: '0123456789abcdef0123456789abcdef',
      submittedCount: 3,
      httpStatus: 503,
      durationMs: 42.6,
      errorCategory: 'SCHEMA_NOT_READY',
    });
    assert.equal(event.code, 'badge_sync_failed');
    assert.equal(event.errorCategory, 'SCHEMA_NOT_READY');
    assert.equal(event.durationMs, 43);
    assert.equal(event.httpStatus, 503);
  });

  it('drops unsafe error categories and malformed request ids', () => {
    const event = buildBadgeSyncDiagnostic('badge_sync_failed', {
      requestId: 'not-a-request-id',
      errorCategory: 'relation "player_practice_completion" does not exist',
      submittedCount: -1,
    });
    assert.equal(event.requestId, undefined);
    assert.equal(event.errorCategory, undefined);
    assert.equal(event.submittedCount, undefined);
  });

  it('serializes without player or completion identifiers', () => {
    const lines: string[] = [];
    emitBadgeSyncDiagnostic(
      buildBadgeSyncDiagnostic('practice_master_awarded', {
        newlyAwardedMilestoneCount: 1,
        practiceMasterEarnedCount: 2,
      }),
      (line) => lines.push(line),
    );
    assert.match(lines[0]!, /"code":"practice_master_awarded"/);
    assert.doesNotMatch(lines[0]!, /player|completionId|token/i);
  });
});
