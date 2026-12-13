/**
 * PZD-41 versioned F2 migration runner.
 *
 * Applies the SQL files in migrations/stage_f2/sql in filename order.
 * A re-run with the same checksum is a no-op. A changed checksum, a missing
 * predecessor, an unknown applied id, or a PostgreSQL major other than 18
 * refuses the run. Forward files do not delete claims, journal rows, or
 * leaderboard snapshots. Table drops are not a production rollback.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export class MigrationRefusal extends Error {
  readonly refusal: string;
  constructor(refusal: string, message: string) {
    super(message);
    this.name = 'MigrationRefusal';
    this.refusal = refusal;
  }
}

export interface MigrationFile {
  readonly id: string;
  readonly checksum: string;
  readonly requires: readonly string[];
  readonly transactional: boolean;
  readonly reversible: boolean;
  readonly sql: string;
  readonly path: string;
}

export interface MigrationApplyResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

const HEADER = /^-- pzd-([a-z-]+):\s*(.*)$/;

export function migrationSqlDirectory(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '../../../migrations/stage_f2/sql');
}

export function loadMigrationFiles(directory = migrationSqlDirectory()): MigrationFile[] {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const files = names.map((name) => parseMigration(join(directory, name), readFileSync(join(directory, name))));
  const ids = new Set(files.map((file) => file.id));
  if (ids.size !== files.length) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', 'Duplicate migration id');
  }
  return files;
}

export function parseMigration(path: string, bytes: Buffer): MigrationFile {
  const sql = bytes.toString('utf8');
  const header: Record<string, string> = {};
  for (const line of sql.split('\n')) {
    if (line === '') continue;
    if (!line.startsWith('--')) break;
    const match = HEADER.exec(line);
    if (match) header[match[1]!] = match[2]!.trim();
  }
  const id = header.migration;
  if (!id || !/^[0-9]{4}_[a-z0-9_]+$/.test(id)) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', `Migration id missing in ${path}`);
  }
  const requires = header.requires === 'none' || !header.requires
    ? []
    : header.requires.split(',').map((item) => item.trim()).filter(Boolean);
  return {
    id,
    checksum: createHash('sha256').update(bytes).digest('hex'),
    requires,
    transactional: header.transactional !== 'false',
    reversible: header.reversible === 'true',
    sql,
    path,
  };
}

export function rollbackDisposition(file: MigrationFile): {
  readonly action: 'restore_backup';
  readonly reason: string;
} {
  if (file.reversible) {
    throw new MigrationRefusal(
      'MIGRATION_SCHEMA_INCOMPATIBLE',
      `${file.id} declares a reversible down path this runner does not execute`,
    );
  }
  return {
    action: 'restore_backup',
    reason: `${file.id} is forward-only. Dropping its objects would discard claims, publication receipts, or FINAL snapshots. Restore a verified backup taken before the migration.`,
  };
}

export async function applyRollback(file: MigrationFile): Promise<never> {
  const plan = rollbackDisposition(file);
  throw new MigrationRefusal('MIGRATION_ROLLBACK_REQUIRES_BACKUP', plan.reason);
}

type Queryable = {
  query: (
    text: string,
    params?: readonly unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
};

export async function applyMigrations(
  pool: Queryable & { connect?: () => Promise<pg.PoolClient> },
  files = loadMigrationFiles(),
  options?: {
    readonly faultBeforeHistoryFor?: string;
    /** Stop a nontransactional migration after this many committed statements and do not record history. */
    readonly faultAfterStatements?: { readonly id: string; readonly count: number };
  },
): Promise<MigrationApplyResult> {
  if (!pool.connect) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', 'A connectable pool is required');
  }
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [-1499745247, 424404725]);
    await assertPostgres18(client);
    const history = await readHistory(client);
    for (const appliedId of history.keys()) {
      if (!files.some((file) => file.id === appliedId)) {
        throw new MigrationRefusal(
          'MIGRATION_VERSION_AHEAD',
          `Database has ${appliedId}, which this build does not contain`,
        );
      }
    }
    for (const file of files) {
      const existing = history.get(file.id);
      if (existing) {
        if (existing !== file.checksum) {
          throw new MigrationRefusal(
            'MIGRATION_CHECKSUM_CONFLICT',
            `${file.id} checksum does not match the applied migration`,
          );
        }
        skipped.push(file.id);
        continue;
      }
      for (const requirement of file.requires) {
        if (!history.has(requirement) && !applied.includes(requirement)) {
          throw new MigrationRefusal(
            'MIGRATION_DEPENDENCY_MISSING',
            `${file.id} requires ${requirement}`,
          );
        }
      }
      await applyOne(client, file, {
        beforeHistory: options?.faultBeforeHistoryFor === file.id,
        afterStatements: options?.faultAfterStatements?.id === file.id
          ? options.faultAfterStatements.count
          : undefined,
      });
      applied.push(file.id);
      history.set(file.id, file.checksum);
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [-1499745247, 424404725]);
      client.release();
    } catch {
      client.release(true);
    }
  }
  return { applied, skipped };
}

/**
 * Fail closed unless the applied history is exactly this build's manifest.
 * An id this build does not contain is MIGRATION_VERSION_AHEAD.
 * A missing id is MIGRATION_DEPENDENCY_MISSING.
 * A different checksum is MIGRATION_CHECKSUM_CONFLICT.
 * A missing table, a malformed row, or a broken predecessor is refused too.
 */
export async function verifyMigrations(
  pool: Queryable,
  files = loadMigrationFiles(),
): Promise<void> {
  const history = await readHistoryStrict(pool);
  const known = new Set(files.map((file) => file.id));
  for (const [id, checksum] of history) {
    if (!/^[0-9]{4}_[a-z0-9_]+$/.test(id) || !/^[0-9a-f]{64}$/.test(checksum)) {
      throw new MigrationRefusal(
        'MIGRATION_SCHEMA_INCOMPATIBLE',
        `Migration history row ${id} is corrupt`,
      );
    }
    if (!known.has(id)) {
      throw new MigrationRefusal(
        'MIGRATION_VERSION_AHEAD',
        `Database has ${id}, which this build does not contain`,
      );
    }
  }
  for (const file of files) {
    const checksum = history.get(file.id);
    if (checksum === undefined) {
      throw new MigrationRefusal('MIGRATION_DEPENDENCY_MISSING', `${file.id} is not applied`);
    }
    if (checksum !== file.checksum) {
      throw new MigrationRefusal(
        'MIGRATION_CHECKSUM_CONFLICT',
        `${file.id} checksum does not match the applied migration`,
      );
    }
    for (const requirement of file.requires) {
      if (!history.has(requirement)) {
        throw new MigrationRefusal(
          'MIGRATION_DEPENDENCY_MISSING',
          `${file.id} requires ${requirement}`,
        );
      }
    }
  }
}

/** Triggers that must be enabled before a ranked write or settlement worker starts. */
export const REQUIRED_SECURITY_TRIGGERS = [
  'trg_tournament_daily_claim_identity_immutable',
  'trg_f2b_immutable_tournament_daily_series_completion',
  'trg_f2b_immutable_tournament_verified_subgame_score',
  'trg_f2b_immutable_tournament_daily_result_category',
  'trg_f2b_immutable_tournament_on_time_badge',
  'trg_f2b_immutable_tournament_f2b_trusted_provenance',
  'trg_f2c_immutable_tournament_f2c_settlement',
  'trg_f2c_immutable_tournament_f2c_board_header',
  'trg_f2c_immutable_tournament_f2c_rank_snapshot',
  'trg_f2c_claim_period_closed',
  'trg_f2c_publication_period_closed',
  'trg_pzd_schema_migration_immutable',
  'trg_admission_receipt_immutable',
  'trg_pzd_utc_daily_manifest_immutable',
  'trg_pzd_celestial_row_plan_immutable',
] as const;

/**
 * Mandatory startup guard. This repository has no production process entrypoint.
 * The deployment contract in migrations/stage_f2/STARTUP.md requires every
 * ranked writer and the settlement worker to call this and abort on refusal.
 */
export async function assertMigrationStartupReady(
  pool: Queryable,
  files = loadMigrationFiles(),
): Promise<void> {
  if (files.some(file=>file.id==='0017_rotatable_evidence_certificate')) {
    await assertRotationMigrationCandidateReady(pool,files,false);
    return;
  }
  if (files.some(file=>file.id==='0016_verified_evidence_certificate')) {
    await assertCertificateMigrationCandidateReady(pool,files,false);
    return;
  }
  await assertMigrationReadyWithTriggers(pool, files, REQUIRED_SECURITY_TRIGGERS);
}

async function assertMigrationReadyWithTriggers(
  pool: Queryable, files: MigrationFile[], triggers: readonly string[],
): Promise<void> {
  await assertPostgres18(pool);
  await verifyMigrations(pool, files);
  const found = await pool.query(
    `SELECT tgname, tgenabled::text AS enabled
     FROM pg_trigger
     WHERE NOT tgisinternal AND tgname = ANY($1::text[])`,
    [triggers],
  );
  const enabledByName = new Map(found.rows.map((row) => [String(row.tgname), String(row.enabled)]));
  for (const name of triggers) {
    const enabled = enabledByName.get(name);
    if (enabled !== 'O' && enabled !== 'A') {
      throw new MigrationRefusal('SECURITY_TRIGGER_DISABLED', `${name} is not an enabled security trigger`);
    }
  }
}

/** Explicit, staging-only, disabled-feature transition. Strictly verify
 * either the complete canonical schema or the exact predecessor; never
 * tolerate an unknown version, partial DDL, checksum error, or missing
 * predecessor trigger. Other startup callers retain the full guard.
 */
export async function assertStagingCelestialMigrationReady(pool: Queryable, files = loadMigrationFiles()): Promise<void> {
  const env = process.env;
  // The new schema bridge is independent of the already-active Celestial rules.
  // No certificate writer/reader activation is provided by this release.
  if (env.PZD_STAGING_ROTATION_SCHEMA_BRIDGE_ENABLED === 'true') {
    if (env.PZD_RUNTIME_PROFILE!=='staging' || env.PZD_STAGING_TOURNAMENT_ENABLED!=='true' ||
        ['production','prod'].includes(env.NODE_ENV?.trim().toLowerCase()??'') ||
        (env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED==='true' || env.PZD_STAGING_CERTIFICATE_SCHEMA_BRIDGE_ENABLED==='true')) {
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Rotation bridge requires exclusive dormant staging transition');
    }
    const url=new URL(env.PZD_STAGING_DATABASE_URL??'');
    if (!['postgres:','postgresql:'].includes(url.protocol) ||
        !['127.0.0.1','localhost'].includes(url.hostname) || url.pathname!=='/pzd_staging') {
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Rotation bridge requires local staging DSN');
    }
    const identity=await pool.query('SELECT current_database() AS db, pg_is_in_recovery() AS recovery');
    if(identity.rows[0]?.db!=='pzd_staging'||identity.rows[0]?.recovery!==false)
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Rotation bridge requires staging primary');
    await assertRotationMigrationCandidateReady(pool,files,true);
    return;
  }
  if (env.PZD_STAGING_CERTIFICATE_SCHEMA_BRIDGE_ENABLED === 'true') {
    if (env.PZD_RUNTIME_PROFILE!=='staging' || env.PZD_STAGING_TOURNAMENT_ENABLED!=='true' ||
        ['production','prod'].includes(env.NODE_ENV?.trim().toLowerCase()??'') ||
        env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED==='true') {
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Certificate bridge requires exclusive dormant staging transition');
    }
    const url=new URL(env.PZD_STAGING_DATABASE_URL??'');
    if (!['postgres:','postgresql:'].includes(url.protocol) ||
        !['127.0.0.1','localhost'].includes(url.hostname) || url.pathname!=='/pzd_staging') {
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Certificate bridge requires local staging DSN');
    }
    const identity=await pool.query('SELECT current_database() AS db, pg_is_in_recovery() AS recovery');
    if(identity.rows[0]?.db!=='pzd_staging'||identity.rows[0]?.recovery!==false)
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Certificate bridge requires staging primary');
    await assertCertificateMigrationCandidateReady(pool,files,true);
    return;
  }
  const bridge = env.PZD_RUNTIME_PROFILE === 'staging' &&
    env.PZD_STAGING_TOURNAMENT_ENABLED === 'true' &&
    env.PZD_STAGING_CELESTIAL_SCHEMA_BRIDGE_ENABLED === 'true' &&
    env.NODE_ENV?.trim() !== 'production' && env.NODE_ENV?.trim() !== 'prod' &&
    !env.PZD_RANKED_CELESTIAL_FLOW_RULES && !env.PZD_RANKED_CELESTIAL_FLOW_FROM_UTC_DATE;
  if (!bridge) return assertMigrationStartupReady(pool, files);
  if (files.length !== 14 || files.at(-1)?.id !== '0015_celestial_row_plan') {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Unexpected Celestial bridge build');
  }
  const url = new URL(env.PZD_STAGING_DATABASE_URL ?? '');
  if (!['postgres:','postgresql:'].includes(url.protocol) ||
      !['127.0.0.1','localhost'].includes(url.hostname) || url.pathname !== '/pzd_staging') {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Celestial bridge requires local staging DSN');
  }
  const identity = await pool.query(
    `SELECT current_database() AS db, pg_is_in_recovery() AS recovery`);
  if (identity.rows[0]?.db !== 'pzd_staging' ||
      identity.rows[0]?.recovery !== false) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Celestial bridge requires local staging primary');
  }
  const history = await readHistoryStrict(pool);
  if (history.has('0015_celestial_row_plan')) return assertMigrationStartupReady(pool, files);
  // Refuse half-applied DDL; the approved wrapper is transactional.
  const objects = await pool.query(
    `SELECT to_regclass('public.tournament_celestial_row_plan') AS plan,
       to_regprocedure('public.pzd_reject_celestial_row_plan_mutation()') AS fn`);
  if (objects.rows[0]?.plan !== null || objects.rows[0]?.fn !== null) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Partial Celestial migration');
  }
  await assertMigrationReadyWithTriggers(pool, files.slice(0,-1),
    REQUIRED_SECURITY_TRIGGERS.filter(name=>name!=='trg_pzd_celestial_row_plan_immutable'));
}

/** PZD-66 14 -> 15 migration bridge for the canonical certificate manifest.
 * Predecessor acceptance is only for a dormant certificate feature; existing
 * Celestial activation is independent and must not be disabled by this bridge. */
export async function assertCertificateMigrationCandidateReady(
  pool: Queryable, files: MigrationFile[], allowDormantPredecessor: boolean,
): Promise<'predecessor' | 'current'> {
  const id = '0016_verified_evidence_certificate';
  if (files.length!==15 || files.at(-1)?.id!==id ||
      files.at(-2)?.id!=='0015_celestial_row_plan' ||
      files.at(-1)?.requires.length!==1 || files.at(-1)?.requires[0]!=='0015_celestial_row_plan') {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Unexpected certificate migration manifest');
  }
  await assertPostgres18(pool);
  const history=await readHistoryStrict(pool);
  if (!history.has(id) && allowDormantPredecessor) {
    await assertMigrationReadyWithTriggers(pool,files.slice(0,-1),REQUIRED_SECURITY_TRIGGERS);
    const objects=await pool.query(`SELECT to_regclass('public.tournament_verified_evidence_certificate') AS cert,
      to_regprocedure('public.pzd_reject_verified_evidence_certificate_mutation()') AS fn`);
    if(objects.rows.length!==1 || objects.rows[0]?.cert!==null || objects.rows[0]?.fn!==null)
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Partial certificate migration');
    return 'predecessor';
  }
  await assertMigrationReadyWithTriggers(pool,files,REQUIRED_SECURITY_TRIGGERS);
  await assertPrototypeCertificateSecurity(pool);
  return 'current';
}

async function assertPrototypeCertificateSecurity(pool:Queryable):Promise<void>{
  const security=await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.tournament_verified_evidence_certificate'::regclass
          AND t.tgname='trg_pzd_verified_evidence_certificate_immutable'
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=58
          AND p.oid='public.pzd_reject_verified_evidence_certificate_mutation()'::regprocedure
          AND NOT p.prosecdef AND 'search_path=pg_catalog'=ANY(p.proconfig)
          AND p.proowner='pzd_migration_owner'::regrole) AS trigger_ok,
      ((SELECT relowner FROM pg_class WHERE oid='public.tournament_verified_evidence_certificate'::regclass)='pzd_migration_owner'::regrole
        AND has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','SELECT')
        AND has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','INSERT')
        AND has_table_privilege('pzd_settlement_worker','public.tournament_verified_evidence_certificate','SELECT')
        AND NOT has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_settlement_worker','public.tournament_verified_evidence_certificate','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_leaderboard_reader','public.tournament_verified_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_audit_admin','public.tournament_verified_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
          WHERE c.oid='public.tournament_verified_evidence_certificate'::regclass AND acl.grantee=0)
      ) AS privileges_ok
  `);
  if(security.rows.length!==1 || security.rows[0]?.trigger_ok!==true)
    throw new MigrationRefusal('SECURITY_TRIGGER_DISABLED','Certificate immutability trigger invalid');
  if(security.rows[0]?.privileges_ok!==true)
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Certificate privileges invalid');
}

/** Exact 15 -> 16 history bridge candidate. The proposal remains outside
 * canonical discovery until staging wrapper and regression gates are ready. */
export async function assertRotationMigrationCandidateReady(
  pool:Queryable,files:MigrationFile[],allowDormantPredecessor:boolean,
):Promise<'predecessor'|'current'>{
  const id='0017_rotatable_evidence_certificate';
  const predecessor=files.slice(0,-1);
  if(files.length!==16||files.at(-1)?.id!==id||
      files.at(-1)?.requires.length!==1||files.at(-1)?.requires[0]!=='0016_verified_evidence_certificate'||
      predecessor.at(-1)?.id!=='0016_verified_evidence_certificate')
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Unexpected rotation migration manifest');
  await assertPostgres18(pool);
  const history=await readHistoryStrict(pool);
  if(!history.has(id)&&allowDormantPredecessor){
    await assertCertificateMigrationCandidateReady(pool,predecessor,false);
    const objects=await pool.query("SELECT to_regclass('public.tournament_rotatable_evidence_certificate') AS cert");
    if(objects.rows.length!==1||objects.rows[0]?.cert!==null)
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Partial rotation migration');
    return 'predecessor';
  }
  await assertMigrationReadyWithTriggers(pool,files,REQUIRED_SECURITY_TRIGGERS);
  await assertPrototypeCertificateSecurity(pool);
  const security=await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.tournament_rotatable_evidence_certificate'::regclass
          AND t.tgname='trg_pzd_rotatable_evidence_certificate_immutable'
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=58
          AND p.oid='public.pzd_reject_verified_evidence_certificate_mutation()'::regprocedure
          AND NOT p.prosecdef AND 'search_path=pg_catalog'=ANY(p.proconfig)
          AND p.proowner='pzd_migration_owner'::regrole) AS trigger_ok,
      ((SELECT relowner FROM pg_class WHERE oid='public.tournament_rotatable_evidence_certificate'::regclass)='pzd_migration_owner'::regrole
        AND has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','SELECT')
        AND has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','INSERT')
        AND has_table_privilege('pzd_settlement_worker','public.tournament_rotatable_evidence_certificate','SELECT')
        AND NOT has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_settlement_worker','public.tournament_rotatable_evidence_certificate','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_leaderboard_reader','public.tournament_rotatable_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_audit_admin','public.tournament_rotatable_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
          WHERE c.oid='public.tournament_rotatable_evidence_certificate'::regclass AND acl.grantee=0)
      ) AS privileges_ok
  `);
  if(security.rows.length!==1 || security.rows[0]?.trigger_ok!==true)
    throw new MigrationRefusal('SECURITY_TRIGGER_DISABLED','Rotatable certificate immutability trigger invalid');
  if(security.rows[0]?.privileges_ok!==true)
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE','Rotatable certificate privileges invalid');
  return 'current';
}

async function assertPostgres18(pool: Queryable): Promise<void> {
  const result = await pool.query('SHOW server_version_num');
  const version = Number(result.rows[0]?.server_version_num);
  if (version < 180000 || version >= 190000) {
    throw new MigrationRefusal(
      'MIGRATION_SCHEMA_INCOMPATIBLE',
      `PostgreSQL 18 is required, server_version_num=${version}`,
    );
  }
}

async function readHistory(pool: Queryable): Promise<Map<string, string>> {
  const present = await pool.query(`SELECT to_regclass('public.pzd_schema_migration') AS name`);
  if (!present.rows[0]?.name) return new Map();
  return historyMap(await pool.query(
    `SELECT migration_id, checksum FROM public.pzd_schema_migration ORDER BY migration_id`,
  ));
}

async function readHistoryStrict(pool: Queryable): Promise<Map<string, string>> {
  const present = await pool.query(`SELECT to_regclass('public.pzd_schema_migration') AS name`);
  if (!present.rows[0]?.name) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', 'Migration history is absent');
  }
  const rows = await pool.query(
    `SELECT migration_id, checksum FROM public.pzd_schema_migration ORDER BY migration_id`,
  );
  const history = historyMap(rows);
  if (history.size !== rows.rows.length) {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', 'Migration history contains duplicate ids');
  }
  return history;
}

function historyMap(result: { rows: Record<string, unknown>[] }): Map<string, string> {
  return new Map(result.rows.map((row) => [String(row.migration_id), String(row.checksum)]));
}

function refuseFault(): void {
  if (process.env.PZD_MIGRATION_FAULT !== '1') {
    throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', 'Migration fault injection is disabled');
  }
  throw new MigrationRefusal('MIGRATION_INTERRUPTED', 'Migration stopped before its history insert');
}

async function applyOne(
  client: Queryable,
  file: MigrationFile,
  fault: { readonly beforeHistory: boolean; readonly afterStatements: number | undefined },
): Promise<void> {
  try {
    const statements = sqlStatements(file.sql);
    if (file.transactional) {
      await client.query('BEGIN');
      const limit = fault.afterStatements ?? statements.length;
      for (const statement of statements.slice(0, limit)) await client.query(statement);
      if (fault.afterStatements !== undefined || fault.beforeHistory) refuseFault();
      await client.query(
        `INSERT INTO public.pzd_schema_migration (migration_id, checksum, reversible)
         VALUES ($1, $2, $3)`,
        [file.id, file.checksum, file.reversible],
      );
      await client.query('COMMIT');
      return;
    }
    const limit = fault.afterStatements ?? statements.length;
    for (const statement of statements.slice(0, limit)) {
      try {
        await client.query(statement);
      } catch (err) {
        const code = typeof err === 'object' && err && 'code' in err ? String(err.code) : '';
        if (code === '42710' && /^\s*CREATE\s+ROLE\b/i.test(withoutLeadingComments(statement))) continue;
        throw err;
      }
    }
    if (fault.afterStatements !== undefined || fault.beforeHistory) refuseFault();
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO public.pzd_schema_migration (migration_id, checksum, reversible)
       VALUES ($1, $2, $3)`,
      [file.id, file.checksum, file.reversible],
    );
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The session may have no open transaction.
    }
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('MIGRATION_SCHEMA_INCOMPATIBLE')) {
      throw new MigrationRefusal('MIGRATION_SCHEMA_INCOMPATIBLE', message);
    }
    throw err;
  }
}

export function sqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let dollar = false;
  for (let index = 0; index < sql.length; index += 1) {
    if (!dollar && sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index);
      const next = end === -1 ? sql.length : end + 1;
      current += sql.slice(index, next);
      index = next - 1;
      continue;
    }
    if (sql.startsWith('$$', index)) {
      dollar = !dollar;
      current += '$$';
      index += 1;
      continue;
    }
    if (!dollar && sql[index] === ';') {
      if (meaningful(current)) statements.push(current.trim());
      current = '';
      continue;
    }
    current += sql[index];
  }
  if (meaningful(current)) statements.push(current.trim());
  return statements;
}

function withoutLeadingComments(statement: string): string {
  return statement
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed !== '' && !trimmed.startsWith('--');
    })
    .join('\n')
    .trim();
}

function meaningful(statement: string): boolean {
  return statement
    .split('\n')
    .some((line) => {
      const trimmed = line.trim();
      return trimmed !== '' && !trimmed.startsWith('--');
    });
}