import { pathToFileURL } from 'node:url';
import type { Mailer } from './contract/index.js';
import { createPdfEngine } from './pdf/index.js';
import { createPostgresStore, createPostgresBlobStore, migrate, SCHEMA_VERSION } from './store/index.js';
import { createLanguages, type Languages } from './languages/languages.js';
import { createSigningService, realClock, realIds } from './lifecycle/index.js';
import { createProofSigner } from './keys/proof.js';
import { createApiKeyService } from './keys/index.js';
import { createTemplateService } from './templates/index.js';
import { createOfficeSessionService } from './office/index.js';
import { createLookService } from './look/index.js';
import { createWebhookService, retryDelaySeconds } from './webhooks/index.js';
import { createHttpApp } from './http/index.js';
import { createPageRouter } from './page/index.js';
import { readConfig, databaseConnection, serviceDatabaseRole, type Config } from './config/index.js';
import { createPool } from './config/database.js';
import { createLogger } from './config/logger.js';
import { createMailer } from './mail/index.js';
import { startPdfSigner } from './pdf-signature/start.js';
import { createWorker } from './worker/index.js';
import { serve } from './server.js';
import { CommandError, retryFailed, runKeyCommand, usage, validateCommand } from './cli/index.js';

export * from './contract/index.js';

export function databaseFailure(cause:unknown):string {
  const code=cause&&typeof cause==='object'&&'code' in cause?cause.code:undefined;
  if(code==='28P01'||code==='28000')return 'DATABASE_URL sign-in refused; check the application role and password';
  if(code==='3D000'||code==='42P01')return 'DATABASE_URL database is not set up yet; create it and run migrate';
  const message=cause instanceof Error?cause.message:'';
  const schema=/^Database schema version mismatch: expected (\d+), found (none|\d+)$/.exec(message);
  if(schema?.[2]==='none')return 'DATABASE_URL database is not set up yet; run migrate';
  if(schema&&Number(schema[2])<SCHEMA_VERSION)return 'DATABASE_URL database is older than this version; run migrate';
  if(schema)return 'DATABASE_URL database has an unsupported version';
  if(message.startsWith('Unsafe database service role:'))return 'DATABASE_URL must use a restricted application database role';
  return 'DATABASE_URL cannot be reached; check the database connection';
}

export async function connectStore(config: Config, logger = createLogger()) {
  try {
    return await createPostgresStore({ connectionString: config.databaseUrl, connectionTimeoutMillis: 10_000,
      onError: error => logger.error('database_idle_connection_failed', { error }) });
  } catch (cause) {
    throw new CommandError(databaseFailure(cause), { cause });
  }
}

export async function startService(config: Config, options: {
  logger?: ReturnType<typeof createLogger>;
  mailer?: Mailer;
  webhook?: Pick<Parameters<typeof createWebhookService>[0], 'resolver' | 'transport'>;
  runWorker?: boolean;
  /** Without it, those that the settings name. */
  languages?: Languages;
} = {}) {
  const logger = options.logger ?? createLogger();
  let pdf: ReturnType<typeof createPdfEngine>;
  try { pdf = createPdfEngine(); }
  catch (cause) { throw new CommandError('The bundled PDF font DejaVuSans.ttf is missing or invalid. Reinstall the service.', { cause }); }
  let sealing: Awaited<ReturnType<typeof startPdfSigner>> | undefined;
  try { sealing = config.pdfSigning && await startPdfSigner(config.pdfSigning, logger); }
  catch (error) { throw new CommandError((error as Error).message); }
  const store = await connectStore(config, logger);
  let blobs: Awaited<ReturnType<typeof createPostgresBlobStore>> | undefined;
  const close = async () => {
    sealing?.stop();
    await Promise.all([store.close(), blobs?.close()]);
  };
  try {
    blobs = await createPostgresBlobStore({ connectionString: config.databaseUrl, connectionTimeoutMillis: 10_000,
      onError: error => logger.error('blob_idle_connection_failed', { error }) });
    const clock = realClock, ids = realIds;
    const proofSigner=createProofSigner(config.proofSigningKey,config.proofRetiredPublicKeys);
    const languages = options.languages ?? createLanguages(config.signingLanguages, config.draftLanguages, logger);
    const signing = createSigningService({
      languages,
      store, blobs, pdf, mailer: options.mailer ?? createMailer(config.smtp),
      clock, ids, logger, proofSigner, pdfSigner: sealing?.signer, linkKey: config.linkKey, baseUrl: config.baseUrl, accountStorageBytes: config.accountStorageBytes, accountEmailsPerDay:config.accountEmailsPerDay,
    });
    const keys = createApiKeyService({ store, clock, ids });
    const webhooks = createWebhookService({ store, clock, ids, logger, encryptionKey: config.encryptionKey, ...options.webhook });
    const looks = createLookService({ store, pdf, logger });
    const office = createOfficeSessionService({ store, clock, ids, baseUrl: config.baseUrl, checkStart: signing.checkStart, looks });
    const templates = createTemplateService({ store, blobs, pdf, clock, ids });
    const app = createHttpApp({ signing, keys, office, templates, looks, webhooks, store, clock, logger, proofSigner, pages: createPageRouter({ officeFrameOrigins: config.officeFrameOrigins }), languages, trustProxy: config.trustProxy });
    const worker = createWorker({ system: store.system, signing, webhooks, clock, logger, retryDelaySeconds });
    const service = await serve(app, config.port, { ping: () => store.ping(), close },
      { start: () => { if (options.runWorker !== false) worker.start(); }, stop: () => worker.stop(), pending: worker.pending }, logger, undefined, undefined, config.listenHost);
    return { ...service, keys, store };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main(args: string[]) {
  const command = validateCommand(args);
  const logger = createLogger(line => console.error(line));
  if (command === '--help' || command === '-h') { console.log(usage); return; }
  if (command === 'migrate') {
    const adminUrl = process.env.ADMIN_DATABASE_URL;
    if (!adminUrl) throw new CommandError('ADMIN_DATABASE_URL is required');
    let serviceRole: string;
    try { serviceRole = serviceDatabaseRole(databaseConnection('DATABASE_URL', process.env, () => {})); }
    catch (error) { throw new CommandError((error as Error).message); }
    const pool = createPool(adminUrl, logger);
    try {
      try { await pool.query('SELECT 1'); }
      catch (cause) { throw new CommandError('ADMIN_DATABASE_URL cannot be reached or sign-in was refused', { cause }); }
      await migrate(pool, serviceRole);
      console.log('Database migrated');
    } finally { await pool.end(); }
    return;
  }
  let config: Config;
  try { config = readConfig(); }
  catch (error) { throw new CommandError((error as Error).message); }
  if (command === 'serve') {
    // A restored copy must not write to people while the old server may still do so.
    const held = args.includes('--outgoing-work=hold');
    if (held) logger.warn('outgoing_work_held');
    const service = await startService(config, { logger, runWorker: !held });
    const shutdown = () => {
      const force = setTimeout(() => process.exit(1), 35_000);
      force.unref();
      void service.close().catch(error => {
        logger.error('shutdown_failed', { error });
        process.exitCode = 1;
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } else {
    const store = await connectStore(config, logger);
    try {
      if (command === 'retry-failed') await retryFailed(store.system, console.log);
      else await runKeyCommand(args, createApiKeyService({ store, clock: realClock, ids: realIds }), console.log);
    } finally { await store.close(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof CommandError ? error.message : 'Command failed');
    if (!(error instanceof CommandError) || error.cause)
      createLogger(line => console.error(line)).error('command_failed', { error });
    process.exitCode = 1;
  });
}
