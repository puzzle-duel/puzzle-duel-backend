import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { LeagueLoadPacer } from '../verification/league-load-pacing.mts';
import { leagueEvidenceCacheMetrics, withFullLeagueEvidenceBenchmark } from '../../../src/tournament/league/league-evidence-cache.mts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequestPerformance, withRequestPerformance, finishRequestPerformance } from '../../../src/diagnostics/request-performance.mts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import pg from 'pg';
import { ControllableClock, SystemUtcClock } from '../../../src/tournament/ingress/clock.mts';
import { PostgresAdmissionJournal } from '../../../src/tournament/ingress/postgres-journal.mts';
import { PostgresSeriesFenceStore, lockWeeklySettlement, lockSeriesForTransaction } from '../../../src/tournament/ingress/series-fence.mts';
import { PinnedRs256JwtVerifier } from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import { PostgresVerifiedIdentitySessionStore } from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import { PostgresSeriesWriterStore } from '../../../src/tournament/auth/series-writer-binding.mts';
import { createTournamentHttpHandler } from '../../../src/tournament/auth/tournament-http.mts';
import { explicitTestRankedHttpGateConfig } from '../../../src/tournament/auth/ranked-feature-gate.mts';
import { AtomicDailyClaimBootstrap } from '../../../src/tournament/claims/atomic-claim-bootstrap.mts';
import {
  digestManifestPayload,
  PinnedManifestRegistry,
} from '../../../src/tournament/claims/pinned-manifest-registry.mts';
import {
  TrustedGameplayService,
  PostgresTrustedChallengeStore,
  PostgresAcceptedMoveLedger,
  PostgresAuthoritativeSnapshotStore,
  PostgresTrustedUnitOfWork,
} from '../../../src/tournament/adjudication/index.mts';
import { AtomicDeviceHandoffUnitOfWork } from '../../../src/tournament/adjudication/atomic-device-handoff.mts';
import type { SessionAuthorizationGateway } from '../../../src/tournament/auth/session-authorization-gateway.mts';
import { applyMigrations, loadMigrationFiles, assertMigrationStartupReady, assertCertificateMigrationCandidateReady, assertRotationMigrationCandidateReady, parseMigration, MigrationRefusal } from '../../../src/tournament/migrations/f2-migrator.mts';
import { publishCelestialManifest,loadCelestialEnginesForProof } from '../../../src/tournament/uat/celestial-manifest-store.mts';
import { parseStored } from '../../../src/tournament/uat/postgres-utc-daily-manifests.mts';
import { loadBoundCelestialEngine } from '../../../src/tournament/adjudication/celestial-plan-binding.mts';
import { replayRanked, applyRankedMove, parseRankedInitial, rankedHash } from '../../../src/tournament/ruleset/ranked-ruleset.mts';
import { CELESTIAL_RANKED_RULES, CELESTIAL_RANKED_GENERATOR, FINAL_CELESTIAL_RANKED_RULES, FINAL_CELESTIAL_RANKED_GENERATOR } from '../../../src/engine/dynamic-fun/celestial-ranked.mts';
import { F2CRankingService, formatUtcDate } from '../../../src/tournament/results/f2c-rankings.mts';
import { utcWeekMondayMs } from '../../../src/tournament/claims/hard-cutoff.mts';
import { loadPersonalRecordsSnapshot } from '../../../src/tournament/results/player-personal-records.mts';
import { F2BPublicationService } from '../../../src/tournament/results/f2b-publication.mts';
import { enqueueCommittedVerificationCandidate } from '../../../src/tournament/verification/committed-evidence.mts';
import { claimVerification } from '../../../src/tournament/verification/verification-queue.mts';
import { drainCertifiedBadgeProjectionCandidate } from '../../../src/tournament/verification/certified-badge-recovery-candidate.mts';
import { assertEvidenceQueryParityCandidate, issuePrototypeCertificate, verifyPrototypeCertificate, verifyPrototypeCertificates, verifiedEvidenceDigests, persistVerifiedCertificateCandidate, readVerifiedCertificateBatchCandidate, persistRotatedCertificateCandidate, readRotatedCertificateBatchCandidate, CertifiedResultAuthorityCandidate } from '../../../src/tournament/results/verified-evidence-certificate.mts';
import { CertificateKeyPolicy, type CertificateKeyConfig } from '../../../src/tournament/results/certificate-key-policy.mts';
import { backfillCertificateBatchCandidate, auditCertificateCoverageCandidate } from '../../../src/tournament/results/certificate-backfill-candidate.mts';
import { resolveActiveSubgameOrdinal } from '../../../src/tournament/claims/active-ordinal.mts';
import { runOfficialSeriesLiveRecoveryBatch } from '../../../src/tournament/progression/progression-live-recovery.mts';
import { awardOfficialSeriesXp, progressionAwardWireForOfficialSeries } from '../../../src/tournament/progression/progression-awards.mts';
import { reconcileLoyaltyAndUnstoppable } from '../../../src/tournament/badges/badge-evaluators.mts';
import { readLeagueStandings, readLeagueSummit } from '../../../src/tournament/league/league-store.mts';
import { bootstrapInitialLeagueSeason } from '../../../src/tournament/league/league-activation.mts';
import { drainLeagueProjectionOutbox,weekLeagueProjectionComplete,writeVerifiedLeagueProjection } from '../../../src/tournament/league/league-store.mts';

// Disposable CI database counters. Shared DB activity is not exclusive
// service CPU; lock samples are point-in-time, not cumulative wait duration.
async function pgLoadSample(pool:pg.Pool){
  const result=await pool.query(`SELECT xact_commit::text,xact_rollback::text,
    blks_read::text,blks_hit::text,temp_bytes::text,deadlocks::text,
    (SELECT count(*)::int FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock') AS lock_waiters
    FROM pg_stat_database WHERE datname=current_database()`);
  assert.equal(result.rows.length,1);
  return result.rows[0];
}

// CI's postgres service is an isolated Docker container. Its cgroup CPU is
// distinct from Node HTTP/test and verification-worker process CPU.
async function pgContainerCpuUsec():Promise<number|null>{
  const container=process.env.PZD79_PG_CONTAINER_ID;
  if(!container)return null;
  assert.match(container,/^[a-f0-9]{12,64}$/);
  const {stdout}=await promisify(execFile)('docker',['exec',container,'cat','/sys/fs/cgroup/cpu.stat'],
    {timeout:10_000,maxBuffer:4096});
  const match=/^usage_usec (\d+)$/m.exec(stdout);
  assert.ok(match,'PG container cgroup v2 usage counter unavailable');
  const value=Number(match[1]);
  assert.ok(Number.isSafeInteger(value)&&value>=0);
  return value;
}
function cpuDeltaMs(before:number|null,after:number|null):number|null{
  if(before===null||after===null){assert.equal(before,after);return null;}
  assert.ok(after>=before,'PG cgroup CPU counter regressed');
  return (after-before)/1000;
}
function latencySummary(samples:number[]){
  assert.ok(samples.length>0);
  samples.sort((a,b)=>a-b);
  const percentile=(p:number)=>samples[Math.ceil(samples.length*p)-1]!;
  return {n:samples.length,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),maxMs:samples.at(-1)!};
}
async function withPgLockSamples<T>(pool:pg.Pool,operation:()=>Promise<T>){
  const totals={samples:0,lockWaiterSamples:0,maxLockWaiters:0};
  let finished=false, failure:unknown, pending:Promise<void>=Promise.resolve();
  const sample=async()=>{
    const result=await pool.query(`SELECT count(*)::int AS waiters FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock'`);
    const waiters=Number(result.rows[0]?.waiters);
    assert.ok(Number.isSafeInteger(waiters)&&waiters>=0);
    totals.samples++;
    totals.lockWaiterSamples+=waiters;
    totals.maxLockWaiters=Math.max(totals.maxLockWaiters,waiters);
  };
  await sample();
  let inFlight=false;
  const timer=setInterval(()=>{
    if(finished||inFlight)return;
    inFlight=true;
    pending=sample().catch(error=>{failure=error;}).finally(()=>{inFlight=false;});
  },5000);
  try{
    const result=await operation();
    finished=true;clearInterval(timer);await pending;
    if(failure)throw failure;
    await sample();
    return {result,lockSamples:totals};
  }finally{finished=true;clearInterval(timer);await pending;}
}

const url = process.env.PZD_INGRESS_DATABASE_URL;
assert.ok(url, 'PostgreSQL required for tournament HTTP E2E');

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '../../../docs/contracts/gameplay/v3/fixtures/V3-01-legal-placement.json',
    ),
    'utf8',
  ),
);

function buildManifest() {
  const subgames = [1, 2, 3, 4, 5, 6].map((ordinal) => ({
    ordinal,
    challengeId: `chal-${ordinal}`,
    generatorVersion: 'gen-001.v1-adapter-test',
    contentVersion: 'f1-http',
    initialState: fixture.initialState,
  }));
  const contentVersion = 'f1-http-manifest';
  const digest = digestManifestPayload(contentVersion, subgames);
  return new PinnedManifestRegistry(
    [{ digest, contentVersion, subgames }],
    digest,
  );
}

async function boot(celestial = false, finalEpoch = false, testOnlyCertificateAuthorityCandidate?:CertifiedResultAuthorityCandidate) {
  // A real migrated DB for Celestial; do not drop the shared HTTP test schema
  // or mutate an existing pinned day.
  const dbName = celestial ? 'pzd_celestial_http_' + randomUUID().replaceAll('-', '') : null;
  const connection = new URL(url!);
  const adminUrl = new URL(url!);
  adminUrl.pathname = '/postgres';
  async function databaseCommand(sql: string) {
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    try { await admin.query(sql); } finally { await admin.end(); }
  }
  if (dbName) {
    await databaseCommand(`CREATE DATABASE ${dbName}`);
    connection.pathname = '/' + dbName;
  }
  const pool = new pg.Pool({ connectionString: connection.toString(), max: 12 });
  if (celestial) await applyMigrations(pool,loadMigrationFiles().slice(0,-2));
  for (const sql of celestial ? [] : [
    'DROP TABLE IF EXISTS tournament_series_writer',
    'DROP TABLE IF EXISTS authoritative_game_snapshot',
    'DROP TABLE IF EXISTS accepted_move_ledger',
    'DROP TABLE IF EXISTS trusted_challenge_binding',
    'DROP TABLE IF EXISTS series_fence_state',
    'DROP TABLE IF EXISTS tournament_daily_claim CASCADE',
    'DROP TABLE IF EXISTS command_admission_journal',
    'DROP TABLE IF EXISTS tournament_auth_session',
    'DROP TABLE IF EXISTS tournament_verified_identity',
  ]) {
    await pool.query(sql);
  }

  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://issuer.example.test';
  const audience = 'puzzle-duel-api';
  const verifier = new PinnedRs256JwtVerifier({
    issuer,
    audience,
    keys: [
      {
        keyId: 'server-pinned',
        rsaPublicKeyPem: pair.publicKey
          .export({ type: 'spki', format: 'pem' })
          .toString(),
      },
    ],
    maxTokenAgeSeconds: 900,
  });
  function bearer(sub: string, overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(
      JSON.stringify({ alg: 'RS256', kid: 'server-pinned' }),
    ).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: audience,
        sub,
        iat: now - 10,
        exp: now + 250,
        ...overrides,
      }),
    ).toString('base64url');
    const msg = head + '.' + body;
    return (
      'Bearer ' +
      msg +
      '.' +
      sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString(
        'base64url',
      )
    );
  }

  const sessions = new PostgresVerifiedIdentitySessionStore(pool);
  // F2 migrations intentionally exclude the verified identity/session schema.
  // Install the actual auth store schema in both isolated harness variants.
  await sessions.migrate();
  const manifests = buildManifest();
  const today = new Date().toISOString().slice(0, 10);
  if (celestial) await publishCelestialManifest(pool, today, Buffer.alloc(32, 19),
    finalEpoch ? FINAL_CELESTIAL_RANKED_RULES : CELESTIAL_RANKED_RULES);
  const claims = new AtomicDailyClaimBootstrap(pool, manifests, celestial ? {
    enableUtcDailyManifests: true, celestialTestEnabled: true,
  } : {});
  if (!celestial) await claims.migrate();
  const writers = new PostgresSeriesWriterStore(pool);
  const fence = new PostgresSeriesFenceStore(pool);
  if (!celestial) await fence.migrate();
  const clock = celestial ? new SystemUtcClock() : new ControllableClock(new Date());
  const journal = new PostgresAdmissionJournal(pool, clock);
  if (!celestial) await journal.migrate();
  const uow = new PostgresTrustedUnitOfWork(pool);
  if (!celestial) await uow.migrate();
  const provenanceKey = 'test-only-celestial-http-publication-key';
  function setCandidatePublisher(enabled: boolean, rotation?:readonly CertificateKeyConfig[]) {
    uow.setSixGamePublisher(new F2BPublicationService(pool,{
      provenanceKey,manifests,enableUtcDailyManifests:true,testOnlyAtomicCertificateCandidate:enabled,
      ...(rotation?{testOnlyRotation:rotation}:{}),
    }));
  }
  if (celestial) {
    // Exercise actual canonical migration promotion from the exact predecessor.
    const next=loadMigrationFiles().slice(0,-1);
    const canonical=next.slice(0,-1);
    const migration=next.at(-1)!;
    assert.equal(migration.id,'0016_verified_evidence_certificate');
    await assertMigrationStartupReady(pool,canonical);
    await assert.rejects(assertMigrationStartupReady(pool,next),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_DEPENDENCY_MISSING');
    assert.equal(await assertCertificateMigrationCandidateReady(pool,next,true),'predecessor');
    await assert.rejects(assertCertificateMigrationCandidateReady(pool,next,false),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_DEPENDENCY_MISSING');
    const schemaProbe=await pool.connect();
    try{
      await schemaProbe.query('BEGIN');
      await schemaProbe.query('CREATE TABLE public.tournament_verified_evidence_certificate (unused integer)');
      await assert.rejects(assertCertificateMigrationCandidateReady(schemaProbe,next,true),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_SCHEMA_INCOMPATIBLE');
    }finally{try{await schemaProbe.query('ROLLBACK');}finally{schemaProbe.release();}}
    const applied=await applyMigrations(pool,next);
    assert.deepEqual(applied.applied,[migration.id]);
    assert.equal(applied.skipped.length,canonical.length);
    assert.deepEqual((await applyMigrations(pool,next)).applied,[]);
    await assertMigrationStartupReady(pool,next);
    assert.equal(await assertCertificateMigrationCandidateReady(pool,next,true),'current');
    assert.equal(await assertCertificateMigrationCandidateReady(pool,next,false),'current');
    const securityProbe=await pool.connect();
    try{
      await securityProbe.query('BEGIN');
      await securityProbe.query('ALTER TABLE public.tournament_verified_evidence_certificate DISABLE TRIGGER trg_pzd_verified_evidence_certificate_immutable');
      await assert.rejects(assertCertificateMigrationCandidateReady(securityProbe,next,true),err=>err instanceof MigrationRefusal&&err.refusal==='SECURITY_TRIGGER_DISABLED');
      await assert.rejects(assertMigrationStartupReady(securityProbe,next),err=>err instanceof MigrationRefusal&&err.refusal==='SECURITY_TRIGGER_DISABLED');
      await securityProbe.query('ROLLBACK');
      await securityProbe.query('BEGIN');
      await securityProbe.query('GRANT UPDATE ON public.tournament_verified_evidence_certificate TO pzd_app_runtime');
      await assert.rejects(assertCertificateMigrationCandidateReady(securityProbe,next,true),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_SCHEMA_INCOMPATIBLE');
    }finally{try{await securityProbe.query('ROLLBACK');}finally{securityProbe.release();}}
    assert.equal(await assertCertificateMigrationCandidateReady(pool,next,false),'current');
    console.log('PZD66_CERTIFICATE_SCHEMA_BRIDGE '+JSON.stringify({predecessor:'accepted dormant only',current:'accepted',partial:'refused',disabledTrigger:'refused',excessPrivilege:'refused'}));
    await assert.rejects(assertMigrationStartupReady(pool,canonical),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_VERSION_AHEAD');
    const trigger=await pool.query("SELECT tgenabled::text AS enabled FROM pg_trigger WHERE tgrelid='public.tournament_verified_evidence_certificate'::regclass AND tgname='trg_pzd_verified_evidence_certificate_immutable' AND NOT tgisinternal");
    assert.equal(trigger.rowCount,1);
    assert.equal(trigger.rows[0].enabled,'O');
    console.log('PZD66_CERTIFICATE_MIGRATION_CANDIDATE '+JSON.stringify({applied:1,rerun:0,oldBinary:'refused',trigger:'enabled'}));
    setCandidatePublisher(false);
  }

  const handoffUow = new AtomicDeviceHandoffUnitOfWork(pool);
  const handler = createTournamentHttpHandler({
    verifier,
    sessions,
    claims,
    writers,
    fence,
    pool,
    // Candidate ranked HTTP enabled only via explicit test gate — never production.
    rankedHttpGate: explicitTestRankedHttpGateConfig(),
    ...(celestial ? { celestialWireTestEnabled: true, provenanceKey, testOnlyCertificateAuthorityCandidate,
      rateLimit: { maxPerWindow: 1000, windowMs: 60_000 } } : {}),
    actualRuntimeEnv: { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
    gameplayForSession: (gateway: SessionAuthorizationGateway) =>
      new TrustedGameplayService({
        journal,
        fence,
        challenges: new PostgresTrustedChallengeStore(pool),
        ledger: new PostgresAcceptedMoveLedger(pool),
        snapshots: new PostgresAuthoritativeSnapshotStore(pool),
        clock,
        authorization: gateway,
        postgresUow: uow,
        deviceHandoffUow: handoffUow,
        resolveActiveOrdinal: (seriesKey, playerId) =>
          resolveActiveSubgameOrdinal(pool, seriesKey, playerId, !!testOnlyCertificateAuthorityCandidate),
      }),
  });

  // Test-only measurement: fixed categories and numeric timings, never URLs,
  // player IDs, request bodies, keys or SQL. No production handler changes.
  const profiles: { kind: 'command' | 'board' | 'results'; elapsedMs: number; stages: ReturnType<typeof finishRequestPerformance> }[] = [];
  const leagueReadMetrics={standings:{requests:0,replays:0,readStages:0,errors:0},summit:{requests:0,replays:0,readStages:0,errors:0}};
  let fullLeagueEvidenceControl=false;
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    const kind = req.method === 'POST' && path.endsWith('/commands') ? 'command' :
      req.method === 'GET' && path.endsWith('/board') ? 'board' :
      req.method === 'GET' && path.endsWith('/results') ? 'results' : null;
    const leagueKind=req.method==='GET'&&path==='/v1/tournament/league/standings'?'standings':
      req.method==='GET'&&path==='/v1/tournament/league/summit'?'summit':null;
    if(celestial&&leagueKind){
      const context=createRequestPerformance();
      // The outer league_read timing is complete only after the awaited
      // handler returns (response finish can occur before that finally).
      void withRequestPerformance(context,()=>fullLeagueEvidenceControl
        ?withFullLeagueEvidenceBenchmark(pool,()=>handler(req,res)):handler(req,res)).then(()=>{
        const stages=finishRequestPerformance(context),metrics=leagueReadMetrics[leagueKind];
        metrics.requests++;metrics.replays+=stages.publication_proof?.count??0;
        metrics.readStages+=stages.league_read?.count??0;
        if(res.statusCode!==200)metrics.errors++;
      });return;
    }
    if (!celestial || !kind) { void handler(req, res); return; }
    const context = createRequestPerformance();
    const start = performance.now();
    res.once('finish', () => {
      const stages = finishRequestPerformance(context);
      if (res.statusCode === 200) {
        profiles.push({kind,elapsedMs:performance.now()-start,stages});
        if(process.env.PZD79_ASYNC_LOAD==='1' && profiles.length>6000) profiles.splice(0,1000);
      }
    });
    void withRequestPerformance(context, () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    pool,
    base,
    disposableDbUrl: dbName ? connection.toString() : undefined,
    bearer,
    today,
    profiles,
    leagueReadMetrics,
    setFullLeagueEvidenceControl:(enabled:boolean)=>{fullLeagueEvidenceControl=enabled;},
    uow,
    setCandidatePublisher,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      await pool.end();
      if (dbName) await databaseCommand(`DROP DATABASE ${dbName}`);
    },
  };
}

describe('PZD-40 authenticated tournament HTTP E2E (candidate OpenAPI)', () => {
  it('PZD-79 final obstacle-free epoch: six real HTTP games, strict replay publication and exact legacy-client denial', async () => {
    const env=await boot(true,true);
    try {
      const authorization=env.bearer('pzd79-final-http');
      const opened=await fetch(env.base+'/v1/tournament/session',{method:'POST',headers:{authorization}});
      assert.equal(opened.status,201,await opened.clone().text());
      const session=await opened.json() as {playerId:string;sessionSecret:string};
      const headers={authorization,'x-pzd-session-secret':session.sessionSecret,
        'content-type':'application/json','x-pzd-ranked-rules':FINAL_CELESTIAL_RANKED_RULES};
      const claimUrl=env.base+'/v1/tournament/claims/daily';
      const body=JSON.stringify({originalUtcDate:env.today});
      const denied=await fetch(claimUrl,{method:'POST',headers:{...headers,'x-pzd-ranked-rules':CELESTIAL_RANKED_RULES},body});
      assert.equal(denied.status,426);
      assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_claim')).rows[0].n,0);
      const claim=await fetch(claimUrl,{method:'POST',headers,body});
      assert.equal(claim.status,201,await claim.clone().text());
      const {seriesId}=await claim.json() as {seriesId:string};
      const path=env.base+'/v1/tournament/series/'+seriesId;
      type PublicState=ReturnType<Awaited<ReturnType<typeof loadBoundCelestialEngine>>['publicSnapshot']>;
      type Board={ordinal:number;boardRevision:number;writerGeneration:number;stateHash:string;state:PublicState;awaitAdvance:boolean;resultsPublished:boolean};
      type Receipt={decision:string;stateHash:string;scoreDelta:number;duplicateReplay:boolean;
        admissionResult:{celestialPresentation:{version:string;snapshot:PublicState;comboCount:number}}};
      function assertPublic(value:unknown){
        const json=JSON.stringify(value);
        for(const field of ['"supply"','"remainingPool"','"sessionSeed"','"futurePieces"','"row_payload"','"rows"']){
          assert.ok(!json.includes(field),'private field leaked: '+field);
        }
      }
      async function read():Promise<Board>{
        const res=await fetch(path+'/board',{headers});
        assert.equal(res.status,200,await res.clone().text());
        const value=await res.json() as Board;
        assertPublic(value);assert.equal(value.state.contract,FINAL_CELESTIAL_RANKED_RULES);
        assert.equal(value.state.generatorVersion,FINAL_CELESTIAL_RANKED_GENERATOR);
        assert.deepEqual(value.state.board.blocked,[]);
        return value;
      }
      async function command(body:unknown):Promise<Receipt>{
        const res=await fetch(path+'/commands',{method:'POST',headers,body:JSON.stringify(body)});
        assert.equal(res.status,200,await res.clone().text());
        const value=await res.json() as Receipt;
        assertPublic(value);assert.equal(value.decision,'apply');return value;
      }
      const store=new PostgresTrustedChallengeStore(env.pool);
      const ledger=new PostgresAcceptedMoveLedger(env.pool);
      const scores:number[]=[];
      let accepted=0,rows=0;
      for(let ordinal=1;ordinal<=6;ordinal++){
        const binding=await store.get(seriesId,session.playerId,ordinal);
        assert.ok(binding?.rankedInitialJson);
        assert.equal(binding.rulesVersion,FINAL_CELESTIAL_RANKED_RULES);
        assert.equal(binding.generatorVersion,FINAL_CELESTIAL_RANKED_GENERATOR);
        const engine=await loadBoundCelestialEngine(env.pool,binding);
        let state=engine.restore(binding.rankedInitialJson,true);
        let view=await read();
        assert.equal(view.ordinal,ordinal);
        assert.deepEqual(view.state,engine.publicSnapshot(state));
        assert.equal(state.board.boardSize,ordinal<=3?7:ordinal<=5?6:5);
        while(state.board.status==='in_progress'){
          let chosen: {offerIndex:0|1|2;tap:{row:number;column:number}}|undefined;
          let best:ReturnType<typeof engine.apply>|undefined;
          for(const offerIndex of [0,1,2] as const)
            for(let row=0;row<state.board.boardSize;row++)
              for(let column=0;column<state.board.boardSize;column++){
                const move={offerIndex,tap:{row,column}};
                const attempt=engine.apply(state,move);
                if(attempt.result.kind==='applied'&&(!best||attempt.comboCount>best.comboCount)){chosen=move;best=attempt;}
              }
          assert.ok(chosen&&best&&best.result.kind==='applied');
          const commandBody={commandType:'move',idempotencyKey:'pzd79-'+ordinal+'-'+state.board.turnsUsed,
            move:{offerIndex:chosen.offerIndex,tap:[chosen.tap.row,chosen.tap.column],expectedBoardRevision:view.boardRevision,writerGeneration:view.writerGeneration}};
          const receipt=await command(commandBody);
          const presentation=receipt.admissionResult.celestialPresentation;
          assert.equal(presentation.version,'celestial-flow.presentation.geometric.v2');
          assert.equal(receipt.scoreDelta,best.result.scoreDelta);
          assert.equal(presentation.comboCount,best.comboCount);
          assert.deepEqual(presentation.snapshot,engine.publicSnapshot(best.state));
          rows+=best.comboCount;accepted++;state=best.state;view=await read();
          assert.deepEqual(view.state,presentation.snapshot);assert.equal(view.stateHash,receipt.stateHash);
          if(accepted===1||(ordinal===6&&state.board.status==='ended')){
            const duplicate=await command(commandBody);
            assert.equal(duplicate.duplicateReplay,true);
            assert.deepEqual(duplicate.admissionResult,receipt.admissionResult);
          }
          assert.ok(accepted<=114);
        }
        scores.push(state.board.score);
        const moves=await ledger.list(seriesId,session.playerId,ordinal);
        const replay=engine.replayPinned(binding.rankedInitialJson,moves.map(entry=>entry.move));
        assert.equal(replay.stateHash,view.stateHash);
        assert.deepEqual(replay.state,state);
        if(ordinal<6){assert.equal(view.awaitAdvance,true);await command({commandType:'advance',idempotencyKey:'pzd79-advance-'+ordinal});}
        else assert.equal(view.resultsPublished,true);
      }
      assert.ok(rows>0&&accepted>0);
      const response=await fetch(path+'/results',{headers});
      assert.equal(response.status,200,await response.clone().text());
      const results=await response.json() as {games:{score:number}[];all:number};
      assert.deepEqual(results.games.map(game=>game.score),scores);
      assert.equal(results.all,scores.reduce((a,b)=>a+b,0));
      const strict=new F2CRankingService(env.pool,{provenanceKey:'test-only-celestial-http-publication-key'});
      const weekStart=formatUtcDate(utcWeekMondayMs(Date.parse(env.today+'T00:00:00Z')));
      const rank=await strict.readWeekly({weekStart,category:'ALL',pageSize:10});
      assert.ok(rank.ok);assert.equal(rank.rows.length,1);
      assert.equal(rank.rows[0]!.playerId,session.playerId);assert.equal(rank.rows[0]!.score,results.all);
    }finally{await env.close();}
  });
  for (const scenario of ['historical','concurrent','forced','deferred'] as const) it(scenario==='deferred'
    ? 'PZD-79 Celestial: committed H1 stays pending, deferred replay and certificate publish atomically'
    : scenario==='forced'
    ? 'PZD-66 Celestial: forced RR conflict and post-commit response loss recover the exact H1 command'
    : scenario==='concurrent'
      ? 'PZD-66 Celestial: overlapping H1 finalizations and same-command retry preserve exactly-once publication'
      : 'Celestial: two authenticated players complete all six shared boards and publish equal replay-verified scores', async () => {
    const concurrentFinalization=scenario==='concurrent'||scenario==='forced';
    const atomicRotation=[{id:'cert-v1',state:'active',secretHex:'11'.repeat(32)}] as const;
    const certificateAuthority=scenario==='deferred'
      ?new CertifiedResultAuthorityCandidate('test-only-celestial-http-publication-key',atomicRotation,atomicRotation[0].id)
      :undefined;
    const scenarioRules=scenario==='deferred'?FINAL_CELESTIAL_RANKED_RULES:CELESTIAL_RANKED_RULES;
    const env = await boot(true,scenario==='deferred',certificateAuthority);
    const previousProgressionFlag=process.env.PZD_PLAYER_PROGRESSION_ENABLED;
    const previousProfileFlag=process.env.PZD_PUBLIC_PROFILE_ENABLED;
    const previousVisibilityTerms=process.env.PZD_VISIBILITY_TERMS_VERSION;
    try {
      if(scenario==='forced'||scenario==='deferred'){
        const rotationIdentity=await env.pool.query<{name:string}>('SELECT current_database() AS name');
        assert.match(rotationIdentity.rows[0]!.name,/^pzd_celestial_http_[0-9a-f]{32}$/);
        await env.pool.query(readFileSync(join(__dirname,'../../../migrations/stage_f2/proposals/0017_rotatable_evidence_certificate.sql'),'utf8'));
        // F2 canonical migrations deliberately exclude the staging-only
        // reward schemas. Install their actual DDL only in this fresh,
        // UUID-named disposable Celestial database, never on staging.
        const identity=await env.pool.query<{name:string}>('SELECT current_database() AS name');
        const name=identity.rows[0]?.name;
        assert.ok(name && /^pzd_celestial_http_[0-9a-f]{32}$/.test(name));
        for(const file of (scenario==='deferred'
          ? ['0010_player_personal_best.sql','0011_player_badge_awards.sql','0012_player_public_profile.sql','0013_provider_photo_url.sql','0014_player_progression.sql','0018_adaptive_league_engine.sql']
          : ['0011_player_badge_awards.sql','0014_player_progression.sql'])){
          const original=readFileSync(join(__dirname,'../../../migrations/staging',file),'utf8');
          const guard="current_database() <> 'pzd_staging'";
          assert.equal(original.split(guard).length,2);
          const isolated=original.replace(guard,`current_database() <> '${name}'`);
          await env.pool.query(isolated);
        }
        const ready=await env.pool.query(`
          SELECT to_regclass('public.player_progression') IS NOT NULL
            AND to_regclass('public.player_progression_award') IS NOT NULL
            AND to_regclass('public.player_progression_live_recovery') IS NOT NULL
            AND to_regclass('public.player_badge_award') IS NOT NULL
            AND to_regclass('public.player_practice_completion') IS NOT NULL AS ready
        `);
        assert.equal(ready.rows[0]?.ready,true);
        process.env.PZD_PLAYER_PROGRESSION_ENABLED='true';
        if(scenario==='deferred') {
          await env.pool.query(readFileSync(join(__dirname,'../../../migrations/stage_f2/proposals/pzd79_async_verification_queue.sql'),'utf8'));
          // Test-only role/DB substitution in this exact UUID-named disposable
          // PG18 database. The separate role PG test runs the full owner/role
          // guard too; benchmark must exercise actual 0026 indexed paths.
          const identity=await env.pool.query<{name:string;role:string;version:number}>(`SELECT current_database() AS name,
              current_user AS role,current_setting('server_version_num')::int AS version`);
          const owner=identity.rows[0]!;
          assert.equal(owner.name,name);assert.match(owner.name,/^pzd_celestial_http_[0-9a-f]{32}$/);
          assert.match(owner.role,/^[a-z][a-z0-9_]{0,62}$/);
          assert.ok(owner.version>=180000&&owner.version<190000);
          const isolatedHotPath=(id:string,suffix:string)=>{
            const original=readFileSync(join(__dirname,'../../../migrations/staging/'+id+suffix),'utf8');
            assert.ok(original.includes("current_database() <> 'pzd_staging'"));
            return original.replaceAll("current_database() <> 'pzd_staging'",`current_database() <> '${owner.name}'`)
              .replaceAll('pzd_migration_owner',owner.role);
          };
          for(const id of ['0026_league_indexed_hot_path','0029_league_evidence_revision']){
            await env.pool.query(isolatedHotPath(id,'.sql'));
            const indexedCheck=await env.pool.query(isolatedHotPath(id,'.verify.sql'));
            assert.ok(Array.isArray(indexedCheck)&&indexedCheck.some(result=>result.rows[0]?.['?column?']==='PASS'));
          }
        }
      }
      async function open(sub: string) {
        const authorization = env.bearer(sub);
        const response = await fetch(env.base + '/v1/tournament/session', {
          method: 'POST', headers: { authorization },
        });
        assert.equal(response.status, 201, response.status === 201 ? undefined : await response.clone().text());
        const session = await response.json() as {playerId:string;sessionSecret:string};
        return {
          playerId: session.playerId,
          subject: sub,
          headers: { authorization, 'x-pzd-session-secret': session.sessionSecret,
            'content-type': 'application/json', 'x-pzd-ranked-rules': scenarioRules },
        };
      }
      const a = await open('celestial-http-a');
      const b = await open('celestial-http-b');
      const legacyHeaders = {...a.headers, 'x-pzd-ranked-rules':'core-001.v3'};
      const claimBody = JSON.stringify({originalUtcDate:env.today});
      const denied = await fetch(env.base+'/v1/tournament/claims/daily',{
        method:'POST',headers:legacyHeaders,body:claimBody,
      });
      assert.equal(denied.status,426);
      assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_claim')).rows[0].n,0);
      async function claim(player: typeof a) {
        const res = await fetch(env.base+'/v1/tournament/claims/daily',{
          method:'POST',headers:player.headers,body:claimBody,
        });
        assert.equal(res.status,201,await res.clone().text());
        const json=await res.json() as {seriesId:string;manifestDigest:string};
        return {...player,...json};
      }
      const players = [await claim(a),await claim(b)];
      assert.equal(players[0]!.manifestDigest,players[1]!.manifestDigest);
      type Player = typeof players[number];
      function path(p:Player, suffix:string) {
        return env.base+'/v1/tournament/series/'+p.seriesId+suffix;
      }
      const other = await fetch(path(players[0]!,'/board'),{headers:b.headers});
      assert.equal(other.status,404);
      assert.equal((await fetch(path(players[0]!,'/board'),{headers:legacyHeaders})).status,426);
      type WireBoard = {ordinal:number;boardRevision:number;writerGeneration:number;stateHash:string;
        resultsPublished:boolean;awaitAdvance:boolean;verificationState?:'pending'|'delayed'|'rejected';seriesScore:number;state:{cursor:number;preview:unknown[];board:{turnsUsed:number;score:number;status:string;boardSize:number;moveLimit:number}}};
      type WireMove = {decision:string;stateHash:string;scoreDelta:number;duplicateReplay:boolean;terminal:boolean;awaitAdvance:boolean;authoritativeBoard?:WireBoard;
        admissionResult:{celestialPresentation:{snapshot:WireBoard['state'];comboCount:number;events:unknown[]}}};
      function assertPublic(value:unknown) {
        const json=JSON.stringify(value);
        for(const key of ['"supply"','"remainingPool"','"sessionSeed"','"futurePieces"','"row_payload"','"rows"']) {
          assert.ok(!json.includes(key),'private field leaked: '+key);
        }
      }
      async function read(p:Player):Promise<WireBoard> {
        const res=await fetch(path(p,'/board'),{headers:p.headers});
        assert.equal(res.status,200,await res.clone().text());
        const json=await res.json() as WireBoard;
        assertPublic(json);
        assert.equal(json.state.preview.length,4);
        return json;
      }
      async function command(p:Player,body:unknown):Promise<WireMove>{
        const res=await fetch(path(p,'/commands'),{method:'POST',headers:p.headers,body:JSON.stringify(body)});
        assert.equal(res.status,200,await res.clone().text());
        const json=await res.json() as WireMove;
        assertPublic(json);
        assert.equal(json.decision,'apply');
        return json;
      }
      const store=new PostgresTrustedChallengeStore(env.pool);
      const projectionLedger = new PostgresAcceptedMoveLedger(env.pool);
      const initialCheckpoint = await projectionLedger.projectionCheckpoint(players[0]!.seriesId, players[0]!.playerId, 1);
      assert.deepEqual(initialCheckpoint, { count: 0, last: null });
      const scores:number[]=[];
      const loadMoves: {ordinal:number;move:{offerIndex:0|1|2;tap:{row:number;column:number}}}[]=[];
      const runIsolatedWorker=async(expected:number,waitForArrivals=false)=>{
        assert.ok(env.disposableDbUrl);
        const docker=process.env.PZD79_ASYNC_DOCKER_WORKER==='1';
        const result=await promisify(execFile)(docker?'docker':process.execPath,docker?[
          'run','--rm','--network','host','--cpus','0.25','--memory','512m',
          '--cap-drop','ALL','--security-opt','no-new-privileges','--read-only',
          '-v',process.cwd()+':/workspace:ro','-w','/workspace',
          '-e','PZD_ASYNC_TEST_DB_URL','-e','PZD_ASYNC_REQUIRE_CPU_QUOTA=1',
          '-e','PZD_PLAYER_PROGRESSION_ENABLED',
          '-e','PZD_ASYNC_TEST_EXPECTED_ARRIVALS',
          'node:26-bookworm','node','--experimental-strip-types',
          'test/tournament/verification/isolated-worker-harness.mts',
        ]:['--experimental-strip-types',join(__dirname,'../verification/isolated-worker-harness.mts')],
        {env:{...process.env,PZD_ASYNC_TEST_DB_URL:env.disposableDbUrl,
          PZD_ASYNC_TEST_EXPECTED_ARRIVALS:waitForArrivals?String(expected):''},
          timeout:waitForArrivals?180_000:120*60_000,maxBuffer:64*1024});
        const lines=result.stdout.split('\n').filter(line=>line.startsWith('PZD79_WORKER_SUMMARY '));
        assert.equal(lines.length,1);
        const metrics=JSON.parse(lines[0]!.slice('PZD79_WORKER_SUMMARY '.length)) as {
          jobs:number;proofs:number;errors:number;cpuMs:number;elapsedMs:number;maxJobMs:number;quotaCores:number|null;first25:{count:number;cpuMs:number;elapsedMs:number};last25:{count:number;cpuMs:number;elapsedMs:number};};
        assert.equal(metrics.jobs,expected);assert.equal(metrics.proofs,expected);assert.equal(metrics.errors,0);
        assert.ok(metrics.cpuMs>=0&&metrics.elapsedMs>0&&metrics.maxJobMs>0);
        if(docker)assert.ok(metrics.quotaCores!==null&&metrics.quotaCores<=0.25);
        return metrics;
      };
      let acceptedMoves=0;
      let totalRows=0;
      for(let ordinal=1;ordinal<=6;ordinal++){
        const first=players[0]!;
        const binding=await store.get(first.seriesId,first.playerId,ordinal);
        assert.ok(binding?.rankedInitialJson);
        const engine=await loadBoundCelestialEngine(env.pool,binding);
        if(scenario==='deferred'&&ordinal===1){
          // Real disposable PG: warm both caches then verify fresh ownership
          // and persisted-byte checks still fail closed. The test transaction
          // rolls back the deliberately corrupted private row.
          const client=await env.pool.connect();
          try{
            await client.query('BEGIN');
            const {rows}=await client.query<{manifest_digest:string;manifest_text:string;content_version:string}>(`
              SELECT m.manifest_digest,m.manifest_text,m.content_version FROM public.tournament_daily_claim c
                JOIN public.tournament_utc_daily_manifest m ON m.manifest_digest=c.manifest_digest
                WHERE c.series_id=$1::uuid AND c.player_id=$2`,[first.seriesId,first.playerId]);
            assert.equal(rows.length,1);
            const manifest=parseStored(rows[0]!.manifest_text,rows[0]!.manifest_digest.trim(),rows[0]!.content_version);
            assert.equal((await loadCelestialEnginesForProof(client,manifest)).length,6);
            assert.equal(await loadBoundCelestialEngine(client,binding),engine);
            await assert.rejects(loadBoundCelestialEngine(client,{...binding,playerId:'not-the-claim-owner'}),/CELESTIAL_PLAN_BINDING_INVALID/);
            await client.query("SET LOCAL session_replication_role = 'replica'");
            const changed=await client.query(`UPDATE public.tournament_celestial_row_plan
              SET row_payload=set_byte(row_payload,0,255) WHERE manifest_digest=$1 AND subgame_ordinal=1`,[manifest.digest]);
            assert.equal(changed.rowCount,1);
            await assert.rejects(loadBoundCelestialEngine(client,binding));
            await assert.rejects(loadCelestialEnginesForProof(client,manifest));
          }finally{await client.query('ROLLBACK');client.release();}
          const restored=await loadBoundCelestialEngine(env.pool,binding);
          assert.deepEqual(restored.restore(binding.rankedInitialJson,true),engine.restore(binding.rankedInitialJson,true));
        }
        let state=engine.restore(binding.rankedInitialJson,true);
        let boards=await Promise.all(players.map(read));
        assert.equal(boards[0]!.ordinal,ordinal);
        assert.equal(boards[1]!.ordinal,ordinal);
        assert.deepEqual(boards[0]!.state,boards[1]!.state);
        assert.equal(boards[0]!.state.cursor,0);
        assert.equal(state.board.boardSize,ordinal<=3?7:ordinal<=5?6:5);
        // Test-only oracle selects safe moves to exercise the full HTTP
        // pipeline. Real clients never receive or use the private engine.
        while(state.board.status==='in_progress'){
          let chosen: {offerIndex:0|1|2;tap:{row:number;column:number}}|undefined;
          let best: ReturnType<typeof engine.apply>|undefined;
          for(const offerIndex of [0,1,2] as const){
            for(let row=0;row<state.board.boardSize;row++){
              for(let column=0;column<state.board.boardSize;column++){
                const move={offerIndex,tap:{row,column}};
                const result=engine.apply(state,move);
                if(result.result.kind==='applied' && (!best || result.comboCount>best.comboCount)){
                  chosen=move;best=result;
                }
              }
            }
          }
          assert.ok(chosen && best && best.result.kind==='applied','at least one safe move');
          const move=chosen;
          if(scenario==='deferred') loadMoves.push({ordinal,move});
          const before=boards;
          const bodies=boards.map(view=>({commandType:'move',
            idempotencyKey:'celestial-'+ordinal+'-'+state.board.turnsUsed,
            move:{offerIndex:move.offerIndex,tap:[move.tap.row,move.tap.column],
              expectedBoardRevision:view.boardRevision,writerGeneration:view.writerGeneration}}));
          let receipts: WireMove[];
          if (ordinal===6 && best.state.board.status==='ended' && scenario==='deferred') {
            // Test-only H1 atomically stores the receipt + queue job.
            // No full publication proof or rewards on its HTTP request.
            env.uow.setSixGamePublisher(null);
            env.uow.setTestOnlyDeferredVerificationCandidate(true);
            env.uow.setFaultHooks({inject:point=>{
              if(point==='before_commit')throw new Error('deferred ingress commit fault');
            }});
            try{
              const failed=await fetch(path(players[0]!,'/commands'),{method:'POST',headers:players[0]!.headers,body:JSON.stringify(bodies[0])});
              assert.equal(failed.status,503,await failed.clone().text());
              await failed.text();
            }finally{env.uow.clearFaultHooks();}
            const rolledBack=await env.pool.query(`
              SELECT j.outcome,j.result_json,
                (SELECT count(*)::int FROM tournament_verification_job) AS jobs
              FROM command_admission_journal j WHERE j.series_key=$1 AND j.idempotency_key=$2
            `,[players[0]!.seriesId,bodies[0]!.idempotencyKey]);
            assert.deepEqual(rolledBack.rows,[{outcome:'pending',result_json:null,jobs:0}]);
            receipts=await Promise.all(players.map((p,i)=>command(p,bodies[i])));
            const duplicate=await command(players[0]!,bodies[0]);
            assert.equal(duplicate.duplicateReplay,true);
            assert.deepEqual(duplicate.admissionResult,receipts[0]!.admissionResult);
            for(const receipt of receipts){
              assert.equal(receipt.terminal,true);
              assert.equal(receipt.awaitAdvance,true);
              if(receipt.authoritativeBoard)assert.equal(receipt.authoritativeBoard.resultsPublished,false);
            }
            for(const player of players){
              const pending=await fetch(path(player,'/results'),{headers:player.headers});
              assert.equal(pending.status,202,await pending.clone().text());
              assert.deepEqual(await pending.json(),{seriesId:player.seriesId,verificationState:'pending'});
              const pendingBoard=await read(player);
              assert.equal(pendingBoard.verificationState,'pending');
              assert.equal(pendingBoard.ordinal,6);
              assert.equal(pendingBoard.resultsPublished,false);
              const calendar=await fetch(env.base+'/v1/tournament/calendar',{headers:player.headers});
              assert.equal(calendar.status,200,await calendar.clone().text());
              const overview=await calendar.json() as {days:{date:string;canResume:boolean;canViewResults:boolean;status:string;verificationState?:string;verifiedScore:number|null}[]};
              const day=overview.days.find(entry=>entry.date===env.today);
              assert.ok(day);
              assert.equal(day.status,'IN_PROGRESS');
              assert.equal(day.canResume,false);
              assert.equal(day.canViewResults,true);
              assert.equal(day.verificationState,'pending');
              assert.equal(day.verifiedScore,null);
            }
            for(const profile of env.profiles.filter(p=>p.kind==='command').slice(-2)){
              assert.equal(profile.stages.publication,undefined);
              assert.equal(profile.stages.publication_proof,undefined);
            }
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_series_completion')).rows[0].n,0);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_progression_award')).rows[0].n,0);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_personal_best')).rows[0].n,0);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_score_projection_outbox')).rows[0].n,0);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_badge_award')).rows[0].n,0);
            for(const [i,player] of players.entries()){
              const tx=await env.pool.connect();
              try {
                await tx.query('BEGIN');
                await lockWeeklySettlement(tx);
                await lockSeriesForTransaction(tx,player.seriesId);
                const row=await tx.query('SELECT admission_id FROM command_admission_journal WHERE series_key=$1 AND player_id=$2 AND idempotency_key=$3 AND outcome=$4',
                  [player.seriesId,player.playerId,bodies[i]!.idempotencyKey,'applied']);
                assert.equal(row.rowCount,1);
                // The H1 transaction already inserted the job; this must
                // never create a missing queue row even during reconciliation.
                const queued=await tx.query('SELECT final_admission_id,state FROM tournament_verification_job WHERE series_id=$1::uuid',[player.seriesId]);
                assert.deepEqual(queued.rows,[{final_admission_id:row.rows[0].admission_id,state:'pending'}]);
                assert.equal(await enqueueCommittedVerificationCandidate(tx,player.seriesId,row.rows[0].admission_id),'existing');
                await tx.query('COMMIT');
              } finally {try{await tx.query('ROLLBACK');}finally{tx.release();}}
            }
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM tournament_verification_job WHERE state='pending'")).rows[0].n,2);
            const key='test-only-celestial-http-publication-key';
            const workerPublisher=new F2BPublicationService(env.pool,{
              provenanceKey:key,manifests:buildManifest(),enableUtcDailyManifests:true,
              testOnlyAtomicCertificateCandidate:true,testOnlyRotation:atomicRotation,
            });
            const lease=await claimVerification(env.pool);
            assert.ok(lease);
            // A change to any sealed input must prevent using a stale proof.
            await env.pool.query('UPDATE series_fence_state SET score=score+1 WHERE series_key=$1',[lease.seriesId]);
            try {
              await assert.rejects(workerPublisher.verifyAndPublishCommittedCandidate(lease),/VERIFICATION_EVIDENCE_CHANGED/);
              assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_series_completion')).rows[0].n,0);
            } finally {
              await env.pool.query('UPDATE series_fence_state SET score=score-1 WHERE series_key=$1',[lease.seriesId]);
            }
            // Publication transaction fault: no certificate/XP intent/league
            // intent or record may escape the rollback. Reusing the still-live
            // lease here is a deliberate fault test, not the normal worker loop.
            const rollbackPublisher=new F2BPublicationService(env.pool,{
              provenanceKey:key,manifests:buildManifest(),enableUtcDailyManifests:true,
              testOnlyAtomicCertificateCandidate:true,testOnlyRotation:atomicRotation,
              hooks:{inject:point=>{if(point==='before_commit')throw new Error('deferred commit fault');}},
            });
            await assert.rejects(rollbackPublisher.verifyAndPublishCommittedCandidate(lease),/deferred commit fault/);
            const empty=await env.pool.query(`
              SELECT (SELECT count(*)::int FROM tournament_daily_series_completion) AS publications,
                (SELECT count(*)::int FROM tournament_rotatable_evidence_certificate) AS certificates,
                (SELECT count(*)::int FROM player_progression_live_recovery) AS xp_intents,
                (SELECT count(*)::int FROM league_score_projection_outbox) AS league_intents,
                (SELECT count(*)::int FROM player_personal_best) AS records`);
            assert.deepEqual(empty.rows[0],{publications:0,certificates:0,xp_intents:0,league_intents:0,records:0});
            const perf=createRequestPerformance();
            await withRequestPerformance(perf,()=>workerPublisher.verifyAndPublishCommittedCandidate(lease));
            assert.equal(finishRequestPerformance(perf).publication_proof?.count,1);
            await assert.rejects(workerPublisher.verifyAndPublishCommittedCandidate(lease),/VERIFICATION_LEASE_LOST/);
            const childMetrics=await runIsolatedWorker(1);
            assert.equal(childMetrics.proofs,1);
            assert.equal(await claimVerification(env.pool),null);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM tournament_verification_job WHERE state='published' AND badge_projection_pending")).rows[0].n,2);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_progression_award')).rows[0].n,0);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_progression_live_recovery')).rows[0].n,2);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_score_projection_outbox')).rows[0].n,2);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_personal_best WHERE source='tournament'")).rows[0].n,6);
            assert.ok(certificateAuthority);
            const deniedAuthority=new CertifiedResultAuthorityCandidate(key,[
              {id:'cert-v2',state:'active',secretHex:'22'.repeat(32)},{id:'cert-v1',state:'revoked'},
            ],'cert-v1');
            assert.equal(await deniedAuthority.readOne(env.pool,first.seriesId),null);
            // A rotation may retire a key without invalidating existing
            // verified results. Queue-bound reading uses the publication's
            // immutable key ID, not the currently active signing key.
            const rotatedAuthority=new CertifiedResultAuthorityCandidate(key,[
              {id:'cert-v2',state:'active',secretHex:'22'.repeat(32)},
              {id:'cert-v1',state:'retired',secretHex:'11'.repeat(32)},
            ],'cert-v2',true);
            const revokedQueueAuthority=new CertifiedResultAuthorityCandidate(key,[
              {id:'cert-v2',state:'active',secretHex:'22'.repeat(32)},{id:'cert-v1',state:'revoked'},
            ],'cert-v2',true);
            assert.equal((await rotatedAuthority.readBatch(env.pool,players.map(p=>p.seriesId))).length,2);
            assert.equal(await revokedQueueAuthority.readOne(env.pool,first.seriesId),null);
            // Revocation must not fall back to strict replay to mint XP/league.
            const recoveryEnv={PZD_PLAYER_PROGRESSION_ENABLED:'true'};
            const denied=await awardOfficialSeriesXp(env.pool,first.playerId,first.seriesId,{
              env:recoveryEnv,provenanceKey:key,testOnlyCertificateAuthorityCandidate:deniedAuthority});
            assert.equal(denied?.trustRejected,true);
            assert.equal(await writeVerifiedLeagueProjection(env.pool,first.seriesId,key,deniedAuthority),'rejected');
            assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,deniedAuthority),'deferred');
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_badge_award')).rows[0].n,0);
            // Isolated fixture only: make the persisted retry due without sleeping.
            await env.pool.query("UPDATE tournament_verification_job SET badge_projection_available_at=clock_timestamp() WHERE badge_projection_pending");
            const badgePerf=createRequestPerformance();
            const badgeOutcomes=await withRequestPerformance(badgePerf,()=>Promise.all([
              drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),
              drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),
            ]));
            assert.deepEqual(badgeOutcomes,['projected','projected']);
            assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),'idle');
            assert.equal(finishRequestPerformance(badgePerf).publication_proof,undefined);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM tournament_verification_job WHERE badge_projection_pending")).rows[0].n,0);
            for(const player of players)assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_badge_award WHERE player_id=$1 AND badge_id='loyalty'",[player.playerId])).rows[0].n,1);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_progression_award')).rows[0].n,0);
            const wrongOwner=await awardOfficialSeriesXp(env.pool,players[1]!.playerId,first.seriesId,{
              env:recoveryEnv,provenanceKey:key,testOnlyCertificateAuthorityCandidate:certificateAuthority});
            assert.equal(wrongOwner?.ownershipRejected,true);
            const options={env:recoveryEnv,provenanceKey:key,nowMs:Date.now()+1000,
              testOnlyCertificateAuthorityCandidate:certificateAuthority};
            const recoveryPerf=createRequestPerformance();
            await withRequestPerformance(recoveryPerf,()=>Promise.all([
              runOfficialSeriesLiveRecoveryBatch(env.pool,options),runOfficialSeriesLiveRecoveryBatch(env.pool,options),
            ]));
            assert.equal(finishRequestPerformance(recoveryPerf).publication_proof,undefined);
            for(const player of players){
              const receipt=await progressionAwardWireForOfficialSeries(env.pool,player.playerId,player.seriesId,recoveryEnv);
              assert.equal(receipt?.xpDelta,100);
              assert.equal(receipt?.awardedTotalXP,100);
              const xp=await env.pool.query('SELECT xp::int,revision::int FROM player_progression WHERE player_id=$1',[player.playerId]);
              assert.deepEqual(xp.rows,[{xp:100,revision:1}]);
            }
            const reader=await env.pool.connect();
            try{
              await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
              const verified=await readRotatedCertificateBatchCandidate(reader,players.map(p=>p.seriesId),new CertificateKeyPolicy(atomicRotation,key),atomicRotation[0].id);
              assert.equal(verified.length,2);
              assert.ok(verified.every(result=>result.all===scores.reduce((a,b)=>a+b,0)+best!.state.board.score));
              await reader.query('COMMIT');
            }finally{try{await reader.query('ROLLBACK');}finally{reader.release();}}
            // Certificate-based league projection and ranking reads reuse the
            // exact F2-B evidence without another engine replay.
            const weekStart=formatUtcDate(utcWeekMondayMs(Date.parse(env.today+'T00:00:00Z')));
            await bootstrapInitialLeagueSeason(env.pool,{weekStart,nowMs:Date.now()});
            const leaguePerf=createRequestPerformance();
            await withRequestPerformance(leaguePerf,async()=>{
              // The immutable 0026 membership/seat/projection path can write
              // unrelated players concurrently while FINAL remains fenced.
              const shared=await env.pool.connect();
              let inFlight:Promise<unknown>|undefined;
              let timeout:ReturnType<typeof setTimeout>|undefined;
              try{
                await shared.query('BEGIN');
                await shared.query('SELECT 1 FROM league_season WHERE week_start=$1::date FOR SHARE',[weekStart]);
                const writes=Promise.all([
                  writeVerifiedLeagueProjection(env.pool,players[0]!.seriesId,key,certificateAuthority),
                  writeVerifiedLeagueProjection(env.pool,players[1]!.seriesId,key,certificateAuthority),
                  writeVerifiedLeagueProjection(env.pool,players[0]!.seriesId,key,certificateAuthority),
                ]);
                inFlight=writes;
                const outcomes=await Promise.race([writes,new Promise<never>((_,reject)=>{
                  timeout=setTimeout(()=>reject(new Error('LEAGUE_SHARED_SEASON_LOCK_REGRESSION')),15000);
                })]);
                assert.deepEqual(outcomes.sort(),['duplicate','written','written']);
              }finally{
                if(timeout)clearTimeout(timeout);
                await shared.query('ROLLBACK').catch(()=>undefined);shared.release();
                await inFlight?.catch(()=>undefined);
              }
              assert.equal(await drainLeagueProjectionOutbox(env.pool,25,key,certificateAuthority),0);
              assert.equal(await weekLeagueProjectionComplete(env.pool,weekStart,key,certificateAuthority),true);
              const summaryBefore=await env.pool.query(
                'SELECT season_id,tier_index,eligible_count,revision,updated_at_ms FROM league_summit_tier ORDER BY season_id');
              assert.equal(summaryBefore.rows.length,1);
              assert.equal(Number(summaryBefore.rows[0].eligible_count),2);
              const weeklyBefore=await env.pool.query(
                'SELECT * FROM league_weekly_score_projection ORDER BY season_id,player_id');
              assert.equal(await writeVerifiedLeagueProjection(env.pool,players[0]!.seriesId,key,certificateAuthority),'duplicate');
              assert.deepEqual((await env.pool.query(
                'SELECT season_id,tier_index,eligible_count,revision,updated_at_ms FROM league_summit_tier ORDER BY season_id')).rows,summaryBefore.rows);
              assert.deepEqual((await env.pool.query(
                'SELECT * FROM league_weekly_score_projection ORDER BY season_id,player_id')).rows,weeklyBefore.rows);
              for(const readBoard of [
                ()=>readLeagueStandings(env.pool,players[0]!.playerId),
                ()=>readLeagueSummit(env.pool,players[0]!.playerId,null),
              ]){
                const ranked=await readBoard();
                const rows=ranked.rows as Array<{score:number;rank:number}>;
                assert.equal(rows.length,2);
                assert.ok(rows.every(row=>row.rank===1&&row.score===scores.reduce((a,b)=>a+b,0)+best!.state.board.score));
                assert.equal(ranked.engineReplayCount,0);
              }
            });
            assert.equal(finishRequestPerformance(leaguePerf).publication_proof,undefined);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_verified_score_projection')).rows[0].n,2);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_score_projection_outbox')).rows[0].n,0);
            // Existing owned GET /board can recover the supplementary board
            // omitted on an H1 which was still pending. Its receipt is immutable.
            env.uow.setTestOnlyDeferredVerificationCandidate(false);
            env.setCandidatePublisher(false);
            console.log('PZD79_DEFERRED_CANDIDATE '+JSON.stringify({atomicIngress:true,duplicateIngress:true,pendingNoRewards:true,staleEvidence:'denied',rollback:'atomic',published:2,certificates:2,xpPerSeries:100,leagueIntents:2,badgeIntents:2,certifiedXp:'no replay',certifiedLeague:'no replay'}));
          } else if (ordinal===6 && best.state.board.status==='ended' && concurrentFinalization) {
            env.setCandidatePublisher(true,scenario==='forced'?atomicRotation:undefined);
            const certTable=scenario==='forced'?'tournament_rotatable_evidence_certificate':'tournament_verified_evidence_certificate';
            // Same immutable command is sent twice for player A, while B
            // finishes independently. Retries preserve the original body/key.
            const sendFinal=(i:number)=>fetch(path(players[i]!,'/commands'),{
              method:'POST',headers:players[i]!.headers,body:JSON.stringify(bodies[i]),
            });
            if(scenario==='forced'){
            // Force an actual PostgreSQL serialization conflict, not a
            // fabricated 40001: the RR adjudication snapshot is established
            // by advisory lock acquisition. Pause at after_lock, then update
            // the admitted journal row in another transaction, committing
            // a new tuple version without changing its logical contents.
            // Only this disposable database is involved.
            let entered!:()=>void;
            let resume!:()=>void;
            const locked=new Promise<void>(resolve=>{entered=resolve;});
            const gate=new Promise<void>(resolve=>{resume=resolve;});
            let paused=false;
            let sqlState:unknown;
            env.uow.setFaultHooks({inject:async point=>{
              if(point==='after_lock'&&!paused){paused=true;entered();await gate;}
            },observeTransactionError:err=>{sqlState=(err as {code?:string})?.code;}});
            const conflicted=sendFinal(0);
            try{
              await Promise.race([locked,conflicted.then(response=>{
                // This race branch also runs after the barrier wins; never consume
                 // the response owned by the subsequent recovery assertions.
                 throw new Error('H1 returned before contention barrier: '+response.status);
              }),new Promise<never>((_,reject)=>{
                const timer=setTimeout(()=>reject(new Error('H1 contention barrier timeout')),15000);
                timer.unref();
              })]);
              const changed=await env.pool.query(`
                UPDATE command_admission_journal SET outcome=outcome
                WHERE series_key=$1 AND player_id=$2 AND idempotency_key=$3 AND outcome='pending'
                RETURNING admission_id
              `,[first.seriesId,first.playerId,bodies[0]!.idempotencyKey]);
              assert.equal(changed.rowCount,1);
            }finally{resume();}
            const conflictResponse=await conflicted;
            env.uow.clearFaultHooks();
            assert.equal(sqlState,'40001');
            assert.equal(conflictResponse.status,503,await conflictResponse.clone().text());
            await conflictResponse.text();
            const pending=await env.pool.query(`
              SELECT j.outcome,j.result_json,
                (SELECT count(*)::int FROM tournament_daily_series_completion WHERE series_id=$1::uuid) AS publications,
                (SELECT count(*)::int FROM ${certTable} WHERE series_id=$1::uuid) AS certificates
              FROM command_admission_journal j
              WHERE j.series_key=$1::text AND j.player_id=$2 AND j.idempotency_key=$3
            `,[first.seriesId,first.playerId,bodies[0]!.idempotencyKey]);
            assert.deepEqual(pending.rows,[{outcome:'pending',result_json:null,publications:0,certificates:0}]);
            const rewardCounts=async()=> (await env.pool.query(`
              SELECT
                (SELECT count(*)::int FROM player_progression_award WHERE source_type='official_series' AND source_id=$1::text) AS xp_awards,
                (SELECT count(*)::int FROM player_progression_live_recovery WHERE series_id=$1::uuid) AS outbox,
                (SELECT count(*)::int FROM player_badge_award WHERE player_id=$2 AND badge_id='loyalty') AS loyalty
            `,[first.seriesId,first.playerId])).rows[0];
            assert.deepEqual(await rewardCounts(),{xp_awards:0,outbox:0,loyalty:0});
            // Simulate response loss after durable COMMIT on retry of A.
            let lost=0;
            env.uow.setFaultHooks({afterCommitBeforeResponse:async()=>{
              lost++;throw new Error('test H1 response lost after commit');
            }});
            try{
              const response=await sendFinal(0);
              assert.equal(response.status,503,await response.clone().text());
              await response.text();
              assert.equal(lost,1);
            }finally{env.uow.clearFaultHooks();}
            const durable=await env.pool.query(`
              SELECT j.outcome,
                (SELECT count(*)::int FROM tournament_daily_series_completion WHERE series_id=$1::uuid) AS publications,
                (SELECT count(*)::int FROM ${certTable} WHERE series_id=$1::uuid) AS certificates
              FROM command_admission_journal j
              WHERE j.series_key=$1::text AND j.player_id=$2 AND j.idempotency_key=$3
            `,[first.seriesId,first.playerId,bodies[0]!.idempotencyKey]);
            assert.deepEqual(durable.rows,[{outcome:'applied',publications:1,certificates:1}]);
            assert.deepEqual(await rewardCounts(),{xp_awards:0,outbox:1,loyalty:0});
            const recoveryEnv={PZD_PLAYER_PROGRESSION_ENABLED:'true'};
            const options={env:recoveryEnv,provenanceKey:'test-only-celestial-http-publication-key',nowMs:Date.now()+1000};
            // No LIVE_SINCE: prove the publication-linked outbox, not a
            // historical sweep, is sufficient for recovery after response loss.
            const disabled=await runOfficialSeriesLiveRecoveryBatch(env.pool,{...options,env:{PZD_PLAYER_PROGRESSION_ENABLED:'false'}});
            assert.equal(disabled.scanned,0);
            assert.deepEqual(await rewardCounts(),{xp_awards:0,outbox:1,loyalty:0});
            const batches=await Promise.all([runOfficialSeriesLiveRecoveryBatch(env.pool,options),runOfficialSeriesLiveRecoveryBatch(env.pool,options)]);
            assert.equal(batches.reduce((sum,b)=>sum+b.granted,0),1);
            assert.equal(batches.reduce((sum,b)=>sum+b.enqueuedFromFence,0),0);
            assert.deepEqual(await rewardCounts(),{xp_awards:1,outbox:0,loyalty:0});
            const repeated=await awardOfficialSeriesXp(env.pool,first.playerId,first.seriesId,{env:recoveryEnv,provenanceKey:options.provenanceKey});
            assert.equal(repeated?.duplicatePrevented,true);
            const receipt=await progressionAwardWireForOfficialSeries(env.pool,first.playerId,first.seriesId,recoveryEnv);
            assert.equal(receipt?.xpDelta,100);
            assert.equal(receipt?.awardedTotalXP,100);
            assert.equal(await progressionAwardWireForOfficialSeries(env.pool,players[1]!.playerId,first.seriesId,recoveryEnv),undefined);
            // Badge reconciliation is an explicit existing server operation,
            // not an automatic outbox worker. Two independent calls must
            // converge on one daily loyalty occurrence.
            await Promise.all([reconcileLoyaltyAndUnstoppable(env.pool,first.playerId),reconcileLoyaltyAndUnstoppable(env.pool,first.playerId)]);
            assert.deepEqual(await rewardCounts(),{xp_awards:1,outbox:0,loyalty:1});
            const xp=await env.pool.query('SELECT xp::int,revision::int FROM player_progression WHERE player_id=$1',[first.playerId]);
            assert.deepEqual(xp.rows,[{xp:100,revision:1}]);
            assert.deepEqual(await progressionAwardWireForOfficialSeries(env.pool,first.playerId,first.seriesId,recoveryEnv),receipt);
            console.log('PZD66_H1_REWARD_RECOVERY '+JSON.stringify({rollback:'no rewards',commit:'outbox durable',flagOff:'preserved',workers:2,xp:100,awardRows:1,outbox:0,loyalty:1,duplicate:'prevented',crossOwner:'denied'}));
            console.log('PZD66_H1_FORCED_RECOVERY '+JSON.stringify({sqlState,conflictStatus:503,afterConflict:'pending',lostResponseStatus:503,afterCommit:'applied',publications:1,certificates:1}));
            }
            const attempts=await Promise.all([sendFinal(0),sendFinal(1),sendFinal(0)]);
            const statuses=attempts.map(response=>response.status);
            const completed=new Map<number,WireMove>();
            for(const [index,response] of attempts.entries()){
              const i=index===1?1:0;
              assert.ok(response.status===200||response.status===503,await response.clone().text());
              if(response.status===200){
                const result=await response.json() as WireMove;
                assertPublic(result);
                assert.equal(result.decision,'apply');
                const prior=completed.get(i);
                if(prior)assert.deepEqual(result.admissionResult,prior.admissionResult);
                else completed.set(i,result);
              }else await response.text();
            }
            for(const i of [0,1]){
              // Serialization failure must remain retryable, not become
              // rejected or receive a second score/award.
              if(!completed.has(i)) completed.set(i,await command(players[i]!,bodies[i]));
              const duplicate=await command(players[i]!,bodies[i]);
              assert.equal(duplicate.duplicateReplay,true);
              assert.deepEqual(duplicate.admissionResult,completed.get(i)!.admissionResult);
            }
            receipts=[completed.get(0)!,completed.get(1)!];
            const ids=players.map(p=>p.seriesId);
            const counts=await env.pool.query(`
              SELECT c.series_id::text,
                (SELECT count(*)::int FROM tournament_daily_series_completion x WHERE x.series_id=c.series_id) AS publications,
                (SELECT count(*)::int FROM ${certTable} x WHERE x.series_id=c.series_id) AS certificates,
                (SELECT count(*)::int FROM tournament_f2b_trusted_provenance x WHERE x.series_id=c.series_id) AS provenance,
                (SELECT count(*)::int FROM tournament_verified_subgame_score x WHERE x.series_id=c.series_id) AS scores,
                (SELECT count(*)::int FROM command_admission_journal j JOIN tournament_daily_series_completion x ON x.h1_admission_id=j.admission_id WHERE x.series_id=c.series_id AND j.outcome='applied') AS applied_h1
              FROM tournament_daily_claim c WHERE c.series_id=ANY($1::uuid[])
            `,[ids]);
            assert.equal(counts.rowCount,2);
            for(const row of counts.rows)assert.deepEqual(row,{series_id:row.series_id,publications:1,certificates:1,provenance:1,scores:6,applied_h1:1});
            console.log('PZD66_CONCURRENT_H1 '+JSON.stringify({statuses,players:2,certificates:2,publications:2,duplicateReplay:'verified'}));
            env.setCandidatePublisher(false);
          } else if (ordinal===6 && best.state.board.status==='ended') {
            // Candidate only for first player; retain a true historical
            // completion for strict backfill and same-run equality tests.
            env.setCandidatePublisher(true);
            env.uow.setFaultHooks({inject:point=>{
              if(point==='before_commit') throw new Error('test certificate commit rollback');
            }});
            try {
              const rejected=await fetch(path(first,'/commands'),{method:'POST',headers:first.headers,body:JSON.stringify(bodies[0])});
              assert.equal(rejected.status,503);
              const rolledBack=await env.pool.query(`
                SELECT
                  (SELECT count(*)::int FROM tournament_daily_series_completion WHERE series_id=$1) AS publications,
                  (SELECT count(*)::int FROM tournament_verified_evidence_certificate WHERE series_id=$1) AS certificates
              `,[first.seriesId]);
              assert.deepEqual(rolledBack.rows[0],{publications:0,certificates:0});
            } finally { env.uow.clearFaultHooks(); }
            const candidateReceipt=await command(first,bodies[0]);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_verified_evidence_certificate WHERE series_id=$1',[first.seriesId])).rows[0].n,1);
            env.setCandidatePublisher(false);
            receipts=[candidateReceipt,await command(players[1]!,bodies[1])];
          } else {
            receipts=await Promise.all(players.map((p,i)=>command(p,bodies[i])));
          }
          const result=receipts[0]!;
          if (ordinal < 6 && !result.terminal) {
            const fastProfiles = env.profiles.filter(p => p.kind === 'command').slice(-2);
            assert.equal(fastProfiles.length, 2);
            for (const profile of fastProfiles) {
              assert.equal(profile.stages.board_projection_receipt?.count, 1);
              assert.equal(profile.stages.board_projection_fallback, undefined,
                'fresh committed Celestial move must not reread the full board');
              assert.equal(profile.stages.move_commit?.count, 1);
            }
          }
          assert.equal(result.stateHash,receipts[1]!.stateHash);
          assert.deepEqual(result.admissionResult.celestialPresentation,receipts[1]!.admissionResult.celestialPresentation);
          assert.equal(result.scoreDelta,best.result.scoreDelta);
          const presentation=result.admissionResult.celestialPresentation;
          assert.equal(presentation.snapshot.cursor,best.state.cursor);
          assert.equal(presentation.snapshot.cursor-before[0]!.state.cursor,best.comboCount);
          state=best.state;
          totalRows+=best.comboCount;
          acceptedMoves++;
          boards=await Promise.all(players.map(read));
          assert.deepEqual(boards[0]!.state,boards[1]!.state);
          assert.deepEqual(boards[0]!.state,presentation.snapshot);
          for (let i = 0; i < receipts.length; i++) {
            const projected = receipts[i]!.authoritativeBoard;
            if(!projected && scenario==='deferred' && ordinal===6 && result.terminal){
              // Original response precedes publication. The supplementary
              // board is optional in that specific pending-H1 case; the
              // immutable presentation/score and owned GET /board above are
              // still mandatory and compared for exact equality.
              assert.equal(receipts[i]!.awaitAdvance,true);
              assert.deepEqual(receipts[i]!.admissionResult.celestialPresentation.snapshot,boards[i]!.state);
              assert.equal(boards[i]!.stateHash,receipts[i]!.stateHash);
              continue;
            }
            assert.ok(projected, 'committed move must include its owned projection in this isolated test');
            assert.equal(projected.boardRevision, boards[i]!.boardRevision);
            assert.equal(projected.stateHash, boards[i]!.stateHash);
            assert.deepEqual(projected.state, boards[i]!.state);
          }
          if(acceptedMoves===1 || (ordinal===6 && state.board.status==='ended')){
            const duplicate=await command(first,bodies[0]);
            assert.equal(duplicate.duplicateReplay,true);
            assert.deepEqual(duplicate.admissionResult,result.admissionResult);
            assert.deepEqual((await read(first)).state,boards[0]!.state);
          }
          assert.ok(acceptedMoves<=114,'move budget exceeded');
        }
        scores.push(state.board.score);
        for (const player of players) {
          const full = await projectionLedger.list(player.seriesId, player.playerId, ordinal);
          const checkpoint = await projectionLedger.projectionCheckpoint(player.seriesId, player.playerId, ordinal);
          const last = full[full.length - 1]!;
          assert.equal(checkpoint.count, full.length);
          const moves = full.map(entry => entry.move);
          const replay = replayRanked(scenarioRules, binding.rankedInitialJson, moves, engine);
          assert.ok(replay.ok);
          let reference = parseRankedInitial(scenarioRules, binding.rankedInitialJson);
          for (let i = 0; i < moves.length; i++) {
            const before = rankedHash(reference);
            const step = applyRankedMove(reference, moves[i]!, engine);
            assert.equal(step.kind, 'applied');
            if (step.kind !== 'applied') throw new Error('reference replay rejected');
            assert.deepEqual(replay.steps[i], { applied: step.applied, beforeHash: before, afterHash: rankedHash(step.next) });
            reference = step.next;
          }
          assert.equal(replay.stateHash, rankedHash(reference));
          assert.deepEqual(replay.finalState, reference);
          assert.deepEqual(checkpoint.last, {
            rulesVersion:last.rulesVersion, challengeId:last.challengeId, stateHashAfter:last.stateHashAfter,
            boardRevisionAfter:last.boardRevisionAfter, scoreAfter:last.scoreAfter,
            admissionSeq:last.admissionSeq, admissionId:last.admissionId,
          });
        }
        if(ordinal<6){
          assert.equal(boards[0]!.awaitAdvance,true);
          assert.equal(boards[0]!.resultsPublished,false);
          await Promise.all(players.map(p=>command(p,{commandType:'advance',idempotencyKey:'advance-'+ordinal})));
        }else{
          assert.equal(boards[0]!.resultsPublished,true);
          assert.equal(boards[1]!.resultsPublished,true);
        }
      }
      assert.ok(totalRows>0,'must exercise incoming rows');
      for(const player of players){
        const response=await fetch(path(player,'/results'),{headers:player.headers});
        assert.equal(response.status,200,await response.clone().text());
        const results=await response.json() as {games:{ordinal:number;score:number}[];easy:number;medium:number;hard:number;all:number};
        assert.deepEqual(results.games.map(g=>g.score),scores);
        assert.equal(results.easy,scores.slice(0,3).reduce((a,b)=>a+b,0));
        assert.equal(results.medium,scores.slice(3,5).reduce((a,b)=>a+b,0));
        assert.equal(results.hard,scores[5]);
        assert.equal(results.all,scores.reduce((a,b)=>a+b,0));
      }
      assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_series_completion')).rows[0].n,2);
      assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_celestial_row_plan')).rows[0].n,6);
      if(scenario==='deferred'){
        const resultProfiles=env.profiles.filter(p=>p.kind==='results').slice(-2);
        assert.equal(resultProfiles.length,2);
        for(const profile of resultProfiles){
          assert.equal(profile.stages.publication_proof,undefined);
          assert.equal(profile.stages.results_authorization?.count,1);
          assert.equal(profile.stages.results_score_read,undefined);
        }
        // Real PostgreSQL: old correlated digest and new set-oriented digest
        // must agree for published rows, singleton, empty input and a missing
        // UUID. No mocked evidence or disabled verification.
        const checkEvidenceParity=async(ids:string[])=>{
          const connection=await env.pool.connect();
          try{
            await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            await assertEvidenceQueryParityCandidate(connection,ids);
            await connection.query('COMMIT');
          }catch(error){await connection.query('ROLLBACK');throw error;}
          finally{connection.release();}
        };
        const initialIds=players.map(p=>p.seriesId);
        await checkEvidenceParity([]);
        await checkEvidenceParity([initialIds[0]!]);
        await checkEvidenceParity([...initialIds,randomUUID()]);
        // CI load gates exercise independent real HTTP series, durable
        // H1 enqueue, separate worker and certificate reads. No cloned seal
        // or fake completion row. Current geometry remains pinned.
        if(process.env.PZD79_ASYNC_LOAD==='1'){
          assert.ok(certificateAuthority);
          process.env.PZD_PUBLIC_PROFILE_ENABLED='true';
          process.env.PZD_VISIBILITY_TERMS_VERSION='pzd-61-provider-photo-visibility-v1';
          env.uow.setSixGamePublisher(null);
          env.uow.setTestOnlyDeferredVerificationCandidate(true);
          const allPlayers=[...players];
          const leagueLoadPacer=new LeagueLoadPacer(()=>performance.now(),ms=>sleep(ms));
          const total=scores.reduce((sum,score)=>sum+score,0);
          const key='test-only-celestial-http-publication-key';
          const weekStart=formatUtcDate(utcWeekMondayMs(Date.parse(env.today+'T00:00:00Z')));
          const prepare=async(index:number)=>{
            const player=await claim(await open('pzd79-async-load-'+index));
            for(let ordinal=1;ordinal<=6;ordinal++){
              let view=await read(player);
              assert.equal(view.ordinal,ordinal);
              let turn=0;
              const moves=loadMoves.filter(m=>m.ordinal===ordinal);
              for(const step of moves){
                const body={commandType:'move',idempotencyKey:'async-'+ordinal+'-'+turn++,
                  move:{offerIndex:step.move.offerIndex,tap:[step.move.tap.row,step.move.tap.column],
                    expectedBoardRevision:view.boardRevision,writerGeneration:view.writerGeneration}};
                if(ordinal===6&&turn===moves.length)return {player,body};
                await command(player,body);
                view=await read(player);
              }
              if(ordinal<6)await command(player,{commandType:'advance',idempotencyKey:'async-advance-'+ordinal});
            }
            throw new Error('PZD79_FINAL_MOVE_MISSING');
          };
          const finish=async({player,body}:Awaited<ReturnType<typeof prepare>>,parallelWorker=false)=>{
            await command(player,body);
            if(!parallelWorker)assert.equal((await read(player)).verificationState,'pending');
            const receipt=await fetch(path(player,'/results'),{headers:player.headers});
            if(parallelWorker&&receipt.status===200){
              // A fast concurrently running verifier may already have committed.
              const result=await receipt.json() as {games:{score:number}[];all:number};
              assert.deepEqual(result.games.map(game=>game.score),scores);assert.equal(result.all,total);
            }else{
              assert.equal(receipt.status,202);
              assert.deepEqual(await receipt.json(),{seriesId:player.seriesId,verificationState:'pending'});
            }
            return player;
          };
          const add=async(index:number)=>finish(await prepare(index));
          for(const target of process.env.PZD66_SCALE_LOAD==='1'?[500,1000]:[25,100]){
            const previous=allPlayers.length;
            const pgBefore=await pgLoadSample(env.pool);
            const pgCpuBefore=await pgContainerCpuUsec();
            const cpu=process.cpuUsage(),start=performance.now();
            while(allPlayers.length<target){
              const offset=allPlayers.length;
              allPlayers.push(...await Promise.all(Array.from({length:Math.min(4,target-offset)},(_,i)=>add(offset+i))));
            }
            const httpElapsedMs=performance.now()-start;
            const usage=process.cpuUsage(cpu);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM tournament_verification_job WHERE state='pending'")).rows[0].n,target-previous);
            const pgAfterIngress=await pgLoadSample(env.pool);
            const pgCpuAfterIngress=await pgContainerCpuUsec();
            const queueBefore=await env.pool.query(`SELECT count(*)::int AS pending,
              COALESCE(EXTRACT(EPOCH FROM (clock_timestamp()-min(enqueued_at)))*1000,0)::bigint::text AS oldest_pending_ms
              FROM tournament_verification_job WHERE state='pending'`);
            const {result:metrics,lockSamples}=await withPgLockSamples(env.pool,()=>runIsolatedWorker(target-previous));
            const pgAfterWorker=await pgLoadSample(env.pool);
            const pgCpuAfterWorker=await pgContainerCpuUsec();
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM tournament_verification_job WHERE state='published'")).rows[0].n,target);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM tournament_daily_series_completion')).rows[0].n,target);
            const rewardPerf=createRequestPerformance();
            await withRequestPerformance(rewardPerf,async()=>{
              for(let i=0;i<Math.ceil((target-previous)/25)+1;i++){
                const reward=await runOfficialSeriesLiveRecoveryBatch(env.pool,{
                  limit:25,env:{PZD_PLAYER_PROGRESSION_ENABLED:'true'},provenanceKey:key,
                  testOnlyCertificateAuthorityCandidate:certificateAuthority,
                });
                assert.equal(reward.quarantined,0);assert.equal(reward.deferred,0);
                if(reward.scanned===0)break;
              }
              for(let i=0;i<Math.ceil((target-previous)/25)+1;i++){
                if(await drainLeagueProjectionOutbox(env.pool,25,key,certificateAuthority)===0)break;
              }
              for(let i=0;i<target-previous;i++){
                assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),'projected');
              }
              assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),'idle');
            });
            assert.equal(finishRequestPerformance(rewardPerf).publication_proof,undefined);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_progression_award WHERE source_type='official_series'")).rows[0].n,target);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_progression WHERE xp=100 AND revision=1")).rows[0].n,target);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_verified_score_projection')).rows[0].n,target);
            assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_badge_award WHERE badge_id='loyalty'")).rows[0].n,target);
            assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM player_progression_live_recovery')).rows[0].n,0);
            // Include the entire real cohort in the exact-byte parity gate.
            // Run outside the measured ranking interval.
            await checkEvidenceParity(allPlayers.map(p=>p.seriesId));
            // Product read workload: real authenticated league/standings and
            // league/summit HTTP endpoints. One season, all real completed
            // players, independently check unique membership and rewards.
            const membership=await env.pool.query<{
              player_id:string;group_id:string;tier_index:number;total_score:string;series_count:number;capacity:number;
            }>(`SELECT m.player_id,m.group_id,m.tier_index,w.total_score,w.series_count,g.capacity
                  FROM league_player_membership m JOIN league_season s ON s.season_id=m.season_id
                  JOIN league_weekly_score_projection w ON w.season_id=m.season_id AND w.player_id=m.player_id
                  JOIN league_competition_group g ON g.season_id=m.season_id AND g.group_id=m.group_id
                 WHERE s.week_start=$1::date ORDER BY w.total_score DESC,m.player_id ASC`,[weekStart]);
            assert.equal(membership.rows.length,target);
            assert.deepEqual(new Set(membership.rows.map(r=>r.player_id)),new Set(allPlayers.map(p=>p.playerId)));
            assert.ok(membership.rows.every(r=>Number(r.total_score)===total&&r.series_count===1));
            // Actual profile table and one confirmed profile per real test
            // account. No mocked profile joins or consent bypass at read time.
            await env.pool.query(`INSERT INTO public.player_public_profile
              (player_id,public_id,nickname,nickname_key,avatar_kind,avatar_key,terms_version)
              SELECT player_id,gen_random_uuid(),'Fixture-'||player_id,'fixture-'||player_id,'bundled','avatar_01',$2
                FROM unnest($1::text[]) AS p(player_id)
              ON CONFLICT(player_id) DO UPDATE SET terms_version=EXCLUDED.terms_version`,
              [allPlayers.map(p=>p.playerId),process.env.PZD_VISIBILITY_TERMS_VERSION]);
            const publicRows=await env.pool.query<{player_id:string;public_id:string}>(`SELECT player_id,public_id::text
              FROM public.player_public_profile WHERE player_id=ANY($1::text[])`,[allPlayers.map(p=>p.playerId)]);
            assert.equal(publicRows.rows.length,target);
            const publicIds=new Map(publicRows.rows.map(r=>[r.player_id,r.public_id]));
            const groups=new Map<string,typeof membership.rows>();
            for(const row of membership.rows){
              const group=groups.get(row.group_id)??[];
              group.push(row);groups.set(row.group_id,group);
              assert.ok(group.length<=row.capacity&&row.capacity<=20);
            }
            const topTier=Math.max(...membership.rows.map(r=>r.tier_index));
            const eligible=membership.rows.filter(r=>r.tier_index===topTier);
            const top20=eligible.slice(0,20);
            const maintainedTier=await env.pool.query(
              `SELECT t.tier_index,t.eligible_count FROM league_summit_tier t
                JOIN league_season s ON s.season_id=t.season_id WHERE s.week_start=$1::date`,[weekStart]);
            assert.equal(maintainedTier.rows.length,1);
            assert.equal(Number(maintainedTier.rows[0].tier_index),topTier);
            assert.equal(Number(maintainedTier.rows[0].eligible_count),eligible.length);
            const expectedTop=await readLeagueSummit(env.pool,allPlayers[0]!.playerId,null);
            assert.deepEqual((expectedTop.rows as Array<{playerId:string}>).map(r=>r.playerId),top20.map(r=>r.player_id));
            assert.equal(expectedTop.nextCursor,null);
            const byId=new Map(allPlayers.map(p=>[p.playerId,p]));
            const memberById=new Map(membership.rows.map(r=>[r.player_id,r]));
            const getFresh=(id:string)=>{
              const original=byId.get(id);assert.ok(original);
              // League reads are account-scoped: a fresh fixture-signed
              // bearer, resolved by real issuer/subject mapping, not an
              // expired gameplay session or authentication bypass.
              return {playerId:id,headers:{authorization:env.bearer(original.subject)}};
            };
            const fetchBoard=async(board:'standings'|'summit',viewer:ReturnType<typeof getFresh>)=>{
              const response=await fetch(env.base+'/v1/tournament/league/'+board,{headers:viewer.headers});
              assert.equal(response.status,200);
              const payload=await response.json() as {rows:Array<{score:number;rank:number;self:boolean;publicId?:string;level?:number;frameTier?:string;totalXP?:number}>;membership?:{groupId:string};summit?:{tierIndex:number;eligibleCount:number};nextCursor?:string|null;engineReplayCount:number};
              const group=memberById.get(viewer.playerId)!;
              const expected=board==='standings'?groups.get(group.group_id)!:top20;
              assert.equal(payload.rows.length,expected.length);
              assert.ok(payload.rows.length<=20);
              assert.equal(payload.engineReplayCount,0);
              assert.deepEqual(payload.rows.map(r=>({score:r.score,rank:r.rank,self:r.self})),
                expected.map(r=>({score:Number(r.total_score),rank:1,self:r.player_id===viewer.playerId})));
              assert.deepEqual(payload.rows.map(r=>r.publicId),expected.map(r=>publicIds.get(r.player_id)));
              assert.ok(payload.rows.every(r=>Number.isSafeInteger(r.level)&&r.level!>=1&&typeof r.frameTier==='string'&&r.totalXP===undefined));
              if(board==='standings')assert.equal(payload.membership?.groupId,group.group_id);
              else{
                assert.equal(payload.summit?.tierIndex,topTier);
                assert.equal(payload.summit?.eligibleCount,eligible.length);
                assert.equal(payload.nextCursor,null);
              }
              return payload;
            };
            // Verify each real competition group using its own authorized
            // viewer; verify inclusion/exclusion at the Summit boundary.
            const indexedIntegrity=await env.pool.query(`SELECT
              NOT EXISTS(SELECT 1 FROM league_group_seat s WHERE s.seats_used<>
                (SELECT count(*) FROM league_player_membership m WHERE (m.season_id,m.group_id)=(s.season_id,s.group_id)))
              AND NOT EXISTS(SELECT 1 FROM league_weekly_score_projection w JOIN league_player_membership m USING(season_id,player_id)
                WHERE w.tier_index<>m.tier_index OR w.group_id<>m.group_id)
              AND to_regclass('public.league_weekly_tier_score_idx') IS NOT NULL
              AND to_regclass('public.league_open_seat_idx') IS NOT NULL AS ready`);
            assert.equal(indexedIntegrity.rows[0]?.ready,true);
            for(const group of groups.values()){
              await leagueLoadPacer.beforeRequest(group[0]!.player_id);
              await fetchBoard('standings',getFresh(group[0]!.player_id));
            }
            await leagueLoadPacer.beforeRequest(top20[0]!.player_id);
            await fetchBoard('summit',getFresh(top20[0]!.player_id));
            // A hot neutral proof cache must not cache viewer-specific identity.
            const blocker=top20[0]!.player_id,blocked=top20[1]!.player_id;
            const hotBeforeBlock=leagueEvidenceCacheMetrics(env.pool);
            await env.pool.query('INSERT INTO player_block(blocker_player_id,blocked_player_id) VALUES($1,$2)',[blocker,blocked]);
            try{
              await leagueLoadPacer.beforeRequest(blocker);
              const hidden=await fetch(env.base+'/v1/tournament/league/summit',{headers:getFresh(blocker).headers});
              assert.equal(hidden.status,200);
              const hiddenPayload=await hidden.json() as {rows:Array<{score:number;publicId?:string;level?:number;frameTier?:string}>};
              assert.equal(hiddenPayload.rows[1]?.score,Number(top20[1]!.total_score));
              assert.equal(hiddenPayload.rows[1]?.publicId,undefined);
              assert.equal(hiddenPayload.rows[1]?.level,undefined);
              assert.equal(hiddenPayload.rows[1]?.frameTier,undefined);
              await leagueLoadPacer.beforeRequest(top20[2]!.player_id);
              await fetchBoard('summit',getFresh(top20[2]!.player_id));
              const hotAfterBlock=leagueEvidenceCacheMetrics(env.pool);
              assert.equal(hotAfterBlock.fullReads,hotBeforeBlock.fullReads);
              assert.equal(hotAfterBlock.headerHits,hotBeforeBlock.headerHits+2);
            }finally{
              await env.pool.query('DELETE FROM player_block WHERE blocker_player_id=$1 AND blocked_player_id=$2',[blocker,blocked]);
            }
            await leagueLoadPacer.beforeRequest(blocker);
            await fetchBoard('summit',getFresh(blocker));
            await leagueLoadPacer.beforeRequest(top20[0]!.player_id);
            const rejectedCursor=await fetch(env.base+'/v1/tournament/league/summit?cursor=old',
              {headers:getFresh(top20[0]!.player_id).headers});
            assert.equal(rejectedCursor.status,400);
            assert.deepEqual(await rejectedCursor.json(),{error:'MALFORMED_REQUEST'});
            await new Promise<void>(resolve=>setImmediate(resolve));
            const outside=membership.rows.find(r=>!top20.some(t=>t.player_id===r.player_id));
            if(outside){await leagueLoadPacer.beforeRequest(outside.player_id);await fetchBoard('summit',getFresh(outside.player_id));}
            const concurrency=target===25?5:10;
            // Spread load over real accounts and competition groups, keep
            // all sessions fresh for the 30-second measured interval.
            const coverage=[...groups.values()].map(g=>g[0]!.player_id);
            const viewerIds=[...new Set([...coverage,...membership.rows.map(r=>r.player_id)])];
            assert.equal(viewerIds.length,target);
            assert.ok(viewerIds.length>=concurrency);
            for(const board of ['standings','summit'] as const){
              const viewers=viewerIds.map(getFresh);
              const pgBeforeRead=await pgLoadSample(env.pool);
              const pgCpuBeforeRead=await pgContainerCpuUsec();
              const before={...env.leagueReadMetrics[board]};
              const cacheBefore=leagueEvidenceCacheMetrics(env.pool);
              const readCpu=process.cpuUsage(),begin=performance.now();
              let requests=0,pacingWaitMs=0;
              const seenViewers=new Set<string>();
              const latencySamples:number[]=[];
              await Promise.all(Array.from({length:concurrency},async(_,lane)=>{
                let i=lane;
                do{
                  const viewer=viewers[i]!;
                  pacingWaitMs+=await leagueLoadPacer.beforeRequest(viewer.playerId);
                  const requestStart=performance.now();
                  await fetchBoard(board,viewer);
                  seenViewers.add(viewer.playerId);
                  assert.ok(latencySamples.length<100_000,'request latency sample bound exceeded');
                  latencySamples.push(performance.now()-requestStart);
                  requests++;i+=concurrency;if(i>=viewers.length)i=lane;
                }
                while(performance.now()-begin<30000);
              }));
              const elapsedMs=performance.now()-begin,readUsage=process.cpuUsage(readCpu);
              await new Promise<void>(resolve=>setImmediate(resolve));
              const after=env.leagueReadMetrics[board];
              assert.equal(after.requests-before.requests,requests);
              assert.equal(after.errors-before.errors,0);
              assert.equal(after.replays-before.replays,0);
              assert.equal(after.readStages-before.readStages,requests);
              const cacheAfter=leagueEvidenceCacheMetrics(env.pool);
              const evidenceCache={headerHits:cacheAfter.headerHits-cacheBefore.headerHits,
                headerMisses:cacheAfter.headerMisses-cacheBefore.headerMisses,
                fullReads:cacheAfter.fullReads-cacheBefore.fullReads,
                rowsValidated:cacheAfter.rowsValidated-cacheBefore.rowsValidated};
              assert.equal(evidenceCache.headerHits+evidenceCache.headerMisses,requests);
              assert.equal(evidenceCache.fullReads,evidenceCache.headerMisses);
              assert.ok(evidenceCache.headerHits>=requests*.95,'unchanged verified boards must reuse evidence');
              const pgCpuAfterRead=await pgContainerCpuUsec();
              const latency=latencySummary(latencySamples);
              assert.equal(latency.n,requests);
              console.log('PZD79_ASYNC_LOAD '+JSON.stringify({players:target,board,leagueIndexedMigrationVerified:true,leagueProfileSnapshotVerified:true,leagueEvidenceRevisionVerified:true,leagueEvidenceCache:evidenceCache,eligiblePlayers:eligible.length,groups:groups.size,
                summitRows:top20.length,jobs:metrics.jobs,proofs:metrics.proofs,workerQuotaCores:metrics.quotaCores,workerCpuMs:metrics.cpuMs,workerElapsedMs:metrics.elapsedMs,
                workerFirst25:metrics.first25,workerLast25:metrics.last25,
                pgSamples:{before:pgBefore,afterIngress:pgAfterIngress,afterWorker:pgAfterWorker,beforeRead:pgBeforeRead,afterRead:await pgLoadSample(env.pool)},
                queueBefore:queueBefore.rows[0],lockSamples,latency,pacingWaitMs,actualViewerCount:seenViewers.size,configuredViewers:viewerIds.length,
                pgContainerCpuMs:{ingress:cpuDeltaMs(pgCpuBefore,pgCpuAfterIngress),
                  worker:cpuDeltaMs(pgCpuAfterIngress,pgCpuAfterWorker),read:cpuDeltaMs(pgCpuBeforeRead,pgCpuAfterRead)},
                httpCpuMs:(usage.user+usage.system)/1000,httpElapsedMs,readCpuMs:(readUsage.user+readUsage.system)/1000,elapsedMs,requests,concurrency,
                leagueReads:after.readStages-before.readStages,errors:0,parity:'exact',readReplays:after.replays-before.replays,
                xpAwards:target,leagueProjections:target,loyaltyAwards:target}));
            }
            // Matched same-runner A/B: identical 1000 authenticated requests,
            // same viewers/order, at a planned 100 RPS in five-request batches.
            // ABBA counterbalances drift; full evidence control never skips
            // validation or populates cache. Keep existing 30s stress above.
            for(const board of ['standings','summit'] as const){
              const reference=new Map<string,Awaited<ReturnType<typeof fetchBoard>>>();
              for(const [phase,mode] of (['full','cached','cached','full'] as const).entries()){
                env.setFullLeagueEvidenceControl(mode==='full');
                try{
                  const before={...env.leagueReadMetrics[board]},cacheBefore=leagueEvidenceCacheMetrics(env.pool);
                  const pgBefore=await pgLoadSample(env.pool),cpuBefore=await pgContainerCpuUsec();
                  const begin=performance.now(),samples:number[]=[];
                  let maxScheduleLagMs=0;
                  for(let i=0;i<1000;i+=5){
                    const due=begin+i*10;
                    if(due>performance.now())await sleep(Math.ceil(due-performance.now()));
                    maxScheduleLagMs=Math.max(maxScheduleLagMs,performance.now()-due);
                    await Promise.all(Array.from({length:5},async(_,lane)=>{
                      const id=viewerIds[(i+lane)%viewerIds.length]!;
                      await leagueLoadPacer.beforeRequest(id);
                      const start=performance.now(),payload=await fetchBoard(board,getFresh(id));
                      samples.push(performance.now()-start);
                      const prior=reference.get(id);
                      if(prior)assert.deepEqual(payload,prior);else reference.set(id,payload);
                    }));
                  }
                  const elapsedMs=performance.now()-begin;
                  await new Promise<void>(resolve=>setImmediate(resolve));
                  const cpuAfter=await pgContainerCpuUsec(),pgAfter=await pgLoadSample(env.pool);
                  const after=env.leagueReadMetrics[board],cacheAfter=leagueEvidenceCacheMetrics(env.pool);
                  const hits=cacheAfter.headerHits-cacheBefore.headerHits,fullReads=cacheAfter.fullReads-cacheBefore.fullReads;
                  assert.equal(after.requests-before.requests,1000);assert.equal(after.readStages-before.readStages,1000);
                  assert.equal(after.errors-before.errors,0);assert.equal(after.replays-before.replays,0);
                  assert.equal(hits,mode==='cached'?1000:0);assert.equal(fullReads,mode==='full'?1000:0);
                  assert.equal(cacheAfter.headerMisses-cacheBefore.headerMisses,0);
                  const pgCpuMs=cpuDeltaMs(cpuBefore,cpuAfter);
                  console.log('PZD79_LEAGUE_AB '+JSON.stringify({players:target,board,phase,mode,requests:1000,
                    concurrency:5,offeredRps:100,actualRps:1_000_000/elapsedMs,elapsedMs,maxScheduleLagMs,
                    pgCpuMs,pgCpuPerRequestMs:pgCpuMs===null?null:pgCpuMs/1000,
                    pgBefore,pgAfter,latency:latencySummary(samples),hits,fullReads,errors:0,readReplays:0,parity:'exact'}));
                }finally{env.setFullLeagueEvidenceControl(false);}
              }
            }
          }
          // Separate from the mandatory bulk enqueue/drain cohorts: stage real
          // games one move before completion, then start a continuously polling
          // 0.25-core worker BEFORE the first final move. 1 and 3 finishes/sec
          // are explicit hypothetical traffic rates, not observed production.
          const arrivalCount=60,arrivalPlayers:Awaited<ReturnType<typeof prepare>>[]=[];
          while(arrivalPlayers.length<arrivalCount){
            const offset=arrivalPlayers.length;
            arrivalPlayers.push(...await Promise.all(Array.from({length:Math.min(4,arrivalCount-offset)},(_,i)=>
              prepare(allPlayers.length+offset+i))));
          }
          const arrivalIds=arrivalPlayers.map(entry=>entry.player.seriesId);
          const sampleQueue=async()=>{
            const row=(await env.pool.query<{pending:number;running:number;published:number;oldest_ms:number}>(`
              SELECT count(*) FILTER(WHERE state='pending')::int AS pending,
                count(*) FILTER(WHERE state='running')::int AS running,
                count(*) FILTER(WHERE state='published')::int AS published,
                COALESCE(EXTRACT(EPOCH FROM (clock_timestamp()-min(enqueued_at)
                  FILTER(WHERE state IN ('pending','running'))))*1000,0)::float8 AS oldest_ms
              FROM tournament_verification_job WHERE series_id=ANY($1::uuid[])`,[arrivalIds])).rows[0]!;
            return row;
          };
          assert.deepEqual(await sampleQueue(),{pending:0,running:0,published:0,oldest_ms:0});
          let finished=false,backgroundReads=0,maxOpen=0,maxOldestMs=0,samples=0;
          const phaseEnds:Array<Awaited<ReturnType<typeof sampleQueue>>>=[];
          const measure=async()=>{const q=await sampleQueue();samples++;maxOpen=Math.max(maxOpen,q.pending+q.running);maxOldestMs=Math.max(maxOldestMs,q.oldest_ms);};
          const pgCpuBefore=await pgContainerCpuUsec();
          const worker=runIsolatedWorker(arrivalCount,true).finally(()=>{finished=true;});
          // Hold the rejection until joined, including a failed readiness check.
          void worker.catch(()=>{});
          const traffic=async()=>{
            const readyUntil=performance.now()+30_000;
            while(true){
              assert.ok(!finished,'paced worker exited before arrivals');
              const ready=await env.pool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND application_name='pzd79-paced-verification-test') AS ready`);
              if(ready.rows[0]?.ready===true)break;
              assert.ok(performance.now()<readyUntil,'paced worker startup timeout');await sleep(100);
            }
            const arrivals=async()=>{
              const phases=[{count:30,rate:1},{count:30,rate:3}];
              let index=0;
              for(const phase of phases){
                const start=performance.now();
                for(let i=0;i<phase.count;i++){
                  const due=start+i*1000/phase.rate;
                  if(due>performance.now())await sleep(Math.ceil(due-performance.now()));
                  await finish(arrivalPlayers[index++]!,true);
                  await measure();
                }
                phaseEnds.push(await sampleQueue());
              }
            };
            const readTraffic=async()=>{
              while(!finished){
                const start=performance.now(),viewer=allPlayers[backgroundReads%allPlayers.length]!;
                const board=backgroundReads%2===0?'standings':'summit';
                const response=await fetch(env.base+'/v1/tournament/league/'+board,
                  {headers:{authorization:env.bearer(viewer.subject)}});
                assert.equal(response.status,200);
                const result=await response.json() as {rows:unknown[];engineReplayCount:number;nextCursor?:string|null};
                assert.ok(result.rows.length<=20);assert.equal(result.engineReplayCount,0);
                if(board==='summit')assert.equal(result.nextCursor,null);
                backgroundReads++;
                if(backgroundReads%10===0)await measure();
                const delay=100-(performance.now()-start);if(delay>0&&!finished)await sleep(Math.ceil(delay));
              }
            };
            const settled=await Promise.allSettled([arrivals(),readTraffic()]);
            for(const result of settled)if(result.status==='rejected')throw result.reason;
          };
          const settled=await Promise.allSettled([worker,traffic()]);
          if(settled[0].status==='rejected')throw settled[0].reason;
          if(settled[1].status==='rejected')throw settled[1].reason;
          const pacedWorker=settled[0].value;
          const pgCpuAfter=await pgContainerCpuUsec();
          const completions=await env.pool.query<{state:string;attempts:number;duration_ms:number;enqueued_ms:number;finished_ms:number}>(`
            SELECT state,attempts,EXTRACT(EPOCH FROM (finished_at-enqueued_at))*1000::float8 AS duration_ms,
              EXTRACT(EPOCH FROM enqueued_at)*1000::float8 AS enqueued_ms,
              EXTRACT(EPOCH FROM finished_at)*1000::float8 AS finished_ms
              FROM tournament_verification_job WHERE series_id=ANY($1::uuid[]) ORDER BY enqueued_at,series_id`,[arrivalIds]);
          assert.equal(completions.rows.length,arrivalCount);
          assert.ok(completions.rows.every(r=>r.state==='published'&&r.attempts===1&&Number(r.duration_ms)>0));
          const terminal=await sampleQueue();assert.deepEqual(terminal,{pending:0,running:0,published:arrivalCount,oldest_ms:0});
          const durations=completions.rows.map(r=>Number(r.duration_ms));
          const actualArrivalRps=(start:number,end:number)=>(end-start)/(Number(completions.rows[end]!.enqueued_ms)-Number(completions.rows[start]!.enqueued_ms))*1000;
          const drainMs=Math.max(...completions.rows.map(r=>Number(r.finished_ms)))-Number(completions.rows.at(-1)!.enqueued_ms);
          for(let i=0;i<Math.ceil(arrivalCount/25)+1;i++){
            const reward=await runOfficialSeriesLiveRecoveryBatch(env.pool,{limit:25,env:{PZD_PLAYER_PROGRESSION_ENABLED:'true'},provenanceKey:key,testOnlyCertificateAuthorityCandidate:certificateAuthority});
            assert.equal(reward.quarantined,0);assert.equal(reward.deferred,0);if(reward.scanned===0)break;
          }
          for(let i=0;i<Math.ceil(arrivalCount/25)+1;i++){if(await drainLeagueProjectionOutbox(env.pool,25,key,certificateAuthority)===0)break;}
          for(let i=0;i<arrivalCount;i++)assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),'projected');
          assert.equal(await drainCertifiedBadgeProjectionCandidate(env.pool,certificateAuthority),'idle');
          const expectedTotal=allPlayers.length+arrivalCount;
          assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_progression_award WHERE source_type='official_series'")).rows[0].n,expectedTotal);
          assert.equal((await env.pool.query('SELECT count(*)::int AS n FROM league_verified_score_projection')).rows[0].n,expectedTotal);
          assert.equal((await env.pool.query("SELECT count(*)::int AS n FROM player_badge_award WHERE badge_id='loyalty'")).rows[0].n,expectedTotal);
          await checkEvidenceParity(arrivalIds);
          assert.ok(backgroundReads>0&&samples>=arrivalCount);
          console.log('PZD79_PACED_QUEUE '+JSON.stringify({basePlayers:allPlayers.length,arrivals:arrivalCount,
            offeredFinishRps:[1,3],actualFinishRps:[actualArrivalRps(0,29),actualArrivalRps(30,59)],backgroundReads,
            samples,maxOpen,maxOldestMs,phaseEnds,drainMs,terminal,completionLatency:latencySummary([...durations]),
            completionLatencyByPhase:[latencySummary(durations.slice(0,30)),latencySummary(durations.slice(30))],worker:pacedWorker,
            pgCpuMs:cpuDeltaMs(pgCpuBefore,pgCpuAfter),xpAwards:expectedTotal,leagueProjections:expectedTotal,loyaltyAwards:expectedTotal,parity:'exact'}));
          env.uow.setTestOnlyDeferredVerificationCandidate(false);
        }
        return;
      }
      if(concurrentFinalization){
        const reader=await env.pool.connect();
        try{
          await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          const key='test-only-celestial-http-publication-key';
          const verified=scenario==='forced'
            ?await readRotatedCertificateBatchCandidate(reader,players.map(p=>p.seriesId),new CertificateKeyPolicy(atomicRotation,key),atomicRotation[0].id)
            :await readVerifiedCertificateBatchCandidate(reader,players.map(p=>p.seriesId),key);
          if(scenario==='forced'){
            assert.equal(Number((await reader.query('SELECT count(*) AS n FROM public.tournament_verified_evidence_certificate')).rows[0].n),0);
            assert.equal(Number((await reader.query('SELECT count(*) AS n FROM public.tournament_rotatable_evidence_certificate')).rows[0].n),2);
            console.log('PZD66_ATOMIC_V3_H1 '+JSON.stringify({rows:2,prototypeRows:0,epoch:atomicRotation[0].id,forcedConflict:'verified',responseLoss:'verified',rewards:'verified'}));
          }
          assert.equal(verified.length,2);
          assert.ok(verified.every(result=>result.all===scores.reduce((a,b)=>a+b,0)));
          await reader.query('COMMIT');
        }finally{try{await reader.query('ROLLBACK');}finally{reader.release();}}
        return;
      }
      // CI-host profiling baseline, not a staging SLO or load test. Separate
      // finalization from ordinary commands by the publication timing marker.
      const summarize = (values: number[]) => {
        const sorted = [...values].sort((a,b) => a-b);
        const quantile = (q: number) => sorted.length ? Math.round(sorted[Math.ceil(q*sorted.length)-1]!) : null;
        return { count: sorted.length, p50: quantile(.5), p95: quantile(.95), p99: quantile(.99) };
      };
      const groups = {
        ordinaryCommand: env.profiles.filter(p => p.kind === 'command' && !p.stages.publication),
        publicationCommand: env.profiles.filter(p => p.kind === 'command' && p.stages.publication),
        board: env.profiles.filter(p => p.kind === 'board'),
        results: env.profiles.filter(p => p.kind === 'results'),
      };
      for (const [kind, samples] of Object.entries(groups)) {
        assert.ok(samples.length > 0, 'missing profiling group: '+kind);
        const stages = Object.fromEntries(['command','board_projection','publication','publication_proof','post_commit_awards','engine_replay','pool_acquire','weekly_lock_wait','series_lock_wait','results_authorization'].map(stage => {
          const values = samples.flatMap(p => {
            const metric = p.stages[stage as keyof typeof p.stages];
            return metric ? [metric.durationMs] : [];
          });
          return [stage, summarize(values)];
        }));
        console.log('PZD66_CI_PROFILE '+JSON.stringify({kind, elapsedMs:summarize(samples.map(p=>p.elapsedMs)),stages}));
      }
      // F2a: compare strict replay and certificate verification in the same CI
      // run; no production path uses the prototype.
      const certificateKey = 'test-only-celestial-http-publication-key';
      const certificates: NonNullable<Awaited<ReturnType<typeof issuePrototypeCertificate>>>[] = [];
      for (const player of players) {
        const startIssue = performance.now();
        const cert = await issuePrototypeCertificate(env.pool, player.seriesId, certificateKey);
        const issueMs = performance.now() - startIssue;
        assert.ok(cert);
        certificates.push(cert);
        const startVerify = performance.now();
        assert.equal(await verifyPrototypeCertificate(env.pool, player.seriesId, certificateKey, cert), true);
        const verifyMs = performance.now() - startVerify;
        assert.equal(cert.result.all, scores.reduce((a,b)=>a+b,0));
        assert.equal(await verifyPrototypeCertificate(env.pool, player.seriesId, 'wrong-key-'.repeat(4), cert), false);
        assert.equal(await verifyPrototypeCertificate(env.pool, players.find(p=>p!==player)!.seriesId, certificateKey, cert), false);
        assert.equal(await verifyPrototypeCertificate(env.pool, player.seriesId, certificateKey, {...cert,result:{...cert.result,all:cert.result.all+1}}), false);
        const client = await env.pool.connect();
        try {
          await client.query('BEGIN');
          // Test-only change to durable evidence; no commit or trigger bypass.
          const changed = await client.query(
            'UPDATE accepted_move_ledger SET score_delta=score_delta+1 WHERE series_key=$1 AND player_id=$2 AND subgame_ordinal=1',
            [player.seriesId,player.playerId]);
          assert.ok((changed.rowCount ?? 0)>0);
          assert.equal(await verifyPrototypeCertificate(client, player.seriesId, certificateKey, cert), false);
        } finally {
          try { await client.query('ROLLBACK'); } finally { client.release(); }
        }
        assert.equal(await verifyPrototypeCertificate(env.pool, player.seriesId, certificateKey, cert), true);
        console.log('PZD66_CERTIFICATE_PROTOTYPE '+JSON.stringify({issueMs:Math.round(issueMs),verifyMs:Math.round(verifyMs)}));
      }
      const batchStart = performance.now();
      const batch = await verifyPrototypeCertificates(env.pool,certificateKey,certificates);
      const batchMs = Math.round(performance.now()-batchStart);
      assert.equal(batch.size,2);
      assert.ok(certificates.every(cert=>batch.get(cert.result.seriesId)===true));
      const digests = await verifiedEvidenceDigests(env.pool,certificates.map(cert=>cert.result.seriesId));
      assert.ok(certificates.every(cert=>digests.get(cert.result.seriesId)===cert.evidence));
      assert.equal((await verifyPrototypeCertificates(env.pool,certificateKey,[certificates[0]!,certificates[0]!])).size,0);
      const forged = {...certificates[0]!,result:{...certificates[0]!.result,all:certificates[0]!.result.all+1}};
      const mixed = await verifyPrototypeCertificates(env.pool,certificateKey,[forged,certificates[1]!]);
      assert.equal(mixed.get(forged.result.seriesId),false);
      assert.equal(mixed.get(certificates[1]!.result.seriesId),true);
      console.log('PZD66_CERTIFICATE_BATCH '+JSON.stringify({count:batch.size,batchMs,sharedManifestCount:1}));
      // F2b.1: exercise candidate migration only on this disposable PG DB.
      // The canonical migration manifest and runtime remain unchanged.
      const storedCount = async () => Number((await env.pool.query('SELECT count(*) AS n FROM public.tournament_verified_evidence_certificate')).rows[0].n);
      assert.equal(await storedCount(),1);
      const first = certificates[0]!;
      const historical = certificates[1]!;
      assert.equal(await persistVerifiedCertificateCandidate(env.pool,historical.result.seriesId,'wrong-key-'.repeat(4)),'rejected');
      assert.equal(await storedCount(),1);
      const scope={fromUtcDate:env.today,throughUtcDate:env.today};
      const missing=await auditCertificateCoverageCandidate(env.pool,scope,certificateKey);
      assert.deepEqual(missing,{completed:2,strictEligible:2,certified:1,unsupported:0,missing:1,invalid:0,strictRejected:0,mismatch:0,ready:false});
      await assert.rejects(backfillCertificateBatchCandidate(env.pool,{...scope,limit:0},certificateKey),/BACKFILL_SCOPE_INVALID/);
      await assert.rejects(backfillCertificateBatchCandidate(env.pool,{...scope,limit:1,afterSeriesId:'invalid'},certificateKey),/BACKFILL_SCOPE_INVALID/);
      const incompleteRanks=new F2CRankingService(env.pool,{provenanceKey:certificateKey,testOnlyCertifiedProvisionalCandidate:true});
      assert.deepEqual(await incompleteRanks.readDaily({date:env.today,category:'ALL',pageSize:10}),{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
      const pageOne=await backfillCertificateBatchCandidate(env.pool,{...scope,limit:1},certificateKey);
      assert.ok(pageOne.nextAfterSeriesId);
      const pageTwo=await backfillCertificateBatchCandidate(env.pool,{...scope,limit:1,afterSeriesId:pageOne.nextAfterSeriesId},certificateKey);
      assert.ok(pageTwo.nextAfterSeriesId);
      const end=await backfillCertificateBatchCandidate(env.pool,{...scope,limit:1,afterSeriesId:pageTwo.nextAfterSeriesId},certificateKey);
      assert.equal(end.scanned,0);
      assert.equal(end.nextAfterSeriesId,null);
      assert.equal(pageOne.inserted+pageTwo.inserted,1);
      assert.equal(pageOne.existing+pageTwo.existing,1);
      const repeated=await backfillCertificateBatchCandidate(env.pool,{...scope,limit:100},certificateKey);
      assert.equal(repeated.existing,2);
      assert.equal(repeated.inserted,0);
      const covered=await auditCertificateCoverageCandidate(env.pool,scope,certificateKey);
      assert.deepEqual(covered,{completed:2,strictEligible:2,certified:2,unsupported:0,missing:0,invalid:0,strictRejected:0,mismatch:0,ready:true});
      const wrongCoverage=await auditCertificateCoverageCandidate(env.pool,scope,'wrong-key-'.repeat(4));
      assert.equal(wrongCoverage.ready,false);
      assert.equal(wrongCoverage.strictRejected,2);
      console.log('PZD66_CERTIFICATE_BACKFILL '+JSON.stringify({missing,covered,repeated:repeated.existing}));
      for (const cert of certificates) {
        assert.equal(await persistVerifiedCertificateCandidate(env.pool,cert.result.seriesId,certificateKey),'duplicate');
        assert.equal(await persistVerifiedCertificateCandidate(env.pool,cert.result.seriesId,certificateKey),'duplicate');
        const stored = await env.pool.query('SELECT revision,certificate_version,key_id,evidence_digest,result_json,certificate_seal FROM public.tournament_verified_evidence_certificate WHERE series_id=$1',[cert.result.seriesId]);
        assert.equal(stored.rowCount,1);
        const row = stored.rows[0];
        assert.equal(Number(row.revision),cert.result.revision);
        assert.equal(row.certificate_version,cert.version);
        assert.equal(row.key_id,cert.keyId);
        assert.equal(row.evidence_digest,cert.evidence);
        assert.deepEqual(row.result_json,cert.result);
        assert.equal(row.certificate_seal,cert.seal);
      }
      // Concurrent idempotent historical issuance: committed rows must not
      // be overwritten, and each caller must independently verify proof.
      const parallel=await Promise.all(Array.from({length:4},()=>persistVerifiedCertificateCandidate(env.pool,historical.result.seriesId,certificateKey)));
      assert.deepEqual(parallel,['duplicate','duplicate','duplicate','duplicate']);
      assert.equal(await storedCount(),2);
      console.log('PZD66_CERTIFICATE_CONCURRENT_DUPLICATE '+JSON.stringify({attempts:parallel.length,duplicates:parallel.length,stored:2}));
      await assert.rejects(env.pool.query('UPDATE public.tournament_verified_evidence_certificate SET certificate_seal=$1 WHERE series_id=$2',['0'.repeat(64),first.result.seriesId]),/IMMUTABLE_VERIFIED_EVIDENCE_CERTIFICATE/);
      await assert.rejects(env.pool.query('DELETE FROM public.tournament_verified_evidence_certificate WHERE series_id=$1',[first.result.seriesId]),/IMMUTABLE_VERIFIED_EVIDENCE_CERTIFICATE/);
      await assert.rejects(env.pool.query('TRUNCATE public.tournament_verified_evidence_certificate'),/IMMUTABLE_VERIFIED_EVIDENCE_CERTIFICATE/);
      assert.equal(await storedCount(),2);
      console.log('PZD66_CERTIFICATE_PERSISTENCE '+JSON.stringify({count:2,duplicate:'verified',immutability:'verified'}));
      const reader = await env.pool.connect();
      try {
        const ids = certificates.map(cert=>cert.result.seriesId);
        await assert.rejects(readVerifiedCertificateBatchCandidate(reader,ids,certificateKey),/CERTIFICATE_SNAPSHOT_REQUIRED/);
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const started = performance.now();
        const persisted = await readVerifiedCertificateBatchCandidate(reader,ids,certificateKey);
        const elapsedMs = Math.round(performance.now()-started);
        assert.deepEqual(persisted.sort((a,b)=>a.seriesId.localeCompare(b.seriesId)),
          certificates.map(cert=>cert.result).sort((a,b)=>a.seriesId.localeCompare(b.seriesId)));
        assert.deepEqual(await readVerifiedCertificateBatchCandidate(reader,ids,'wrong-key-'.repeat(4)),[]);
        assert.deepEqual(await readVerifiedCertificateBatchCandidate(reader,[randomUUID()],certificateKey),[]);
        await assert.rejects(readVerifiedCertificateBatchCandidate(reader,[ids[0]!,ids[0]!],certificateKey),/CERTIFICATE_BATCH_INVALID/);
        await reader.query('COMMIT');
        console.log('PZD66_CERTIFICATE_STORED_BATCH '+JSON.stringify({count:persisted.length,elapsedMs}));
      } finally {
        try { await reader.query('ROLLBACK'); } finally { reader.release(); }
      }
      // F4c: exercise real SQL digest against each evidence relation.
      // Superuser-only fault injection in the fresh disposable DB, never
      // committed. First prove normal FK protection, then simulate privileged
      // corruption with SET LOCAL in each rollback-only transaction. This
      // also suppresses internal FK triggers, unlike DISABLE TRIGGER USER.
      // No production bypass or persistent trigger change is introduced.
      const faultDb=await env.pool.connect();
      const matrix=[
        ['claim','tournament_daily_claim','started_at_ms=started_at_ms+1','series_id=$1::uuid',false],
        ['fence','series_fence_state','score=score+1','series_key=$1',false],
        ['binding','trusted_challenge_binding','challenge_id=challenge_id||\'tamper\'','series_key=$1 AND subgame_ordinal=1',false],
        ['snapshot','authoritative_game_snapshot','score=score+1','series_key=$1 AND subgame_ordinal=1',false],
        ['ledger','accepted_move_ledger','score_delta=score_delta+1','series_key=$1 AND subgame_ordinal=1',false],
        ['journal','command_admission_journal','trusted_received_at_ms=trusted_received_at_ms+1',"admission_id IN (SELECT admission_id FROM accepted_move_ledger WHERE series_key=$1 AND subgame_ordinal=1)",false],
        ['completion','tournament_daily_series_completion','completed_at_ms=completed_at_ms+1','series_id=$1::uuid',false],
        ['scores','tournament_verified_subgame_score','score=score+1','series_id=$1::uuid AND subgame_ordinal=1',false],
        ['categories','tournament_daily_result_category','score=score+1',"series_id=$1::uuid AND category='ALL'",false],
        ['badge','tournament_on_time_badge','awarded=NOT awarded','series_id=$1::uuid',false],
        ['provenance','tournament_f2b_trusted_provenance',"provenance_seal=repeat('0',64)",'series_id=$1::uuid',false],
        ['manifest','tournament_utc_daily_manifest',"manifest_text=manifest_text||' '","manifest_digest=(SELECT manifest_digest FROM tournament_daily_claim WHERE series_id=$1::uuid)",true],
        ['plan','tournament_celestial_row_plan',"row_payload=set_byte(row_payload,0,(get_byte(row_payload,0)+1)%256)","manifest_digest=(SELECT manifest_digest FROM tournament_daily_claim WHERE series_id=$1::uuid) AND subgame_ordinal=1",true],
      ] as const;
      const checked:string[]=[];
      try{
        const identity=await faultDb.query<{name:string}>('SELECT current_database() AS name');
        assert.match(identity.rows[0]!.name,/^pzd_celestial_http_[0-9a-f]{32}$/);
        const originalRole=await faultDb.query<{role:string}>("SELECT current_setting('session_replication_role') AS role");
        assert.equal(originalRole.rows[0]?.role,'origin');
        await faultDb.query('BEGIN');
        try{
          await faultDb.query('ALTER TABLE public.tournament_daily_claim DISABLE TRIGGER USER');
          await assert.rejects(
            faultDb.query('UPDATE public.tournament_daily_claim SET started_at_ms=started_at_ms+1 WHERE series_id=$1::uuid',[first.result.seriesId]),
            (err:unknown)=>(err as {code?:string;constraint?:string}).code==='23503'
              && (err as {constraint?:string}).constraint==='tournament_daily_series_completion_claim_identity_fkey',
          );
        }finally{await faultDb.query('ROLLBACK');}
        for(const [label,table,set,where,shared] of matrix){
          await faultDb.query('BEGIN');
          try{
            await faultDb.query("SET LOCAL session_replication_role = 'replica'");
            const changed=await faultDb.query('UPDATE public.'+table+' SET '+set+' WHERE '+where,[first.result.seriesId]);
            assert.ok((changed.rowCount??0)>0,label+' mutation must affect rows');
            const verdict=await verifyPrototypeCertificates(faultDb,certificateKey,certificates);
            assert.equal(verdict.get(first.result.seriesId),false,label);
            assert.equal(verdict.get(historical.result.seriesId),!shared,label+' isolation');
            checked.push(label);
          }finally{await faultDb.query('ROLLBACK');}
          const restoredRole=await faultDb.query<{role:string}>("SELECT current_setting('session_replication_role') AS role");
          assert.equal(restoredRole.rows[0]?.role,'origin',label+' trigger restoration');
          const restored=await verifyPrototypeCertificates(faultDb,certificateKey,certificates);
          assert.ok(certificates.every(cert=>restored.get(cert.result.seriesId)===true),label+' rollback');
        }
      }finally{faultDb.release();}
      assert.equal(checked.length,matrix.length);
      console.log('PZD66_EVIDENCE_TAMPER_MATRIX '+JSON.stringify({checked,denied:checked.length,rollback:'verified',foreignKey:'23503 verified',triggerMode:'restored',sharedManifest:'both denied'}));
      // F4c.2: external callers cannot invoke the fresh-publication signer.
      const issuerModule=await import('../../../src/tournament/results/verified-evidence-certificate.mts');
      const publisherModule=await import('../../../src/tournament/results/f2b-publication.mts');
      assert.equal(Object.hasOwn(issuerModule,'persistFreshPublicationCertificateCandidate'),false);
      assert.equal(Object.hasOwn(publisherModule,'persistFreshPublicationCertificateCandidate'),false);
      // Corrupt stored certificate shape independently of durable evidence.
      // Keep the original signature: even extra unsigned fields must deny.
      const malformed=[
        {extra:true},{authorized:false},{revision:2},{easy:-1},
        {all:'0'},{medium:9007199254740992},{onTimeAwarded:'true'},
        {playerId:historical.result.playerId},{seriesId:historical.result.seriesId},
        {originalUtcDate:'invalid'},
      ];
      const shapeReader=await env.pool.connect();
      try{
        await shapeReader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        for(const patch of malformed){
          const proxy=new Proxy(shapeReader,{
            get(target,property){
              const value:unknown=Reflect.get(target,property,target);
              if(typeof value!=='function')return value;
              if(property!=='query')return value.bind(target);
              return async (...args:unknown[])=>{
                const result=await Reflect.apply(value,target,args) as pg.QueryResult;
                if(typeof args[0]==='string' && args[0].includes('FROM public.tournament_verified_evidence_certificate')){
                  return {...result,rows:result.rows.map(x=>x.series_id===first.result.seriesId?{...x,result_json:{...x.result_json,...patch}}:x)};
                }
                return result;
              };
            },
          });
          const results=await readVerifiedCertificateBatchCandidate(proxy,certificates.map(c=>c.result.seriesId),certificateKey);
          assert.deepEqual(results,[historical.result]);
        }
      }finally{try{await shapeReader.query('ROLLBACK');}finally{shapeReader.release();}}
      console.log('PZD66_CERTIFICATE_ISSUER_SHAPE '+JSON.stringify({privateSigner:true,malformedDenied:malformed.length}));
      // Routing fault injection over genuine PG reads: a forged legacy label
      // must never authorize Celestial evidence, nor can unknown/missing or
      // mixed bindings select certificate or replay authority.
      for(const mode of ['legacy-label','unknown','missing','mixed'] as const){
        let certificateReads=0;
        const routingPool=new Proxy(env.pool,{
          get(target,property){
            const value:unknown=Reflect.get(target,property,target);
            if(typeof value!=='function')return value;
            if(property!=='connect')return value.bind(target);
            return async ()=>{
              const client=await target.connect();
              return new Proxy(client,{
                get(inner,method){
                  const fn:unknown=Reflect.get(inner,method,inner);
                  if(typeof fn!=='function')return fn;
                  if(method!=='query')return fn.bind(inner);
                  return async (...args:unknown[])=>{
                    const result=await Reflect.apply(fn,inner,args) as pg.QueryResult;
                    const sql=args[0];
                    if(typeof sql==='string'&&sql.includes('FROM public.tournament_verified_evidence_certificate'))certificateReads++;
                    if(typeof sql==='string'&&sql.includes('SELECT series_key, player_id, subgame_ordinal, rules_version, generator_version')&&sql.includes('trusted_challenge_binding')){
                      const rows=result.rows;
                      if(mode==='missing')return {...result,rows:rows.filter(x=>Number(x.subgame_ordinal)!==6)};
                      return {...result,rows:rows.map((x,i)=>({...x,rules_version:mode==='unknown'?'unknown-rules':mode==='mixed'&&i===0?CELESTIAL_RANKED_RULES:'core-001.v3'}))};
                    }
                    return result;
                  };
                },
              });
            };
          },
        });
        const routed=new F2CRankingService(routingPool,{provenanceKey:certificateKey,testOnlyCertifiedProvisionalCandidate:true});
        // Legacy-label routes to the unchanged strict verifier. Genuine
        // Celestial evidence is still verified and may legitimately pass;
        // the essential assertion is that no certificate lookup occurs.
        const result=await routed.readDaily({date:env.today,category:'ALL',pageSize:10});
        if(mode==='legacy-label'){
          assert.ok(result.ok);
          assert.equal(result.rows.length,2);
        }else assert.deepEqual(result,{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
        assert.equal(certificateReads,0,mode);
      }
      console.log('PZD66_LEGACY_ROUTING '+JSON.stringify({legacyLabel:'strict replay',unknown:'denied',missing:'denied',mixed:'denied',certificateReads:0}));

      // F4d.2b: real append-only key epochs on a disposable database.
      const identity=await env.pool.query<{name:string}>('SELECT current_database() AS name');
      assert.match(identity.rows[0]!.name,/^pzd_celestial_http_[0-9a-f]{32}$/);
      const rotationPath=join(__dirname,'../../../migrations/stage_f2/proposals/0017_rotatable_evidence_certificate.sql');
      const rotationFile=parseMigration(rotationPath,readFileSync(rotationPath));
      const predecessor=loadMigrationFiles().slice(0,-1);
      const rotationManifest=[...predecessor,rotationFile];
      assert.equal(await assertRotationMigrationCandidateReady(env.pool,rotationManifest,true),'predecessor');
      await assert.rejects(assertMigrationStartupReady(env.pool,rotationManifest),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_DEPENDENCY_MISSING');
      const probe=await env.pool.connect();
      try{
        await probe.query('BEGIN');
        await probe.query('CREATE TABLE public.tournament_rotatable_evidence_certificate (unused integer)');
        await assert.rejects(assertRotationMigrationCandidateReady(probe,rotationManifest,true),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_SCHEMA_INCOMPATIBLE');
      }finally{try{await probe.query('ROLLBACK');}finally{probe.release();}}
      const wrapper=readFileSync(join(__dirname,'../../../migrations/stage_f2/proposals/0017_staging_wrapper.sql'),'utf8');
      const twin=readFileSync(join(__dirname,'../../../migrations/stage_f2/proposals/0017_staging_wrapper.verify.sql'),'utf8');
      assert.equal(wrapper.split('-- BEGIN CANONICAL CANDIDATE F2 0017\n')[1]!.split('-- END CANONICAL CANDIDATE F2 0017')[0],rotationFile.sql);
      assert.ok(wrapper.includes(rotationFile.checksum)&&twin.includes(rotationFile.checksum));
      // Use real SQL in a rollback-only disposable database. Adapt only the
      // exact database identity guard; keep the owner/history checks intact.
      const dbName=identity.rows[0]!.name;
      const adapt=(sql:string)=>{
        const guard="current_database() <> 'pzd_staging'";
        assert.equal(sql.split(guard).length,2);
        return sql.replace(guard,`current_database() <> '${dbName}'`);
      };
      const wrapperProbe=await env.pool.connect();
      try{
        await wrapperProbe.query('BEGIN');
        await assert.rejects(wrapperProbe.query(adapt(wrapper)),/CERTIFICATE_STAGING_IDENTITY_REQUIRED/);
        await wrapperProbe.query('ROLLBACK');
        await wrapperProbe.query('BEGIN');
        await wrapperProbe.query('SET LOCAL ROLE pzd_migration_owner');
        await wrapperProbe.query(adapt(wrapper));
        await wrapperProbe.query(adapt(twin));
        await assertRotationMigrationCandidateReady(wrapperProbe,rotationManifest,false);
      }finally{try{await wrapperProbe.query('ROLLBACK');}finally{wrapperProbe.release();}}
      assert.equal(await assertRotationMigrationCandidateReady(env.pool,rotationManifest,true),'predecessor');
      console.log('PZD66_ROTATION_WRAPPER_CANDIDATE '+JSON.stringify({canonicalBytes:'exact',checksum:rotationFile.checksum,wrongRole:'denied',owner:'accepted',verify:'passed',rollback:'verified'}));
      assert.deepEqual((await applyMigrations(env.pool,rotationManifest)).applied,[rotationFile.id]);
      assert.deepEqual((await applyMigrations(env.pool,rotationManifest)).applied,[]);
      await assertMigrationStartupReady(env.pool,rotationManifest);
      assert.equal(await assertRotationMigrationCandidateReady(env.pool,rotationManifest,true),'current');
      await assert.rejects(assertMigrationStartupReady(env.pool,predecessor),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_VERSION_AHEAD');
      const rotationProbe=await env.pool.connect();
      try{
        await rotationProbe.query('BEGIN');
        await rotationProbe.query('ALTER TABLE public.tournament_rotatable_evidence_certificate DISABLE TRIGGER trg_pzd_rotatable_evidence_certificate_immutable');
        await assert.rejects(assertRotationMigrationCandidateReady(rotationProbe,rotationManifest,false),err=>err instanceof MigrationRefusal&&err.refusal==='SECURITY_TRIGGER_DISABLED');
      }finally{await rotationProbe.query('ROLLBACK');}
      try{
        await rotationProbe.query('BEGIN');
        await rotationProbe.query('GRANT UPDATE ON public.tournament_rotatable_evidence_certificate TO pzd_app_runtime');
        await assert.rejects(assertRotationMigrationCandidateReady(rotationProbe,rotationManifest,false),err=>err instanceof MigrationRefusal&&err.refusal==='MIGRATION_SCHEMA_INCOMPATIBLE');
      }finally{try{await rotationProbe.query('ROLLBACK');}finally{rotationProbe.release();}}
      assert.equal(await assertRotationMigrationCandidateReady(env.pool,rotationManifest,false),'current');
      console.log('PZD66_ROTATION_SCHEMA_BRIDGE '+JSON.stringify({predecessor:'dormant only',current:'accepted',partial:'denied',oldBinary:'denied',disabledTrigger:'denied',excessPrivilege:'denied',rerun:0}));
      const oldKey={id:'cert-v1',state:'active',secretHex:'11'.repeat(32)} as const;
      const newKey={id:'cert-v2',state:'active',secretHex:'22'.repeat(32)} as const;
      const rotatedConfig:CertificateKeyConfig[]=[{...oldKey,state:'retired'},newKey];
      const revokedConfig:CertificateKeyConfig[]=[{id:oldKey.id,state:'revoked'},newKey];
      const epochIds=certificates.map(c=>c.result.seriesId);
      const readEpoch=async(config:readonly CertificateKeyConfig[],id:string)=>{
        const client=await env.pool.connect();
        try{
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          return await readRotatedCertificateBatchCandidate(client,epochIds,new CertificateKeyPolicy(config,certificateKey),id);
        }finally{try{await client.query('ROLLBACK');}finally{client.release();}}
      };
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,certificateKey,[oldKey]),'inserted');
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,certificateKey,[oldKey]),'duplicate');
      assert.deepEqual(await readEpoch([oldKey],oldKey.id),[first.result]);
      assert.deepEqual(await readEpoch(rotatedConfig,newKey.id),[]);
      const epochRanks=new F2CRankingService(env.pool,{provenanceKey:certificateKey,testOnlyCertifiedProvisionalCandidate:true,testOnlyRotation:{config:rotatedConfig,keyId:newKey.id}});
      assert.deepEqual(await epochRanks.readDaily({date:env.today,category:'ALL',pageSize:10}),{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
      assert.throws(()=>new F2CRankingService(env.pool,{provenanceKey:certificateKey,testOnlyCertifiedProvisionalCandidate:true,testOnlyRotation:{config:revokedConfig,keyId:oldKey.id}}),/CERTIFICATE_ROTATION_CONFIG_INVALID/);
      assert.throws(()=>new F2CRankingService(env.pool,{provenanceKey:certificateKey,testOnlyRotation:{config:rotatedConfig,keyId:newKey.id}}),/CERTIFICATE_ROTATION_CONFIG_INVALID/);
      assert.deepEqual(await readEpoch(rotatedConfig,oldKey.id),[first.result]);
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,certificateKey,rotatedConfig),'inserted');
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[1]!,certificateKey,rotatedConfig),'inserted');
      assert.deepEqual(await readEpoch(revokedConfig,oldKey.id),[]);
      assert.deepEqual(await readEpoch(revokedConfig,'cert-v99'),[]);
      const rotatedResults=await readEpoch(revokedConfig,newKey.id);
      assert.deepEqual(rotatedResults.sort((a,b)=>a.seriesId.localeCompare(b.seriesId)),certificates.map(c=>c.result).sort((a,b)=>a.seriesId.localeCompare(b.seriesId)));
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,certificateKey,rotatedConfig),'duplicate');
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,certificateKey,[{...newKey,secretHex:'33'.repeat(32)}]),'rejected');
      assert.deepEqual(await readEpoch([{...newKey,secretHex:'33'.repeat(32)}],newKey.id),[]);
      assert.equal(await persistRotatedCertificateCandidate(env.pool,epochIds[0]!,'wrong-key-'.repeat(4),rotatedConfig),'rejected');
      assert.equal(Number((await env.pool.query('SELECT count(*) AS n FROM public.tournament_rotatable_evidence_certificate')).rows[0].n),3);
      assert.equal(await storedCount(),2);
      const epochStrict=new F2CRankingService(env.pool,{provenanceKey:certificateKey});
      const epochWeek=formatUtcDate(utcWeekMondayMs(Date.parse(env.today+'T00:00:00Z')));
      for(const category of ['ALL','EASY','MEDIUM','HARD'] as const){
        assert.deepEqual(await epochRanks.readDaily({date:env.today,category,pageSize:10}),await epochStrict.readDaily({date:env.today,category,pageSize:10}));
        assert.deepEqual(await epochRanks.readWeekly({weekStart:epochWeek,category,pageSize:10}),await epochStrict.readWeekly({weekStart:epochWeek,category,pageSize:10}));
      }
      console.log('PZD66_ROTATED_RANKING '+JSON.stringify({boards:8,missingEpoch:'whole board denied',revoked:'config denied',implicitActivation:'denied'}));
      for(const statement of [
        'UPDATE public.tournament_rotatable_evidence_certificate SET certificate_seal=certificate_seal',
        'DELETE FROM public.tournament_rotatable_evidence_certificate',
        'TRUNCATE public.tournament_rotatable_evidence_certificate',
      ]) await assert.rejects(env.pool.query(statement),/IMMUTABLE_VERIFIED_EVIDENCE_CERTIFICATE/);
      console.log('PZD66_DURABLE_ROTATION '+JSON.stringify({epochs:2,rows:3,prototypeRows:2,retired:'verified',revoked:'denied',unknown:'denied',sameIdReplacement:'denied',missingEpoch:'no fallback',immutability:'verified'}));
      // Actual concurrent reader/write snapshot isolation, on disposable PG.
      // Temporarily alter one mutable ledger field in a separate transaction.
      // The already-open reader must retain its old coherent view; a newly
      // opened reader must refuse the now-invalid entire provisional board.
      const snapshotReader=await env.pool.connect();
      const mutation=await env.pool.connect();
      const changedSeries=first.result.seriesId;
      let committedMutation=false;
      try{
        await snapshotReader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const ids=certificates.map(c=>c.result.seriesId);
        assert.equal((await readVerifiedCertificateBatchCandidate(snapshotReader,ids,certificateKey)).length,2);
        await mutation.query('BEGIN');
        const changed=await mutation.query('UPDATE accepted_move_ledger SET score_delta=score_delta+1 WHERE series_key=$1 AND subgame_ordinal=1',[changedSeries]);
        assert.ok((changed.rowCount??0)>0);
        await mutation.query('COMMIT');
        committedMutation=true;
        assert.equal((await readVerifiedCertificateBatchCandidate(snapshotReader,ids,certificateKey)).length,2);
        assert.deepEqual(await incompleteRanks.readDaily({date:env.today,category:'ALL',pageSize:10}),{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
        await snapshotReader.query('COMMIT');
      }finally{
        try{
          await snapshotReader.query('ROLLBACK');
          await mutation.query('ROLLBACK');
          if(committedMutation) await mutation.query('UPDATE accepted_move_ledger SET score_delta=score_delta-1 WHERE series_key=$1 AND subgame_ordinal=1',[changedSeries]);
        }finally{snapshotReader.release();mutation.release();}
      }
      const recovered=await incompleteRanks.readDaily({date:env.today,category:'ALL',pageSize:10});
      assert.ok(recovered.ok);
      assert.equal(recovered.rows.length,2);
      console.log('PZD66_CERTIFICATE_SNAPSHOT_RACE '+JSON.stringify({oldSnapshot:'coherent',newSnapshot:'refused',restored:'accepted'}));
      // Count actual SQL calls without replacing the durable database or replay.
      // Each proof must load its owned manifest once and all six private plans.
      const counts = { manifest: 0, plan: 0, redundantClaim: 0 };
      let proofFault: 'none' | 'missing' | 'duplicate' | 'digest' | 'payload' = 'none';
      // Fault only the test query result, never mutate the immutable plan tables.
      const faultedPlanRows = (result: pg.QueryResult) => {
        const rows = [...result.rows];
        if (proofFault === 'missing') rows.pop();
        if (proofFault === 'duplicate') rows[5] = rows[0];
        if (proofFault === 'digest') rows[0] = { ...rows[0], row_plan_digest: '0'.repeat(64) };
        if (proofFault === 'payload') {
          const payload = Buffer.from(rows[0].row_payload);
          // Valid byte encoding but altered durable evidence; digest/row validation must fail.
          const index = payload.findIndex(value => value > 0);
          assert.ok(index >= 0);
          payload[index] = payload[index]! % 4 === 0 ? payload[index]! - 1 : payload[index]! + 1;
          rows[0] = { ...rows[0], row_payload: payload };
        }
        return { ...result, rows, rowCount: rows.length };
      };
      const countedPool = new Proxy(env.pool, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          if (property !== 'query') return value.bind(target);
          return (...args: unknown[]) => {
            const sql = args[0];
            if (typeof sql === 'string') {
              if (sql.includes('FROM tournament_utc_daily_manifest WHERE manifest_digest=$1')) counts.manifest++;
              if (sql.includes('FROM public.tournament_celestial_row_plan')) counts.plan++;
              if (sql.includes('SELECT manifest_digest FROM public.tournament_daily_claim WHERE series_id=$1 AND player_id=$2')) counts.redundantClaim++;
            }
            const result = Reflect.apply(value, target, args);
            if (proofFault !== 'none' && typeof sql === 'string' &&
                sql.includes('FROM public.tournament_celestial_row_plan')) {
              return Promise.resolve(result).then(faultedPlanRows);
            }
            return result;
          };
        },
      });
      const ranks = new F2CRankingService(countedPool, {
        provenanceKey: 'test-only-celestial-http-publication-key',
      });
      const weekStart = formatUtcDate(utcWeekMondayMs(Date.parse(env.today + 'T00:00:00Z')));
      const categories = [
        ['EASY', scores.slice(0,3).reduce((a,b)=>a+b,0)],
        ['MEDIUM', scores.slice(3,5).reduce((a,b)=>a+b,0)],
        ['HARD', scores[5]!],
        ['ALL', scores.reduce((a,b)=>a+b,0)],
      ] as const;
      for (const [category, total] of categories) {
        const boards = await Promise.all([
          ranks.readDaily({date:env.today,category,pageSize:10}),
          ranks.readWeekly({weekStart,category,pageSize:10}),
        ]);
        for (const board of boards) {
          if (!board.ok) throw new Error('Celestial ranking denied: '+board.reason);
          assert.equal(board.ok,true);
          assert.equal(board.rows.length,2);
          assert.deepEqual(new Set(board.rows.map(row=>row.playerId)),new Set(players.map(p=>p.playerId)));
          assert.ok(board.rows.every(row=>row.rank===1 && row.score===total));
        }
      }
      // Eight board reads, two completed players per board, one six-row batch per proof.
      assert.deepEqual(counts, { manifest: 16, plan: 16, redundantClaim: 0 });
      // A new read must still authorize from durable evidence, never a warm cache.
      const deniedRanking = await new F2CRankingService(countedPool, {
        provenanceKey: 'wrong-test-only-celestial-provenance-key',
      }).readWeekly({weekStart,category:'ALL',pageSize:10});
      assert.equal(deniedRanking.ok, true);
      if (deniedRanking.ok) assert.equal(deniedRanking.rows.length, 0);
      assert.deepEqual(counts, { manifest: 18, plan: 18, redundantClaim: 0 });
      for (const fault of ['missing', 'duplicate', 'digest', 'payload'] as const) {
        proofFault = fault;
        const board = await ranks.readWeekly({weekStart,category:'ALL',pageSize:10});
        if (!board.ok) throw new Error('Unexpected ranking response: '+board.reason);
        assert.equal(board.rows.length, 0, fault);
      }
      proofFault = 'none';
      const recoveredBoard = await ranks.readWeekly({weekStart,category:'ALL',pageSize:10});
      if (!recoveredBoard.ok) throw new Error('Ranking recovery denied: '+recoveredBoard.reason);
      assert.equal(recoveredBoard.rows.length, 2);
      assert.deepEqual(counts, { manifest: 28, plan: 28, redundantClaim: 0 });
      // Candidate is only explicitly enabled on this disposable migrated DB.
      const fastRanks = new F2CRankingService(env.pool,{provenanceKey:certificateKey,testOnlyCertifiedProvisionalCandidate:true});
      const strictRanks = new F2CRankingService(env.pool,{provenanceKey:certificateKey});
      const timing: {strictMs:number;candidateMs:number}[] = [];
      for (const [category] of categories) {
        for (const board of ['daily','weekly'] as const) {
          const read = (service:F2CRankingService, cursor?:string) => board==='daily'
            ? service.readDaily({date:env.today,category,pageSize:1,cursor})
            : service.readWeekly({weekStart,category,pageSize:1,cursor});
          const startStrict=performance.now();
          const strict=await read(strictRanks);
          const strictMs=Math.round(performance.now()-startStrict);
          const startCandidate=performance.now();
          const fast=await read(fastRanks);
          timing.push({strictMs,candidateMs:Math.round(performance.now()-startCandidate)});
          assert.deepEqual(fast,strict);
          if (!strict.ok || !strict.nextCursor) throw new Error('missing candidate parity pagination');
          assert.deepEqual(await read(fastRanks,strict.nextCursor),await read(strictRanks,strict.nextCursor));
        }
      }
      const fastDenied=await new F2CRankingService(env.pool,{provenanceKey:'wrong-key-'.repeat(4),testOnlyCertifiedProvisionalCandidate:true})
        .readWeekly({weekStart,category:'ALL',pageSize:10});
      assert.deepEqual(fastDenied,{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
      console.log('PZD66_CERTIFIED_RANKING_CANDIDATE '+JSON.stringify(timing));
      // Historical read integrity regression only, not product load.
      const loadRanks=new F2CRankingService(env.pool,{provenanceKey:certificateKey,
        testOnlyCertifiedProvisionalCandidate:true,testOnlyRotation:{config:rotatedConfig,keyId:newKey.id}});
      // Real committed mutation while an older authorization is in flight.
      // Disposable database only; restore exact original value in finally.
      const isolationWriter=await env.pool.connect();
      let unblock!:()=>void;
      const blocked=new Promise<void>(resolve=>{unblock=resolve;});
      let entered!:()=>void;
      const reached=new Promise<void>(resolve=>{entered=resolve;});
      let digestCalls=0;
      const isolationPool=new Proxy(env.pool,{
        get(target,property){
          const value:unknown=Reflect.get(target,property,target);
          if(typeof value!=='function')return value;
          if(property!=='connect')return value.bind(target);
          return async()=>{
            const client=await target.connect();
            return new Proxy(client,{
              get(c,k){
                const fn:unknown=Reflect.get(c,k,c);
                if(typeof fn!=='function')return fn;
                if(k!=='query')return fn.bind(c);
                return async (...args:unknown[])=>{
                  if(typeof args[0]==='string' && args[0].includes('pzd-evidence-pg18-v2')){
                    digestCalls++;
                    if(digestCalls===1){entered();await blocked;}
                  }
                  return Reflect.apply(fn,c,args);
                };
              },
            });
          };
        },
      });
      const isolationRanks=new F2CRankingService(isolationPool,{provenanceKey:certificateKey,
        testOnlyCertifiedProvisionalCandidate:true,testOnlyRotation:{config:rotatedConfig,keyId:newKey.id}});
      const isolationRead=()=>isolationRanks.readDaily({date:env.today,category:'ALL',pageSize:50});
      const expectedIsolation=await loadRanks.readDaily({date:env.today,category:'ALL',pageSize:50});
      assert.ok(expectedIsolation.ok);
      let oldRead:ReturnType<typeof isolationRead>|undefined;
      let changed=false;
      let timeout:ReturnType<typeof setTimeout>|undefined;
      const mutate=async(delta:number)=>{
        await isolationWriter.query('BEGIN');
        try{
          await isolationWriter.query("SET LOCAL session_replication_role = 'replica'");
          const result=await isolationWriter.query('UPDATE public.series_fence_state SET score=score+$2 WHERE series_key=$1',[first.result.seriesId,delta]);
          assert.equal(result.rowCount,1);
          await isolationWriter.query('COMMIT');
        }catch(err){await isolationWriter.query('ROLLBACK');throw err;}
      };
      try{
        const identity=await isolationWriter.query<{name:string}>('SELECT current_database() AS name');
        assert.match(identity.rows[0]!.name,/^pzd_celestial_http_[0-9a-f]{32}$/);
        oldRead=isolationRead();
        await Promise.race([reached,oldRead.then(()=>{throw new Error('snapshot gate not reached');}),new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error('snapshot gate timeout')),15000);})]);
        await mutate(1);changed=true;
        const denied=await isolationRead();
        assert.deepEqual(denied,{ok:false,reason:'INCOMPLETE_SNAPSHOT'});
        assert.equal(digestCalls,2,'new snapshot must independently verify');
        unblock();
        assert.deepEqual(await oldRead,expectedIsolation,'older RR snapshot remains coherent');
        await mutate(-1);changed=false;
        assert.deepEqual(await isolationRead(),expectedIsolation);
        assert.equal(digestCalls,3,'settled authorization must not be cached');
        console.log('PZD66_SNAPSHOT_MUTATION_ISOLATION '+JSON.stringify({old:'coherent',new:'denied',restored:'exact',digestCalls}));
      }finally{
        if(timeout)clearTimeout(timeout);
        unblock();
        try{if(oldRead)await oldRead.catch(()=>{});if(changed)await mutate(-1);}
        finally{isolationWriter.release();}
      }
      // Historical ranking correctness/security checks above remain.
      // Product load is exercised exclusively by the deferred HTTP League +
      // Summit cohort (25/100 and 500/1000), never old leaderboard timing.
      for (const player of players) {
        const snapshot = await loadPersonalRecordsSnapshot(env.pool,player.playerId);
        const records = snapshot.records.filter(row=>row.source==='tournament');
        assert.equal(records.length,3);
        assert.ok(records.every(row=>row.rulesVersion===CELESTIAL_RANKED_RULES &&
          row.generatorVersion===CELESTIAL_RANKED_GENERATOR));
        const expected = {easy:Math.max(...scores.slice(0,3)),medium:Math.max(...scores.slice(3,5)),hard:scores[5]};
        for (const record of records) assert.equal(record.score,expected[record.difficulty]);
      }

    }finally{
      if(previousProgressionFlag===undefined)delete process.env.PZD_PLAYER_PROGRESSION_ENABLED;
      else process.env.PZD_PLAYER_PROGRESSION_ENABLED=previousProgressionFlag;
      if(previousProfileFlag===undefined)delete process.env.PZD_PUBLIC_PROFILE_ENABLED;
      else process.env.PZD_PUBLIC_PROFILE_ENABLED=previousProfileFlag;
      if(previousVisibilityTerms===undefined)delete process.env.PZD_VISIBILITY_TERMS_VERSION;
      else process.env.PZD_VISIBILITY_TERMS_VERSION=previousVisibilityTerms;
      await env.close();
    }
  });

  it('same-device recovery routes are unavailable unless server explicitly opts in', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('recovery-disabled');
      const opened = await fetch(env.base + '/v1/tournament/session', {
        method: 'POST', headers: { authorization: auth },
      });
      assert.equal(opened.status, 201);
      const session = await opened.json() as {sessionSecret:string};
      const headers = {
        authorization: auth,
        'x-pzd-session-secret': session.sessionSecret,
        'content-type': 'application/json',
      };
      const register = await fetch(env.base + '/v1/tournament/devices/register', {
        method: 'POST', headers, body: JSON.stringify({
          spkiBase64Url:'not-authorized',
          signatureBase64Url:'not-authorized',
        }),
      });
      assert.equal(register.status, 404);
      const recover = await fetch(
        env.base + '/v1/tournament/series/11111111-1111-4111-8111-111111111111/recover-writer',
        {method:'POST',headers,body:JSON.stringify({proof:{},signatureBase64Url:'x'})},
      );
      assert.equal(recover.status, 404);
    } finally { await env.close(); }
  });

  it('session → daily claim → series GET; forged token and cross-player denied', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('http-user-a');
      assert.equal(
        (await fetch(`${env.base}/v1/tournament/session`, { method: 'POST' }))
          .status,
        401,
      );
      assert.equal(
        (
          await fetch(`${env.base}/v1/tournament/session`, {
            method: 'POST',
            headers: { authorization: env.bearer('x', { aud: 'wrong' }) },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${env.base}/v1/tournament/session`, {
            method: 'POST',
            headers: { authorization: env.bearer('x', { guest: true }) },
          })
        ).status,
        401,
      );

      const opened = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: auth },
      });
      assert.equal(opened.status, 201);
      const session = (await opened.json()) as { sessionSecret: string };
      const headers = {
        authorization: auth,
        'x-pzd-session-secret': session.sessionSecret,
        'content-type': 'application/json',
      };

      const claimed = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(claimed.status, 201);
      const claim = (await claimed.json()) as {
        seriesId: string;
        original: boolean;
        writerGeneration: number;
      };
      assert.equal(claim.original, true);
      assert.equal(claim.writerGeneration, 1);

      const retry = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(retry.status, 200);
      const again = (await retry.json()) as { seriesId: string; original: boolean };
      assert.equal(again.seriesId, claim.seriesId);
      assert.equal(again.original, false);

      const got = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}`,
        { headers },
      );
      assert.equal(got.status, 200);
      const body = (await got.json()) as { idleDeadlineAtMs: number };
      const idleBefore = body.idleDeadlineAtMs;
      const got2 = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}`,
        { headers },
      );
      assert.equal(got2.status, 200);
      assert.equal(
        ((await got2.json()) as { idleDeadlineAtMs: number }).idleDeadlineAtMs,
        idleBefore,
      );

      // Cross-player cannot read.
      const otherOpen = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: env.bearer('http-user-b') },
      });
      const other = (await otherOpen.json()) as { sessionSecret: string };
      const denied = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}`,
        {
          headers: {
            authorization: env.bearer('http-user-b'),
            'x-pzd-session-secret': other.sessionSecret,
          },
        },
      );
      assert.equal(denied.status, 404);

      // Spoofed playerId in claim body rejected.
      const spoof = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          originalUtcDate: env.today,
          playerId: 'victim',
        }),
      });
      assert.equal(spoof.status, 400);

      // Auth failure → zero extra claims for attacker.
      const count = await env.pool.query(
        'SELECT count(*)::int AS n FROM tournament_daily_claim',
      );
      assert.equal(count.rows[0].n, 1);
    } finally {
      await env.close();
    }
  });

  it('closed-schema command rejects score authority; abandon requires ownership', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('cmd-user');
      const opened = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: auth },
      });
      const session = (await opened.json()) as { sessionSecret: string };
      const headers = {
        authorization: auth,
        'x-pzd-session-secret': session.sessionSecret,
        'content-type': 'application/json',
      };
      const claimed = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      const claim = (await claimed.json()) as { seriesId: string };
      const forged = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/commands`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            commandType: 'move',
            idempotencyKey: 'm1',
            score: 9999,
            move: {
              offerIndex: 0,
              tap: [0, 0],
              expectedBoardRevision: 0,
              writerGeneration: 1,
            },
          }),
        },
      );
      assert.equal(forged.status, 400);

      const abandon = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/commands`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            commandType: 'abandon',
            idempotencyKey: 'ab1',
          }),
        },
      );
      assert.ok([200, 409].includes(abandon.status));

      // Non-writer same-player session cannot seize via handoff.
      const otherOpen = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: auth },
      });
      const other = (await otherOpen.json()) as { sessionSecret: string };
      // Re-claim to get a fresh series for handoff negative (prior may be forfeited).
      const claimed2 = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers: {
          authorization: auth,
          'x-pzd-session-secret': session.sessionSecret,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      const c2 = (await claimed2.json()) as { seriesId: string };
      const steal = await fetch(
        `${env.base}/v1/tournament/series/${c2.seriesId}/commands`,
        {
          method: 'POST',
          headers: {
            authorization: auth,
            'x-pzd-session-secret': other.sessionSecret,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            commandType: 'device_handoff',
            idempotencyKey: 'steal',
            expectedWriterGeneration: 1,
          }),
        },
      );
      assert.equal(steal.status, 409);
    } finally {
      await env.close();
    }
  });

  it('PZD-45: Player B cannot POST a move onto Player A ranked series', async () => {
    const env = await boot();
    try {
      const authA = env.bearer('pzd45-owner-a');
      const openA = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: authA },
      });
      assert.equal(openA.status, 201);
      const sessionA = (await openA.json()) as { sessionSecret: string };
      const headersA = {
        authorization: authA,
        'x-pzd-session-secret': sessionA.sessionSecret,
        'content-type': 'application/json',
      };
      const claimed = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(claimed.status, 201);
      const claim = (await claimed.json()) as { seriesId: string };

      const authB = env.bearer('pzd45-attacker-b');
      const openB = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: authB },
      });
      assert.equal(openB.status, 201);
      const sessionB = (await openB.json()) as { sessionSecret: string };
      const steal = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/commands`,
        {
          method: 'POST',
          headers: {
            authorization: authB,
            'x-pzd-session-secret': sessionB.sessionSecret,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            commandType: 'move',
            idempotencyKey: 'cross-player-steal',
            move: {
              offerIndex: 0,
              tap: [0, 0],
              expectedBoardRevision: 0,
              writerGeneration: 1,
            },
          }),
        },
      );
      assert.ok(
        [404, 409].includes(steal.status),
        `cross-player move must fail closed, got ${steal.status}`,
      );
      const ledger = await env.pool.query(
        'SELECT count(*)::int AS n FROM accepted_move_ledger',
      );
      assert.equal(ledger.rows[0].n, 0);
      const fence = await env.pool.query(
        'SELECT board_revision FROM series_fence_state WHERE series_key = $1',
        [claim.seriesId],
      );
      if (fence.rows.length > 0) {
        assert.equal(Number(fence.rows[0].board_revision), 0);
      }
    } finally {
      await env.close();
    }
  });

  it('PZD-45: expired DB session cannot submit ranked commands (writer fencing intact)', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('pzd45-expired');
      const opened = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST',
        headers: { authorization: auth },
      });
      assert.equal(opened.status, 201);
      const session = (await opened.json()) as {
        sessionSecret: string;
        sessionId?: string;
      };
      const headers = {
        authorization: auth,
        'x-pzd-session-secret': session.sessionSecret,
        'content-type': 'application/json',
      };
      const claimed = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(claimed.status, 201);
      const claim = (await claimed.json()) as { seriesId: string };

      // Expire the verified session row while the JWT remains within exp.
      // Current contract: fail-closed; no silent writer takeover/recovery.
      await env.pool.query(
        'UPDATE tournament_auth_session SET expires_at_ms = 1',
      );

      const afterExpiry = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/commands`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            commandType: 'move',
            idempotencyKey: 'after-expiry',
            move: {
              offerIndex: 0,
              tap: [0, 0],
              expectedBoardRevision: 0,
              writerGeneration: 1,
            },
          }),
        },
      );
      assert.equal(afterExpiry.status, 401);
      const body = (await afterExpiry.json()) as { error?: string };
      assert.equal(body.error, 'UNAUTHENTICATED');
      const ledger = await env.pool.query(
        'SELECT count(*)::int AS n FROM accepted_move_ledger',
      );
      assert.equal(ledger.rows[0].n, 0);
    } finally {
      await env.close();
    }
  });
  it('accepted move includes owned post-admission board matching GET /board', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('pzd50-latency-authorized');
      const open = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST', headers: { authorization: auth },
      });
      assert.equal(open.status, 201);
      const session = (await open.json()) as { sessionSecret: string };
      const headers = {
        authorization: auth,
        'x-pzd-session-secret': session.sessionSecret,
        'content-type': 'application/json',
      };
      const claimResult = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(claimResult.status, 201);
      const claim = (await claimResult.json()) as { seriesId: string };
      const boardBeforeResponse = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/board`, { headers });
      assert.equal(boardBeforeResponse.status, 200);
      const before = (await boardBeforeResponse.json()) as {
        boardRevision: number; writerGeneration: number;
      };
      const accepted = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            commandType: 'move',
            idempotencyKey: 'pzd50-embedded-board',
            move: {
              offerIndex: 0,
              tap: [0, 0],
              expectedBoardRevision: before.boardRevision,
              writerGeneration: before.writerGeneration,
            },
          }),
        },
      );
      assert.equal(accepted.status, 200);
      const response = (await accepted.json()) as {
        boardRevision: number; stateHash: string;
        authoritativeBoard?: {
          seriesId: string; boardRevision: number; stateHash: string;
          state: unknown;
        };
      };
      assert.ok(response.authoritativeBoard, 'server should include a verified, owned post-move board');
      assert.equal(response.authoritativeBoard.seriesId, claim.seriesId);
      assert.equal(response.authoritativeBoard.boardRevision, response.boardRevision);
      assert.equal(response.authoritativeBoard.stateHash, response.stateHash);
      assert.deepEqual(response.authoritativeBoard.state, fixture.expected.finalState);
      const fetched = await fetch(
        `${env.base}/v1/tournament/series/${claim.seriesId}/board`, { headers });
      assert.equal(fetched.status, 200);
      const after = (await fetched.json()) as { stateHash: string; boardRevision: number };
      assert.equal(response.authoritativeBoard.stateHash, after.stateHash);
      assert.equal(response.authoritativeBoard.boardRevision, after.boardRevision);
    } finally {
      await env.close();
    }
  });

  it('owned board identifies current writer session without exposing either session ID', async () => {
    const env = await boot();
    try {
      const auth = env.bearer('pzd50-writer-visibility');
      const openOwner = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST', headers: { authorization: auth },
      });
      assert.equal(openOwner.status, 201);
      const first = (await openOwner.json()) as { sessionSecret: string };
      const ownerHeaders = {
        authorization: auth, 'x-pzd-session-secret': first.sessionSecret,
        'content-type': 'application/json',
      };
      const claimed = await fetch(`${env.base}/v1/tournament/claims/daily`, {
        method: 'POST', headers: ownerHeaders,
        body: JSON.stringify({ originalUtcDate: env.today }),
      });
      assert.equal(claimed.status, 201);
      const { seriesId } = (await claimed.json()) as { seriesId: string };
      const owner = await fetch(
        `${env.base}/v1/tournament/series/${seriesId}/board`,
        { headers: ownerHeaders },
      );
      assert.equal(owner.status, 200);
      const ownBoard = await owner.json() as Record<string, unknown>;
      assert.equal(ownBoard.writerSessionMatches, true);
      assert.equal(Object.hasOwn(ownBoard, 'sessionId'), false);

      const openedOtherSession = await fetch(`${env.base}/v1/tournament/session`, {
        method: 'POST', headers: { authorization: auth },
      });
      assert.equal(openedOtherSession.status, 201);
      const second = (await openedOtherSession.json()) as { sessionSecret: string };
      const fromSecond = await fetch(
        `${env.base}/v1/tournament/series/${seriesId}/board`,
        { headers: { authorization: auth, 'x-pzd-session-secret': second.sessionSecret } },
      );
      assert.equal(fromSecond.status, 200);
      const secondBoard = await fromSecond.json() as Record<string, unknown>;
      assert.equal(secondBoard.writerSessionMatches, false);
      assert.equal(Object.hasOwn(secondBoard, 'sessionId'), false);
      assert.equal(secondBoard.stateHash, ownBoard.stateHash);
    } finally {
      await env.close();
    }
  });

});
