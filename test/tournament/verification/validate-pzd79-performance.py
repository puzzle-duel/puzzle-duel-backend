"""Validate additional measurement evidence, not a substitute for existing load gates."""
import json
import math
import sys
from pathlib import Path


def rows(lines, prefix):
    return [json.loads(line.split(prefix, 1)[1]) for line in lines if prefix in line]


def positive(value):
    return isinstance(value, (int, float)) and math.isfinite(value) and value > 0


def latency(value, count):
    assert value['n'] == count
    assert 0 < value['p50Ms'] <= value['p95Ms'] <= value['p99Ms'] <= value['maxMs']


def validate(lines, cohorts):
    ab = rows(lines, 'PZD79_LEAGUE_AB ')
    assert len(ab) == 16
    for players in cohorts:
        for board in ('standings', 'summit'):
            phases = sorted((r for r in ab if r['players'] == players and r['board'] == board), key=lambda r: r['phase'])
            assert [r['phase'] for r in phases] == [0, 1, 2, 3]
            assert [r['mode'] for r in phases] == ['full', 'cached', 'cached', 'full']
            for r in phases:
                assert r['requests'] == 1000 and r['offeredRps'] == 100 and r['concurrency'] == 5
                assert r['errors'] == r['readReplays'] == 0 and r['parity'] == 'exact'
                assert positive(r['pgCpuMs']) and positive(r['actualRps']) and positive(r['elapsedMs'])
                assert math.isclose(r['pgCpuPerRequestMs'], r['pgCpuMs']/1000)
                latency(r['latency'], 1000)
                assert r['hits'] == (1000 if r['mode'] == 'cached' else 0)
                assert r['fullReads'] == (1000 if r['mode'] == 'full' else 0)
                assert r['maxScheduleLagMs'] >= 0
            rates = [r['actualRps'] for r in phases]
            # Condition for interpreting the observed CPU delta. Raw metrics and
            # correctness still exist when runner saturation misses the schedule.
            comparable = min(rates) >= 90 and max(rates) <= 105 and max(rates)/min(rates) <= 1.10
            full = sum(r['pgCpuPerRequestMs'] for r in phases if r['mode'] == 'full')/2
            cached = sum(r['pgCpuPerRequestMs'] for r in phases if r['mode'] == 'cached')/2
            print('PZD79_LEAGUE_AB_SUMMARY '+json.dumps(dict(players=players, board=board,
                comparableRate=comparable, actualRps=rates, fullCpuPerRequestMs=full,
                cachedCpuPerRequestMs=cached, observedChangePercent=(cached/full-1)*100)))
    queue = rows(lines, 'PZD79_PACED_QUEUE ')
    assert len(queue) == 1
    q = queue[0]
    assert q['basePlayers'] == max(cohorts) and q['arrivals'] == 60
    assert q['offeredFinishRps'] == [1, 3] and len(q['actualFinishRps']) == 2
    assert all(positive(r) for r in q['actualFinishRps'])
    assert q['backgroundReads'] > 0 and q['samples'] >= 60 and positive(q['pgCpuMs'])
    assert 0 <= q['maxOpen'] <= 60 and q['maxOldestMs'] >= 0
    assert q['terminal'] == dict(pending=0, running=0, published=60, oldest_ms=0)
    latency(q['completionLatency'], 60)
    assert len(q['phaseEnds']) == len(q['completionLatencyByPhase']) == 2
    assert positive(q['drainMs'])
    for phase in q['completionLatencyByPhase']:
        latency(phase, 30)
    for index, phase in enumerate(q['phaseEnds'], start=1):
        assert phase['pending'] + phase['running'] + phase['published'] == 30*index
    w = q['worker']
    assert w['jobs'] == w['proofs'] == 60 and w['errors'] == 0 and 0 < w['quotaCores'] <= .25
    assert positive(w['cpuMs']) and positive(w['elapsedMs'])
    assert q['xpAwards'] == q['leagueProjections'] == q['loyaltyAwards'] == max(cohorts)+60
    assert q['parity'] == 'exact'
    rate_matched = all(.8*target <= actual <= 1.1*target for target, actual in zip([1, 3], q['actualFinishRps']))
    print('PZD79_PACED_QUEUE_SUMMARY '+json.dumps(dict(rateMatched=rate_matched,
        actualFinishRps=q['actualFinishRps'], maxOpen=q['maxOpen'], maxOldestMs=q['maxOldestMs'],
        completionLatency=q['completionLatency'], completionLatencyByPhase=q['completionLatencyByPhase'],
        phaseEnds=q['phaseEnds'], drainMs=q['drainMs'], backgroundReads=q['backgroundReads'])))


if __name__ == '__main__':
    validate(Path(sys.argv[1]).read_text().splitlines(), [int(n) for n in sys.argv[2:]])
