import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ControllableClock } from '../../../src/tournament/ingress/clock.mts';
import { MemoryAdmissionJournal } from '../../../src/tournament/ingress/journal.mts';
import { MemorySeriesFenceStore } from '../../../src/tournament/ingress/series-fence.mts';
import { SeriesCommandArbiter } from '../../../src/tournament/ingress/arbiter.mts';
import {
  applyThinkingExtension,
  idleDeadlineFrom,
  isTimely,
  type SeriesFenceState,
} from '../../../src/tournament/ingress/types.mts';
import { T0, baseFence, fixedMoveEffect } from './test-helpers.mts';

function seed(
  fence: MemorySeriesFenceStore,
  overrides: Partial<SeriesFenceState> = {},
): Promise<void> {
  return fence.put(baseFence('s1', overrides));
}

describe('PZD-38 Gate A — deadline boundaries', () => {
  it('P38-03: deadline−1ms eligible; equality expired; +1ms expired', () => {
    const deadline = idleDeadlineFrom(T0, 300);
    assert.equal(deadline.toISOString(), '2026-11-16T12:05:00.000Z');

    const minus1 = new Date(deadline.getTime() - 1);
    const exact = new Date(deadline.getTime());
    const plus1 = new Date(deadline.getTime() + 1);

    assert.equal(isTimely(minus1, deadline), true);
    assert.equal(isTimely(exact, deadline), false);
    assert.equal(isTimely(plus1, deadline), false);
  });

  it('thinking extension only when remaining idle in (0, 60s]', () => {
    const idle = new Date(T0.getTime() + 30_000);
    const remainingOk = 30_000;
    const extended = applyThinkingExtension(idle, remainingOk, null);
    assert.ok(extended);
    assert.equal(extended!.getTime(), idle.getTime() + 60_000);

    assert.equal(applyThinkingExtension(idle, 0, null), null);
    assert.equal(applyThinkingExtension(idle, 60_001, null), null);
  });

  it('P1-02: applyThinkingExtension caps at hard cutoff and rejects outside window', () => {
    const idle = new Date(T0.getTime() + 30_000);
    const hard = new Date(idle.getTime() + 30_000); // 30s after idle
    const capped = applyThinkingExtension(idle, 30_000, hard);
    assert.ok(capped);
    assert.equal(capped!.getTime(), hard.getTime());

    assert.equal(applyThinkingExtension(idle, 60_000, hard)?.getTime(), hard.getTime());
    assert.equal(applyThinkingExtension(idle, 60_001, hard), null);
    // remaining=1 is eligible, but +60s still exceeds hard → capped
    assert.equal(applyThinkingExtension(idle, 1, hard)?.getTime(), hard.getTime());
    assert.equal(applyThinkingExtension(idle, 0, hard), null);
    // Without hard cutoff, remaining=1 extends fully.
    assert.equal(
      applyThinkingExtension(idle, 1, null)?.getTime(),
      idle.getTime() + 60_000,
    );
  });

  it('predeadline admit + postdeadline adjudication still eligible', async () => {
    const clock = new ControllableClock(T0);
    const journal = new MemoryAdmissionJournal({ clock });
    const fence = new MemorySeriesFenceStore();
    const idleDeadlineAt = idleDeadlineFrom(T0, 300);
    await seed(fence, { idleDeadlineAt });
    const arbiter = new SeriesCommandArbiter(journal, fence, {
      resolveMoveEffect: fixedMoveEffect(10),
      clock,
    });

    clock.set(new Date(idleDeadlineAt.getTime() - 1));

    const result = await arbiter.admitAndEvaluate(
      {
        seriesKey: 's1',
        playerId: 'p1',
        commandType: 'move',
        idempotencyKey: 'k1',
        payloadHash: 'h1',
        expectedBoardRevision: 0,
        writerGeneration: 1,
      },
      {
        afterAdmit: async () => {
          clock.set(new Date(idleDeadlineAt.getTime() + 5_000));
        },
      },
    );

    assert.equal(result.decision, 'apply');
    if (result.decision === 'apply') {
      assert.equal(
        result.command.trustedReceivedAt.getTime(),
        idleDeadlineAt.getTime() - 1,
      );
      assert.equal(result.state.score, 10);
      assert.equal(result.state.boardRevision, 1);
    }
  });

  it('soft idle equality still admits while hard cutoff remains open', async () => {
    const clock = new ControllableClock(T0);
    const journal = new MemoryAdmissionJournal({ clock });
    const fence = new MemorySeriesFenceStore();
    const idleDeadlineAt = idleDeadlineFrom(T0, 300);
    await seed(fence, { idleDeadlineAt });
    const arbiter = new SeriesCommandArbiter(journal, fence, {
      resolveMoveEffect: fixedMoveEffect(1),
      clock,
    });
    clock.set(idleDeadlineAt);

    const result = await arbiter.admitAndEvaluate({
      seriesKey: 's1',
      playerId: 'p1',
      commandType: 'move',
      idempotencyKey: 'k-eq',
      payloadHash: 'h',
      expectedBoardRevision: 0,
      writerGeneration: 1,
    });

    assert.equal(result.decision, 'apply');
    if (result.decision === 'apply') {
      assert.ok(result.state.idleDeadlineAt.getTime() > idleDeadlineAt.getTime());
    }
  });

  it('hard cutoff equality rejects command admission', async () => {
    const clock = new ControllableClock(T0);
    const journal = new MemoryAdmissionJournal({ clock });
    const fence = new MemorySeriesFenceStore();
    const hardCutoffAt = idleDeadlineFrom(T0, 300);
    await seed(fence, {
      idleDeadlineAt: new Date(hardCutoffAt.getTime() + 60_000),
      hardCutoffAt,
    });
    const arbiter = new SeriesCommandArbiter(journal, fence, {
      resolveMoveEffect: fixedMoveEffect(1),
      clock,
    });
    clock.set(hardCutoffAt);

    const result = await arbiter.admitAndEvaluate({
      seriesKey: 's1',
      playerId: 'p1',
      commandType: 'move',
      idempotencyKey: 'k-hard-eq',
      payloadHash: 'h',
      expectedBoardRevision: 0,
      writerGeneration: 1,
    });

    assert.equal(result.decision, 'reject');
    if (result.decision === 'reject') {
      assert.equal(result.reason, 'HARD_CUTOFF_EXPIRED');
    }
  });

  it('clientDeclaredAt is ignored for eligibility', async () => {
    const clock = new ControllableClock(new Date(T0.getTime() + 301_000));
    const journal = new MemoryAdmissionJournal({ clock });
    const fence = new MemorySeriesFenceStore();
    const idleDeadlineAt = idleDeadlineFrom(T0, 300);
    const hardCutoffAt = new Date(T0.getTime() + 60_000);
    await seed(fence, { idleDeadlineAt, hardCutoffAt });
    const arbiter = new SeriesCommandArbiter(journal, fence, {
      resolveMoveEffect: fixedMoveEffect(1),
      clock,
    });

    const result = await arbiter.admitAndEvaluate({
      seriesKey: 's1',
      playerId: 'p1',
      commandType: 'move',
      idempotencyKey: 'spoof',
      payloadHash: 'h',
      clientDeclaredAt: new Date(T0.getTime() + 1),
      expectedBoardRevision: 0,
      writerGeneration: 1,
    });

    // Server clock is past hard cutoff; clientDeclaredAt cannot reopen play.
    assert.equal(result.decision, 'reject');
    if (result.decision === 'reject') {
      assert.equal(result.reason, 'HARD_CUTOFF_EXPIRED');
    }
  });
});
