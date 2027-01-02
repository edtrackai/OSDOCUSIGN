import { translateDatabaseError, translateDriverError } from './errors.js';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { addLooks } from './looks.js';
import { contacted, evidenceTime, nextReminder } from '../lifecycle/evidence-state.js';
import { DocumentSchema, EsignError, JOB_ATTEMPT_LIMITS, LIMITS, VoidRequestSchema } from '../contract/index.js';
import type { AccountTx, BlobStore, FoundOfficeSession, ListRequestsQuery, Store, SystemStore, StoredRequest, StoredDocument, Document, IdempotencyRecord, IdGenerator } from '../contract/index.js';

export type AdminConnection = pg.Pool | pg.Client;
export type PostgresConfig = string | (pg.PoolConfig & { onError?: (error: Error) => void });
export const SCHEMA_VERSION = 8;
/** The first version that may hold real documents. Every later version must upgrade it in place and keep everything. */
const FIRST_KEPT_VERSION = 3;
const tables = ['accounts', 'keys', 'documents', 'requests', 'endpoints', 'evidence', 'jobs', 'idempotency', 'blobs', 'email_allowances', 'office_sessions', 'customers', 'templates', 'template_versions'];
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

/** Run as a separate administrative role with BYPASSRLS, against a dedicated database. */
export async function migrate(connection: AdminConnection, serviceRole: string): Promise<void> {
  const admin = connection instanceof pg.Pool ? await connection.connect() : connection;
  const role = quote(serviceRole);
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT pg_advisory_xact_lock(824601, 1)');
    const privileges = await admin.query('SELECT rolsuper OR rolbypassrls AS allowed FROM pg_roles WHERE rolname=current_user');
    if (!privileges.rows[0]?.allowed) throw new Error('Migration role requires BYPASSRLS or superuser privileges');
    await admin.query(`
      CREATE SCHEMA IF NOT EXISTS esign;
      REVOKE ALL ON SCHEMA esign FROM PUBLIC;
      GRANT USAGE ON SCHEMA esign TO ${role};
      CREATE TABLE IF NOT EXISTS esign.schema_version (singleton boolean PRIMARY KEY CHECK(singleton), version integer NOT NULL);
      ALTER TABLE esign.schema_version ADD COLUMN IF NOT EXISTS cursor_key text NOT NULL DEFAULT (gen_random_uuid()::text || gen_random_uuid()::text);
      GRANT SELECT ON esign.schema_version TO ${role};
      CREATE TABLE IF NOT EXISTS esign.accounts (account_id text, id text, data jsonb NOT NULL, PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS esign.keys (LIKE esign.accounts INCLUDING ALL);
      CREATE TABLE IF NOT EXISTS esign.documents (LIKE esign.accounts INCLUDING ALL);
      CREATE TABLE IF NOT EXISTS esign.requests (LIKE esign.accounts INCLUDING ALL);
      CREATE TABLE IF NOT EXISTS esign.endpoints (LIKE esign.accounts INCLUDING ALL);
      CREATE TABLE IF NOT EXISTS esign.evidence (account_id text, id text, request_id text NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY, data jsonb NOT NULL, PRIMARY KEY(account_id,id), FOREIGN KEY(account_id,request_id) REFERENCES esign.requests(account_id,id));
      CREATE TABLE IF NOT EXISTS esign.jobs (account_id text, id text PRIMARY KEY, data jsonb NOT NULL, due timestamptz NOT NULL, lease timestamptz, attempt integer NOT NULL DEFAULT 0, failed boolean NOT NULL DEFAULT false, error text);
      CREATE TABLE IF NOT EXISTS esign.idempotency (LIKE esign.accounts INCLUDING ALL, started timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS esign.blobs (account_id text, id text, bytes bytea NOT NULL, PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS esign.email_allowances (account_id text, day date, recipient text, hits integer NOT NULL, PRIMARY KEY(account_id,day,recipient));
      CREATE TABLE IF NOT EXISTS esign.office_sessions (LIKE esign.accounts INCLUDING ALL);
      -- account_id is the product's own account and id is what that product calls the customer, so one product cannot see another's.
      CREATE TABLE IF NOT EXISTS esign.customers (LIKE esign.accounts INCLUDING ALL);
      CREATE TABLE IF NOT EXISTS esign.templates (LIKE esign.accounts INCLUDING ALL);
      -- One row for each version. The service may add rows and never change or delete one.
      CREATE TABLE IF NOT EXISTS esign.template_versions (account_id text, template_id text, version integer, data jsonb NOT NULL, PRIMARY KEY(account_id,template_id,version), FOREIGN KEY(account_id,template_id) REFERENCES esign.templates(account_id,id));
      CREATE TABLE IF NOT EXISTS esign.deletions (account_id text NOT NULL, kind text NOT NULL, id text NOT NULL, deleted_at timestamptz NOT NULL, reason text NOT NULL, PRIMARY KEY(account_id,kind,id));
      CREATE TABLE IF NOT EXISTS esign.rate_limits (id text PRIMARY KEY, started timestamptz NOT NULL, hits integer NOT NULL);
    `);
    const version = (await admin.query('SELECT version FROM esign.schema_version')).rows[0]?.version;
    if (version !== undefined && !(Number.isInteger(version) && version >= 1 && version <= SCHEMA_VERSION)) throw new Error('Unsupported database schema version: ' + version);
    if(version===undefined||version<FIRST_KEPT_VERSION){
      if(version!==undefined&&(await admin.query('SELECT 1 FROM esign.requests LIMIT 1')).rowCount)throw new Error('Unreleased request records require a fresh database');
      await admin.query('ALTER TABLE esign.blobs ALTER COLUMN bytes SET STORAGE EXTERNAL');
    }
    await admin.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS keys_hash_idx ON esign.keys ((data->>'keyHash'));
      CREATE UNIQUE INDEX IF NOT EXISTS requests_id_idx ON esign.requests (id);
      CREATE INDEX IF NOT EXISTS requests_expiry_idx ON esign.requests ((data->'request'->>'expiresAt')) WHERE data->'request'->>'status'='in_progress';
      CREATE INDEX IF NOT EXISTS requests_reminder_idx ON esign.requests ((data->>'remindAt')) WHERE data->>'remindAt' IS NOT NULL;
      CREATE INDEX IF NOT EXISTS jobs_due_idx ON esign.jobs (due,id) WHERE NOT failed;
      CREATE INDEX IF NOT EXISTS jobs_live_leases_idx ON esign.jobs (lease,account_id,(data->>'kind')) WHERE NOT failed AND lease IS NOT NULL;
      CREATE INDEX IF NOT EXISTS jobs_kind_due_idx ON esign.jobs ((data->>'kind'),due,id) WHERE NOT failed;
      CREATE INDEX IF NOT EXISTS jobs_kind_account_due_idx ON esign.jobs ((data->>'kind'),account_id,due,id) WHERE NOT failed;
      CREATE INDEX IF NOT EXISTS evidence_request_idx ON esign.evidence (account_id,request_id,seq);
      CREATE INDEX IF NOT EXISTS requests_list_idx ON esign.requests (account_id,(data->'request'->>'createdAt') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS requests_status_list_idx ON esign.requests (account_id,(data->'request'->>'status'),(data->'request'->>'createdAt') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS requests_owner_list_idx ON esign.requests (account_id,(data->'owner'->>'id'),(data->'request'->>'createdAt') DESC,id DESC) WHERE data->'owner'->>'id' IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS office_sessions_code_idx ON esign.office_sessions ((data->>'codeHash'));
      CREATE UNIQUE INDEX IF NOT EXISTS office_sessions_token_idx ON esign.office_sessions ((data->>'tokenHash')) WHERE data->>'tokenHash' IS NOT NULL;
      CREATE INDEX IF NOT EXISTS office_sessions_person_idx ON esign.office_sessions (account_id,(data->'person'->>'id'));
      CREATE UNIQUE INDEX IF NOT EXISTS templates_reference_idx ON esign.templates (account_id,(data->>'reference')) WHERE data->>'reference' IS NOT NULL;
      INSERT INTO esign.schema_version(singleton,version) VALUES(true,${SCHEMA_VERSION}) ON CONFLICT(singleton) DO UPDATE SET version=excluded.version;
    `);
    for (const table of tables) {
      await admin.query(`
        ALTER TABLE esign.${table} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE esign.${table} FORCE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS account_isolation ON esign.${table};
        CREATE POLICY account_isolation ON esign.${table} USING (account_id = current_setting('esign.account_id', true)) WITH CHECK (account_id = current_setting('esign.account_id', true));
        REVOKE ALL ON esign.${table} FROM PUBLIC, ${role};
        GRANT SELECT, INSERT ON esign.${table} TO ${role};
      `);
    }
    await admin.query(`
      ALTER TABLE esign.deletions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE esign.deletions FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON esign.deletions FROM PUBLIC, ${role};
      GRANT UPDATE ON esign.keys, esign.requests, esign.endpoints, esign.idempotency, esign.email_allowances, esign.office_sessions, esign.templates TO ${role};
      GRANT UPDATE (data) ON esign.accounts TO ${role};
      GRANT DELETE ON esign.endpoints, esign.idempotency TO ${role};
      GRANT USAGE ON SEQUENCE esign.evidence_seq_seq TO ${role};
    `);
    await addLooks(admin,role);
    // An operator may reset the retry budget, never the monotonic claim identity.
    await admin.query(`
      ALTER TABLE esign.jobs ADD COLUMN IF NOT EXISTS tries integer;
      UPDATE esign.jobs SET tries=attempt WHERE tries IS NULL;
      ALTER TABLE esign.jobs ALTER COLUMN tries SET DEFAULT 0, ALTER COLUMN tries SET NOT NULL;
    `);
    // Older trial schemas had unfenced or application-clock job functions.
    for (const signature of ['claim(timestamptz,integer,integer,text[])', 'complete(text)',
      'complete_claim(text,integer)', 'fail(text,text,timestamptz)',
      'fail_claim(text,integer,text,timestamptz)', 'retry_failed(timestamptz)']) {
      const qualified = 'esign.' + signature;
      const exists = (await admin.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [qualified])).rows[0]?.present;
      if (exists) await admin.query(`REVOKE EXECUTE ON FUNCTION ${qualified} FROM PUBLIC, ${role}`);
    }
    const defs = [
      ['insert_account', 'a text, d jsonb', 'void', 'INSERT INTO esign.accounts VALUES (a,a,d)'],
      ['find_key', 'h text', 'jsonb', "SELECT data FROM esign.keys WHERE data->>'keyHash'=h LIMIT 1"],
      // Only what is needed to refuse a session whose key stopped working. The key's own hash stays out.
      ...(['code','token'] as const).map(kind=>['find_office_'+kind, 'h text', 'jsonb', `SELECT jsonb_build_object('session',s.data,'keyRevokedAt',k.data->'revokedAt','keyExpiresAt',k.data->'expiresAt')
        FROM esign.office_sessions s JOIN esign.keys k ON k.account_id=coalesce(s.data->>'keyAccountId',s.account_id) AND k.id=s.data->>'apiKeyId' WHERE s.data->>'${kind}Hash'=h LIMIT 1`]),
      ['find_account', 'r text', 'text', 'SELECT account_id FROM esign.requests WHERE id=r LIMIT 1'],
      ['expired', 'n text, l integer', 'TABLE(account_id text,request_id text)', "SELECT account_id,id FROM esign.requests WHERE data->'request'->>'status'='in_progress' AND data->'request'->>'expiresAt' <= n ORDER BY data->'request'->>'expiresAt' LIMIT l"],
      ['reminders_due', 'n text, l integer', 'TABLE(account_id text,request_id text)', `SELECT q.account_id,q.id FROM esign.requests q WHERE q.data->>'remindAt'<=n
        AND NOT EXISTS(SELECT 1 FROM esign.jobs j WHERE NOT j.failed AND j.data->>'kind'='remind_signer' AND j.account_id=q.account_id AND j.data->>'requestId'=q.id)
        -- Reads the queue once. In a loop it would read it again for each request, which took longer than allowed after a rush of thousands.
        ORDER BY q.data->>'remindAt' LIMIT l`,'SET enable_nestloop=off'],
      // Seek past each account in the index, then lock only its first few claimable jobs.
      ['claim_jobs', 'l integer, s integer, kinds text[]', 'TABLE(id text,job jsonb,attempt integer,tries integer,exhausted boolean)', `
        WITH RECURSIVE timepoint(n) AS (SELECT statement_timestamp()), requested(kind) AS (
          SELECT DISTINCT unnest(coalesce(kinds,ARRAY['invite_signer','remind_signer','notify_outcome','finalise_request','finalise_with_answers','fan_out_event','deliver_event']))
        ), accounts(kind,account_id,due) AS (
          SELECT requested.kind,first.account_id,first.due FROM requested
          CROSS JOIN LATERAL (
            SELECT j.account_id,j.due FROM esign.jobs j
            WHERE NOT j.failed AND j.data->>'kind'=requested.kind
            ORDER BY j.account_id,j.due,j.id LIMIT 1
          ) first
          UNION ALL
          SELECT a.kind,next.account_id,next.due FROM accounts a
          CROSS JOIN LATERAL (
            SELECT j.account_id,j.due FROM esign.jobs j
            WHERE NOT j.failed AND j.data->>'kind'=a.kind AND j.account_id>a.account_id
            ORDER BY j.account_id,j.due,j.id LIMIT 1
          ) next
        ), live AS (
          SELECT account_id,count(*) AS leases FROM esign.jobs
          WHERE NOT failed AND lease>(SELECT n FROM timepoint) AND (kinds IS NULL OR data->>'kind'=ANY(kinds))
          GROUP BY account_id
        ), candidates AS (
          SELECT a.account_id,j.id,j.due,j.tries,j.max_attempts FROM accounts a
          CROSS JOIN LATERAL (
            SELECT j.id,j.due,j.tries,CASE WHEN j.data->>'kind'='deliver_event' THEN ${JOB_ATTEMPT_LIMITS.delivery} ELSE ${JOB_ATTEMPT_LIMITS.ordinary} END AS max_attempts FROM esign.jobs j
            WHERE NOT j.failed AND j.data->>'kind'=a.kind AND j.account_id=a.account_id
              AND j.due<=(SELECT n FROM timepoint) AND (j.lease IS NULL OR j.lease<=(SELECT n FROM timepoint))
            ORDER BY j.due,j.id LIMIT l FOR UPDATE OF j SKIP LOCKED
          ) j WHERE a.due<=(SELECT n FROM timepoint)
        ), ranked AS (
          SELECT c.id,c.due,c.tries,c.max_attempts,coalesce(live.leases,0)+row_number() OVER (PARTITION BY c.account_id ORDER BY c.due,c.id)-1 AS priority
          FROM candidates c LEFT JOIN live ON live.account_id=c.account_id
        ), chosen AS (
          SELECT ranked.id,ranked.priority,ranked.due,ranked.tries,ranked.max_attempts FROM ranked
          ORDER BY ranked.priority,ranked.due,ranked.id LIMIT l
        ), updated AS (
          UPDATE esign.jobs SET lease=(SELECT n FROM timepoint)+make_interval(secs=>s), attempt=jobs.attempt+1,
            tries=CASE WHEN chosen.tries>=chosen.max_attempts THEN chosen.tries ELSE chosen.tries+1 END
          FROM chosen WHERE jobs.id=chosen.id RETURNING jobs.id,jobs.data,jobs.attempt,jobs.tries,chosen.tries>=chosen.max_attempts AS exhausted
        )
        SELECT updated.id,updated.data,updated.attempt,updated.tries,updated.exhausted FROM updated JOIN chosen ON chosen.id=updated.id
        ORDER BY chosen.priority,chosen.due,updated.id
      `],
      ['lock_failed_finalise', 'a text, r text', 'boolean', "SELECT EXISTS (SELECT 1 FROM esign.jobs WHERE account_id=a AND a=current_setting('esign.account_id',true) AND data->>'kind' IN ('finalise_request','finalise_with_answers') AND data->>'requestId'=r AND failed FOR UPDATE)"],
      ['extend_claim', 'j text, a integer, s integer', 'boolean', 'WITH changed AS (UPDATE esign.jobs SET lease=greatest(lease,clock_timestamp()+make_interval(secs=>s)) WHERE id=j AND attempt=a AND NOT failed AND lease>clock_timestamp() RETURNING 1) SELECT EXISTS(SELECT 1 FROM changed)'],
      ['release_owned_claim', 'j text, a integer, counted boolean', 'boolean', 'WITH changed AS (UPDATE esign.jobs SET due=clock_timestamp(),lease=NULL,tries=greatest(tries-CASE WHEN counted THEN 1 ELSE 0 END,0) WHERE id=j AND attempt=a AND NOT failed AND lease>clock_timestamp() RETURNING 1) SELECT EXISTS(SELECT 1 FROM changed)'],
      ['complete_owned_claim', 'j text, a integer', 'boolean', 'WITH changed AS (DELETE FROM esign.jobs WHERE id=j AND attempt=a AND NOT failed AND lease>clock_timestamp() RETURNING 1) SELECT EXISTS(SELECT 1 FROM changed)'],
      ['fail_owned_claim', 'j text, a integer, e text, r integer', 'boolean', `
        WITH failed_job AS (
          UPDATE esign.jobs SET error=e,failed=r IS NULL,due=coalesce(clock_timestamp()+make_interval(secs=>r),due),lease=NULL
          WHERE id=j AND attempt=a AND NOT failed AND lease>clock_timestamp()
          RETURNING account_id,data
        ), marked AS (
          UPDATE esign.requests q SET data=jsonb_set(q.data,'{request,problem}','"completion_failed"')
          FROM failed_job f WHERE r IS NULL AND f.data->>'kind' IN ('finalise_request','finalise_with_answers')
            AND q.account_id=f.account_id AND q.id=f.data->>'requestId'
            AND q.data->'request'->>'status'='completing' AND q.data->'request'->>'problem' IS DISTINCT FROM 'completion_failed'
          RETURNING q.account_id,q.id,q.data
        ), marks AS MATERIALIZED (
          SELECT marked.*,'evd_'||left(replace(gen_random_uuid()::text,'-',''),26) AS evidence_id,
            to_char(greatest(clock_timestamp(),(
              SELECT (ev.data->>'occurredAt')::timestamptz FROM esign.evidence ev
              WHERE ev.account_id=marked.account_id AND ev.request_id=marked.id ORDER BY ev.seq DESC LIMIT 1
            )) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
          FROM marked
        ), recorded AS (
          INSERT INTO esign.evidence(account_id,id,request_id,data)
          SELECT account_id,evidence_id,id,
            jsonb_build_object('id',evidence_id,'type','completion_failed','occurredAt',occurred_at,
              'documentSha256',data->'request'->'hashes'->>'presented', 'signerId',NULL,'apiKeyId',NULL,'ip',NULL,'userAgent',NULL,'statement',NULL,'signature',NULL,'files',NULL,'reason','Finalisation retries exhausted')
          FROM marks RETURNING 1
        ), queued AS (
        INSERT INTO esign.jobs(account_id,id,data,due)
        SELECT account_id,gen_random_uuid()::text,jsonb_build_object('kind','fan_out_event','accountId',account_id,
          'event',jsonb_build_object('id','evt_'||left(replace(gen_random_uuid()::text,'-',''),26),'type','request.completion_failed','occurredAt',occurred_at,
            'data',jsonb_build_object('requestId',id,'status','completing','signerId',NULL,'metadata',data->'request'->'metadata'))),clock_timestamp()
        FROM marks RETURNING 1
        ) SELECT EXISTS(SELECT 1 FROM failed_job)
      `],
      ['live_links', 'n text', 'TABLE(account_id text,request_id text)', "SELECT account_id,id FROM esign.requests WHERE (data->'request'->>'status'='in_progress' AND data->'request'->>'expiresAt'>n) OR (data->'request'->>'status'='draft' AND data->>'placementTokenExpiresAt'>n) OR (data->'request'->>'status'='completed' AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'signerSecrets') s WHERE s->>'filesTokenExpiresAt'>n)) OR EXISTS (SELECT 1 FROM jsonb_array_elements(data->'signerSecrets') s WHERE s->>'outcomeTokenHash' IS NOT NULL)"],
      ['retry_failed_jobs', '', 'integer', 'WITH changed AS (UPDATE esign.jobs SET failed=false, due=clock_timestamp(), lease=NULL, tries=0, error=NULL WHERE failed RETURNING 1) SELECT count(*)::integer FROM changed'],
      ['clean_up', 'n timestamptz', 'void', "DELETE FROM esign.rate_limits WHERE started < n - interval '1 day'; DELETE FROM esign.idempotency WHERE started < n - interval '30 days'; DELETE FROM esign.email_allowances WHERE day < (n AT TIME ZONE 'UTC')::date - 1; DELETE FROM esign.office_sessions WHERE (data->>'createdAt')::timestamptz < n - interval '1 day'"],
      ['rate', 'k text, l integer, w integer, n timestamptz', 'boolean', 'INSERT INTO esign.rate_limits VALUES(k,n,1) ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN rate_limits.started+make_interval(secs=>w)<=n THEN 1 ELSE rate_limits.hits+1 END, started=CASE WHEN rate_limits.started+make_interval(secs=>w)<=n THEN n ELSE rate_limits.started END RETURNING hits<=l'],
    ];
    for (const [name, args, returns, body, setting = ''] of defs) {
      await admin.query(`CREATE OR REPLACE FUNCTION esign.${name}(${args}) RETURNS ${returns} LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,esign ${setting} AS $body$${body}$body$;
        REVOKE ALL ON FUNCTION esign.${name} FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION esign.${name} TO ${role};`);
    }
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  } finally {
    if (connection instanceof pg.Pool) (admin as pg.PoolClient).release();
  }
}
export const runMigrations = migrate;

async function makePool(config: PostgresConfig): Promise<pg.Pool> {
  const options = typeof config === 'string' ? { connectionString: config } : config;
  const {onError, ...poolConfig} = options as pg.PoolConfig & {onError?: (error: Error) => void};
  const pool = new pg.Pool({connectionTimeoutMillis:10_000,statement_timeout:10_000,query_timeout:12_000,...poolConfig,lock_timeout:3000});
  pool.on('error', error => onError?.(error));
  try {
    const result = await pool.query(`SELECT rolsuper OR rolbypassrls OR EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='esign' AND pg_has_role(c.relowner,'MEMBER')
    ) OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='esign' AND pg_has_role(n.nspowner,'MEMBER')) OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='esign' AND pg_has_role(p.proowner,'MEMBER')) OR EXISTS (SELECT 1 FROM pg_roles r WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(r.oid,'MEMBER')) AS unsafe
    FROM pg_roles WHERE rolname=current_user`);
    if (result.rows[0]?.unsafe) throw new Error('Unsafe database service role: ownership, superuser or BYPASSRLS privileges');
    const present = (await pool.query("SELECT to_regclass('esign.schema_version') AS present")).rows[0]?.present;
    const version = present ? (await pool.query('SELECT version FROM esign.schema_version')).rows[0]?.version : undefined;
    if (version !== SCHEMA_VERSION) throw new Error('Database schema version mismatch: expected ' + SCHEMA_VERSION + ', found ' + (version ?? 'none'));
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

function query(client:pg.PoolClient,text:string,values:unknown[]=[],queryTimeout?:number) {
  const config={text,values,query_timeout:queryTimeout};
  return client.query(config).catch(translateDriverError);
}

async function transaction<T>(pool: pg.Pool, account: string, work: (client: pg.PoolClient) => Promise<T>, queryTimeout?:number): Promise<T> {
  const client = await pool.connect().catch(translateDriverError);
  let broken: Error | undefined;
  const onError = (error: Error) => { broken = error; };
  client.on('error', onError);
  try {
    await query(client,'BEGIN',[],queryTimeout);
    await query(client,"SELECT set_config('esign.account_id',$1,true)",[account],queryTimeout);
    const result = await work(client);
    await query(client,'COMMIT',[],queryTimeout);
    return result;
  } catch (error) {
    try { await query(client,'ROLLBACK',[],queryTimeout); } catch (rollbackError) { broken = rollbackError instanceof Error ? rollbackError : new Error('Rollback failed'); }
    translateDatabaseError(error);
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
}

// Count byte lengths from PostgreSQL's stored size metadata, without reading file contents.
const storageUsageSql = `SELECT
  (SELECT coalesce(sum(octet_length(bytes)),0) FROM esign.blobs WHERE account_id=$1) +
  (SELECT coalesce(sum(octet_length(data->>'proof')),0) FROM esign.requests WHERE account_id=$1) +
  (SELECT coalesce(sum(octet_length(b.bytes)::bigint + 1048576 + 1572864::bigint * jsonb_array_length(r.data->'request'->'signers')),0)
   FROM esign.requests r
   JOIN esign.documents d ON d.account_id=r.account_id AND d.id=r.data->'request'->>'documentId'
   JOIN esign.blobs b ON b.account_id=d.account_id AND b.id=d.data->>'presentedBlobKey'
   WHERE r.account_id=$1 AND r.data->'request'->>'status' IN ('in_progress','completing')) AS used`;
const storageLockSql = "SELECT pg_advisory_xact_lock(hashtextextended('esign.blob:' || $1,0))";

export interface EmailAccountTx extends AccountTx {
  /** All reminders together get at most half of the account's allowance, so the other half is there for invitations. A quarter of what one address may get is left too. */
  reserveEmails(recipients:readonly string[],now:string,accountLimit:number,reminder?:boolean):Promise<void>;
  lastEvidenceAt(id:string):Promise<string|null>;
  putRecordBlob(key:string,bytes:Uint8Array):Promise<void>;
}
function accountTx(client: pg.PoolClient, account: string): EmailAccountTx {
  const q = (sql: string, args: unknown[] = []) => query(client,sql,args);
  const check = (record: {accountId: string}) => {
    if (record.accountId !== account) throw new Error('Account mismatch');
  };
  const insert = async (table: string, id: string, data: {accountId: string}) => {
    check(data);
    await q(`INSERT INTO esign.${table} (account_id,id,data) VALUES ($1,$2,$3)`, [account,id,data]);
  };
  const get = async (table: string, id: string, lock = false) =>
    (await q(`SELECT data FROM esign.${table} WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0]?.data ?? null;
  const update = async (table: string, id: string, data: {accountId: string}) => {
    check(data);
    if (!(await q(`UPDATE esign.${table} SET data=$2 WHERE id=$1`, [id,data])).rowCount) throw new Error('Record not found');
  };
  /** Until the transaction ends, an operator cannot delete this document. Refused when one already did. */
  const keepDocument = async (id:string) => {
    await q("SELECT pg_advisory_xact_lock(hashtextextended('esign.document:' || $1 || '.' || $2,0))",[account,id]);
    const document:StoredDocument|null=await get('documents',id);
    if(!document)throw new EsignError('not_found');
    const keys=[...new Set([document.blobKey,document.presentedBlobKey])];
    const present=(await q('SELECT count(*)::int AS present FROM esign.blobs WHERE account_id=$1 AND id=ANY($2::text[])',[account,keys])).rows[0].present;
    if(present!==keys.length)throw new EsignError('not_found');
  };
  const listStoredRequests = async (query:ListRequestsQuery,ownerId:string|null) => {
    let instant:string|null=null,id:string|null=null;
    const key=async()=> (await q('SELECT cursor_key FROM esign.schema_version')).rows[0]!.cursor_key as string;
    const tag=(secret:string,payload:string)=>createHmac('sha256',secret).update(JSON.stringify([account,query.status??null,payload,...(ownerId===null?[]:[ownerId])])).digest('base64url');
    if(query.cursor){
      const [payload,signature,...rest]=query.cursor.split('.');
      if(!payload||!signature||rest.length||!/^[-_A-Za-z0-9]+$/.test(payload)||!/^[-_A-Za-z0-9]{43}$/.test(signature))throw new EsignError('invalid_request');
      const expected=tag(await key(),payload);
      if(!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))throw new EsignError('invalid_request');
      const decoded=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as [string,string];
      [instant,id]=decoded;
    }
    const rows = (await q(`SELECT data FROM esign.requests WHERE ($1::text IS NULL OR data->'request'->>'status'=$1)
      AND ($2::text IS NULL OR (data->'request'->>'createdAt',id) < ($2,$3))${ownerId===null?'':" AND data->'owner'->>'id'=$5"}
      ORDER BY data->'request'->>'createdAt' DESC,id DESC LIMIT $4`, [query.status??null,instant,id,query.limit+1,...(ownerId===null?[]:[ownerId])])).rows;
    const data = rows.slice(0,query.limit).map(row => row.data as StoredRequest);
    let nextCursor:string|null=null;
    if(rows.length>query.limit){
      const last=data.at(-1)!.request;
      const payload=Buffer.from(JSON.stringify([last.createdAt,last.id]),'utf8').toString('base64url');
      nextCursor=payload+'.'+tag(await key(),payload);
    }
    return {data,nextCursor};
  };
  return {
    async getAccount(){
      const record=await get('accounts',account);
      if(!record)throw new EsignError('not_found');
      return record;
    },
    async renameAccount(name){
      await q("UPDATE esign.accounts SET data=jsonb_set(data,'{name}',to_jsonb($2::text)) WHERE id=$1",[account,name]);
    },
    async saveAccountLanguage(language){
      await q(language===null?"UPDATE esign.accounts SET data=data-'language' WHERE id=$1":"UPDATE esign.accounts SET data=jsonb_set(data,'{language}',to_jsonb($2::text)) WHERE id=$1",language===null?[account]:[account,language]);
    },
    async getLook(){
      const row=(await q('SELECT accent_color,logo_width,logo_height,changed_at,changed_by FROM esign.looks WHERE account_id=$1',[account])).rows[0];
      return row?{accentColor:row.accent_color,logo:row.logo_width===null?null:{width:row.logo_width,height:row.logo_height},changedAt:row.changed_at&&new Date(row.changed_at).toISOString(),changedByApiKeyId:row.changed_by}:null;
    },
    async saveAccentColor(accentColor,apiKeyId){
      await q('INSERT INTO esign.looks(account_id,accent_color,changed_at,changed_by) VALUES($1,$2,now(),$3) ON CONFLICT(account_id) DO UPDATE SET accent_color=excluded.accent_color,changed_at=excluded.changed_at,changed_by=excluded.changed_by',
        [account,accentColor,apiKeyId]);
    },
    async saveLogo(logo,apiKeyId){
      await q('INSERT INTO esign.looks(account_id,logo,logo_width,logo_height,changed_at,changed_by) VALUES($1,$2,$3,$4,now(),$5) ON CONFLICT(account_id) DO UPDATE SET logo=excluded.logo,logo_width=excluded.logo_width,logo_height=excluded.logo_height,changed_at=excluded.changed_at,changed_by=excluded.changed_by',
        [account,logo&&Buffer.from(logo.png),logo&&logo.width,logo&&logo.height,apiKeyId]);
    },
    async readLogo(){return (await q('SELECT logo FROM esign.looks WHERE account_id=$1',[account])).rows[0]?.logo??null;},
    async findCustomer(reference){
      return (await q("SELECT data->>'customerId' AS id FROM esign.customers WHERE id=$1",[reference])).rows[0]?.id??null;
    },
    async addCustomer(reference,customer){
      const added=await q('INSERT INTO esign.customers(account_id,id,data) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[account,reference,{customerId:customer.id}]);
      // The other call has finished by now, because the insert waited for it.
      if(!added.rowCount)return (await this.findCustomer(reference))!;
      await q('SELECT esign.insert_account($1,$2)',[customer.id,customer]);
      return customer.id;
    },
    async reserveEmails(recipients,now,accountLimit,reminder=false){
      if(!recipients.length)return;
      if(!Number.isSafeInteger(accountLimit)||accountLimit<0)throw new Error('Invalid email allowance');
      const day=now.slice(0,10);
      await q("SELECT pg_advisory_xact_lock(hashtextextended('esign.email:' || $1,0))",[account]);
      const counts=new Map<string,number>();
      for(const email of recipients){
        const recipient=createHash('sha256').update(email.toLowerCase()).digest('hex');
        counts.set(recipient,(counts.get(recipient)??0)+1);
      }
      counts.set('',recipients.length);
      // Their own count. All other names here are empty or 64 figures long.
      if(reminder)counts.set('reminders',recipients.length);
      // Everything is checked before anything is counted, because a reminder that has to wait goes on with this transaction.
      for(const [recipient,count] of counts){
        const limit=recipient==='reminders'?Math.floor(accountLimit/2):recipient?LIMITS.emailsPerRecipientPerDay-(reminder?4:0):accountLimit;
        const used=Number((await q('SELECT hits FROM esign.email_allowances WHERE day=$1 AND recipient=$2',[day,recipient])).rows[0]?.hits??0);
        if(used+count>limit)throw new EsignError('email_limit');
      }
      for(const [recipient,count] of counts)
        await q('INSERT INTO esign.email_allowances VALUES($1,$2,$3,$4) ON CONFLICT(account_id,day,recipient) DO UPDATE SET hits=email_allowances.hits+excluded.hits',[account,day,recipient,count]);
    },
    insertApiKey: k => insert('keys', k.id, k),
    async revokeApiKey(id, at) {
      return !!(await q("UPDATE esign.keys SET data=jsonb_set(data,'{revokedAt}',to_jsonb($2::text)) WHERE id=$1", [id,at])).rowCount;
    },
    insertDocument: d => insert('documents',d.id,d),
    async insertFilledDocument({document,bytes}) {
      // As long as for an upload, because the file can be as large.
      await q("SET LOCAL statement_timeout='30s'");
      await query(client,'INSERT INTO esign.blobs VALUES($1,$2,$3)',[account,document.presentedBlobKey,Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)],35_000);
      await insert('documents',document.id,document);
    },
    getDocument: id => get('documents',id),
    async assertRequestCapacity(presentedBlobKey, limitBytes) {
      // Take blob admission before reservation and document locks. Uploads hold blob
      // admission exclusively and never acquire request, reservation or document locks.
      if(limitBytes)await q("SELECT pg_advisory_xact_lock_shared(hashtextextended('esign.blob:' || $1,0))",[account]);
      // Shared admission excludes uploads; reservation updates still serialize with each other.
      await q("SELECT pg_advisory_xact_lock(hashtextextended('esign.reservation:' || $1,0))",[account]);
      const size = (await q('SELECT octet_length(bytes) AS size FROM esign.blobs WHERE account_id=$1 AND id=$2',[account,presentedBlobKey])).rows[0]?.size;
      if (size == null) throw new EsignError('not_found');
      if (!limitBytes) return;
      const used = BigInt((await q(storageUsageSql,[account])).rows[0].used);
      if (used + BigInt(size) + 1048576n > BigInt(limitBytes)) throw new EsignError('storage_limit');
    },
    async insertRequest(r) {
      check(r);
      // Creation has already acquired the account reservation. Recheck after the document lock.
      await keepDocument(r.request.documentId);
      await insert('requests',r.request.id,r);
    },
    getRequest: id => get('requests',id),
    lockRequest: id => get('requests',id,true),
    async updateRequest(r){
      check(r);
      const remindAt=nextReminder(r);
      if(remindAt)r.remindAt=remindAt;else delete r.remindAt;
      const result=await q(`UPDATE esign.requests SET data=CASE
        WHEN data->'request'->>'status'='draft' AND $2::jsonb->'request'->>'status'='draft'
          AND (data->'request'->'signers' IS DISTINCT FROM $2::jsonb->'request'->'signers'
            OR data->'request'->'placement' IS DISTINCT FROM $2::jsonb->'request'->'placement')
        THEN jsonb_set($2::jsonb,'{placementRevision}',to_jsonb(greatest(
          coalesce((data->>'placementRevision')::bigint,0)+1,coalesce(($2::jsonb->>'placementRevision')::bigint,0))))
        ELSE $2::jsonb END WHERE id=$1 RETURNING data->>'placementRevision' AS revision`,[r.request.id,r]);
      if(!result.rowCount)throw new Error('Record not found');
      if(result.rows[0]?.revision!==null)r.placementRevision=Number(result.rows[0]!.revision);
    },
    async listRequests(query) {
      const page=await listStoredRequests(query,null);
      return {data:page.data.map(r=>r.request),nextCursor:page.nextCursor};
    },
    listStoredRequests,
    async listTemplates(){return (await q("SELECT data FROM esign.templates ORDER BY lower(data->>'name'),id")).rows.map(r=>r.data);},
    async getTemplate(by,lock){
      return (await q(`SELECT data FROM esign.templates WHERE ${'id' in by?'id':"data->>'reference'"}=$1 ${lock===undefined?'':lock==='use'?'FOR SHARE':'FOR UPDATE'}`,['id' in by?by.id:by.reference])).rows[0]?.data??null;
    },
    async getTemplateVersion({id,version}){return (await q('SELECT data FROM esign.template_versions WHERE template_id=$1 AND version=$2',[id,version])).rows[0]?.data??null;},
    async insertTemplate(t){
      // One at a time for each account, so that the limit and the reference are checked against everything that counts.
      await q("SELECT pg_advisory_xact_lock(hashtextextended('esign.template:' || $1,0))",[account]);
      if(t.reference!==null&&await this.getTemplate({reference:t.reference}))throw new EsignError('template_reference_used');
      if((await q('SELECT count(*)::integer AS count FROM esign.templates')).rows[0]?.count>=LIMITS.templates)throw new EsignError('template_limit');
      await insert('templates',t.id,t);
    },
    updateTemplate: t => update('templates',t.id,t),
    async insertTemplateVersion(v){
      check(v);
      await keepDocument(v.documentId);
      await q('INSERT INTO esign.template_versions(account_id,template_id,version,data) VALUES($1,$2,$3,$4)',[account,v.templateId,v.version,v]);
    },
    async insertOfficeSession(s){await insert('office_sessions',s.id,s);},
    async startOfficeSession(id,tokenHash,now){
      return !!(await q(`UPDATE esign.office_sessions SET data=data||jsonb_build_object('tokenHash',$2::text,'startedAt',$3::text,'lastUsedAt',$3::text)
        WHERE id=$1 AND data->>'tokenHash' IS NULL AND data->>'endedAt' IS NULL`,[id,tokenHash,now])).rowCount;
    },
    async touchOfficeSession(id,now){
      await q("UPDATE esign.office_sessions SET data=jsonb_set(data,'{lastUsedAt}',to_jsonb($2::text)) WHERE id=$1 AND data->>'endedAt' IS NULL AND data->>'lastUsedAt'<$2",[id,now]);
    },
    async lockOfficeStart(id){
      return (await q("SELECT data->'start' AS start FROM esign.office_sessions WHERE id=$1 AND data->>'endedAt' IS NULL FOR UPDATE",[id])).rows[0]?.start??null;
    },
    async eraseOfficeStart(id){await q("UPDATE esign.office_sessions SET data=data-'start' WHERE id=$1",[id]);},
    async endOfficeSession(id,now){
      await q("UPDATE esign.office_sessions SET data=jsonb_set(data-'start','{endedAt}',to_jsonb($2::text)) WHERE id=$1 AND data->>'endedAt' IS NULL",[id,now]);
    },
    async endOfficeSessionsOf(personId,now,except){
      // One at a time for each person, so that two links made at the same moment cannot both stay valid in different roles.
      await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['office:'+account+':'+personId]);
      return (await q("UPDATE esign.office_sessions SET data=jsonb_set(data-'start','{endedAt}',to_jsonb($2::text)) WHERE data->'person'->>'id'=$1 AND data->>'endedAt' IS NULL AND ($3::text IS NULL OR data->>'role'<>$3)",[personId,now,except??null])).rowCount??0;
    },
    async confirmOfficeSessionsOf({personId,role,apiKeyId,now}){
      return (await q(`UPDATE esign.office_sessions SET data=jsonb_set(data,'{confirmedAt}',to_jsonb($2::text))
        WHERE data->'person'->>'id'=$1 AND data->>'endedAt' IS NULL AND data->>'apiKeyId'=$3 AND ($4::text IS NULL OR data->>'role'=$4)
          AND coalesce(data->>'confirmedAt',data->>'startedAt')::timestamptz+(data->>'confirmEveryMinutes')::integer*interval '1 minute'>$2::timestamptz
          AND (data->>'lastUsedAt')::timestamptz+$5*interval '1 minute'>$2::timestamptz
          AND (data->>'startedAt')::timestamptz+$6*interval '1 hour'>$2::timestamptz`,[personId,now,apiKeyId,role??null,LIMITS.officeIdleMinutes,LIMITS.officeMaxHours])).rowCount??0;
    },
    async lastEvidenceAt(id){
      return (await q("SELECT data->>'occurredAt' AS at FROM esign.evidence WHERE request_id=$1 ORDER BY seq DESC LIMIT 1",[id])).rows[0]?.at??null;
    },
    async appendEvidence(id,event) {
      const last=(await q("SELECT data->>'occurredAt' AS at FROM esign.evidence WHERE request_id=$1 ORDER BY seq DESC LIMIT 1",[id])).rows[0]?.at;
      if(last&&Date.parse(event.occurredAt)<Date.parse(last)){
        console.warn(JSON.stringify({level:'warn',message:'evidence_clock_moved',requestId:id}));
        event={...event,occurredAt:last};
      }
      await q('INSERT INTO esign.evidence(account_id,id,request_id,data) VALUES($1,$2,$3,$4)',[account,event.id,id,event]);
    },
    async putRecordBlob(key,bytes){
      const data=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      const result=await q('INSERT INTO esign.blobs VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[account,key,data]);
      if(!result.rowCount&&!(await q('SELECT bytes=$2 AS matches FROM esign.blobs WHERE id=$1',[key,data])).rows[0]?.matches)throw new Error('Blob key already used');
    },
    async listEvidence(id) {
      return (await q('SELECT data FROM esign.evidence WHERE request_id=$1 ORDER BY seq',[id])).rows.map(r => r.data);
    },
    async insertWebhookEndpoint(e) {
      check(e);
      await q("SELECT pg_advisory_xact_lock(hashtextextended('esign.webhook:' || $1,0))",[account]);
      const count=(await q('SELECT count(*)::integer AS count FROM esign.endpoints')).rows[0]?.count;
      if(count>=LIMITS.webhookEndpoints) throw new EsignError('webhook_endpoint_limit');
      await insert('endpoints',e.id,e);
    },
    getWebhookEndpoint: id => get('endpoints',id),
    lockWebhookEndpoint: id => get('endpoints',id,true),
    async listWebhookEndpoints() { return (await q('SELECT data FROM esign.endpoints ORDER BY id')).rows.map(r=>r.data); },
    updateWebhookEndpoint: e => update('endpoints',e.id,e),
    async deleteWebhookEndpoint(id) { return !!(await q('DELETE FROM esign.endpoints WHERE id=$1',[id])).rowCount; },
    async enqueue(job,runAt) {
      check(job);
      await q('INSERT INTO esign.jobs(account_id,id,data,due) VALUES($1,$2,$3,coalesce($4::timestamptz,clock_timestamp()))',[account,randomUUID(),job,runAt ?? null]);
    },
    async beginIdempotent(key,fingerprint,now,owner) {
      while(true) {
        const result = await q('INSERT INTO esign.idempotency (account_id,id,data,started) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[account,key,{fingerprint,response:null,...(owner?{owner}:{})},now]);
        if (result.rowCount) return null;
        const row = (await q('SELECT data,started FROM esign.idempotency WHERE id=$1 FOR UPDATE',[key])).rows[0];
        if (!row) continue;
        const record = row.data as IdempotencyRecord;
        if (record.fingerprint===fingerprint && record.response===null && Date.parse(now)-new Date(row.started).getTime()>=600000) {
          await q('UPDATE esign.idempotency SET started=$2,data=$3 WHERE id=$1',[key,now,{fingerprint,response:null,...(owner?{owner}:{})}]);
          return null;
        }
        return record;
      }
    },
    async finishIdempotent(key,response,owner) {
      const result=await q("UPDATE esign.idempotency SET data=jsonb_set(data,'{response}',$2::jsonb) WHERE id=$1 AND data->>'owner' IS NOT DISTINCT FROM $3::text AND data->'response'='null'::jsonb",[key,response,owner??null]);
      if(!result.rowCount)throw new EsignError('idempotency_in_progress');
    },
    async pointStart(key,requestId,now) {
      await q('INSERT INTO esign.idempotency (account_id,id,data,started) VALUES($1,$2,$3,$4) ON CONFLICT (account_id,id) DO UPDATE SET data=excluded.data,started=excluded.started',
        [account,key,{fingerprint:key,response:{status:200,body:{id:requestId}}},now]);
    },
    async findStarted(key) {
      return (await q("SELECT data->'response'->'body'->>'id' AS id FROM esign.idempotency WHERE id=$1",[key])).rows[0]?.id??null;
    },
    async abandonIdempotent(key,owner) {
      await q("DELETE FROM esign.idempotency WHERE id=$1 AND data->>'owner' IS NOT DISTINCT FROM $2::text AND data->'response'='null'::jsonb",[key,owner??null]);
    },
  };
}

export type LeaseSystem = SystemStore;
export interface OperatorStore extends Store {
  system:LeaseSystem;
  endFailedRequest(accountId:string,requestId:string,reason:string,now:string,ids:IdGenerator):Promise<void>;
  reissueLinks(linkKey:Uint8Array,now:string,ids:IdGenerator):Promise<number>;
}

export async function createPostgresStore(config: PostgresConfig): Promise<OperatorStore> {
  const pool = await makePool(config);
  const call = (name: string, args: unknown[]) => pool.query(`SELECT * FROM esign.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')})`,args).catch(translateDriverError);
  const system: LeaseSystem = {
    async insertAccount(a) { await call('insert_account',[a.id,a]); },
    async findApiKeyByHash(hash) { return (await call('find_key',[hash])).rows[0]?.find_key ?? null; },
    async findOfficeSessionByCode(hash) { return ((await call('find_office_code',[hash])).rows[0]?.find_office_code ?? null) as FoundOfficeSession|null; },
    async findOfficeSessionByToken(hash) { return ((await call('find_office_token',[hash])).rows[0]?.find_office_token ?? null) as FoundOfficeSession|null; },
    async findAccountForRequest(id) { return (await call('find_account',[id])).rows[0]?.find_account ?? null; },
    async listExpired(now,limit) { return (await call('expired',[new Date(now).toISOString(),limit])).rows.map(r=>({accountId:r.account_id,requestId:r.request_id})); },
    async listRemindersDue(now,limit) { return (await call('reminders_due',[new Date(now).toISOString(),limit])).rows.map(r=>({accountId:r.account_id,requestId:r.request_id})); },
    async claimJobs(limit,leaseSeconds,kinds) { return (await call('claim_jobs',[limit,leaseSeconds,kinds ?? null])).rows as Awaited<ReturnType<SystemStore['claimJobs']>>; },
    async extendClaim(id,attempt,leaseSeconds) { return (await call('extend_claim',[id,attempt,leaseSeconds])).rows[0]?.extend_claim; },
    async releaseClaim(id,attempt,countedTry) { return (await call('release_owned_claim',[id,attempt,countedTry])).rows[0]?.release_owned_claim; },
    async completeClaim(id,attempt) { return (await call('complete_owned_claim',[id,attempt])).rows[0]?.complete_owned_claim; },
    async failClaim(id,attempt,error,retryDelaySeconds) { return (await call('fail_owned_claim',[id,attempt,error,retryDelaySeconds])).rows[0]?.fail_owned_claim; },
    async retryFailedJobs() { return (await call('retry_failed_jobs',[])).rows[0]?.retry_failed_jobs; },
    async cleanUp(now) { await call('clean_up',[now]); },
    async hitRateLimit(key,limit,windowSeconds,now) { return (await call('rate',[key,limit,windowSeconds,now])).rows[0]?.rate; },
  };
  return {
    system,
    async endFailedRequest(accountId,requestId,reason,now,ids) {
      await transaction(pool,accountId,async c=>{
        const tx=accountTx(c,accountId);
        const r=await tx.lockRequest(requestId);
        if(!r)throw new EsignError('not_found');
        if(r.request.status!=='completing'||!(await query(c,'SELECT esign.lock_failed_finalise($1,$2) AS failed',[accountId,requestId])).rows[0]?.failed)throw new EsignError('invalid_state');
        r.request.status='voided';r.request.problem=null;
        for(const secret of r.signerSecrets)secret.tokenHash=null;
        r.placementTokenHash=null;r.placementTokenExpiresAt=null;r.placementTokenCreatedAt=null;
        const occurredAt=await evidenceTime(tx,requestId,now,()=>console.warn(JSON.stringify({level:'warn',message:'evidence_clock_moved',requestId})));
        await tx.appendEvidence(requestId,{id:ids.next('evidence'),type:'voided',occurredAt,documentSha256:r.request.hashes.presented,
          signerId:null,apiKeyId:null,ip:null,userAgent:null,statement:null,signature:null,files:null,reason:'Sealing failed: '+reason});
        await tx.enqueue({kind:'fan_out_event',accountId,event:{id:ids.next('event'),type:'request.voided',occurredAt,data:{requestId,status:'voided',signerId:null,metadata:r.request.metadata}}});
        for(const signer of r.signerSecrets)if(contacted(signer))await tx.enqueue({kind:'notify_outcome',accountId,requestId,signerId:signer.signerId});
        await tx.updateRequest(r);
      });
    },
    async reissueLinks(linkKey,now,ids){
      const live=(await call('live_links',[now])).rows;
      let count=0;
      const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
      for(const row of live)await transaction(pool,row.account_id,async c=>{
        const tx=accountTx(c,row.account_id);
        const r=await tx.lockRequest(row.request_id);
        if(!r)return;
        for(const sec of r.signerSecrets){
          if(!sec.outcomeTokenHash)continue;
          const rebuilt=hash(createHmac('sha256',linkKey).update(r.request.id+'.'+sec.signerId+'.'+sec.linkGeneration).digest('base64url'));
          if(sec.outcomeTokenHash===rebuilt)continue;
          sec.outcomeTokenHash=null;
          if(!sec.tokenHash||r.request.status!=='in_progress'||r.request.expiresAt!<=now)count++;
        }
        if(r.request.status==='draft'&&r.placementTokenHash){
          r.placementTokenHash=null;r.placementTokenCreatedAt=null;r.placementTokenExpiresAt=null;count++;
        }else if(r.request.status==='in_progress'&&r.request.expiresAt!>now){
          for(const sec of r.signerSecrets){
            if(!sec.tokenHash)continue;
            sec.linkGeneration++;
            const token=createHmac('sha256',linkKey).update(r.request.id+'.'+sec.signerId+'.'+sec.linkGeneration).digest('base64url');
            sec.tokenHash=hash(token);
            sec.outcomeTokenHash=sec.tokenHash;
            if(sec.reminder)sec.reminder.nextAt=null;
            const signer=r.request.signers.find(s=>s.id===sec.signerId)!;signer.status='invited';signer.viewedAt=null;
            await tx.enqueue({kind:'invite_signer',accountId:r.accountId,requestId:r.request.id,signerId:sec.signerId,linkGeneration:sec.linkGeneration});
            count++;
          }
          const occurredAt=await evidenceTime(tx,r.request.id,now,()=>console.warn(JSON.stringify({level:'warn',message:'evidence_clock_moved',requestId:r.request.id})));
          await tx.appendEvidence(r.request.id,{id:ids.next('evidence'),type:'resent',occurredAt,documentSha256:r.request.hashes.presented,signerId:null,apiKeyId:null,ip:null,userAgent:null,statement:null,signature:null,files:null,reason:'Operator reissued links'});
        }else if(r.request.status==='completed'){
          for(const sec of r.signerSecrets){
            if(!sec.filesTokenHash||!sec.filesTokenExpiresAt||sec.filesTokenExpiresAt<=now)continue;
            const newHash=hash(createHmac('sha256',linkKey).update(r.request.id+'.'+sec.signerId+'.files').digest('base64url'));
            if(sec.filesTokenHash===newHash)continue;
            sec.filesTokenHash=newHash;count++;
            await tx.enqueue({kind:'notify_outcome',accountId:r.accountId,requestId:r.request.id,signerId:sec.signerId});
          }
        }
        await tx.updateRequest(r);
      });
      return count;
    },
    forAccount: (account,work) => transaction(pool,account,c=>work(accountTx(c,account))),
    async ping() { await pool.query('SELECT 1').catch(translateDriverError); },
    close: () => pool.end(),
  };
}

async function range(client:pg.PoolClient,key:string,offset:number,length:number):Promise<Buffer|null> {
  return (await query(client,'SELECT substring(bytes FROM $2::integer FOR $3::integer) AS bytes FROM esign.blobs WHERE id=$1',
    [key,offset+1,length])).rows[0]?.bytes ?? null;
}

export type UploadAnswer = import('../contract/index.js').UploadAnswer;
export interface DocumentBlobStore extends BlobStore {
  close():Promise<void>;
}
export async function createPostgresBlobStore(config: PostgresConfig): Promise<DocumentBlobStore> {
  const pool = await makePool(config);
  const size = async (c:pg.PoolClient,key:string,queryTimeout?:number):Promise<number|null> =>
    (await query(c,'SELECT octet_length(bytes) AS size FROM esign.blobs WHERE id=$1',[key],queryTimeout)).rows[0]?.size ?? null;
  async function read<T>(account:string,work:(c:pg.PoolClient)=>Promise<T>):Promise<T> {
    const client=await pool.connect().catch(translateDriverError);
    let timer:NodeJS.Timeout|undefined;
    let failure:Error|undefined;
    const onError=(error:Error)=>{failure=error;};
    client.on('error',onError);
    try {
      return await Promise.race([
        (async()=>{
          await query(client,'BEGIN');
          await query(client,"SELECT set_config('esign.account_id',$1,true)",[account]);
          const result=await work(client);
          await query(client,'COMMIT');
          return result;
        })(),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new EsignError('unavailable')),15_000);}),
      ]);
    } catch(error) {
      // Destroy the connection on any failed read, including a network timeout.
      failure=error instanceof Error?error:new Error('Blob read failed');
      translateDatabaseError(error);
    } finally {
      clearTimeout(timer);
      client.removeListener('error',onError);
      client.release(failure);
    }
  }
  async function insert(c:pg.PoolClient,account:string,key:string,bytes:Uint8Array,queryTimeout?:number) {
    const data=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    const result=await query(c,'INSERT INTO esign.blobs VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[account,key,data],queryTimeout);
    if(!result.rowCount && !(await query(c,'SELECT bytes=$2 AS matches FROM esign.blobs WHERE id=$1',[key,data],queryTimeout)).rows[0]?.matches)
      throw new Error('Blob key already used');
  }
  async function upload(account:string,files:readonly {key:string;bytes:Uint8Array}[],limitBytes:number,document?:StoredDocument,answer?:UploadAnswer) {
    // Leave room for the database's 30-second timeout to arrive at the client.
    const queryTimeout=35_000;
    return transaction(pool,account,async c=>{
      await query(c,"SET LOCAL lock_timeout='30s'; SET LOCAL statement_timeout='30s'",[],queryTimeout);
      await query(c,storageLockSql,[account],queryTimeout);
      if(answer){
        const record=(await query(c,'SELECT data FROM esign.idempotency WHERE id=$1 FOR UPDATE',[answer.key],queryTimeout)).rows[0]?.data as IdempotencyRecord|undefined;
        if(!record)throw new EsignError('idempotency_in_progress');
        if(record.fingerprint!==answer.fingerprint)throw new EsignError('idempotency_conflict');
        if(record.owner!==answer.owner)throw new EsignError('idempotency_in_progress');
        if(record.response)return DocumentSchema.parse(record.response.body);
      }
      if(limitBytes) {
        const used=BigInt((await query(c,storageUsageSql,[account],queryTimeout)).rows[0].used);
        let added=0n;
        for(const file of files) if(await size(c,file.key,queryTimeout)===null) added+=BigInt(file.bytes.byteLength);
        if(used+added>BigInt(limitBytes)) throw new EsignError('storage_limit');
      }
      for(const file of files) await insert(c,account,file.key,file.bytes,queryTimeout);
      if(document){
        const tx=accountTx(c,account);
        await tx.insertDocument(document);
        if(answer){
          const body=DocumentSchema.parse(document);
          await tx.finishIdempotent(answer.key,{status:answer.status,body},answer.owner);
          return body;
        }
      }
      return undefined;
    },queryTimeout);
  }
  return {
    async put(account,key,bytes) {
      await transaction(pool,account,c=>insert(c,account,key,bytes));
    },
    putDocumentUpload:(document,files,limitBytes,answer)=>upload(document.accountId,files,limitBytes,document,answer),
    size: (account,key)=>read(account,c=>size(c,key)),
    get: (account,key,maxBytes=LIMITS.presentedBytes)=>read(account,async c=>{
      const length=await size(c,key);
      if(length===null)return null;
      if(length>maxBytes)throw new EsignError('document_too_large');
      const result=Buffer.allocUnsafe(length);
      for(let offset=0;offset<length;offset+=LIMITS.downloadPieceBytes){
        const count=Math.min(LIMITS.downloadPieceBytes,length-offset);
        const piece=await range(c,key,offset,count);
        if(!piece||piece.length!==count)throw new EsignError('internal_error');
        piece.copy(result,offset);
      }
      return result;
    }),
    readRange: (account,key,offset,length)=>{
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>LIMITS.downloadPieceBytes||offset>2147483646)
        throw new RangeError('Invalid blob range');
      return read(account,c=>range(c,key,offset,length));
    },
    close: () => pool.end(),
  };
}


export class PendingNoticesError extends EsignError {
  readonly waiting:number;
  readonly failed:number;
  constructor(waiting:number,failed:number){
    const message=`${waiting} waiting and ${failed} failed outcome notices. Wait for delivery or run retry-failed before deleting.`;
    super('invalid_state',{issues:[{path:'notices',message}]});
    this.message=message;this.waiting=waiting;this.failed=failed;
  }
}

/** Count distinct outstanding signers, including leased and permanently failed jobs. */
export async function pendingOutcomeNotices(admin:pg.Client|pg.PoolClient,accountId:string,kind:'request'|'document',id:string):Promise<{waiting:number;failed:number}>{
  const result=await admin.query(`SELECT count(*) FILTER(WHERE NOT failed)::int AS waiting,count(*) FILTER(WHERE failed)::int AS failed FROM (
    SELECT r.id,j.data->>'signerId' AS signer,bool_and(j.failed) AS failed
    FROM esign.requests r JOIN esign.jobs j ON j.account_id=r.account_id AND j.data->>'requestId'=r.id
    WHERE r.account_id=$1 AND CASE WHEN $2='request' THEN r.id=$3 ELSE r.data->'request'->>'documentId'=$3 END
      AND j.data->>'kind'='notify_outcome'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(r.data->'request'->'signers') person
        WHERE person->>'id'=j.data->>'signerId' AND person->>'status'<>'declined')
      AND (r.data->'request'->>'status'='completed' OR EXISTS(
        SELECT 1 FROM jsonb_array_elements(r.data->'signerSecrets') sec
        WHERE sec->>'signerId'=j.data->>'signerId'
          AND (coalesce((sec->>'sentGeneration')::int,0)>0 OR coalesce((sec->>'attemptedGeneration')::int,0)>0)))
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(r.data->'signerSecrets') sec
        WHERE sec->>'signerId'=j.data->>'signerId' AND sec->>'outcomeMessageId'=
          r.id||'.'||(sec->>'signerId')||'.'||(r.data->'request'->>'status')||
          CASE WHEN r.data->'request'->>'status'='completed' AND sec->>'filesTokenHash' IS NOT NULL THEN '.'||left(sec->>'filesTokenHash',16) ELSE '' END)
    GROUP BY r.id,j.data->>'signerId'
  ) pending`,[accountId,kind,id]);
  return result.rows[0];
}

/** An operator with an administrative connection may erase a terminal record. */
export async function deleteRecord(connection:AdminConnection,accountId:string,kind:'request'|'document',id:string,reason:string,confirmation:string,now:string,withoutNotices=false,maximumNotices=Infinity):Promise<void>{
  if(confirmation!==id||!VoidRequestSchema.safeParse({reason}).success)throw new EsignError('invalid_request');
  const admin=connection instanceof pg.Pool?await connection.connect():connection;
  try{
    await admin.query('BEGIN');
    const allowed=(await admin.query('SELECT rolsuper OR rolbypassrls AS allowed FROM pg_roles WHERE rolname=current_user')).rows[0]?.allowed;
    if(!allowed)throw new Error('Deletion requires the administrative database role');
    if(kind==='request'){
      const record=(await admin.query('SELECT data FROM esign.requests WHERE account_id=$1 AND id=$2 FOR UPDATE',[accountId,id])).rows[0]?.data as StoredRequest|undefined;
      if(!record)throw new EsignError('not_found');
      if(!['completed','declined','voided','expired'].includes(record.request.status))throw new EsignError('invalid_state');
      const notices=await pendingOutcomeNotices(admin,accountId,kind,id);
      if((!withoutNotices&&notices.waiting+notices.failed>0)||notices.waiting+notices.failed>maximumNotices)throw new PendingNoticesError(notices.waiting,notices.failed);
      // Request-specific files and even abandoned signature/sealing attempts share these key prefixes.
      const prefixes=[id+'.',...record.signerSecrets.map(s=>s.signerId+'-')];
      await admin.query('DELETE FROM esign.blobs WHERE account_id=$1 AND EXISTS(SELECT 1 FROM unnest($2::text[]) p WHERE starts_with(id,p))',[accountId,prefixes]);
      await admin.query("DELETE FROM esign.jobs WHERE account_id=$1 AND (data->>'requestId'=$2 OR data->'event'->'data'->>'requestId'=$2)",[accountId,id]);
      await admin.query('DELETE FROM esign.evidence WHERE account_id=$1 AND request_id=$2',[accountId,id]);
      await admin.query("DELETE FROM esign.rate_limits WHERE starts_with(id,'link-pair:') AND right(id,length($1)+1)=':'||$1",[id]);
      await admin.query('DELETE FROM esign.requests WHERE account_id=$1 AND id=$2',[accountId,id]);
      // A PDF that was filled in for this request holds the same personal details, and nobody uploaded it.
      const {documentId}=record.request;
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('esign.document:' || $1 || '.' || $2,0))",[accountId,documentId]);
      const made=(await admin.query(`SELECT data FROM esign.documents d WHERE account_id=$1 AND id=$2 AND data ? 'filled'
        AND NOT EXISTS(SELECT 1 FROM esign.requests r WHERE r.account_id=$1 AND r.data->'request'->>'documentId'=$2)`,[accountId,documentId])).rows[0]?.data as StoredDocument|undefined;
      if(made){
        await admin.query('DELETE FROM esign.blobs WHERE account_id=$1 AND id=$2',[accountId,made.presentedBlobKey]);
        await admin.query('DELETE FROM esign.documents WHERE account_id=$1 AND id=$2',[accountId,documentId]);
      }
    }else{
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('esign.document:' || $1 || '.' || $2,0))",[accountId,id]);
      const document=(await admin.query('SELECT data FROM esign.documents WHERE account_id=$1 AND id=$2 FOR UPDATE',[accountId,id])).rows[0]?.data as StoredDocument|undefined;
      if(!document)throw new EsignError('not_found');
      const notices=await pendingOutcomeNotices(admin,accountId,kind,id);
      if(!withoutNotices&&notices.waiting+notices.failed>0)throw new PendingNoticesError(notices.waiting,notices.failed);
      if((await admin.query("SELECT 1 FROM esign.requests WHERE account_id=$1 AND data->'request'->>'documentId'=$2 LIMIT 1",[accountId,id])).rowCount)throw new EsignError('invalid_state');
      if((await admin.query("SELECT 1 FROM esign.template_versions WHERE account_id=$1 AND data->>'documentId'=$2 LIMIT 1",[accountId,id])).rowCount)
        throw new EsignError('invalid_state',{issues:[{path:'template',message:'A template uses this PDF. Versions of a template are permanent, also when it was put away, so their PDF cannot be deleted.'}]});
      await admin.query('DELETE FROM esign.blobs WHERE account_id=$1 AND id=ANY($2::text[])',[accountId,[document.blobKey,document.presentedBlobKey]]);
      await admin.query('DELETE FROM esign.documents WHERE account_id=$1 AND id=$2',[accountId,id]);
    }
    await admin.query("DELETE FROM esign.idempotency WHERE account_id=$1 AND data->'response'->'body'->>'id'=$2",[accountId,id]);
    // Links and sessions that were opened from the same record can still hold the same personal details.
    await admin.query("UPDATE esign.office_sessions SET data=data-'start' WHERE account_id=$1 AND data ? 'start'",[accountId]);
    await admin.query('INSERT INTO esign.deletions VALUES($1,$2,$3,$4,$5)',[accountId,kind,id,now,reason.trim()]);
    await admin.query('COMMIT');
  }catch(error){
    await admin.query('ROLLBACK');throw error;
  }finally{if(connection instanceof pg.Pool)(admin as pg.PoolClient).release();}
}
