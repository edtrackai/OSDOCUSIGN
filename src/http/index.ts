import express, { type Request, type Response, type Router, type NextFunction } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { canonical } from '../canonical.js';
import * as c from '../contract/index.js';
import { registerHttpDrain } from '../server.js';
import { named } from '../languages/index.js';
import type { Languages } from '../languages/languages.js';
import { pageAssets } from './page-assets.js';
import { openapi } from './openapi.js';
import { download, defaultDownloadTimeouts, type DownloadTimeouts } from './downloads.js';

interface Dependencies {
  signing: c.SigningService;
  keys: c.ApiKeyService;
  office: c.OfficeSessionService;
  templates: c.TemplateService;
  looks: c.LookService;
  webhooks: c.WebhookService;
  store: c.Store;
  clock: c.Clock;
  logger: c.Logger;
  pages: Router;
  /** Those that the pages for signing can be in. */
  languages?: Languages;
  proofSigner: c.ProofSigner;
  downloadTimeouts?: DownloadTimeouts;
  linkBodyLimits?: LinkBodyLimits;
  officeBodyLimits?: OfficeLimits;
  officeAnswerLimits?: OfficeLimits;
  officeUploadLimits?: OfficeUploadLimits;
  trustProxy?: boolean | number | string | string[] | ((ip: string, hop: number) => boolean);
}

export interface LinkBodyLimits { readonly total: number; readonly perAddress: number; readonly ms: number }
export interface OfficeLimits { readonly total: number; readonly perAccount: number; readonly perPerson: number; readonly ms: number }
export interface OfficeUploadLimits { readonly total: number; readonly perAccount: number; readonly ms: number; readonly idleMs: number }

const descriptionBytes = Buffer.from(JSON.stringify(openapi()));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const descriptionTag = JSON.stringify(sha(descriptionBytes));
/**
 * Whoever sends a body makes everybody wait while it is read and checked, also without a login. So each route takes no more
 * than its largest lawful body, and the number of values is counted before anything is made from them.
 */
const BODY_LIMITS = { code: 1024, ordinary: 256 * 1024, drawing: c.LIMITS.signatureImageChars + 100_000 } as const;
export const BODY_VALUES = 5000;
function fewValues(_req: unknown, _res: unknown, bytes: Buffer, encoding: string): void {
  if (encoding !== 'utf-8') throw new Error('JSON has to be UTF-8');
  let text = false, values = 0;
  for (let at = 0; at < bytes.length; at++) {
    const byte = bytes[at];
    if (text) { if (byte === 0x5c) at++; else if (byte === 0x22) text = false; }
    else if (byte === 0x22) text = true;
    // A comma, { or [ comes before every value but the first.
    else if ((byte === 0x2c || byte === 0x7b || byte === 0x5b) && ++values > BODY_VALUES) throw new Error('Too many values');
  }
}
type BodyKind = keyof typeof BODY_LIMITS;
const bodyReader = (kind: BodyKind) => express.json({ limit: BODY_LIMITS[kind], inflate: false, verify: fewValues });
const bodyReaders = { code: bodyReader('code'), ordinary: bodyReader('ordinary'), drawing: bodyReader('drawing') };
const filenameSchema = z.object({ filename: z.string().max(1024).default('document.pdf') }).strict();
const empty = z.object({}).strict();

let activeUploads = 0;
const accountUploads = new Map<string, number>();
/** The people of the office screens who are uploading now, one file each. */
const personUploads = new Set<string>();

/** Drain a refused upload without retaining bytes. Bound both its idle and total time. */
async function discardRefusedUpload(req: Request): Promise<void> {
  if(req.readableEnded||req.destroyed)return;
  await new Promise<void>(resolve=>{
    let size=0;
    let idle:ReturnType<typeof setTimeout>;
    const total=setTimeout(finish,30_000);
    function finish(){
      clearTimeout(idle);clearTimeout(total);
      req.off('data',data);req.off('end',finish);req.off('error',finish);req.off('close',finish);
      req.pause();resolve();
    }
    function data(chunk:Buffer){
      size+=chunk.length;
      if(size>c.LIMITS.documentBytes){finish();return;}
      clearTimeout(idle);idle=setTimeout(finish,1000);
    }
    idle=setTimeout(finish,1000);
    req.on('data',data);req.once('end',finish);req.once('error',finish);req.once('close',finish);
    req.resume();
  });
}

// Every user of the connected software can upload in the office screens, over any connection. One file
// each, a deadline, and places that only API keys can use keep slow or ill-meant uploads from blocking others.
export const OFFICE_UPLOAD_LIMITS = { total: 6, perAccount: 2, ms: 300_000, idleMs: 20_000 } as const;
const personKey = (caller: c.Caller) => caller.person && caller.accountId + ':' + sha(caller.person.id);

async function withUploadSlot(req: Request, res: Response, caller: c.Caller, office: OfficeUploadLimits, work: () => Promise<void>) {
  if (res.destroyed) return;
  const { accountId } = caller, person = personKey(caller);
  const uploads = (key: string) => accountUploads.get(key) ?? 0;
  const count = uploads(accountId);
  // The key of a product may not fill all places either, whatever number of customers it names.
  const product = caller.keyAccountId && 'product:' + caller.keyAccountId;
  const places = product ? [accountId, product] : [accountId];
  if (activeUploads >= 8 || count >= 3 || (product && uploads(product) >= 5) ||
      (person !== undefined && (activeUploads >= office.total || count >= office.perAccount || personUploads.has(person)))) {
    // A browser only sees the answer when the connection stays open while it finishes sending. The rule for
    // unread bodies in the server allows that for a short time, and only while the data keeps coming.
    if (person === undefined) {
      res.set('Connection','close');
      await discardRefusedUpload(req);
    }
    throw new c.EsignError('unavailable');
  }
  activeUploads++;
  for (const key of places) accountUploads.set(key, uploads(key) + 1);
  if (person !== undefined) personUploads.add(person);
  let workEnded = false;
  let responseEnded = false;
  function release() {
    if (!workEnded || !responseEnded) return;
    res.off('finish', endResponse);
    res.off('close', endResponse);
    activeUploads--;
    if (person !== undefined) personUploads.delete(person);
    for (const key of places) {
      if (uploads(key) > 1) accountUploads.set(key, uploads(key) - 1);
      else accountUploads.delete(key);
    }
  }
  function endResponse() {
    responseEnded = true;
    release();
  }
  res.once('finish', endResponse);
  res.once('close', endResponse);
  try {
    await work();
  } finally {
    // A disconnected client can still have a PDF being processed.
    workEnded = true;
    if (res.destroyed || res.writableFinished) responseEnded = true;
    release();
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  let result:z.ZodSafeParseResult<T>;
  try { result=schema.safeParse(value); }
  catch(error) {
    // Some Zod length/coercion checks inspect an invalid object's properties before rejecting its type.
    if(error instanceof TypeError||error instanceof RangeError)throw new c.EsignError('invalid_request');
    throw error;
  }
  if (!result.success) throw new c.EsignError('invalid_request', {
    issues: issuesOf(result.error.issues),
  });
  return result.data;
}
function issuesOf(issues: readonly z.core.$ZodIssue[], above: readonly PropertyKey[] = []): c.ErrorIssue[] {
  return issues.flatMap(issue => {
    const path = [...above, ...issue.path];
    if (issue.code === 'unrecognized_keys') return issue.keys.map(key => ({ path: [...path, key].join('.'), message: 'Unknown field' }));
    // When several shapes are possible, the one with the fewest mistakes is the one that was meant.
    if (issue.code === 'invalid_union' && issue.message === 'Invalid input' && issue.errors.length)
      return issue.errors.map(each => issuesOf(each, path)).sort((a, b) => a.length - b.length)[0]!;
    return [{ path: path.join('.'), message: issue.message }];
  });
}

function readBody(req: Request, res: Response, kind: BodyKind = 'ordinary'): Promise<void> {
  return new Promise((resolve, reject) => bodyReaders[kind](req, res, (error?: unknown) => {
    if (!error) return resolve();
    const type = (error as { type?: string }).type;
    if (type === 'entity.parse.failed') return reject(new c.EsignError('invalid_json'));
    reject(new c.EsignError('invalid_request', type === 'entity.too.large' || type === 'entity.verify.failed'
      ? { issues: [{ path: 'body', message: `Send UTF-8 with at most ${BODY_LIMITS[kind]} bytes and ${BODY_VALUES} values` }] } : undefined));
  }));
}

// Anyone can send to the public link routes before their link is checked, and every user of the connected
// software to the office routes. Bound the number and duration of unfinished bodies, so that slow senders
// leave connections for everyone else. The two kinds have their own places.
export const LINK_BODY_LIMITS = { total: 128, perAddress: 16, ms: 120_000 } as const;
export const OFFICE_BODY_LIMITS = { total: 96, perAccount: 24, perPerson: 4, ms: 60_000 } as const;
// Somebody who asks and never reads the answer holds a connection and the answer in memory.
export const OFFICE_ANSWER_LIMITS = { total: 64, perAccount: 24, perPerson: 8, ms: 60_000 } as const;
type Places = [who: string, most: number][];
const officePlaces = (caller: c.Caller, limits: OfficeLimits): Places =>
  [['person:' + personKey(caller), limits.perPerson], ['account:' + caller.accountId, limits.perAccount]];

/** Takes a place for everybody named, or refuses. The result gives the place back. */
function boundedPlaces(most: number) {
  let total = 0;
  const active = new Map<string, number>();
  return (places: Places): (() => void) => {
    if (total >= most || places.some(([who, limit]) => (active.get(who) ?? 0) >= limit)) throw new c.EsignError('unavailable');
    total++;
    for (const [who] of places) active.set(who, (active.get(who) ?? 0) + 1);
    return () => {
      total--;
      for (const [who] of places) {
        const left = active.get(who)! - 1;
        if (left) active.set(who, left); else active.delete(who);
      }
    };
  };
}

/** Runs a call whose answer is JSON. Its place is free when the work is done and the answer was taken or given up. */
function boundedAnswers(limits: OfficeLimits) {
  const take = boundedPlaces(limits.total);
  return async (res: Response, caller: c.Caller, work: () => Promise<void>): Promise<void> => {
    if (res.destroyed) return;
    const release = take(officePlaces(caller, limits));
    let working = true, answered = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      if (answered) return;
      answered = true; clearTimeout(timer);
      if (!working) release();
    };
    res.once('finish', end); res.once('close', end);
    try { await work(); }
    finally {
      working = false;
      if (answered) release();
      // Not only this answer: it may be waiting behind another one that nobody reads.
      else timer = setTimeout(() => res.req.socket.destroy(), limits.ms);
    }
  };
}

function boundedBodyReader(limits: { readonly total: number; readonly ms: number }) {
  const take = boundedPlaces(limits.total);
  return async (req: Request, res: Response, places: Places, kind?: BodyKind): Promise<void> => {
    const release = take(places);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([readBody(req, res, kind), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new c.EsignError('invalid_request')), limits.ms);
      })]);
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

const LOGO_UPLOAD = { ms: 30_000, idleMs: 10_000 } as const;
const logoTooLarge = () => new c.EsignError('invalid_request', { issues: [{ path: 'logo', message: `Use a PNG picture of at most ${c.LIMITS.logoBytes / 1000} kB.` }] });

function readFile(req: Request, res: Response, limits?: { readonly ms: number; readonly idleMs: number }, most: number = c.LIMITS.documentBytes,
  tooLarge = () => new c.EsignError('document_too_large')): Promise<Buffer> {
  if (req.get('content-encoding') && req.get('content-encoding') !== 'identity') {
    throw new c.EsignError('unsupported_media_type');
  }
  if (req.destroyed && !req.complete) throw new c.EsignError('invalid_request');
  if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const total = limits && setTimeout(onLate, limits.ms);
    let idle = limits && setTimeout(onLate, limits.idleMs);
    function onLate() {
      req.pause();
      res.set('Connection', 'close');
      onError();
    }
    function cleanup() {
      clearTimeout(total); clearTimeout(idle);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onError);
    }
    function onError() {
      cleanup();
      reject(new c.EsignError('invalid_request'));
    }
    function onEnd() {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    }
    function onData(chunk: Buffer) {
      size += chunk.length;
      if (limits) { clearTimeout(idle); idle = setTimeout(onLate, limits.idleMs); }
      if (size > most) {
        req.pause();
        cleanup();
        res.set('Connection', 'close');
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('close', onError);
  });
}

function idempotencyKey(req: Request): string {
  const key = req.get(c.IDEMPOTENCY_HEADER);
  if (!key) throw new c.EsignError('idempotency_key_required');
  if (key.length > 200 || !/^[!-~]+$/.test(key)) throw new c.EsignError('invalid_request');
  return 'http:' + key;
}

function cleanFilename(value: string): string {
  return value.split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/^\.+/, '').trim().slice(0, 200) || 'document.pdf';
}

function bearer(req: Request): string {
  return /^Bearer ([^\s,]+)$/i.exec(req.get('authorization') ?? '')?.[1] ?? '';
}

function origin(req: Request): c.RequestOrigin {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  return { ip: isIP(ip) ? ip : null, userAgent: req.get('user-agent')?.slice(0, 1024) ?? null };
}

export function rateAddress(ip:string|null):string {
  if(!ip)return 'unknown';
  if(isIP(ip)!==6)return ip;
  const host=new URL('http://['+ip.split('%')[0]+']/').hostname.slice(1,-1);
  const [left,right]=host.split('::');
  const first=left?left.split(':'):[];
  const last=right?right.split(':'):[];
  const parts=[...first,...Array(Math.max(0,8-first.length-last.length)).fill('0'),...last].map(x=>parseInt(x,16));
  if(parts.slice(0,5).every(n=>n===0)&&parts[5]===0xffff)
    return [parts[6]!>>>8,parts[6]!&255,parts[7]!>>>8,parts[7]!&255].join('.');
  return parts.slice(0,4).map(n=>n.toString(16).padStart(4,'0')).join(':')+'::/64';
}

function validatePath(req: Request, link = false) {
  for (const [name, kind] of Object.entries(c.PATH_ID_KINDS)) {
    if (!(name in req.params)) continue;
    if (link && !c.idSchema(kind).safeParse(req.params[name]).success) throw new c.EsignError('link_invalid');
    parse(z.object({ [name]: c.idSchema(kind) }), { [name]: req.params[name] });
  }
}

const downloadNames: Record<c.RequestFile, string> = {
  original: 'original.pdf', presented: 'presented.pdf', sealed: 'signed.pdf', certificate: 'certificate.pdf', proof: 'proof.json',
};

function hasBody(req: Request): boolean {
  return Boolean(req.get('transfer-encoding') || (req.get('content-length') && req.get('content-length') !== '0'));
}

function rejectBody(req: Request) {
  if (hasBody(req)) throw new c.EsignError('invalid_request');
}

function sendLogo(res: Response, logo: Uint8Array) {
  res.type('image/png').send(Buffer.from(logo));
}

function send(res: Response, status: number, body: unknown) {
  if (status === 204) return res.status(status).end();
  return res.status(status).json(body);
}

export function createHttpApp({ signing, keys, office, templates, looks, webhooks, store, clock, logger, pages, languages, proofSigner, trustProxy = false, downloadTimeouts = defaultDownloadTimeouts, linkBodyLimits = LINK_BODY_LIMITS,
  officeBodyLimits = OFFICE_BODY_LIMITS, officeAnswerLimits = OFFICE_ANSWER_LIMITS, officeUploadLimits = OFFICE_UPLOAD_LIMITS }: Dependencies): express.Express {
  const app = express();
  const linkBody = boundedBodyReader(linkBodyLimits), officeBody = boundedBodyReader(officeBodyLimits), answerOffice = boundedAnswers(officeAnswerLimits);
  const readLinkBody = (req: Request, res: Response, address: string, kind?: BodyKind) => linkBody(req, res, [[address, linkBodyLimits.perAddress]], kind);
  const active=new Map<Promise<unknown>,Record<string,unknown>>();
  let draining=false;
  function trackTask<T>(work:Promise<T>,operation:Record<string,unknown>={kind:'download_cleanup'}):Promise<T>{
    active.set(work,operation);
    void work.then(()=>active.delete(work),()=>active.delete(work));
    return work;
  }
  function tracked(handler:(req:Request,res:Response)=>Promise<void>){
    return async(req:Request,res:Response)=>{
      if(draining)throw new c.EsignError('unavailable');
      await trackTask(handler(req,res),{kind:'http_request',method:req.method,route:typeof req.route?.path==='string'?req.route.path:undefined});
    };
  }
  registerHttpDrain(app,async()=>{draining=true;while(active.size)await Promise.allSettled(active.keys());},()=>[...active.values()]);
  const keyDocument=JSON.stringify({keys:proofSigner.keys()});
  let ready:Promise<c.EsignError|null>|undefined;
  let readyUntil=0;
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', trustProxy);
  // Requests can queue on one connection. When it ends, Node only tells the answer whose turn it was. Tell the
  // ones behind it too, because the places for uploads, downloads and answers are given back on `close`.
  const unanswered = new WeakMap<Request['socket'], Set<Response>>();
  app.use((req, res, next) => {
    let answers = unanswered.get(req.socket);
    if (!answers) {
      const all = answers = new Set<Response>();
      unanswered.set(req.socket, all);
      req.socket.once('close', () => { for (const each of all) if (!each.socket && !each.writableFinished) { each.destroy(); each.emit('close'); } });
    }
    const mine = answers.add(res);
    res.once('close', () => { mine.delete(res); });
    next();
  });
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      [c.REQUEST_ID_HEADER]: randomUUID(),
    });
    next();
  });

  async function limit(key: string, count: number) {
    if (!await store.system.hitRateLimit(key, count, 60, clock.now().toISOString())) throw new c.EsignError('rate_limited');
  }

  async function begin(account: c.AccountTx, key: string, fingerprint: string, owner?:string) {
    const previous = await account.beginIdempotent(key, fingerprint, clock.now().toISOString(),owner);
    if (!previous) return null;
    if (previous.fingerprint !== fingerprint) throw new c.EsignError('idempotency_conflict');
    if (!previous.response) throw new c.EsignError('idempotency_in_progress');
    return previous.response;
  }

  async function createIdempotent(caller: c.Caller, key: string, fingerprint: string, status: number,
    { create, plan, slot }: Creation) {
    const owner = plan && randomUUID();
    const save = async (account: c.AccountTx, made?: unknown) => {
      const response = { status, body: await create(account, made) };
      await account.finishIdempotent(key, response, owner);
      return response;
    };
    const first = await store.forAccount(caller.accountId, async account => {
      const previous = await begin(account, key, fingerprint, owner);
      if (previous) return { response: previous };
      const work = await plan?.(account);
      return work ? { work } : { response: await save(account) };
    });
    if (first.response) return first.response;
    // The key stays reserved while the PDF queue works. Then everything is saved together with the answer.
    try {
      const made = await slot!(first.work!);
      return await store.forAccount(caller.accountId, account => save(account, made));
    } catch (error) {
      await store.forAccount(caller.accountId, account => account.abandonIdempotent(key, owner));
      throw error;
    }
  }
  /** The answer that is kept only names the request, because the request can be sent, corrected or cancelled before somebody asks again. */
  async function openStart(caller: c.OfficeCaller, key: string, startKey: string, creation: Creation): Promise<c.OfficeStarted> {
    try {
      const { id } = (await createIdempotent(caller, key, startKey, 200, creation)).body as { id: string };
      return { request: await signing.getOfficeRequest(caller, id), again: await signing.canStart(caller) };
    } catch (error) {
      if (!(error instanceof c.EsignError) || error.code !== 'invalid_request' || !error.issues) throw error;
      // The person completes it. This answer goes to their session only and is kept nowhere.
      const { template, ...form } = await signing.describeStart(caller);
      return { form: { ...form, ...(template ? { template: await templates.getForOffice(caller, template.id, template.version) } : {}) } as c.OfficeStartForm, issues: error.issues };
    }
  }
  /** What makes a new record. With `plan`, a PDF may have to be worked on first, which takes an upload place. */
  interface Creation {
    create: (account: c.AccountTx, made?: any) => Promise<unknown>;
    plan?: (account: c.AccountTx) => Promise<c.PdfWork<unknown>>;
    slot?: (work: () => Promise<unknown>) => Promise<unknown>;
  }
  /** `stillAllowed` runs when the PDF is done, which can be a minute after the caller was checked. */
  const slotFor = (req: Request, res: Response, caller: c.Caller, stillAllowed: () => Promise<void>) => async (work: () => Promise<unknown>) => {
    let made: unknown;
    let done = false;
    await withUploadSlot(req, res, caller, officeUploadLimits, async () => { made = await work(); done = true; });
    // Nobody waits for the answer any more, so nothing was made.
    if (!done) throw new c.EsignError('unavailable');
    await stillAllowed();
    return made;
  };

  async function uploadIdempotent(caller: c.Caller, key: string, fingerprint: string, status: number, input:{filename:string;bytes:Uint8Array}) {
    const owner=randomUUID();
    const tx = <T>(fn: (account: c.AccountTx) => Promise<T>) => store.forAccount(caller.accountId, fn);
    const previous = await tx(account => begin(account, key, fingerprint,owner));
    if (previous) return previous;
    try {
      const body=await signing.uploadDocument(caller,input,{key,fingerprint,status,owner});
      return {status,body};
    } catch (error) {
      await tx(account => account.abandonIdempotent(key,owner));
      throw error;
    }
  }

  /**
   * The one place that decides in which account a call works. A product's key never works in an account of
   * its own: without the header the call is refused, so a forgotten header cannot mix two customers.
   */
  async function accountOf(req: Request, key: c.Caller, name: c.ApiRouteName): Promise<c.Caller> {
    const reference = req.get(c.ACCOUNT_HEADER);
    if (name === 'saveAccount') {
      if (reference !== undefined) throw new c.EsignError('invalid_request', { issues: [{ path: c.ACCOUNT_HEADER, message: 'The address of this call already names the account.' }] });
      return key;
    }
    if (!key.scopes.includes('accounts:manage')) {
      if (reference !== undefined) throw new c.EsignError('insufficient_scope');
      return key;
    }
    if (reference === undefined) throw new c.EsignError('account_required');
    const caller = await keys.actFor(key, parse(z.object({ [c.ACCOUNT_HEADER]: c.AccountReferenceSchema }), { [c.ACCOUNT_HEADER]: reference })[c.ACCOUNT_HEADER]!);
    if (!caller) throw new c.EsignError('account_unknown');
    return caller;
  }

  /** A call for one template names it in the address, so the same words for another template are something else. */
  const fingerprintOf = (req: Request, route: { method: string; path: string }, body: unknown) =>
    sha(canonical([route.method, route.path, body, ...(req.params.templateId === undefined ? [] : [req.params.templateId])]));

  /** `stillAllowed` runs when the whole file is here, which can be minutes after the caller was checked. */
  async function receiveUpload(req: Request, res: Response, caller: c.Caller, route: { method: string; path: string; status: number }, readKey: () => string,
    stillAllowed: () => Promise<void>) {
    if (!req.is('application/pdf')) throw new c.EsignError('unsupported_media_type');
    const filename = cleanFilename(parse(filenameSchema, req.query).filename);
    await withUploadSlot(req, res, caller, officeUploadLimits, async () => {
      const bytes = await readFile(req, res, caller.person && officeUploadLimits);
      await stillAllowed();
      if (!bytes.length) throw new c.EsignError('document_unreadable');
      const key = readKey();
      const fingerprint = sha(canonical([route.method, route.path, { filename, hash: sha(bytes) }]));
      const answer = await uploadIdempotent(caller, key, fingerprint, route.status, { filename, bytes });
      if (!res.destroyed) send(res, answer.status, answer.body);
    });
  }

  for (const [name, route] of Object.entries(c.API_ROUTES) as [c.ApiRouteName, typeof c.API_ROUTES[c.ApiRouteName]][]) {
    app[route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](String(route.path), tracked(async (req, res) => {
      const network = origin(req);
      const ip = rateAddress(network.ip);
      const token = bearer(req);
      // Bound authentication work even for a stream of different invalid keys.
      await limit('auth-ip:' + ip, 3000);
      const key = await keys.authenticate(token);
      if (!key) {
        await limit('failed-ip:' + ip, 30);
        throw new c.EsignError('unauthorized');
      }
      if (!key.scopes.includes(route.scope)) throw new c.EsignError('insufficient_scope');
      const caller = await accountOf(req, key, name);
      // First the customer's own limit, so that one busy customer does not use up what the others need.
      // Confirmations come by themselves from every open page. They have a limit of their own, so that they never use up the one for the work.
      const confirming = name === 'confirmOfficeSessions', bucket = (confirming ? 'api-confirm:' : 'api-key:') + sha(token);
      if (caller.keyAccountId) await limit(bucket + ':' + caller.accountId, confirming ? 600 : 120);
      await limit(bucket, confirming ? 1200 : key.scopes.includes('accounts:manage') ? 600 : 120);
      // A body can take minutes to arrive. A key that was revoked in the meantime must not finish with it.
      const stillAllowed = async () => { if (!await keys.authenticate(token)) throw new c.EsignError('unauthorized'); };
      validatePath(req);
      const requestId = String(req.params.requestId);
      const file = name === 'readFile'
        ? parse(z.object({ file: c.RequestFileSchema }), { file: req.params.file }).file
        : undefined;
      if (name !== 'uploadDocument' && name !== 'listRequests' && name !== 'getTemplate') parse(empty, req.query);
      const endpointId = String(req.params.endpointId), templateId = String(req.params.templateId);
      if (name === 'uploadDocument') {
        await receiveUpload(req, res, caller, route, () => idempotencyKey(req), stillAllowed);
        return;
      }
      if (name === 'saveLogo') {
        if (!req.is('image/png')) throw new c.EsignError('invalid_request', { issues: [{ path: 'Content-Type', message: 'Send a PNG picture with Content-Type image/png.' }] });
        if (![undefined, 'identity'].includes(req.get('content-encoding'))) throw new c.EsignError('invalid_request', { issues: [{ path: 'Content-Encoding', message: 'Send the picture as it is, without compressing it.' }] });
        await withUploadSlot(req, res, caller, officeUploadLimits, async () => {
          const bytes = await readFile(req, res, LOGO_UPLOAD, c.LIMITS.logoBytes, logoTooLarge);
          await stillAllowed();
          const saved = await looks.setLogo(caller, bytes, stillAllowed);
          if (!res.destroyed) send(res, route.status, saved);
        });
        return;
      }
      if (name === 'createRequest' || name === 'createRequestFromTemplate' || name === 'createTemplate' || name === 'saveTemplate' || name === 'replacePlacement' || name === 'changeReminders' || name === 'voidRequest' || name === 'saveAccount' || name === 'saveAccountLanguage' || name === 'saveLook' || name === 'createOfficeSession' || name === 'endOfficeSessions' || name === 'confirmOfficeSessions' || name === 'createWebhookEndpoint' || name === 'rotateWebhookSecret') {
        if (req.is('application/json')) {
          await readBody(req, res);
          await stillAllowed();
        } else if (hasBody(req)) throw new c.EsignError('invalid_request');
      } else rejectBody(req);
      if (name === 'readFile') {
        await download(res, { kind: 'api', accountId: caller.accountId, filename: downloadNames[file!] },
          downloadTimeouts, () => signing.readFile(caller, requestId, file!),trackTask);
        return;
      }
      const body = req.body === undefined ? {} : req.body;
      const work = async (): Promise<unknown> => {
        switch (name) {
          case 'getDocument': return signing.getDocument(caller, String(req.params.documentId));
          case 'createRequest': case 'createRequestFromTemplate': case 'createTemplate': case 'saveTemplate': throw new c.EsignError('internal_error');
          case 'listRequests': return signing.listRequests(caller, parse(c.ListRequestsQuerySchema, req.query));
          case 'getRequest': return signing.getRequest(caller, requestId);
          case 'replacePlacement': return signing.replacePlacement(caller, requestId, parse(c.ReplacePlacementSchema, body).placement);
          case 'createPlacementSession': return signing.createPlacementSession(caller, requestId);
          case 'sendRequest': return signing.sendRequest(caller, requestId, network);
          case 'resendRequest': return signing.resendRequest(caller, requestId, network);
          case 'changeReminders': return signing.changeReminders(caller, requestId, parse(c.ChangeRemindersSchema, body).everyDays);
          case 'voidRequest': return signing.voidRequest(caller, requestId, parse(c.VoidRequestSchema, body).reason, network);
          case 'listEvidence': return signing.listEvidence(caller, requestId);
          case 'listTemplates': return templates.list(caller);
          case 'getTemplate': return templates.get(caller, templateId, parse(c.TemplateQuerySchema, req.query).version);
          case 'archiveTemplate': return templates.setArchived(caller, templateId, true);
          case 'restoreTemplate': return templates.setArchived(caller, templateId, false);
          case 'saveAccount': {
            const { accountReference } = parse(z.object({ accountReference: c.AccountReferenceSchema }), { accountReference: req.params.accountReference });
            return keys.saveCustomer(caller, accountReference, parse(c.SaveAccountSchema, body).name);
          }
          case 'getAccountLanguage': return signing.accountLanguage(caller);
          case 'saveAccountLanguage': return signing.saveAccountLanguage(caller, parse(c.SaveAccountLanguageSchema, body));
          case 'getLook': return looks.get(caller);
          case 'saveLook': return looks.setColour(caller, parse(c.SaveLookSchema, body));
          case 'deleteLogo': return looks.removeLogo(caller);
          case 'createOfficeSession': return office.create(caller, parse(c.CreateOfficeSessionSchema, body));
          case 'confirmOfficeSessions': return { confirmed: await office.confirmForPerson(caller, parse(c.ConfirmOfficeSessionsSchema, body)) };
          case 'endOfficeSessions': return { ended: await office.endForPerson(caller, parse(c.EndOfficeSessionsSchema, body).personId) };
          case 'createWebhookEndpoint': return webhooks.createEndpoint(caller, parse(c.CreateWebhookEndpointSchema, body));
          case 'listWebhookEndpoints': return webhooks.listEndpoints(caller);
          case 'deleteWebhookEndpoint': return webhooks.deleteEndpoint(caller, endpointId);
          case 'rotateWebhookSecret': return webhooks.rotateSecret(caller, endpointId, parse(c.RotateWebhookSecretSchema,body));
        }
      };
      const slot = slotFor(req, res, caller, stillAllowed);
      const creating = (): Creation | undefined => {
        switch (name) {
          case 'createRequest': { const input = parse(c.CreateSignatureRequestSchema, body); return { create: account => signing.createRequest(caller, input, network, account) }; }
          case 'createRequestFromTemplate': { const input = parse(c.CreateRequestFromTemplateSchema, body); return { slot, plan: account => signing.planFilling(caller, input, account), create: (account, filled) => signing.createRequestFromTemplate(caller, input, network, account, filled) }; }
          case 'createTemplate': { const input = parse(c.CreateTemplateSchema, body); return { slot, plan: account => templates.planCheck(caller, input, account), create: (account, checked) => templates.create(caller, input, account, checked) }; }
          case 'saveTemplate': { const input = parse(c.SaveTemplateSchema, body); return { slot, plan: account => templates.planCheck(caller, input, account), create: (account, checked) => templates.save(caller, templateId, input, account, checked) }; }
          default: return undefined;
        }
      };
      const create = creating();
      if (create) {
        const answer = await createIdempotent(caller, idempotencyKey(req), fingerprintOf(req, route, body), route.status, create);
        send(res, answer.status, answer.body);
      } else send(res, route.status, await work());
    }));
  }

  // The office screens. Only a session token works here, and it works nowhere else.
  for (const [name, route] of Object.entries(c.OFFICE_ROUTES) as [c.OfficeRouteName, typeof c.OFFICE_ROUTES[c.OfficeRouteName]][]) {
    app[route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](String(route.path), tracked(async (req, res) => {
      const network = origin(req);
      const ip = rateAddress(network.ip);
      // A whole company can share one address, so only refused attempts count there. Nobody can use them up
      // for a colleague whose session works, and a page whose session ended still gets told so.
      const sessionEnded = async () => {
        await limit('office-failed:' + ip, 1200);
        return new c.EsignError('office_session_ended');
      };
      if (name === 'startOffice') {
        parse(empty, req.query);
        if (!req.is('application/json')) throw new c.EsignError('invalid_request');
        try {
          await readLinkBody(req, res, ip, 'code');
          send(res, route.status, await office.start(parse(c.StartOfficeSessionSchema, req.body).code));
        } catch (error) {
          if (!(error instanceof c.EsignError) || error.status >= 500) throw error;
          // What is not even a code counts as a refused attempt too.
          const ended = await sessionEnded();
          throw error.code === 'office_session_ended' ? ended : error;
        }
        return;
      }
      const token = bearer(req);
      const caller = await office.authenticate(token);
      if (!caller) throw await sessionEnded();
      await limit('office:' + sha(token), 240);
      // A body can take minutes to arrive. Somebody who lost access in the meantime must not finish with it.
      const stillAllowed = async () => { if (!await office.authenticate(token)) throw await sessionEnded(); };
      validatePath(req);
      const requestId = String(req.params.requestId), templateId = String(req.params.templateId);
      // Two people in one company may pick the same key and must never get each other's answer.
      const ownKey = () => 'office:' + sha(caller.person.id) + ':' + idempotencyKey(req);
      if (name === 'uploadOfficeDocument') {
        await receiveUpload(req, res, caller, route, ownKey, stillAllowed);
        return;
      }
      if (name !== 'listOfficeRequests') parse(empty, req.query);
      if (name === 'createOfficeDraft' || name === 'createOfficeDraftFromTemplate' || name === 'createOfficeTemplate' || name === 'saveOfficeTemplate' || name === 'saveOfficePlacement' || name === 'sendOfficeRequest' || name === 'changeOfficeReminders' || name === 'voidOfficeRequest') {
        if (!req.is('application/json')) throw new c.EsignError('invalid_request');
        await officeBody(req, res, officePlaces(caller, officeBodyLimits));
        await stillAllowed();
      } else rejectBody(req);
      if (name === 'readOfficeFile') {
        const { file } = parse(z.object({ file: c.RequestFileSchema }), { file: req.params.file });
        await download(res, { kind: 'office', accountId: caller.accountId, linkId: personKey(caller)!, filename: downloadNames[file] },
          downloadTimeouts, () => signing.readFile(caller, requestId, file), trackTask);
        return;
      }
      if (name === 'officeLogo') {
        await answerOffice(res, caller, async () => { sendLogo(res, await looks.readLogo(caller.accountId)); });
        return;
      }
      if (name === 'readOfficeDocument') {
        await download(res, { kind: 'office', accountId: caller.accountId, linkId: personKey(caller)!, filename: downloadNames.presented },
          downloadTimeouts, () => signing.readOfficeDocument(caller, String(req.params.documentId)), trackTask);
        return;
      }
      const slot = slotFor(req, res, caller, stillAllowed);
      if (name === 'openOfficeStart') {
        const { startKey } = caller;
        if (!startKey) throw new c.EsignError('invalid_state');
        const key = req.get(c.IDEMPOTENCY_HEADER) === undefined ? startKey : ownKey();
        await answerOffice(res, caller, async () => { send(res, route.status, await openStart(caller, key, startKey, { slot,
          plan: account => signing.planStart(caller, account), create: (account, filled) => signing.createFromStart(caller, network, account, filled, key === startKey) })); });
        return;
      }
      const creating = (): Creation | undefined => {
        switch (name) {
          case 'createOfficeDraft': { const input = parse(c.OfficeDraftSchema, req.body); return { slot, plan: account => signing.planCorrection(caller, input, account), create: (account, filled) => signing.createOfficeDraft(caller, input, caller.metadata, network, account, filled) }; }
          case 'createOfficeDraftFromTemplate': { const input = parse(c.OfficeTemplateDraftSchema, req.body); return { slot, plan: account => signing.planFilling(caller, input, account), create: (account, filled) => signing.createOfficeDraftFromTemplate(caller, input, caller.metadata, network, account, filled) }; }
          case 'createOfficeTemplate': { const input = parse(c.OfficeTemplateSchema, req.body); return { slot, plan: account => templates.planCheck(caller, input, account), create: (account, checked) => templates.create(caller, input, account, checked) }; }
          case 'saveOfficeTemplate': { const input = parse(c.SaveTemplateSchema, req.body); return { slot, plan: account => templates.planCheck(caller, input, account), create: (account, checked) => templates.save(caller, templateId, input, account, checked) }; }
          default: return undefined;
        }
      };
      const create = creating();
      if (create) {
        await answerOffice(res, caller, async () => {
          const answer = await createIdempotent(caller, ownKey(), fingerprintOf(req, route, req.body), route.status, create);
          send(res, answer.status, answer.body);
        });
        return;
      }
      const work = async (): Promise<unknown> => {
        switch (name) {
          case 'createOfficeDraft': case 'createOfficeDraftFromTemplate': case 'createOfficeTemplate': case 'saveOfficeTemplate': throw new c.EsignError('internal_error');
          case 'openOffice': return office.view(caller);
          case 'endOffice': return office.end(caller);
          case 'listOfficeRequests': return signing.listOfficeRequests(caller, parse(c.OfficeListQuerySchema, req.query));
          case 'listOfficeTemplates': return templates.list(caller);
          case 'getOfficeTemplate': return templates.getForOffice(caller, templateId);
          case 'archiveOfficeTemplate': return templates.setArchived(caller, templateId, true);
          case 'restoreOfficeTemplate': return templates.setArchived(caller, templateId, false);
          case 'getOfficeRequest': return signing.getOfficeRequest(caller, requestId);
          case 'openOfficePlacement': return signing.openOfficePlacement(caller, requestId);
          case 'saveOfficePlacement': return signing.saveOfficePlacement(caller, requestId, parse(c.SavePlacementSchema, req.body), network);
          case 'sendOfficeRequest': return signing.sendOfficeRequest(caller, requestId, parse(c.OfficeSendSchema, req.body), network);
          case 'resendOfficeRequest': return signing.resendRequest(caller, requestId, network);
          case 'changeOfficeReminders': return signing.changeOfficeReminders(caller, requestId, parse(c.ChangeRemindersSchema, req.body).everyDays);
          case 'voidOfficeRequest': {
            const { reason, onlyDraft } = parse(c.OfficeVoidSchema, req.body);
            return signing.voidRequest(caller, requestId, reason, network, onlyDraft);
          }
          case 'listOfficeEvidence': return signing.listEvidence(caller, requestId);
        }
      };
      await answerOffice(res, caller, async () => { send(res, route.status, await work()); });
    }));
  }

  for(const route of Object.values(c.LINK_ROUTES))app.head(route.path,()=>{throw new c.EsignError('not_found');});
  for (const [name, route] of Object.entries(c.LINK_ROUTES) as [c.LinkRouteName, typeof c.LINK_ROUTES[c.LinkRouteName]][]) {
    app[route.method.toLowerCase() as 'get' | 'post' | 'put'](String(route.path), tracked(async (req, res) => {
      const network = origin(req);
      const logoOf = ({ signingLogo: 'sign', placementLogo: 'place', filesLogo: 'files' } as const)[name as 'signingLogo'];
      // Logos have a limit of their own, so that they never use up what somebody needs to open and sign.
      await limit((logoOf ? 'link-logo:' : 'link-ip:') + rateAddress(network.ip), 120);
      validatePath(req, true);
      const requestId = String(req.params.requestId);
      if (!logoOf) await limit('link-pair:' + rateAddress(network.ip) + ':' + requestId, 60);
      const token = bearer(req);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new c.EsignError('link_invalid');
      parse(empty, req.query);
      if (route.method !== 'GET'&&name!=='keepPlacement') {
        if (!req.is('application/json')) throw new c.EsignError('invalid_request');
        await readLinkBody(req, res, rateAddress(network.ip), name === 'submitSignature' ? 'drawing' : 'ordinary');
      } else rejectBody(req);
      if (name === 'readSigningDocument' || name === 'readPlacementDocument' || name === 'readSignedFile') {
        const file=name==='readSignedFile'?parse(c.SignedFileSchema,req.params.file):undefined;
        const read = name === 'readSigningDocument'
          ? () => signing.readSigningDocument(requestId, token,network)
          : name==='readPlacementDocument'?() => signing.readPlacementDocument(requestId, token)
          : ()=>signing.readSignedFile(requestId,token,file!);
        const accountId = await store.system.findAccountForRequest(requestId);
        if (!accountId) throw new c.EsignError('link_invalid');
        await download(res, { kind: 'link', accountId, linkId: requestId + ':' + sha(token), ...(file?{filename:downloadNames[file]}:{}) }, downloadTimeouts, read,trackTask);
        return;
      }
      if (logoOf) {
        sendLogo(res, await looks.readLogo(await signing.accountOfLink(logoOf, requestId, token)));
        return;
      }
      // The link was checked first, so this account is the one whose page it opens.
      const dressed = async <T extends object>(view: T) => looks.dress(() => store.system.findAccountForRequest(requestId), view);
      const work = async () => {
        switch (name) {
          case 'signingOutcome': return dressed(await signing.signingOutcome(requestId,token));
          case 'openSigning': return dressed(await signing.openSigning(requestId, token, network));
          case 'chooseLanguage': return signing.chooseLanguage(requestId, token, parse(c.ChooseLanguageSchema, req.body));
          case 'previewAnswers': return signing.previewAnswers(requestId, token, parse(c.PreviewAnswersSchema, req.body));
          case 'submitSignature': return signing.submitSignature(requestId, token, parse(c.SubmitSignatureSchema, req.body), network);
          case 'decline': return signing.decline(requestId, token, parse(c.DeclineSchema, req.body), network);
          case 'openPlacement': return dressed(await signing.openPlacement(requestId, token));
          case 'keepPlacement':return signing.keepPlacement(requestId,token);
          case 'openFiles':return dressed(await signing.openFiles(requestId,token));
          case 'savePlacement': return signing.savePlacement(requestId, token, parse(c.SavePlacementSchema, req.body));
        }
      };
      send(res, route.status, await work());
    }));
  }

  function validateSystemRequest(req: Request, _res: Response, next: NextFunction) {
    parse(empty, req.query);
    rejectBody(req);
    next();
  }
  app.get(c.SYSTEM_ROUTES.health, validateSystemRequest, (_req, res) => res.json({ status: 'ok' }));
  app.get(c.SYSTEM_ROUTES.ready, validateSystemRequest, tracked(async (_req, res) => {
    if(!ready||Date.now()>=readyUntil){
      readyUntil=Infinity;
      ready=store.ping().then(()=>null,error=>error instanceof c.EsignError&&error.code==='unavailable' ? error : new c.EsignError('unavailable',{cause:error})).finally(()=>{readyUntil=Date.now()+1000;});
    }
    const failure=await ready;
    if(failure)throw failure;
    res.json({ status: 'ok' });
  }));
  app.get(c.SYSTEM_ROUTES.openapi, validateSystemRequest, tracked(async (req, res) => {
    await limit('openapi:' + rateAddress(origin(req).ip), 60);
    res.set({ ETag: descriptionTag, 'Cache-Control': 'no-cache' });
    // Express ignores this header from Node's own fetch, which adds no-cache to it.
    if (req.get('if-none-match')?.includes(descriptionTag)) { res.status(304).end(); return; }
    res.type('application/json').send(descriptionBytes);
  }));
  app.get(c.SYSTEM_ROUTES.proofKeys,validateSystemRequest,(_req,res)=>res.type('application/json').send(keyDocument));
  app.use(pageAssets(languages));
  app.use(pages);
  app.use((_req, _res, next) => next(new c.EsignError('not_found')));
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    const requestId = String(res.get(c.REQUEST_ID_HEADER));
    const problem = error instanceof c.EsignError ? error
      : error instanceof URIError && 'status' in error && error.status === 400 ? new c.EsignError('invalid_request') : new c.EsignError('internal_error');
    if (problem.code === 'internal_error') logger.error('unexpected_http_error', {
      error, httpRequestId: requestId, route: typeof req.route?.path === 'string' ? req.route.path : undefined, method: req.method,
    });
    if (problem.code === 'unavailable' && problem.cause instanceof Error) {
      const fields = { error: problem.cause, httpRequestId: requestId, route: typeof req.route?.path === 'string' ? req.route.path : undefined, method: req.method };
      const code = (problem.cause as NodeJS.ErrnoException).code;
      if (code === '53100' || code === '53200' || code === '53400') logger.error('database_unavailable', fields);
      else logger.warn('database_unavailable', fields);
    }
    if (res.destroyed) return;
    if (res.headersSent) return next(new c.EsignError('internal_error'));
    if(problem.code==='unavailable'||problem.code==='email_limit')res.set('Retry-After',problem.code==='email_limit'?'60':'5');
    const body = problem.toBody(requestId);
    // The page for signing may say it in another language. Everybody else gets what they always got.
    if (req.path.startsWith('/link/') && body.error.issues) body.error.issues = body.error.issues.map(named);
    res.status(problem.status).json(body);
  });
  return app;
}
