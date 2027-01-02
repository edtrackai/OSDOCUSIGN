import { randomBytes, randomInt } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import { database } from '../store/__tests__/database.js';
import type { Languages } from '../languages/languages.js';
import { startService } from '../index.js';
import { readConfig } from '../config/index.js';
import { createLogger } from '../config/logger.js';
import { ApiScopeSchema, SENDER_CONFIRMATION, type EmailMessage } from '../contract/index.js';
import { createClient } from '../../examples/outside-client/client.mjs';

/**
 * From a range that systems do not use for outgoing connections (Linux takes those from 32768, Windows and macOS from 49152).
 * Otherwise such a connection can take the port before the test listens on it.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_000);
    const free = await new Promise<boolean>(resolve => {
      const socket = createServer().once('error', () => resolve(false));
      socket.listen(port, '127.0.0.1', () => socket.close(() => resolve(true)));
    });
    if (free) return port;
  }
}
export async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  for (let tries = 0; tries < 150; tries++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for the service');
}

export async function integration(overrides: NodeJS.ProcessEnv = {}, languages?: Languages) {
  const db = await database();
  const port = await freePort();
  const url = new URL(db.serviceUrl);
  url.searchParams.set('application_name', 'integration-service');
  const env = {
    DATABASE_URL: url.toString(), BASE_URL: `http://localhost:${port}`, PORT: String(port),
    LINK_KEY: randomBytes(32).toString('base64'), WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SMTP_HOST: 'localhost', SMTP_FROM: 'sender@example.com',
    PROOF_SIGNING_KEY: randomBytes(32).toString('base64'), PROOF_RETIRED_PUBLIC_KEYS: '', ...overrides,
  };
  const config = readConfig(env);
  const mail: EmailMessage[] = [];
  let mailWaits: Promise<void> | undefined;
  const deliveries: { headers: Record<string, string>; rawBody: string }[] = [];
  const logs: string[] = [];
  const services = new Set<Awaited<ReturnType<typeof startService>>>();
  const start = async (runWorker = true, listenPort = port) => {
    const service = await startService({ ...config, port: listenPort }, {
      runWorker, languages, logger: createLogger(line => {
        logs.push(line);
        if (process.env.CI_LOG_SERVICE_ERRORS === '1' && JSON.parse(line).level === 'error') console.error(line);
      }),
      mailer: { async send(message) { await mailWaits; mail.push(message); } },
      webhook: {
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async ({ headers, body }) => { deliveries.push({ headers, rawBody: body.toString() }); return 204; },
      },
    });
    services.add(service);
    return service;
  };
  const stop = async (service: Awaited<ReturnType<typeof startService>>) => { await service.close(); services.delete(service); };
  const account = async (service: Awaited<ReturnType<typeof startService>>) => {
    const account = await service.keys.createAccount('Test account');
    const key = await service.keys.createKey({ accountId: account.id, label: 'Test key', scopes: ApiScopeSchema.options.filter(scope => scope !== 'accounts:manage'), expiresAt: null });
    return { accountId: account.id, apiKey: key.plaintext, client: createClient({ baseUrl: config.baseUrl, apiKey: key.plaintext }) };
  };
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Test document');
  const bytes = await pdf.save();
  const mailbox = (email: string) => mail.find(message => message.to.email === email && message.text.includes('/sign/'))?.text.match(/http:\/\/localhost:\d+\/sign\/[^\s]+/)?.[0];
  const request = async (client: Awaited<ReturnType<typeof account>>['client'], email = 'signer@example.com') => {
    const doc = await client.uploadPdf(bytes, 'test.pdf');
    return client.createRequest({
      documentId: doc.id, title: 'Test document', senderName: 'Sender',
      signers: [{ key: 'one', name: 'Signer', email, order: 1 }],
      senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' },
    });
  };
  /** The mail server answers nothing until the result is called. */
  const holdMail = () => { let free = () => {}; mailWaits = new Promise(resolve => { free = resolve; }); return () => { mailWaits = undefined; free(); }; };
  return { db, config, env, holdMail, start, stop, account, bytes, mail, mailbox, deliveries, logs, request,
    async close() { await Promise.all([...services].map(stop)); await db.close(); } };
}
