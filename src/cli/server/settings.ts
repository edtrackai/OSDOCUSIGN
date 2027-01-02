import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { databaseConnection, readConfig, type Config } from '../../config/index.js';
import { CommandError } from '../index.js';

/**
 * The settings of a server that `server/osedocsign.sh` looks after. Each file has one KEY=value on a line, and everything
 * after the first = is the value, without quotes, as Docker reads it with `format: raw`. Four files: the running service must
 * not get the administrator of the database, a backup works only as the owner of the tables, and the script reads only `server`, without secrets.
 */
export const FILES = ['service', 'admin', 'owner', 'server'] as const;
/** What a server in use says about itself. `owner` is made again from `admin`. */
const INSTALLED = ['service', 'admin', 'server'] as const;
export type SettingsFile = typeof FILES[number];
export type Values = Map<string, string>;
export type ServerSettings = Record<SettingsFile, Values>;

const DATABASE = 'osedocsign';
/** What may be answered or restored. Everything else in service.env is made or fixed by this file. */
const FREE = /^(?:SMTP_(?:HOST|PORT|FROM|USER|PASSWORD)|OFFICE_FRAME_ORIGINS|SIGNING_LANGUAGES|ACCOUNT_STORAGE_MB|ACCOUNT_EMAILS_PER_DAY|PDF_(?:SIGNING_(?:CERTIFICATE|KEY|URL|TOKEN)|TIMESTAMP_URL))$/;
/** Made by this file or by docs/operators.md. */
const MADE = ['BASE_URL', 'LINK_KEY', 'WEBHOOK_ENCRYPTION_KEY', 'PROOF_SIGNING_KEY', 'PROOF_RETIRED_PUBLIC_KEYS', 'PROOF_COMPROMISED_PUBLIC_KEYS',
  'DATABASE_URL', 'DATABASE_ALLOW_INSECURE', 'LISTEN_HOST', 'PORT', 'TRUST_PROXY'];
const SERVER = ['PROJECT', 'WAY', 'HOST', 'ADDRESS', 'PORT', 'CERTIFICATES', 'OUTGOING'].map(name => 'OSEDOCSIGN_' + name);
const ANSWERS = ['ADDRESS', 'WAY', 'LOCAL_PORT', 'CERTIFICATES', 'PROJECT'];

/** Errors name the setting and never show its value. */
export function parseValues(text: string, name: string): Values {
  const values: Values = new Map();
  for (const line of text.split('\n')) {
    const start = line.trimStart();
    if (!start || start.startsWith('#')) continue;
    const at = start.indexOf('=');
    const key = at < 0 ? '' : start.slice(0, at);
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new CommandError(`${name} has a line that is not KEY=value`);
    if (values.has(key)) throw new CommandError(`${name} has ${key} twice`);
    const value = start.slice(at + 1);
    if (/\p{Cc}/u.test(value)) throw new CommandError(`${key} in ${name} has a control character, for example the line end of a Windows file`);
    values.set(key, value);
  }
  return values;
}

/** One stream for several files: each line starts with the name of its file. */
export function parseFiles(text: string, names: readonly string[]): Record<string, Values> {
  const parts: Record<string, string> = Object.fromEntries(names.map(name => [name, '']));
  for (const line of text.split('\n')) {
    if (!line) continue;
    const at = line.indexOf(' ');
    const name = line.slice(0, at);
    if (!Object.hasOwn(parts, name)) throw new CommandError('Unexpected input');
    parts[name] += line.slice(at + 1) + '\n';
  }
  return Object.fromEntries(names.map(name => [name, parseValues(parts[name]!, name)]));
}

/**
 * These become the environment of Node, where a name such as NODE_OPTIONS is a program. So a file may only have the names of the
 * service, and a file that somebody else wrote above all.
 */
export function onlyKnown(values: Values, name: string, known = (key: string) => FREE.test(key) || MADE.includes(key)): Values {
  const others = [...values.keys()].filter(key => !known(key));
  if (others.length) throw new CommandError(`${name} has settings that do not belong there: ${others.slice(0, 10).join(', ')}`);
  return values;
}

export const formatFiles = (settings: ServerSettings) =>
  FILES.flatMap(file => [...settings[file]].map(([key, value]) => `${file} ${key}=${value}`)).join('\n') + '\ncomplete';

/** The service's own check, without its warning about the database: that one has no way out of the server. */
export function checkService(service: Values): Config {
  const env = Object.fromEntries(service);
  try {
    databaseConnection('DATABASE_URL', env, () => {});
    return readConfig({ ...env, DATABASE_URL: 'postgres://check@127.0.0.1/check' });
  } catch (error) { throw new CommandError((error as Error).message); }
}

function databaseSettings(current?: { service: Values; admin: Values }) {
  const url = current?.service.get('DATABASE_URL'), adminUrl = current?.admin.get('ADMIN_DATABASE_URL'), password = current?.admin.get('POSTGRES_PASSWORD');
  if (url && adminUrl && password) return { url, adminUrl, password };
  if (current) throw new CommandError('The settings of this server have no complete database connection');
  const secret = () => randomBytes(24).toString('hex');
  return { password: secret(), url: `postgres://osedocsign:${secret()}@db:5432/${DATABASE}`,
    adminUrl: `postgres://osedocsign_migrator:${secret()}@db:5432/${DATABASE}` };
}

function complete(service: Values, server: { project: string; way: string; port: string; certificates: string; outgoing: string },
  database: ReturnType<typeof databaseSettings>): ServerSettings {
  service.set('DATABASE_URL', database.url);
  // This file makes them from 0-9 and a-f, so they are written in an address as they are. Others would need to be read in another way.
  const owner = /^postgres:\/\/([a-z_]+):([A-Za-z0-9]+)@[a-z0-9.-]+:[0-9]+\/[a-z]+$/.exec(database.adminUrl);
  if (!owner || !/^postgres:\/\/[a-z_]+:[A-Za-z0-9]+@/.test(database.url) || !/^[A-Za-z0-9]+$/.test(database.password))
    throw new CommandError('The passwords of the database can only have letters and digits');
  // The database is on a network of its own that has no way out, and the proxy is always the only one in front.
  for (const [key, value] of [['DATABASE_ALLOW_INSECURE', 'true'], ['LISTEN_HOST', '0.0.0.0'], ['PORT', '3000'], ['TRUST_PROXY', '1']] as const) service.set(key, value);
  const address = new URL(checkService(service).baseUrl);
  const { project, way, port, certificates, outgoing } = server;
  if (address.protocol !== 'https:') throw new CommandError('BASE_URL must start with https://');
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(project)) throw new CommandError('The name can have up to 40 small letters, numbers and -');
  if (way !== 'https' && way !== 'behind') throw new CommandError('WAY must be https or behind');
  if (certificates !== 'public' && certificates !== 'local') throw new CommandError('CERTIFICATES must be public or local');
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) throw new CommandError('LOCAL_PORT must be a port between 1 and 65535');
  if (way === 'https') {
    if (address.port) throw new CommandError('ADDRESS cannot have a port: certificates are made for the normal one, 443');
    if (isIP(address.hostname.replace(/^\[|\]$/g, '')) || !address.hostname.includes('.'))
      throw new CommandError('ADDRESS must be a full name, for example https://signing.example.com');
  }
  return {
    service,
    owner: new Map([['PGUSER', owner[1]!], ['PGPASSWORD', owner[2]!]]),
    admin: new Map([['POSTGRES_PASSWORD', database.password], ['ADMIN_DATABASE_URL', database.adminUrl]]),
    server: new Map([['OSEDOCSIGN_PROJECT', project], ['OSEDOCSIGN_WAY', way], ['OSEDOCSIGN_HOST', address.hostname], ['OSEDOCSIGN_ADDRESS', address.origin],
      ['OSEDOCSIGN_PORT', port], ['OSEDOCSIGN_CERTIFICATES', certificates], ['OSEDOCSIGN_OUTGOING', outgoing]]),
  };
}

function baseUrl(answer: string): string {
  const text = answer.trim();
  const url = URL.canParse(text) && /^https?:\/\//i.test(text) ? new URL(text) : URL.canParse('https://' + text) ? new URL('https://' + text) : null;
  if (!text || !url) throw new CommandError('ADDRESS must be the web address of the service, for example https://signing.example.com');
  if (url.href !== url.origin + '/' || url.protocol !== 'https:') throw new CommandError('ADDRESS must start with https:// and have nothing after the name');
  return url.origin;
}

/** Complete settings with new keys, from the answers of the person who installs. */
export function newSettings(answers: Values): ServerSettings {
  for (const key of answers.keys()) if (!FREE.test(key) && !ANSWERS.includes(key)) throw new CommandError(`${key} is not a setting that can be answered`);
  const key = () => randomBytes(32).toString('base64');
  const service: Values = new Map([['BASE_URL', baseUrl(answers.get('ADDRESS') ?? '')], ['LINK_KEY', key()], ['WEBHOOK_ENCRYPTION_KEY', key()], ['PROOF_SIGNING_KEY', key()]]);
  for (const [name, value] of answers) if (FREE.test(name) && value !== '') service.set(name, value);
  return complete(service, { project: answers.get('PROJECT') || 'osedocsign', way: answers.get('WAY') || 'https', port: answers.get('LOCAL_PORT') || '3000',
    certificates: answers.get('CERTIFICATES') || 'public', outgoing: 'send' }, databaseSettings());
}

/**
 * Settings for a restored database: the keys and addresses of the backup, with the database, project and ports of this
 * server. On an empty server the answers win over what the backup says about the old one. Outgoing work is always held.
 */
export function restoredSettings(input: string): ServerSettings {
  const files = parseFiles(input, ['backup', 'backup-server', 'answer', ...INSTALLED]) as Record<'backup' | 'backup-server' | 'answer' | typeof INSTALLED[number], Values>;
  if (!files.backup.size) throw new CommandError('The backup has no settings');
  onlyKnown(files.backup, 'This backup');
  onlyKnown(files['backup-server'], 'This backup', key => SERVER.includes(key));
  const installed = files.service.size || files.admin.size || files.server.size ? files : undefined;
  const choose = (name: string, answer: string, fallback: string) => installed ? installed.server.get(name) ?? '' :
    files.answer.get(answer) || files['backup-server'].get(name) || fallback;
  const before = installed?.service.get('BASE_URL'), after = files.backup.get('BASE_URL');
  if (installed && before !== after) throw new CommandError(`This backup belongs to ${after} and this server is ${before}. Restore it in a folder and under a name of its own.`);
  return complete(files.backup, { project: choose('OSEDOCSIGN_PROJECT', 'PROJECT', 'osedocsign'), way: choose('OSEDOCSIGN_WAY', 'WAY', 'https'),
    port: choose('OSEDOCSIGN_PORT', 'LOCAL_PORT', '3000'), certificates: choose('OSEDOCSIGN_CERTIFICATES', 'CERTIFICATES', 'public'), outgoing: 'hold' }, databaseSettings(installed));
}

const KEYS = ['LINK_KEY', 'WEBHOOK_ENCRYPTION_KEY', 'PROOF_SIGNING_KEY', 'PROOF_RETIRED_PUBLIC_KEYS', 'PROOF_COMPROMISED_PUBLIC_KEYS'];
/** What the containers of `server/` are built for. Another value would stop the service, or make a backup that cannot be restored. */
const FIXED = MADE.filter(key => !KEYS.includes(key));

/** Whether changed settings can be used instead of the ones before, and whether keys are different. */
export function checkChange(input: string): { keys: boolean } {
  const { service, before } = parseFiles(input, ['service', 'before']) as Record<'service' | 'before', Values>;
  onlyKnown(service, 'service.env');
  checkService(service);
  for (const key of FIXED) if (service.get(key) !== before.get(key)) throw new CommandError(key === 'BASE_URL' ?
    `The address must stay ${before.get(key)}: it is in every link that was sent` : `${key} cannot be changed here. Put back the line from before`);
  return { keys: KEYS.some(key => (service.get(key) ?? '') !== (before.get(key) ?? '')) };
}

/** service.env with one more address that may show the office screens. Comments and the order stay as they are. */
export function allowFrame(text: string, address: string): string {
  const service = onlyKnown(parseValues(text, 'service.env'), 'service.env');
  const url = URL.canParse(address) ? new URL(address) : null;
  const origins = new Set((service.get('OFFICE_FRAME_ORIGINS') ?? '').split(',').map(value => value.trim()).filter(Boolean));
  origins.add(url && url.href === url.origin + '/' ? url.origin : address);
  const line = 'OFFICE_FRAME_ORIGINS=' + [...origins].join(',');
  const lines = text.replace(/\n$/, '').split('\n');
  const at = lines.findIndex(value => value.trimStart().startsWith('OFFICE_FRAME_ORIGINS='));
  if (at < 0) lines.push(line); else lines[at] = line;
  const result = lines.join('\n') + '\n';
  checkService(parseValues(result, 'service.env'));
  return result;
}
