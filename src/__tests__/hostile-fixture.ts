import { request as httpRequest, Agent } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { expect } from 'vitest';
import pg from 'pg';
import { integration, until } from './integration-fixture.js';
import { drawPng } from '../pdf/png-fixtures.js';
import { openapi } from '../http/openapi.js';
import { createClient, signFromLink } from '../../examples/outside-client/client.mjs';
import {
  API_ROUTES, AccountLookSchema, ApiScopeSchema, CustomerAccountSchema, LINK_ROUTES, DocumentSchema, ERROR_DEFINITIONS, SENDER_CONFIRMATION,   SignatureRequestSchema, PlacementViewSchema, FilesViewSchema, SigningViewSchema, AnswersPreviewSchema, ANSWERS_CONSENT_VERSION, SigningOutcomeSchema, ProofSchema, TemplateSchema, TemplateSummarySchema, type ErrorCode,
} from '../contract/index.js';

/** Small repeatable generator, so that a failure can be run again from its seed. */
export function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { next, int, chance: (p: number) => next() < p, pick: <T>(values: readonly T[]): T => values[int(values.length)]! };
}
export type Generator = ReturnType<typeof generator>;

const STRANGE: readonly unknown[] = [
  null, true, false, 0, -0, -1, 1.5, 1e308, 9007199254740993, '', ' ', '\u0000', 'a\u0000b', '\ud800', '\udc00x', '\ufeff', '\u202eabc', '\u200b',
  '\r\nBcc: other@example.com', "'; DROP TABLE requests; --", '<script>alert(1)</script>', '../../etc/passwd', '%00', '%', '${7*7}', '{{7*7}}',
  'مرحبا', '合同', '👩‍👩‍👧', 'a'.repeat(199), 'a'.repeat(200), 'a'.repeat(201), 'é'.repeat(5000), 'x'.repeat(70000),
  '__proto__', 'constructor', 'toString', [], {}, [[]], [null], { length: 1e9 }, { toString: 1 }, { length: { toString: 1 } }, '2026-02-30', '9999-12-31T23:59:59.999Z', 'NaN', 'Infinity',
  'doc_' + '0'.repeat(26), 'req_' + 'z'.repeat(26), 'http://127.0.0.1/', 'https://[::1]/', 'https://example.com:22/', 'file:///etc/passwd', 'javascript:alert(1)',
];
const STRANGE_TEXTS = STRANGE.filter(value => value === null || typeof value !== 'object').map(String);
const KEYS = ['__proto__', 'constructor', 'unknown', '', 'a'.repeat(300), 'id', 'accountId', 'status', 'hashes', '\u0000'];

function strange(g: Generator): unknown {
  if (g.chance(0.1)) { let value: unknown = 1; for (let i = 0; i < 1 + g.int(2000); i++) value = g.chance(0.5) ? [value] : { a: value }; return value; }
  if (g.chance(0.1)) return Array.from({ length: g.int(400) }, () => structuredClone(g.pick(STRANGE)));
  return structuredClone(g.pick(STRANGE));
}
/** Changes a valid body in a few random places. */
export function spoil(g: Generator, value: unknown): unknown {
  const copy: unknown = structuredClone(value);
  for (let n = g.int(4); n > 0; n--) {
    let target = copy, parent: Record<string, unknown> | undefined, key = '';
    while (target !== null && typeof target === 'object' && Object.keys(target).length && (parent === undefined || g.chance(0.7))) {
      parent = target as Record<string, unknown>; key = g.pick(Object.keys(parent)); target = parent[key];
    }
    if (!parent) return strange(g);
    const action = g.int(4);
    if (action === 0) delete parent[key];
    else if (action === 1) Object.defineProperty(parent, g.pick(KEYS), { value: strange(g), enumerable: true, configurable: true, writable: true });
    else parent[key] = strange(g);
  }
  return copy;
}

interface Answer { status: number; text: string; type: string; headers: NodeJS.Dict<string | string[]> }
const MARKER = 'private-to-the-other-account-' + randomBytes(6).toString('hex');

/** With `product`, both sides are customers of two different products that use the same reference for them. */
export async function hostileService(product = false) {
  const f = await integration();
  f.config.trustProxy = 1;
  const service = await f.start();
  const addWebhook = async (side: { client: { addWebhook(url: string, events: string[]): Promise<unknown> } }) =>
    (await side.client.addWebhook('https://example.com/hook', ['request.completed']) as { id: string }).id;
  const REFERENCE = 'customer-1';
  async function productKey() {
    const account = await service.keys.createAccount('A product');
    return (await service.keys.createKey({ accountId: account.id, label: 'Product', scopes: [...ApiScopeSchema.options], expiresAt: null })).plaintext;
  }
  async function side() {
    if (!product) return { ...await f.account(service), account: undefined, product: await productKey() };
    const key = await productKey();
    const { id } = await createClient({ baseUrl: f.config.baseUrl, apiKey: key }).saveAccount(REFERENCE, 'Customer');
    return { accountId: id, apiKey: key, client: createClient({ baseUrl: f.config.baseUrl, apiKey: key, account: REFERENCE }), account: REFERENCE, product: key };
  }
  const own = await side(), other = await side();
  // The other side's logo and colour are as private as its texts.
  const foreignColour = '#0b1e5' + randomBytes(1).toString('hex')[0], picture = (shade: number) => drawPng(40, 20, (x, y) => [shade, x * y % 251, x * 5, 255]);
  await own.client.saveLogo(picture(1)); await own.client.saveLook('#a04000');
  await other.client.saveLogo(picture(2)); await other.client.saveLook(foreignColour);
  const foreignLogo = Buffer.from((await service.store.forAccount(other.accountId, tx => tx.readLogo()))!).toString('latin1');
  const as = (which: typeof own): Record<string, string> => ({ authorization: 'Bearer ' + which.apiKey, ...(which.account === undefined ? {} : { 'x-signing-account': which.account }) });
  const admin = new pg.Client({ connectionString: f.db.adminUrl });
  await admin.connect();
  const agent = new Agent({ keepAlive: true, maxSockets: 12 });
  const documented = openapi().paths as unknown as Record<string, Record<string, { responses: Record<string, unknown> }>>;
  const secrets = [own.apiKey, other.apiKey, own.product, other.product];
  const seen = new Map<string, Map<number, number>>();

  const forgetLimits = () => admin.query('DELETE FROM esign.rate_limits');
  async function prepare(side: typeof own, title: string) {
    await forgetLimits();
    const document = await side.client.uploadPdf(f.bytes, 'document.pdf');
    const make = (email: string, send: boolean) => side.client.createRequest({
      documentId: document.id, title, senderName: 'Sender', send, ...(send ? { placement: placed as never } : {}),
      signers: [{ key: 'one', name: 'Signer', email, order: 1 }, { key: 'two', name: 'Second', email: 'later-' + email, order: 2 }],
      senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' },
    });
    const email = randomBytes(6).toString('hex') + '@example.com';
    const draft = await make('draft-' + email, false), sent = await make(email, true);
    const placement = await side.client.createPlacementSession(draft.id);
    const link = await until(() => f.mailbox(email));
    const tokenOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('t')!;
    const tokens = { sign: tokenOf(link), place: tokenOf(placement.url) };
    const presented = await fetch(f.config.baseUrl+'/link/sign/'+sent.id+'/document',{headers:{authorization:'Bearer '+tokens.sign}});
    expect(presented.status).toBe(200);
    await presented.arrayBuffer();
    secrets.push(tokens.sign, tokens.place);
    const declineEmail='decline-'+email;
    const decline=await f.request(side.client,declineEmail);
    const declineToken=tokenOf(await until(()=>f.mailbox(declineEmail)));
    secrets.push(declineToken);
    const completedEmail='completed-'+email;
    const completed=await f.request(side.client,completedEmail);
    await signFromLink(await until(()=>f.mailbox(completedEmail)));
    await until(async()=> (await side.client.getRequest(completed.id)).status==='completed'||undefined);
    const filesLink=await until(()=>f.mail.find(m=>m.to.email===completedEmail&&m.text.includes('/files/'))?.text.match(/http:\/\/localhost:\d+\/files\/[^\s]+/)?.[0]);
    const filesToken=tokenOf(filesLink);
    secrets.push(filesToken);
    // The name carries the marker on the other side, so reading anything of it would be noticed.
    const template = await side.client.createTemplate({ reference: 'template-' + randomBytes(4).toString('hex'), blanks: blanks as never, name: title, documentId: document.id, title, roles, placement: { mode: 'fields', fields: [{ ...box, type: 'signature' }] } });
    return { template, endpoint: await addWebhook(side), documentId: document.id, presented: document.presentedSha256, draft: draft.id, sent: sent.id, completed:completed.id, decline:decline.id, tokens:{...tokens,files:filesToken,decline:declineToken} };
  }

  function call(method: string, path: string, headers: Record<string, string>, body?: string | Uint8Array, retried = false): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: f.config.port, method, path, headers, agent }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString('latin1'),
          type: String(res.headers['content-type'] ?? ''), headers: res.headers }));
        res.on('error', reject);
      });
      req.setTimeout(30_000, () => req.destroy(new Error('No answer in 30 seconds')));
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (!retried && req.reusedSocket && error.code === 'ECONNRESET') resolve(call(method, path, headers, body, true));
        else reject(error);
      });
      req.end(body);
    });
  }

  async function listWebhooks(which: typeof own) {
    const answer = await call('GET', '/v1/webhook-endpoints', as(which));
    const body = JSON.parse(answer.text) as { data: { id: string }[] } | { id: string }[];
    return Array.isArray(body) ? body : body.data;
  }

  /** What has to be true of every answer, whatever was sent. */
  function check(answer: Answer, what: string, route?: { name: string; method: string; path: string }) {
    const context = what + ' -> ' + answer.status;
    if(answer.status===500){
      const requestId=answer.headers['x-request-id'];
      const matching=f.logs.flatMap(line=>{try{const entry=JSON.parse(line);return entry.httpRequestId===requestId?[entry]:[];}catch{return [];}});
      throw new Error('Generated API failure '+JSON.stringify({context,requestId,matching}));
    }
    for (const word of [foreignColour, foreignLogo, MARKER, 'node_modules', '/src/', '/dist/', 'at async', 'SELECT ', 'esign.', f.db.role, ...secrets.slice(1)])
      if (answer.text.includes(word)) throw new Error('The answer contains a private marker: ' + context);
    if (route) {
      const codes = documented[route.path.replace(/:(\w+)/g, '{$1}')]?.[route.method.toLowerCase()]?.responses;
      expect(codes, context).toBeDefined();
      expect(Object.keys(codes!), 'undocumented status: ' + context).toContain(String(answer.status));
      const counts = seen.get(route.name) ?? new Map<number, number>();
      counts.set(answer.status, (counts.get(answer.status) ?? 0) + 1);
      seen.set(route.name, counts);
    }
    if (answer.status >= 400) {
      expect(answer.type, context).toContain('application/json');
      const body = JSON.parse(answer.text) as { error: { code: ErrorCode; message: string } };
      expect(Object.keys(body), context).toEqual(['error']);
      expect(ERROR_DEFINITIONS[body.error.code]?.status, context).toBe(answer.status);
      expect(body.error.message, context).toBe(ERROR_DEFINITIONS[body.error.code].message);
    } else if (route && answer.status < 300 && answer.type.includes('json')) {
      const body: unknown = JSON.parse(Buffer.from(answer.text, 'latin1').toString('utf8'));
      if (route.name === 'getDocument' || route.name === 'uploadDocument') DocumentSchema.parse(body);
      if (['createTemplate', 'getTemplate', 'saveTemplate'].includes(route.name)) TemplateSchema.parse(body);
      if (['archiveTemplate', 'restoreTemplate'].includes(route.name)) TemplateSummarySchema.parse(body);
      if (route.name === 'listTemplates') TemplateSummarySchema.array().parse(body);
      if (['createRequest', 'createRequestFromTemplate', 'getRequest', 'replacePlacement', 'sendRequest', 'resendRequest', 'changeReminders', 'voidRequest'].includes(route.name))
        SignatureRequestSchema.parse(body);
      if (['openPlacement','savePlacement','keepPlacement'].includes(route.name)) PlacementViewSchema.parse(body);
      if (route.name==='saveAccount') CustomerAccountSchema.parse(body);
      if (['getLook','saveLook','saveLogo'].includes(route.name)) AccountLookSchema.parse(body);
      if (route.name==='openSigning') SigningViewSchema.parse(body);
      if (route.name==='previewAnswers') AnswersPreviewSchema.parse(body);
      if (route.name==='signingOutcome') SigningOutcomeSchema.parse(body);
      if (route.name==='openFiles') FilesViewSchema.parse(body);
      if (['readFile','readSignedFile'].includes(route.name)) ProofSchema.parse(body);
    }
  }

  async function stillWorks() {
    await forgetLimits();
    const ready = await call('GET', '/readyz', {});
    expect(ready.status).toBe(200);
    const email = randomBytes(6).toString('hex') + '@example.com';
    const request = await f.request(own.client, email);
    await signFromLink(await until(() => f.mailbox(email)));
    await until(async () => (await own.client.getRequest(request.id)).status === 'completed' || undefined);
    const logs = f.logs.join('\n');
    for (const secret of secrets) expect(logs.includes(secret), 'a secret is in the log').toBe(false);
  }
  return { f, service, own, other, as, prepare, addWebhook, keepPrivate: (secret: string) => { secrets.push(secret); },
    clearWebhooks: async () => { for (const side of [own, other]) for (const { id } of (await listWebhooks(side))) await call('DELETE', '/v1/webhook-endpoints/' + id, as(side)); },
    call, check, seen, forgetLimits, stillWorks, marker: MARKER,
    async close() { agent.destroy(); await admin.end(); await f.close(); } };
}
type Service = Awaited<ReturnType<typeof hostileService>>;
type Prepared = Awaited<ReturnType<Service['prepare']>>;

const roles = [{ key: 'one', label: 'Signer', order: 1 }];
const logo = drawPng(60, 20, (x, y) => [x * 4, y * 9, 90, x % 9 ? 255 : 0]);
/** The PDF has its only words at the bottom. */
export const blanks = [{ key: 'rent', label: 'Rent', kind: 'money', symbol: '£', boxes: [{ page: 1, x: 40, y: 200, width: 200, height: 20 }] }, { key: 'note', label: 'Note', kind: 'lines', required: false, boxes: [{ page: 1, x: 40, y: 240, width: 200, height: 60 }] }];
export const values = { rent: '1250.50', note: 'Flat 4\nMain Street' };
const box = { signer: 'one', type: 'signature', page: 1, x: 40, y: 60, width: 160, height: 50 };
const initials = { ...box, type: 'initials', y: 120, width: 40, height: 20 };
const inputs = [{ signer: 'one', key: 'note', label: 'Note', kind: 'lines', required: true, size: 10, maxLength: 300, boxes: [{ page: 1, x: 300, y: 60, width: 250, height: 100 }, { page: 1, x: 300, y: 300, width: 250, height: 100 }] },
  { signer: 'one', key: 'agreed', label: 'Agreed', kind: 'checkbox', boxes: [{ page: 1, x: 300, y: 180, width: 12, height: 12 }] },
  { signer: 'one', key: 'rent', label: 'Rent', kind: 'money', symbol: '£', required: false, boxes: [{ page: 1, x: 330, y: 180, width: 100, height: 20 }] },
  { signer: 'one', key: 'from', label: 'From', kind: 'date', required: false, boxes: [{ page: 1, x: 330, y: 210, width: 150, height: 20 }] }];
const placed = { mode: 'fields', fields: [box, initials, { ...box, signer: 'two', y: 400 }], inputs };
const answers = { note: 'Two cats\n王', agreed: true, rent: '1250.50', from: '2027-01-31' };
function validBody(name: string, side: Prepared, g?: ReturnType<typeof generator>): unknown {
  switch (name) {
    case 'createRequest': return { documentId: side.documentId, title: 'Title', message: 'Hello', senderName: 'Sender', expiresInDays: 5, metadata: { a: 'b' },
      signers: [{ key: 'one', name: 'Signer', email: 'signer@example.com', order: 1 }], placement: { mode: 'fields', fields: [box, initials], inputs }, send: false,
      senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' } };
    case 'createRequestFromTemplate': return { template: { id: side.template.id, version: 1 }, people: [{ role: 'one', name: 'Signer', email: 'signer@example.com' }], extraPeople: [{ key: 'two', name: 'Second', email: 'second@example.com', order: 2 }],
      signaturePage: true, values, title: 'Title', message: 'Hello', senderName: 'Sender', expiresInDays: 5, metadata: { a: 'b' }, send: false, senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' } };
    case 'createTemplate': return { name: 'Template', documentId: side.documentId, title: 'Title', message: 'Hello', expiresInDays: 5, roles, placement: { mode: 'fields', fields: [box, initials], inputs }, blanks };
    case 'saveTemplate': return { baseVersion: 1, name: 'Changed', documentId: side.documentId, title: 'Title', roles, placement: { mode: 'signature_page' }, blanks };
    case 'savePlacement': return {revision:0,placement:placed};
    case 'replacePlacement': return { placement: placed };
    case 'saveAccount': return { name: 'Customer Ltd' };
    case 'saveAccountLanguage': case 'chooseLanguage': return { language: g?.pick(['en-GB', 'pl']) ?? 'en-GB' };
    case 'saveLook': return { accentColor: g?.pick(['#0A7D55', null]) ?? '#0A7D55' };
    case 'createOfficeSession': return { person: { id: 'user-1', name: 'Office user', email: 'office@example.com' }, role: 'manager', metadata: { a: 'b' },
      start: g?.chance(0.5) ? { documentId: side.documentId, title: 'Title', message: 'Hello', senderName: 'Sender', expiresInDays: 5, signers: [{ key: 'one', name: 'Signer', email: 'signer@example.com', order: 1 }], placement: { mode: 'fields', fields: [box, initials], inputs } }
        : { template: { id: side.template.id, version: 1 }, people: [{ role: 'one', name: 'Signer', email: 'not complete' }], values, title: 'Title', message: 'Hello', senderName: 'Sender', expiresInDays: 5 } };
    case 'confirmOfficeSessions': return { personId: 'user-1', role: 'sender' };
    case 'endOfficeSessions': return { personId: 'user-1' };
    case 'rotateWebhookSecret': return { revokePrevious: false };
    case 'changeReminders': return { everyDays: g?.chance(0.3) ? null : 3 };
    case 'voidRequest': return { reason: 'No longer needed' };
    case 'createWebhookEndpoint': return { url: 'https://example.com/hook', events: ['request.completed'] };
    case 'submitSignature': return { signature: { method: 'typed', typedName: 'Signer' }, consent: { version: ANSWERS_CONSENT_VERSION, accepted: true }, documentSha256: side.presented, printedDate:new Date().toISOString().slice(0,10)+' UTC',
      answers, initials: 'AS', earlierAnswersSha256: createHash('sha256').update('[]').digest('hex') };
    case 'previewAnswers': return { answers: g?.chance(0.5) ? { ...answers, from: 'x', note: '\uFB2C'.repeat(100) } : answers, initials: g?.chance(0.3) ? '王' : 'AS' };
    case 'decline': return { reason: 'Not agreed' };
    default: return undefined;
  }
}

/** Sends `count` generated requests to the given routes and checks every answer. */
export async function bombard(s: Service, kind: 'api' | 'link', seed: number, count: number) {
  const g = generator(seed);
  const routes = Object.entries(kind === 'api' ? API_ROUTES : LINK_ROUTES).map(([name, route]) => ({ name, method: route.method as string, path: route.path as string }));
  let own = await s.prepare(s.own, 'Own title'), foreign = await s.prepare(s.other, s.marker);
  let sent = 0, started=0;
  for (const route of routes.filter(r=>['signingOutcome','signingLogo','placementLogo','filesLogo','openSigning','readSigningDocument','openPlacement','readPlacementDocument','savePlacement','keepPlacement','openFiles','readSignedFile','replacePlacement','previewAnswers','chooseLanguage','submitSignature'].includes(r.name))) {
    const placement=route.name==='replacePlacement'||route.path.includes('/place');
    const files=route.path.includes('/files');
    const path=route.path.replace(':requestId',placement?own.draft:files?own.completed:own.sent).replace(':file','proof');
    const token=placement?own.tokens.place:files?own.tokens.files:own.tokens.sign;
    const body=validBody(route.name,own);
    const answer=await s.call(route.method,path,{...(kind==='api'?s.as(s.own):{authorization:'Bearer '+token}),...(body===undefined?{}:{'content-type':'application/json'})},body===undefined?undefined:JSON.stringify(body));
    s.check(answer,'seed '+seed+' valid '+route.name,route);
    expect(answer.status).toBe(route.name==='submitSignature'?204:200);
  }
  if(kind==='api'){
    const draft=await s.own.client.createRequest({
      documentId:own.documentId,title:'Void example',senderName:'Sender',send:false,
      signers:[{key:'one',name:'Signer',email:'void@example.com',order:1}],
      senderConfirmation:{version:SENDER_CONFIRMATION.version,accepted:true,confirmedBy:'Sender'},
    });
    for(const name of ['createTemplate','listTemplates','getTemplate','createRequestFromTemplate','saveTemplate','archiveTemplate','restoreTemplate','uploadDocument','getDocument','createRequest','listRequests','getRequest','createPlacementSession','sendRequest','resendRequest','changeReminders','voidRequest','listEvidence','readFile','saveAccount','getAccountLanguage','saveAccountLanguage','saveLook','saveLogo','getLook','deleteLogo','createOfficeSession','endOfficeSessions','createWebhookEndpoint','listWebhookEndpoints','rotateWebhookSecret','deleteWebhookEndpoint']){
      const route=routes.find(r=>r.name===name)!;
      const requestId=name==='voidRequest'?draft.id:name==='readFile'?own.completed:own.draft;
      const path=route.path.replace(':documentId',own.documentId).replace(':requestId',requestId).replace(':file','proof').replace(':endpointId',own.endpoint).replace(':templateId',own.template.id).replace(':accountReference','customer-2');
      const body=name==='uploadDocument'?s.f.bytes:name==='saveLogo'?logo:validBody(name,own);
      const headers:Record<string,string>={...(name==='saveAccount'?{authorization:'Bearer '+s.own.product}:s.as(s.own)),'idempotency-key':'valid-'+name};
      if(body!==undefined)headers['content-type']=name==='uploadDocument'?'application/pdf':name==='saveLogo'?'image/png':'application/json';
      const answer=await s.call(route.method,path,headers,body===undefined?undefined:name==='uploadDocument'||name==='saveLogo'?body as Uint8Array:JSON.stringify(body));
      s.check(answer,'seed '+seed+' valid '+name,route);
      if(name==='resendRequest')expect(answer.status).toBe(429);
      else expect(answer.status,name).toBe(API_ROUTES[name as keyof typeof API_ROUTES].status);
    }
    // Random cases use fresh draft and pending link state.
  }else{
    const route=routes.find(r=>r.name==='decline')!;
    const answer=await s.call(route.method,route.path.replace(':requestId',own.decline),
      {authorization:'Bearer '+own.tokens.decline,'content-type':'application/json'},JSON.stringify(validBody(route.name,own)));
    s.check(answer,'seed '+seed+' valid decline',route);
    expect(answer.status).toBe(204);
  }
  async function one() {
    const caseNumber=started++;
    const route = caseNumber < routes.length ? routes[caseNumber]! : g.pick(routes);
    const side = g.chance(0.75) ? own : foreign;
    const id = (good: string) => g.chance(0.85) ? good : encodeURIComponent(g.pick(STRANGE_TEXTS).slice(0, 1000).replace(/[\ud800-\udfff]/g, '?')) || '-';
    const place = route.path.includes('/place') || route.name === 'replacePlacement' || route.name === 'sendRequest' || route.name === 'createPlacementSession';
    let path = route.path.replace(':documentId', () => id(side.documentId)).replace(':requestId', () => id(route.name==='decline'?side.decline:route.name==='openFiles'||route.name==='readSignedFile'||route.name==='readFile'?side.completed:place !== g.chance(0.15) ? side.draft : side.sent))
      .replace(':file', () => id(g.pick(route.name==='readSignedFile'?['sealed','certificate','proof']:['original','presented','sealed','certificate','proof']))).replace(':endpointId', () => id(side.endpoint)).replace(':templateId', () => id(side.template.id)).replace(':accountReference', () => id('customer-' + g.int(5)));
    if (g.chance(0.02)) path = path.replace(/[^/]*$/, g.pick(['%', '%ff', '%c0%af', '..%2f..', '%00']));
    if (route.name === 'listRequests' && g.chance(0.8)) path += '?' + g.pick(['limit', 'cursor', 'status', 'x']) + '=' + encodeURIComponent(g.pick(STRANGE_TEXTS).slice(0, 1000).replace(/[\ud800-\udfff]/g, '?'));
    else if (route.name === 'uploadDocument' && g.chance(0.8)) path += '?filename=' + encodeURIComponent(g.pick(STRANGE_TEXTS).slice(0, 1000).replace(/[\ud800-\udfff]/g, '?'));
    else if (route.name === 'getTemplate' && g.chance(0.5)) path += '?version=' + encodeURIComponent(g.chance(0.4) ? '1' : g.pick(STRANGE_TEXTS).slice(0, 1000).replace(/[\ud800-\udfff]/g, '?'));
    else if (g.chance(0.05)) path += g.pick(['?a=1', '?a[b]=1', '?a=1&a=2', '?__proto__[x]=1', '?', '?%']);
    const token = kind === 'api' ? route.name === 'saveAccount' ? s.own.product : s.own.apiKey : route.name==='decline'?own.tokens.decline:route.path.includes('/place') ? own.tokens.place : route.path.includes('/files')?own.tokens.files:own.tokens.sign;
    const headers: Record<string, string> = { 'x-forwarded-for': [1, 2, 3, 4].map(() => 1 + g.int(250)).join('.') };
    if (!g.chance(0.03)) headers.authorization = g.chance(0.94) ? 'Bearer ' + token : g.pick(['Bearer', 'Basic YTpi', 'bearer  ' + token, 'Bearer esk_' + 'a'.repeat(43), 'Bearer ' + 'a'.repeat(6000)]);
    // Nothing in this header may reach the other product, which uses the same reference.
    if (kind === 'api' && g.chance(0.08)) { if (g.chance(0.7)) headers['x-signing-account'] = g.pick([...STRANGE_TEXTS, 'customer-1', 'customer-1, customer-1', s.other.accountId, s.own.accountId]).slice(0, 300).replace(/[^ -~]/g, '?'); }
    else if (kind === 'api' && route.name !== 'saveAccount' && s.own.account !== undefined) headers['x-signing-account'] = s.own.account;
    if (!g.chance(0.05)) headers['idempotency-key'] = g.chance(0.9) ? 'k' + g.int(1e9) : g.pick(['same', ' ', 'a'.repeat(201), 'a b', '~'.repeat(200)]);
    let body: string | Uint8Array | undefined;
    if (route.name === 'uploadDocument') {
      const bytes = Buffer.from(s.f.bytes);
      for (let n = g.int(30); n > 0; n--) bytes[g.int(bytes.length)] = g.int(256);
      body = g.chance(0.3) ? bytes.subarray(0, g.int(bytes.length)) : bytes;
      headers['content-type'] = g.chance(0.9) ? 'application/pdf' : g.pick(['text/plain', 'application/pdf; charset=x', 'multipart/form-data; boundary=x', '/']);
    } else if (route.name === 'saveLogo') {
      const bytes = Buffer.from(logo);
      for (let n = g.int(4); n > 0; n--) bytes[g.int(bytes.length)] = g.int(256);
      body = g.chance(0.2) ? bytes.subarray(0, g.int(bytes.length)) : g.chance(0.05) ? Buffer.alloc(300_000) : bytes;
      headers['content-type'] = g.chance(0.9) ? 'image/png' : g.pick(['text/plain', 'image/svg+xml', 'image/png; charset=x', 'application/json', '/']);
      if (g.chance(0.02)) headers['content-encoding'] = g.pick(['gzip', 'br', 'x']);
    } else if (route.method !== 'GET' && route.method !== 'DELETE' || g.chance(0.05)) {
      const valid = validBody(route.name, side, g);
      if (valid !== undefined || g.chance(0.1)) {
        body = JSON.stringify(g.chance(['replacePlacement','submitSignature','previewAnswers'].includes(route.name)?0.85:0.65) ? valid ?? {} : spoil(g, valid ?? {})) ?? '';
        if (g.chance(0.05)) body = g.pick(['', '{', '[' .repeat(50000), '{"a":1}{"a":2}', '"', 'null', '\u0000', '{"title":1,"title":2}', '\ufeff{}']);
        headers['content-type'] = g.chance(0.93) ? 'application/json' : g.pick(['text/plain', 'application/json; charset=utf-16', 'application/x-www-form-urlencoded', 'application/json;', '']);
        if (g.chance(0.02)) headers['content-encoding'] = g.pick(['gzip', 'br', 'x']);
      }
    }
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
    const what = `seed ${seed} case ${caseNumber} ${route.name} ${route.method} ${JSON.stringify(path)}`;
    try {
      const answer = await s.call(route.method, path, headers, body);
      s.check(answer, what, route);
      // The answer is only a link, so nothing in it would show that it opens something of the other side.
      if (route.name === 'createOfficeSession' && side === foreign && typeof body === 'string' && [side.documentId, side.template.id].some(each => body.includes(`"${each}"`))) expect(answer.status, what).toBeGreaterThanOrEqual(400);
    }
    catch(error) {
      const details=JSON.stringify({contentType:headers['content-type'],bodyBytes:body===undefined?0:Buffer.byteLength(body),bodySha256:body===undefined?undefined:createHash('sha256').update(body).digest('hex'),body:typeof body==='string'?body:undefined});
      console.error(what,details);
      if(error instanceof Error&&error.message.startsWith('Generated API failure '))error.message+='\n'+details;
      throw error;
    }
    sent++;
  }
  let early = 0;
  while (sent < count) {
    await s.forgetLimits();
    await s.clearWebhooks();
    own.endpoint = await s.addWebhook(s.own); foreign.endpoint = await s.addWebhook(s.other);
    const batch=Math.min(80,count-sent);
    const results=await Promise.allSettled(Array.from({length:Math.min(10,batch)},async(_,lane)=>{for(let n=lane;n<batch;n+=10)await one();}));
    const failure=results.find(result=>result.status==='rejected');
    if(failure?.status==='rejected')throw failure.reason;
    if (sent % 400 === 0) { own = await s.prepare(s.own, 'Own title'); foreign = await s.prepare(s.other, s.marker); }
    if (!early && sent >= count / 4) early = process.memoryUsage().rss;
  }
  const grown = Math.round((process.memoryUsage().rss - early) / 1048576);
  const tally = Object.fromEntries([...s.seen].map(([name, counts]) => [name, Object.fromEntries([...counts].sort((a, b) => a[0] - b[0]))]));
  console.log('hostile requests', JSON.stringify({ kind, seed, sent, grownMiB: grown, tally }));
  for (const route of routes) {
    const statuses=[...(s.seen.get(route.name)?.keys()??[])];
    if(route.name==='resendRequest')expect(statuses.some(status=>status===200||status===429),route.name).toBe(true);
    else expect(statuses.some(status=>status<300),route.name+' never succeeded, so it was hardly tested').toBe(true);
  }
  const limited = [...s.seen.values()].reduce((sum, counts) => sum + (counts.get(429) ?? 0), 0);
  expect(limited / sent).toBeLessThan(0.1);
  expect(grown).toBeLessThan(250);
}
