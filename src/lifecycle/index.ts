import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { contacted, evidenceTime, isCompletionFailed, nextReminder, senderStatement, type ContactRecord } from './evidence-state.js';
import { ENGLISH, sayEnglish } from '../languages/index.js';
import type { Say } from '../languages/say.mjs';
import { noLanguages, statementIn, type Languages } from '../languages/languages.js';
import { lookColours } from '../look/colours.js';
import { logoCid, mailDiagnostic, MailDeliveryError, type CancellableMailer } from '../mail/index.js';
import {
  ChooseLanguageSchema, SaveAccountLanguageSchema, type AgreedView,
  EsignError, ID_PREFIX, LIMITS, canBeSeen, SENDER_CONFIRMATION, asksSigners, SavePlacementSchema, PreviewAnswersSchema,
  pageUrl, CreateSignatureRequestSchema, PlacementInputSchema, SubmitSignatureSchema, DeclineSchema,
  VoidRequestSchema, ChangeRemindersSchema, ListRequestsQuerySchema, OfficeDraftSchema, CreateRequestFromTemplateSchema, OfficeTemplateDraftSchema, OfficeSendSchema, DocumentSchema, ProofSchema, ProofPayloadSchema, SignedFileSchema,
} from '../contract/index.js';
import type {
  Store, BlobStore, PdfEngine, Clock, IdGenerator, Logger, SigningService, AccountTx,
  StoredRequest, StoredSignerSecret, StoredDocument, StoredTemplate, StoredTemplateVersion, TemplateUse, TemplateRecord, Values, PdfWork, FilledDocument, SignatureRequest, Document, CreateSignatureRequestInput, Caller, RequestOrigin, EvidenceEvent, EvidenceType, Signer,
  PlacementInput, Placement, OfficePlacementView, OfficeDraftInput, CreateRequestFromTemplateInput, OfficeRequest, WebhookEventType, Job, FinaliseJob, SealSigner, FileDownload, ProofSigner, PdfSigner, SignedFile, PlacementView, ErrorCode, OfficeCaller, StoredOfficeStart, OfficeTemplateDraftInput,
} from '../contract/index.js';

export const realClock: Clock = { now: () => new Date() };
export const realIds: IdGenerator = { next: kind => ID_PREFIX[kind] + '_' + randomBytes(17).toString('hex').slice(0,26) };
export const realIdGenerator = realIds;
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const matches = (stored: string | null, token: string) => {
  const expected = Buffer.from(stored ?? '0'.repeat(64),'hex');
  return expected.length === 32 && timingSafeEqual(expected,Buffer.from(hash(token),'hex')) && stored !== null;
};
const required = <T>(value: T | null | undefined, code: 'not_found' | 'link_invalid' | 'not_ready' | 'invalid_state' | 'invalid_request' = 'not_found'): T => {
  if (value == null) throw new EsignError(code);
  return value;
};
const state = (ok: boolean) => { if (!ok) throw new EsignError('invalid_state'); };
const invalidLink = () => { throw new EsignError('link_invalid'); };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const parse = <T>(schema: {safeParse(v:unknown): {success:true;data:T}|{success:false;error?:{issues:readonly {path:readonly PropertyKey[];message:string}[]}}}, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new EsignError('invalid_request',{issues:result.error?.issues.map(issue=>({path:issue.path.map(String).join('.'),message:issue.message}))});
  return result.data;
};
export interface Dependencies {
  store: Store; blobs: BlobStore; pdf: PdfEngine; mailer: CancellableMailer; clock: Clock;
  ids: IdGenerator; logger: Logger; linkKey: string | Uint8Array; baseUrl: string; accountStorageBytes?: number; accountEmailsPerDay?:number; proofSigner:ProofSigner; pdfSigner?:PdfSigner; languages?:Languages;
}
export type AtomicSigningService = Omit<SigningService,'runInviteSigner'|'runRemindSigner'|'runNotifyOutcome'|'runFinalise'> & {
  runInviteSigner(job:Extract<Job,{kind:'invite_signer'}>,signal?:AbortSignal,tries?:number):Promise<void>;
  runRemindSigner(job:Extract<Job,{kind:'remind_signer'}>,signal?:AbortSignal):Promise<void>;
  runNotifyOutcome(job:Extract<Job,{kind:'notify_outcome'}>,signal?:AbortSignal,tries?:number):Promise<void>;
  runFinalise(job:FinaliseJob,signal?:AbortSignal):Promise<void>;
  recordCompletionFailed(job:FinaliseJob):Promise<void>;
  uploadDocument(caller:Caller,input:{filename:string;bytes:Uint8Array},answer?:import('../store/index.js').UploadAnswer):Promise<Document>;
};
export function createSigningService({store,blobs,pdf,mailer,clock,ids,logger,linkKey,baseUrl,accountStorageBytes=5120*1024*1024,accountEmailsPerDay=1000,proofSigner,pdfSigner,languages=noLanguages}: Dependencies): AtomicSigningService {
  /** The language of somebody's page and emails. One that was switched off in the meantime is English again. */
  const languageOf = (s: Signer) => s.language === undefined ? undefined : languages.get(s.language);
  const keepLanguage=(s:Signer,language:string|undefined)=>{if(language===undefined)delete s.language;else s.language=language;};
  /** What is stored for a language that somebody asked for: nothing for English. One that is off is refused, because people would get English without a word. */
  const switchedOn=(language:string,path:string)=>{
    if(language===ENGLISH)return undefined;
    if(!languages.has(language))throw new EsignError('invalid_request',{issues:[{path,message:'This language is not switched on. Available: '+[ENGLISH,...languages.keys()].join(', ')}]});
    return language;
  };
  const accountLanguage=async(tx:AccountTx)=>{
    const {language}=await tx.getAccount();
    return {language:language!==undefined&&languages.has(language)?language:ENGLISH,available:[ENGLISH,...languages.keys()]};
  };
  /** What stands on the page for signing in the language of this signer, with the version that goes back with the signature. */
  const agreedView=(s:Signer,asks:boolean):AgreedView=>{
    const language=languageOf(s),{version,text}=statementIn(language,asks?'answers':'ordinary',s.name);
    return {nameDifferenceStatement:statementIn(language,'name',s.name).text,consent:{version,text},
      ...(language?{language:language.code,notes:language.notes}:{})};
  };
  const now = () => clock.now().toISOString();
  const after = (ms: number) => new Date(clock.now().getTime()+ms).toISOString();
  // Every caller goes through these three. For an office sender, somebody else's record does not exist.
  const allowed = (c: Caller,ownerId: string|undefined) => c.person===undefined||c.person.role==='manager'||(ownerId!==undefined&&ownerId===c.person.id);
  const own = <T>(c: Caller,record: T|null,ownerId: (record:T)=>string|undefined) => record!==null&&allowed(c,ownerId(record))?record:null;
  const request = async (tx: AccountTx,c: Caller,id: string) => required(own(c,await tx.getRequest(id),r=>r.owner?.id));
  const lock = async (tx: AccountTx,c: Caller,id: string) => {
    // Refuse before waiting for the lock: a wait would tell that somebody else's record exists.
    if(c.person)await request(tx,c,id);
    return required(own(c,await tx.lockRequest(id),r=>r.owner?.id));
  };
  const ownDocument = async (tx: AccountTx,c: Caller,id: string) => required(own(c,await tx.getDocument(id),d=>d.ownerId));
  const document = (tx: AccountTx,id: string) => tx.getDocument(id).then(d=>required(d));
  const documentKey = async (tx: AccountTx,r: StoredRequest,presented=true) => {
    const d=await document(tx,r.request.documentId);
    return presented?d.presentedBlobKey:d.blobKey;
  };
  const putRecordBlob=(tx:AccountTx,key:string,bytes:Uint8Array)=>(tx as import('../store/index.js').EmailAccountTx).putRecordBlob(key,bytes);
  const readBlob = async (accountId:string,key:string,maxBytes=LIMITS.presentedBytes) => required(await blobs.get(accountId,key,maxBytes),'not_ready');
  const readVerifiedBlob = async (accountId:string,key:string,expected:string,presented=false) => {
    const bytes=await readBlob(accountId,key);
    if(presented&&bytes.length>LIMITS.presentedBytes) throw new EsignError('document_too_large');
    if(hash(bytes)!==expected) throw new EsignError('internal_error');
    return bytes;
  };
  const token = (r: StoredRequest, signerId: string, generation: number) =>
    createHmac('sha256',linkKey).update(`${r.request.id}.${signerId}.${generation}`).digest('base64url');
  const filesToken=(r:StoredRequest,s:Signer)=>createHmac('sha256',linkKey).update(r.request.id+'.'+s.id+'.files').digest('base64url');
  const recordedTime=(tx:AccountTx,r:StoredRequest,proposed=now())=>evidenceTime(tx,r.request.id,proposed,backwardsMs=>logger.warn('evidence_clock_moved',{requestId:r.request.id,durationMs:backwardsMs}));
  const evidence = async (tx: AccountTx,r: StoredRequest,type: EvidenceType, extra: Partial<EvidenceEvent> = {}) => {
    const occurredAt=await recordedTime(tx,r,extra.occurredAt??now());
    await tx.appendEvidence(r.request.id,{id:ids.next('evidence'),type,documentSha256:r.request.hashes.presented,
      signerId:null,apiKeyId:null,ip:null,userAgent:null,statement:null,signature:null,files:null,reason:null,...extra,occurredAt});
    return occurredAt;
  };
  const event = async (tx: AccountTx,r: StoredRequest,type: WebhookEventType,occurredAt:string,signerId: string | null = null) => tx.enqueue({
    kind:'fan_out_event',accountId:r.accountId,event:{id:ids.next('event'),type,occurredAt,
      data:{requestId:r.request.id,status:r.request.status,signerId,metadata:r.request.metadata}},
  });
  const job = (r: StoredRequest): Job => ({kind:asksSigners(r.request.placement)?'finalise_with_answers':'finalise_request',accountId:r.accountId,requestId:r.request.id});
  const logFailure = (requestId: string, kind: string, error: unknown) => logger.error('signing_job_failed', {
    requestId, kind, code: error instanceof EsignError ? error.code : 'internal_error',
    ...(error instanceof EsignError&&!(error instanceof MailDeliveryError)?{}:{error}),
  });
  const worker = async (j: {requestId:string;kind:string}, work:()=>Promise<void>) => {
    try { await work(); } catch (error) { logFailure(j.requestId,j.kind,error); throw error; }
  };
  const personOf = (c: Caller) => c.person&&{id:c.person.id,name:c.person.name,...(c.person.email===undefined?{}:{email:c.person.email})};
  const actor = (c: Caller,o: RequestOrigin) => ({apiKeyId:c.apiKeyId,...(c.person?{person:personOf(c)}:{}),...o});
  const office = (c: Caller) => { if(!c.person)throw new EsignError('insufficient_scope'); return c.person; };
  /** The request as callers see it. Without the setting it has no `reminders` at all, so older requests stay as they were. */
  const shown = (r: StoredRequest): SignatureRequest => r.remindEveryDays===undefined?r.request:{...r.request,reminders:r.remindEveryDays===null?null:
    {everyDays:r.remindEveryDays,sent:r.signerSecrets.reduce((sum,s)=>sum+(s.reminder?.sent??0),0),nextAt:nextReminder(r),...undelivered(r)}};
  const undelivered = (r: StoredRequest) => {
    const people=r.request.status==='in_progress'?r.signerSecrets.filter(s=>s.tokenHash&&s.reminder&&s.reminder.tries>=LIMITS.reminderTries&&s.reminder.sent<LIMITS.reminders).length:0;
    return people?{undelivered:people}:{};
  };
  const officeRequest = (c: Caller,r: StoredRequest): OfficeRequest => ({...shown(r),mine:r.owner!==undefined&&r.owner.id===c.person?.id,placementRevision:r.placementRevision??0,ownerName:r.owner?.name??null});
  const secret = (r: StoredRequest,s: Signer) => r.signerSecrets.find(x=>x.signerId===s.id)! as ContactRecord;
  const outcomeId=(r:StoredRequest,s:Signer)=>r.request.id+'.'+s.id+'.'+r.request.status+
    (r.request.status==='completed'&&secret(r,s).filesTokenHash?'.'+secret(r,s).filesTokenHash!.slice(0,16):'');
  const notify = async (tx:AccountTx,r:StoredRequest) => {
    for (const s of r.request.signers) {
      if (r.request.status==='completed'||(s.status!=='declined' && contacted(secret(r,s)))) {
        await tx.enqueue({kind:'notify_outcome',accountId:r.accountId,requestId:r.request.id,signerId:s.id});
      }
    }
  };
  const noReminder = (s: StoredSignerSecret) => { if(s.reminder)s.reminder.nextAt=null; };
  /** Plans this person's next reminder, counted from now. Only for whoever was invited and has not answered, and only while there is one left and time for it. */
  const planReminder = (r: StoredRequest,s: Signer,nextAt=after((r.remindEveryDays??0)*86400000)) => {
    const sec=secret(r,s),{sent,tries}=sec.reminder??{sent:0,tries:0};
    if(!r.remindEveryDays||r.request.status!=='in_progress'||!sec.tokenHash||sec.sentGeneration<sec.linkGeneration||sent>=LIMITS.reminders||tries>=LIMITS.reminderTries)return noReminder(sec);
    sec.reminder={sent,tries,nextAt:timeToRemind(r,nextAt)?nextAt:null};
  };
  /** The daily allowances of emails begin again at midnight UTC. */
  const newAllowance = () => { const day=new Date(now()); day.setUTCHours(24,0,0,0); return day.toISOString(); };
  const timeToRemind = (r: StoredRequest,at: string) => Date.parse(at)<=Date.parse(r.request.expiresAt!)-LIMITS.reminderQuietHours*3600000;
  /** The same value again changes nothing. Otherwise a program that repeats its call each day would put the reminders off for ever. */
  const setReminders = (r: StoredRequest,everyDays: number|null) => {
    if(everyDays===(r.remindEveryDays??null))return;
    r.remindEveryDays=everyDays;
    for(const s of r.request.signers)planReminder(r,s);
  };
  const clearLinks = (r: StoredRequest) => {
    for (const s of r.signerSecrets) { s.tokenHash=null; noReminder(s); }
    r.placementTokenHash=null;
    r.placementTokenExpiresAt=null;
    r.placementTokenCreatedAt=null;
  };
  const invite = async (tx: AccountTx,r: StoredRequest,s: Signer) => {
    const sec = secret(r,s);
    sec.linkGeneration++;
    sec.tokenHash=hash(token(r,s.id,sec.linkGeneration));
    sec.outcomeTokenHash=sec.tokenHash;
    noReminder(sec);
    s.status='invited';
    s.viewedAt=null;
    await tx.enqueue({kind:'invite_signer',accountId:r.accountId,requestId:r.request.id,signerId:s.id,linkGeneration:sec.linkGeneration});
  };
  const advance = async (tx: AccountTx,r: StoredRequest) => {
    const pending = r.request.signers.filter(s=>s.status!=='signed');
    if (!pending.length) {
      r.request.status='completing';
      clearLinks(r);
      await tx.enqueue(job(r));
      return;
    }
    const order = Math.min(...pending.map(s=>s.order));
    for (const s of pending) if (s.order===order && s.status==='waiting') await invite(tx,r,s);
  };
  const placement = (r: StoredRequest,d: StoredDocument,input: PlacementInput): Placement => {
    input=parse(PlacementInputSchema,input);
    pdf.assertPlacement(d.pages,input,r.request.signers);
    if (input.mode==='signature_page') return input;
    const signerId=(signer:string)=>required(r.request.signers.find(s=>s.key===signer),'invalid_request').id;
    return {mode:'fields',fields:input.fields.map(({signer,...box})=>({...box,signerId:signerId(signer),id:ids.next('field')})),
      ...(input.inputs?.length?{inputs:input.inputs.map(({signer,...wanted})=>({...wanted,signerId:signerId(signer)}))}:{})};
  };
  /** What one signer is asked for, besides the signature. */
  const askedOf=({request:{placement:p}}:StoredRequest,s:Signer)=>p.mode==='fields'?
    {inputs:(p.inputs??[]).filter(i=>i.signerId===s.id),initialsBoxes:p.fields.filter(f=>f.signerId===s.id&&f.type==='initials')}:{inputs:[],initialsBoxes:[]};
  const answersOf=(events:EvidenceEvent[],s:Signer)=>events.find(e=>e.type==='signed'&&e.signerId===s.id)?.signature;
  /**
   * What everybody with a lower order filled in. They all signed before this person was invited, so it cannot change any more.
   * People with the same order do not see each other's answers, also when one of them signed already.
   */
  const earlierAnswers=(r:StoredRequest,s:Signer,events:EvidenceEvent[])=>{
    const given=r.request.signers.filter(person=>person.order<s.order).map(person=>({...askedOf(r,person),person,signature:required(answersOf(events,person),'invalid_state')}));
    return {given,sha256:hash(JSON.stringify(given.map(({person,inputs,signature})=>[person.id,signature.initials??null,inputs.map(({key})=>[key,signature.answers?.[key]??null])])))};
  };
  /** Only when one request is read. The stored request never has the answers, because it also goes into lists and other places. */
  const withAnswers=async(tx:AccountTx,r:StoredRequest):Promise<SignatureRequest>=>{
    if(!asksSigners(r.request.placement))return shown(r);
    const events=await tx.listEvidence(r.request.id);
    return {...shown(r),signers:r.request.signers.map(s=>{const answers=answersOf(events,s)?.answers;return answers?{...s,answers}:s;})};
  };
  const assertCapacity = async(tx:AccountTx,key:string,signers:number) => {
    const images=signers*1572864;
    if(accountStorageBytes && accountStorageBytes<=images)throw new EsignError('storage_limit');
    await tx.assertRequestCapacity(key,accountStorageBytes?accountStorageBytes-images:0);
  };
  const reserveEmails=async(tx:AccountTx,signers:Signer[])=>{
    await (tx as import('../store/index.js').EmailAccountTx).reserveEmails(signers.map(s=>s.email),now(),accountEmailsPerDay);
  };
  const roomForReminder=async(tx:AccountTx,s:Signer)=>{
    try{await (tx as import('../store/index.js').EmailAccountTx).reserveEmails([s.email],now(),accountEmailsPerDay,true);return true;}
    catch(error){if(error instanceof EsignError&&error.code==='email_limit')return false;throw error;}
  };
  const changeReminders=async(c:Caller,id:string,everyDays:number|null)=>{
    const wanted=parse(ChangeRemindersSchema,{everyDays}).everyDays;
    const r=await store.forAccount(c.accountId,async tx=>{
      const r=await lock(tx,c,id);
      if(await expireLocked(tx,r))return null;
      state(r.request.status==='draft'||r.request.status==='in_progress');
      setReminders(r,wanted);
      await tx.updateRequest(r);
      return r;
    });
    return required(r,'invalid_state');
  };
  const senderConfirmation = (agreedBy: string) => ({version:SENDER_CONFIRMATION.version,text:SENDER_CONFIRMATION.statement,agreedBy});
  const send = async (tx: AccountTx,r: StoredRequest,c: Caller,o: RequestOrigin,options:{capacityChecked?:boolean;confirmedBy?:string}={}) => {
    state(r.request.status==='draft');
    // Nobody should sign a document that cannot be finished.
    if(pdfSigner&&pdfSigner.state(clock.now()).state!=='valid')throw new EsignError('signing_certificate_invalid');
    // An office draft is confirmed when its sender presses Send, so nothing else may send it without that.
    if(options.confirmedBy===undefined&&!senderStatement(await tx.listEvidence(r.request.id)))
      throw new EsignError('invalid_state',{issues:[{path:'confirmation',message:'This draft was made in the office screens and has to be sent from there, because its sender has not confirmed the document yet.'}]});
    const p=r.request.placement;
    if(p.mode==='fields'){
      const issues=r.request.signers.flatMap((s,index)=>p.fields.some(f=>f.signerId===s.id&&f.type==='signature')?[]:[{path:'signers.'+index,message:'Each signer needs at least one signature field before sending: '+s.name}]);
      if(issues.length)throw new EsignError('invalid_request',{issues});
    }
    if(!options.capacityChecked)await assertCapacity(tx,await documentKey(tx,r),r.request.signers.length);
    await reserveEmails(tx,r.request.signers);
    const duration = Date.parse(r.request.expiresAt!) - Date.parse(r.request.createdAt);
    r.request.status='in_progress';
    // The certificate names the sending account as it was called now, also when it gets another name before everybody has signed.
    r.accountName=(await tx.getAccount()).name;
    const sentWallAt=now();
    r.request.sentAt=await evidence(tx,r,'sent',{...actor(c,o),occurredAt:sentWallAt,...(options.confirmedBy===undefined?{}:{statement:senderConfirmation(options.confirmedBy)})});
    r.request.expiresAt=new Date(Date.parse(sentWallAt)+duration).toISOString();
    clearLinks(r);
    await event(tx,r,'request.sent',r.request.sentAt);
    await advance(tx,r);
    await tx.updateRequest(r);
    return shown(r);
  };
  const terminate = async (tx: AccountTx,r: StoredRequest,type:'voided'|'declined'|'expired',extra:Partial<EvidenceEvent>={}) => {
    r.request.status=type;
    clearLinks(r);
    const occurredAt=await evidence(tx,r,type,extra);
    if(type==='declined'&&extra.signerId)r.request.signers.find(s=>s.id===extra.signerId)!.declinedAt=occurredAt;
    await event(tx,r,`request.${type}`,occurredAt,extra.signerId ?? null);
    await notify(tx,r);
    await tx.updateRequest(r);
  };
  const expireLocked=async(tx:AccountTx,r:StoredRequest)=>{
    if(r.request.status!=='in_progress'||r.request.expiresAt!>now())return false;
    await terminate(tx,r,'expired');return true;
  };
  function checkLink(r:StoredRequest,t:string,kind:'sign'|'place'):Signer {
    if (kind==='place') {
      if (r.request.status!=='draft'||!r.placementTokenExpiresAt||!r.placementTokenCreatedAt||r.placementTokenExpiresAt<=now()||Date.parse(r.placementTokenCreatedAt)+LIMITS.placementMaxHours*3600000<=clock.now().getTime()||!matches(r.placementTokenHash,t)) invalidLink();
      return r.request.signers[0]!;
    }
    if (r.request.status!=='in_progress'||!r.request.expiresAt||r.request.expiresAt<=now()) invalidLink();
    const sec=r.signerSecrets.find(s=>matches(s.tokenHash,t));
    const s=required(r.request.signers.find(s=>s.id===sec?.signerId),'link_invalid');
    if (s.status!=='invited'&&s.status!=='viewed') invalidLink();
    return s;
  }
  async function link<T>(id:string,t:string,kind:'sign'|'place',work:(tx:AccountTx,r:StoredRequest,s:Signer)=>Promise<T>,mutate=false):Promise<T> {
    const account=required(await store.system.findAccountForRequest(id),'link_invalid');
    return store.forAccount(account,async tx=>{
      let r=required(await tx.getRequest(id),'link_invalid');
      let s=checkLink(r,t,kind);
      if(mutate){
        r=required(await tx.lockRequest(id),'link_invalid');
        s=checkLink(r,t,kind);
      }
      return work(tx,r,s);
    });
  }
  async function streamBlob(accountId:string,key:string,expected:string,maxBytes?:number,beforeLast?:()=>Promise<void>,checkMissing?:()=>Promise<unknown>):Promise<FileDownload> {
    async function existing<T>(value:T|null):Promise<T>{
      if(value===null){await checkMissing?.();throw new EsignError('not_ready');}
      return value;
    }
    const size=await existing(await blobs.size(accountId,key));
    if(maxBytes!==undefined&&size>maxBytes)throw new EsignError('document_too_large');
    if(!Number.isSafeInteger(size)||size<=0)throw new EsignError('internal_error');
    async function* pieces() {
      const digest=createHash('sha256');
      for(let offset=0;offset<size;offset+=LIMITS.downloadPieceBytes) {
        const length=Math.min(LIMITS.downloadPieceBytes,size-offset);
        const piece=await existing(await blobs.readRange(accountId,key,offset,length));
        if(piece.byteLength!==length)throw new EsignError('internal_error');
        digest.update(piece);
        if(offset+length===size){
          if(digest.digest('hex')!==expected)throw new EsignError('internal_error');
          await beforeLast?.();
        }
        yield piece;
      }
    }
    return {size,pieces:pieces()};
  }
  const generationReason=(r:StoredRequest,s:Signer)=>'Link generation '+secret(r,s).linkGeneration;
  const recordOpened=async(tx:AccountTx,r:StoredRequest,s:Signer,o:RequestOrigin)=>{
    const reason=generationReason(r,s);
    if(!(await tx.listEvidence(r.request.id)).some(e=>e.type==='link_opened'&&e.signerId===s.id&&e.reason===reason))
      await evidence(tx,r,'link_opened',{...o,signerId:s.id,reason});
  };
  const readLinkDocument = async (id:string,t:string,o:RequestOrigin) => {
    const {accountId,key,expected}=await link(id,t,'sign',async(tx,r,s)=>{await recordOpened(tx,r,s,o);return {accountId:r.accountId,key:await documentKey(tx,r),expected:r.request.hashes.presented};},true);
    return streamBlob(accountId,key,expected,LIMITS.presentedBytes,()=>link(id,t,'sign',async(tx,r,s)=>{
      if(r.request.hashes.presented!==expected||await documentKey(tx,r)!==key)throw new EsignError('link_invalid');
      await recordOpened(tx,r,s,o);
      if(s.status!=='viewed'){
        s.status='viewed';
        s.viewedAt=await evidence(tx,r,'document_delivered',{...o,signerId:s.id,reason:generationReason(r,s)});
        await event(tx,r,'request.viewed',s.viewedAt,s.id);
        await tx.updateRequest(r);
      }
    },true),()=>link(id,t,'sign',async()=>{}));
  };
  const changePlacement = async (tx:AccountTx,r:StoredRequest,p:PlacementInput,by:Partial<EvidenceEvent>) => {
    state(r.request.status==='draft');
    r.request.placement=placement(r,await document(tx,r.request.documentId),p);
    r.placementRevision=(r.placementRevision??0)+1;
    await evidence(tx,r,'placement_changed',by);
    await tx.updateRequest(r);
    return shown(r);
  };
  const refreshPlacement=async(tx:AccountTx,r:StoredRequest):Promise<PlacementView>=>{
    r.placementTokenExpiresAt=new Date(Math.min(clock.now().getTime()+LIMITS.placementIdleMinutes*60000,Date.parse(r.placementTokenCreatedAt!)+LIMITS.placementMaxHours*3600000)).toISOString();
    await tx.updateRequest(r);
    return {revision:r.placementRevision??0,title:r.request.title,signers:r.request.signers.map(({id,key,name,order})=>({id,key,name,order})),placement:r.request.placement,pages:(await document(tx,r.request.documentId)).pages,expiresAt:r.placementTokenExpiresAt};
  };
  const officePlacement=async(tx:AccountTx,r:StoredRequest):Promise<OfficePlacementView>=>{
    state(r.request.status==='draft');
    const {pages,filename}=await document(tx,r.request.documentId);
    return {revision:r.placementRevision??0,title:r.request.title,signers:r.request.signers.map(({id,key,name,order})=>({id,key,name,order})),placement:r.request.placement,pages,filename};
  };
  /**
   * A corrected name can be too long for its box. That must not stop the correction: the sender places the boxes again.
   * But what signers are asked for must not disappear without a word, so then the correction is refused.
   */
  const fitting=async(tx:AccountTx,documentId:string,boxes:PlacementInput,signers:OfficeDraftInput['signers']):Promise<PlacementInput>=>{
    try{pdf.assertPlacement((await document(tx,documentId)).pages,boxes,signers);return boxes;}
    catch(error){if(error instanceof EsignError&&!asksSigners(boxes))return {mode:'signature_page'};throw error;}
  };
  /** The boxes of a draft for its correction. They only fit the same document, and only count when everybody still signs somewhere. */
  const boxesFrom=async(tx:AccountTx,old:StoredRequest,draft:OfficeDraftInput):Promise<PlacementInput>=>{
    const {placement:before,signers,documentId}=old.request;
    if(documentId!==draft.documentId)return {mode:'signature_page'};
    if(before.mode!=='fields'){
      // Extra people had moved the signatures of a template to a page at the end. Without them its boxes fit again.
      // Anybody else who has that page chose it, or had a name that was too long.
      const version=old.request.template&&await tx.getTemplateVersion(old.request.template);
      const sameAs=(people:{key:string}[])=>people.length===version?.roles.length&&version.roles.every(role=>people.some(person=>person.key===role.key));
      if(!version||sameAs(signers)||!sameAs(draft.signers))return {mode:'signature_page'};
      return fitting(tx,documentId,version.placement,draft.signers);
    }
    const fields=before.fields.flatMap(({id:_id,signerId,...box})=>{
      const signer=signers.find(s=>s.id===signerId)?.key;
      return signer!==undefined&&draft.signers.some(s=>s.key===signer)?[{...box,signer}]:[];
    });
    const inputs=(before.inputs??[]).flatMap(({signerId,...asked})=>{
      const signer=signers.find(s=>s.id===signerId)?.key;
      return signer!==undefined&&draft.signers.some(s=>s.key===signer)?[{...asked,signer}]:[];
    });
    const kept:PlacementInput={mode:'fields',fields,...(inputs.length?{inputs}:{})};
    // When somebody is asked for something, a missing signature box stays missing. Sending is refused until everybody has one.
    if(!asksSigners(kept)&&!draft.signers.every(s=>fields.some(box=>box.signer===s.key&&box.type==='signature')))return {mode:'signature_page'};
    return fitting(tx,documentId,kept,draft.signers);
  };
  const proofDownload=(r:StoredRequest):FileDownload=>{
    const bytes=Buffer.from(required(r.proof,'not_ready'));
    if(hash(bytes)!==r.request.hashes.proof)throw new EsignError('internal_error');
    return {size:bytes.length,pieces:(async function*(){yield bytes;})()};
  };
  const signedFile=async(r:StoredRequest,file:SignedFile,checkMissing:()=>Promise<unknown>):Promise<FileDownload>=>{
    if(file==='proof')return proofDownload(r);
    return streamBlob(r.accountId,required(file==='sealed'?r.sealedBlobKey:r.certificateBlobKey,'not_ready'),required(r.request.hashes[file],'not_ready'),undefined,undefined,checkMissing);
  };
  const filesLink=async(id:string,t:string)=>{
    const account=required(await store.system.findAccountForRequest(id),'link_invalid');
    return store.forAccount(account,async tx=>{
      const r=required(await tx.getRequest(id),'link_invalid');
      if(r.request.status!=='completed')invalidLink();
      const sec=required(r.signerSecrets.find(s=>s.filesTokenExpiresAt&&s.filesTokenExpiresAt>now()&&matches(s.filesTokenHash,t)),'link_invalid');
      return {r,s:required(r.request.signers.find(s=>s.id===sec.signerId),'link_invalid'),expiresAt:sec.filesTokenExpiresAt!};
    });
  };
  /** The logo and the colours of the sending account. An email never waits for them or fails because of them. */
  const lookOf=async(r:StoredRequest)=>{
    try{return await store.forAccount(r.accountId,async tx=>{
      const look=await tx.getLook(),png=look?.logo&&await tx.readLogo();
      return {colours:look?.accentColor?lookColours(look.accentColor):null,logo:png?{png,...look!.logo!}:null};
    });}catch(error){logger.warn('look_unavailable',{requestId:r.request.id,error});return {colours:null,logo:null};}
  };
  /** Emails are in the language that the signer chose last, and after the signature in the one that it was made in. */
  const sayTo=(s:Signer)=>languageOf(s)?.say??sayEnglish;
  const mail = async(r:StoredRequest,s:Signer,messageId:string,subject:string,text:string,url?:string,linkLabel=sayTo(s)('email.open'),signal?:AbortSignal,tries=1) => {
    const {colours,logo:own}=await lookOf(r);
    // The picture may be why the first try failed, also when the server only said "later" or hung up. The email matters more.
    // A logo never stands alone either, also when the stored name has nothing in it that can be seen.
    const logo=tries===1&&canBeSeen(r.request.senderName)?own:null;
    // Mail programs need tables and sizes in the tags. The name stands next to the logo, also where pictures are blocked.
    const scale=logo&&Math.min(1,168/logo.width,44/logo.height);
    const top=logo&&scale?'<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td><img src="cid:'+logoCid(messageId)+'" alt="" width="'+Math.round(logo.width*scale)+'" height="'+Math.round(logo.height*scale)+'" style="display:block"></td>'+
      '<td style="padding-left:12px">'+escapeHtml(r.request.senderName)+'</td></tr></table>':'';
    const link=(address:string)=>colours?'<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="'+colours.button+'" style="background:'+colours.button+';border:1px solid '+colours.light+';border-radius:5px">'+
      '<a href="'+address+'" style="display:inline-block;padding:10px 18px;color:'+colours.buttonText+';font-weight:bold;text-decoration:none">'+escapeHtml(linkLabel)+'</a></td></tr></table>':
      '<p><a href="'+address+'">'+escapeHtml(linkLabel)+'</a></p>';
    const written='<p style="overflow-wrap:anywhere;word-break:break-word">'+escapeHtml(text).replaceAll('\n','<br>')+'</p>'+(url?link(escapeHtml(url))+'<p style="word-break:break-all;overflow-wrap:anywhere">'+escapeHtml(url)+'</p>':''),language=languageOf(s);
    const message={
      messageId,to:{name:s.name,email:s.email},subject,
      text:url?text+'\n'+url:text,
      // Links, hashes and long words break, so that a phone never has to show a page wider than its screen.
      html:language?'<div lang="'+language.code+'">'+written+'</div>':written,
    };
    if(!logo)return mailer.send(message,signal);
    try{await mailer.send({...message,html:top+message.html,logo:logo.png},signal);}
    catch(error){
      // The mail server read this email and refused it for good, so nobody got it. Without the picture it may pass.
      const {code,responseCode}=mailDiagnostic(error);
      if(signal?.aborted||!responseCode||responseCode<500||(code!=='EMESSAGE'&&responseCode!==552))throw error;
      await mailer.send(message,signal);
    }
  };
  const short = (text:string,max:number) => {
    const characters=Array.from(text);
    return characters.length>max ? characters.slice(0,max-1).join('')+'…' : text;
  };
  const invitationSubject=(r:StoredRequest,s:Signer)=>sayTo(s)('email.invitation_subject',{title:short(r.request.title,45),sender:short(r.request.senderName,40)});
  const invitationText=(r:StoredRequest,s:Signer)=>sayTo(s)('email.invitation',{title:r.request.title,sender:r.request.senderName})+'\n'+(r.request.message??'');
  const spokenTime=(s:Signer,at:string)=>new Intl.DateTimeFormat(languageOf(s)?.code??ENGLISH,{timeZone:'UTC',numberingSystem:'latn',day:'numeric',month:'long',year:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(at));
  const codedValues=(values:Values={}):SignatureRequest['warnings']=>Object.entries(values).flatMap(([blank,value])=>{
    const printed=value.split('\n').map(pdf.formatValue).join('\n');
    return printed===value.normalize('NFC')?[]:[{code:'value_printed_as_codes' as const,blank,printed}];
  });
  /** Checks the texts now. The work that it gives back makes the PDF, and nothing of that is stored before the request is. */
  const filling=async(tx:AccountTx,c:Caller,{id,version}:TemplateUse,made:StoredTemplateVersion,input:Values={}):Promise<() => Promise<FilledDocument>>=>{
    const {values,lines}=pdf.layoutValues(made.blanks??[],input);
    const source=await document(tx,made.documentId);
    return async()=>{
      const before=await readVerifiedBlob(c.accountId,source.presentedBlobKey,source.presentedSha256,true);
      const {pages,presented:bytes,presentedSha256}=await pdf.fill(before,source.presentedSha256,lines);
      const key=ids.next('document'),presentedBlobKey=key+'.presented';
      return {bytes,document:{id:key,accountId:c.accountId,filename:source.filename,sha256:presentedSha256,presentedSha256,byteSize:bytes.length,pages,createdAt:now(),
        blobKey:presentedBlobKey,presentedBlobKey,...(c.person?{ownerId:c.person.id}:{}),filled:{id,version,values}}};
    };
  };
  /** Plans the PDF, makes it outside of any transaction and then saves everything together. */
  const planned=async<T>(c:Caller,tx:AccountTx|undefined,filled:FilledDocument|undefined,plan:(tx:AccountTx)=>Promise<PdfWork<FilledDocument>>,create:(tx:AccountTx,filled?:FilledDocument)=>Promise<T>)=>{
    if(tx)return create(tx,filled);
    const work=await store.forAccount(c.accountId,plan);
    const made=await work?.();
    return store.forAccount(c.accountId,tx=>create(tx,made));
  };
  /** `first` leaves it to the caller to keep the request as the answer for `startKey`. */
  type StartUse={startKey?:string;allowed?:boolean;first?:boolean};
  /** `template` also allows its PDF, which belongs to whoever made the template. Only pass one that was read from the store. `allowed` allows a PDF without one. */
  const insertDraft = async (tx:AccountTx,c:Caller,o:RequestOrigin,input:Omit<CreateSignatureRequestInput,'senderConfirmation'|'send'>,statement:EvidenceEvent['statement'],template?:TemplateRecord,{startKey,allowed=false,first=false}:StartUse={}) => {
    const d=await (template||allowed?document(tx,input.documentId):ownDocument(tx,c,input.documentId));
    // Whoever uses a filled-in PDF again still signs what was made from that template.
    template??=d.filled;
    // Both creation paths take the account reservation before locking the document.
    await assertCapacity(tx,d.presentedBlobKey,input.signers.length);
    // Settled once: a later change of the default does not touch requests that are there already.
    const usual=languages.size?(await accountLanguage(tx)).language:ENGLISH;
    const spoken=input.signers.map(({language},index)=>switchedOn(language??usual,`signers.${index}.language`));
    const signers:Signer[]=input.signers.map(({language:_language,...s},index)=>({...s,...(spoken[index]===undefined?{}:{language:spoken[index]}),id:ids.next('signer'),status:'waiting',viewedAt:null,signedAt:null,declinedAt:null}));
    const r:StoredRequest={accountId:c.accountId,...(c.person?{owner:personOf(c)}:{}),...(startKey?{startKey}:{}),...(input.remindEveryDays?{remindEveryDays:input.remindEveryDays}:{}),request:{id:ids.next('request'),documentId:d.id,title:input.title,message:input.message??null,
      senderName:input.senderName,status:'draft',signers,placement:{mode:'signature_page'},metadata:input.metadata,...(template?{template}:{}),
      expiresAt:after(input.expiresInDays*86400000),createdAt:now(),sentAt:null,completedAt:null,problem:null,warnings:[...signers.flatMap(s=>{const printed=pdf.formatName(s.name);return pdf.canPrintName(s.name)?[]:[{code:'name_printed_as_codes' as const,signerId:s.id,printed}];}),...codedValues(template?.values)],
      hashes:{original:d.sha256,presented:d.presentedSha256,sealed:null,certificate:null,proof:null}},signerSecrets:signers.map(s=>({signerId:s.id,linkGeneration:0,sentGeneration:0,tokenHash:null,outcomeTokenHash:null,signature:null,filesTokenHash:null,filesTokenExpiresAt:null,attemptedGeneration:0,attemptedAt:null})),
      placementRevision:0,placementTokenHash:null,placementTokenExpiresAt:null,placementTokenCreatedAt:null,sealedBlobKey:null,certificateBlobKey:null,proof:null};
    r.request.placement=placement(r,d,input.placement);
    await tx.insertRequest(r);
    // Whoever presses the same button again gets this one, and not an earlier one.
    if(startKey&&!first)await tx.pointStart(startKey,r.request.id,now());
    await evidence(tx,r,'created',{...actor(c,o),statement,...(template?{template}:{})});
    return r;
  };
  type FromTemplate=Pick<CreateRequestFromTemplateInput,'template'|'people'|'extraPeople'|'signaturePage'|'values'|'senderName'|'title'|'message'|'expiresInDays'|'remindEveryDays'|'metadata'>;
  const readTemplate = async (tx:AccountTx,{template:wanted,people,extraPeople,signaturePage}:Pick<FromTemplate,'template'|'people'|'extraPeople'|'signaturePage'>) => {
    // Nobody can put it away between this check and the end of the transaction.
    const template:StoredTemplate=required(await tx.getTemplate(wanted,'use'));
    if(template.archived)throw new EsignError('template_archived');
    const use={id:template.id,version:wanted.version??template.version};
    const made:StoredTemplateVersion=required(await tx.getTemplateVersion(use));
    const asks=asksSigners(made.placement);
    const issues=people.flatMap(({role},index)=>made.roles.some(({key})=>key===role)?[]:[{path:`people.${index}.role`,message:'The template has no role with this key'}]);
    for(const {key,label} of made.roles)if(!people.some(({role})=>role===key))issues.push({path:'people',message:`Nobody was named for ${label} (${key})`});
    for(const [index,{key}] of extraPeople.entries())if(made.roles.some(role=>role.key===key))issues.push({path:`extraPeople.${index}.key`,message:'This is the key of a role. Name the person in people'});
    if(asks&&(signaturePage||extraPeople.length))
      issues.push({path:signaturePage?'signaturePage':'extraPeople',message:'This template asks signers to fill something in, and that needs its boxes. So it can only be used with its own roles and without a signature page'});
    else if(extraPeople.length&&made.placement.mode==='fields'&&!signaturePage)
      issues.push({path:'signaturePage',message:'The template has boxes for its own roles only. Set this to true to let everybody sign on a page at the end, or leave the extra people out'});
    if(issues.length)throw new EsignError('invalid_request',{issues});
    return {use,made};
  };
  const planFilling = async (tx:AccountTx,c:Caller,input:Parameters<SigningService['planFilling']>[1]):Promise<PdfWork<FilledDocument>> => {
    const {use,made}=await readTemplate(tx,input);
    return made.blanks?.length?filling(tx,c,use,made,input.values):null;
  };
  const fromTemplate = async (tx:AccountTx,c:Caller,o:RequestOrigin,wanted:FromTemplate,statement:EvidenceEvent['statement'],filled?:FilledDocument,use?:StartUse) => {
    const {people,extraPeople,signaturePage,senderName,title,message,expiresInDays,remindEveryDays,metadata}=wanted;
    // The PDF was made from this version, also when somebody saved a newer one since.
    const {use:from,made}=await readTemplate(tx,filled?{...wanted,template:{id:filled.document.filled!.id,version:filled.document.filled!.version}}:wanted);
    if(!filled){
      if(made.blanks?.length)throw new EsignError('internal_error');
      pdf.layoutValues([],wanted.values??{});
    }else await tx.insertFilledDocument(filled);
    for(const [list,each] of [['people',people],['extraPeople',extraPeople]] as const)each.forEach((person:{language?:string},index)=>{if(person.language!==undefined)switchedOn(person.language,`${list}.${index}.language`);});
    const signers=[...made.roles.map(({key,order})=>{const {name,email,language}:{name:string;email:string;language?:string}=people.find(({role})=>role===key)!;return {key,name,email,order,language};}),...extraPeople];
    return insertDraft(tx,c,o,{documentId:filled?.document.id??made.documentId,title:title??made.title,message:(message??made.message)||undefined,senderName,signers,
      placement:signaturePage?{mode:'signature_page'}:made.placement,expiresInDays:expiresInDays??made.expiresInDays,remindEveryDays:remindEveryDays===undefined?made.remindEveryDays:remindEveryDays,metadata},statement,filled?.document.filled??from,use);
  };
  /** The version that a draft was filled in from, which also counts when the template was put away since. */
  const correctable=async(tx:AccountTx,old:StoredRequest,draft:{documentId:string}):Promise<StoredTemplateVersion>=>{
    const {template,documentId}=old.request;
    if(!template?.values||draft.documentId!==documentId)
      throw new EsignError('invalid_request',{issues:[{path:'values',message:'Only a draft that keeps its filled-in PDF can have values'}]});
    return required(await tx.getTemplateVersion(template));
  };
  const planCorrection:SigningService['planCorrection']=async(c,draft,tx)=>{
    const {replaces,values}=draft,person=office(c);
    if(!replaces||!values)return null;
    const old=await request(tx,c,replaces);
    if(old.owner?.id!==person.id)throw new EsignError('not_found');
    state(old.request.status==='draft');
    const made=await correctable(tx,old,draft);
    const {values:wanted}=pdf.layoutValues(made.blanks??[],values);
    return isDeepStrictEqual(wanted,old.request.template!.values)?null:filling(tx,c,old.request.template!,made,values);
  };
  /** What the session was opened with, for the transaction that uses it up. */
  const takeStart=async(tx:AccountTx,c:Caller,same:(start:StoredOfficeStart)=>boolean)=>{
    const start=c.sessionId===undefined?null:await tx.lockOfficeStart(c.sessionId);
    state(start!==null&&same(start));
    await tx.eraseOfficeStart(c.sessionId!);
    return (c as OfficeCaller).startKey!;
  };
  /** The prepared document as the screens would send it. Nothing is checked here. */
  type Prepared={title:string;message:string;expiresInDays:number;remindEveryDays?:number|null;senderName:string};
  type PreparedDocument=Prepared&Pick<CreateSignatureRequestInput,'documentId'|'signers'|'placement'>;
  type PreparedTemplate=Prepared&{template:TemplateUse;people:{role:string;name:string;email:string}[];values:Values};
  const preparedStart=async(tx:AccountTx,start:StoredOfficeStart):Promise<PreparedDocument|PreparedTemplate>=>{
    const {senderName=(await tx.getAccount()).name,expiresInDays,remindEveryDays,message}=start;
    if('documentId' in start){
      const {documentId,title,signers=[],placement={mode:'signature_page' as const}}=start;
      return {documentId,title,message:message??'',senderName,signers,placement,expiresInDays:expiresInDays??LIMITS.expiryDaysDefault,remindEveryDays};
    }
    const {template,values,title}=start;
    if(required(await tx.getTemplate({id:template.id})).archived)throw new EsignError('template_archived');
    const made=required(await tx.getTemplateVersion(template));
    // One entry for each role, in the order of the form.
    const people=[...made.roles].sort((a,b)=>a.order-b.order).map(({key})=>({name:'',email:'',...start.people.find(({role})=>role===key),role:key}));
    return {template,people,values,title:title??made.title,message:message??made.message??'',senderName,expiresInDays:expiresInDays??made.expiresInDays,remindEveryDays:remindEveryDays===undefined?made.remindEveryDays:remindEveryDays};
  };
  const readStart=async(tx:AccountTx,start:StoredOfficeStart):Promise<PreparedDocument|OfficeTemplateDraftInput>=>{
    const wanted=await preparedStart(tx,start);
    if('documentId' in wanted){
      if(!wanted.signers.length)throw new EsignError('invalid_request',{issues:[{path:'signers.0.name',message:'Say who signs the document'}]});
      pdf.assertPlacement((await document(tx,wanted.documentId)).pages,wanted.placement,wanted.signers);
      return wanted;
    }
    return parse(OfficeTemplateDraftSchema,wanted);
  };
  return {
    async checkStart(c,personId,wanted,tx){
      const below=(path:string,message:string,code:ErrorCode='invalid_request')=>new EsignError(code,{issues:[{path:'start.'+path,message}]});
      const at=(path:string,work:()=>void)=>{
        try{work();}catch(error){throw error instanceof EsignError?new EsignError(error.code,{issues:error.issues?.map(issue=>({...issue,path:'start.'+path+issue.path}))}):error;}
      };
      if('documentId' in wanted){
        const d=await tx.getDocument(wanted.documentId);
        // Also for a manager: the software has to open what it made itself, not what somebody else uploaded.
        if(!d||(d.ownerId!==undefined&&d.ownerId!==personId))throw below('documentId','There is no such PDF','not_found');
        const {placement}=wanted;
        if(placement)at('placement.',()=>pdf.assertPlacement(d.pages,placement,[]));
        return wanted;
      }
      const {template:choice,people=[],values:given={},...rest}=wanted;
      const template=await tx.getTemplate(choice);
      if(!template)throw below('template','There is no such template','not_found');
      if(template.archived)throw below('template','This template was put away','template_archived');
      const use={id:template.id,version:choice.version??template.version},made=await tx.getTemplateVersion(use);
      if(!made)throw below('template.version','The template has no such version','not_found');
      people.forEach(({role},index)=>{if(!made.roles.some(({key})=>key===role))throw below(`people.${index}.role`,'The template has no role with this key');});
      const values=Object.fromEntries(Object.entries(given).filter((entry):entry is [string,string]=>entry[1]!==null));
      at('',()=>pdf.assertValueFormats(made.blanks??[],values));
      return {...rest,template:use,// The roles say who is who, so the order means nothing. Sorted, the same people are the same start.
        people:people.map(({role,name,email})=>({role,name:name??'',email:email??''})).sort((a,b)=>a.role<b.role?-1:1),values};
    },
    async planStart(c,tx){
      const start=await tx.lockOfficeStart(c.sessionId);
      if(!start)return null;
      const wanted=await readStart(tx,start);
      return 'template' in wanted?planFilling(tx,c,wanted):null;
    },
    async createFromStart(c,o,tx,filled,first){
      const start=await tx.lockOfficeStart(c.sessionId),startKey=c.startKey;
      // Somebody asked twice, and the other call was faster.
      const id=!start&&startKey!==undefined?await tx.findStarted(startKey):null;
      if(id)return {id};
      if(!start)throw new EsignError('invalid_state');
      const wanted=await readStart(tx,start),{metadata}=c;
      await tx.eraseOfficeStart(c.sessionId);
      const r='template' in wanted?await fromTemplate(tx,c,o,{...wanted,metadata},null,filled,{startKey:startKey!,first})
        :await insertDraft(tx,c,o,{...wanted,message:wanted.message||undefined,metadata},null,undefined,{startKey:startKey!,allowed:true,first});
      return {id:r.request.id};
    },
    describeStart:c=>store.forAccount(c.accountId,async tx=>{
      const wanted=await preparedStart(tx,required(await tx.lockOfficeStart(c.sessionId),'invalid_state'));
      return 'documentId' in wanted?{...wanted,filename:(await document(tx,wanted.documentId)).filename}:wanted;
    }),
    canStart:c=>store.forAccount(c.accountId,async tx=>await tx.lockOfficeStart(c.sessionId)!==null),
    async uploadDocument(c,{filename,bytes},answer?:import('../store/index.js').UploadAnswer) {
      if(bytes.length>LIMITS.documentBytes) throw new EsignError('document_too_large');
      const inspected=await pdf.inspect(bytes);
      const id=ids.next('document');
      const {presented,...metadata}=inspected;
      if(presented.length>LIMITS.presentedBytes) throw new EsignError('document_too_large');
      const d={id,filename,byteSize:bytes.length,createdAt:now(),...metadata};
      const presentedBlobKey=id+'.presented';
      const record:StoredDocument={...d,accountId:c.accountId,blobKey:id,presentedBlobKey,...(c.person?{ownerId:c.person.id}:{})};
      const files=[{key:id,bytes},{key:presentedBlobKey,bytes:presented}];
      return (await blobs.putDocumentUpload(record,files,accountStorageBytes,answer))??d;
    },
    getDocument: (c,id)=>store.forAccount(c.accountId,async tx=>DocumentSchema.parse(await ownDocument(tx,c,id))),
    async createRequest(c,input,o,existingTx) {
      // The office screens have their own way in, which asks for the confirmation at the end.
      if(c.person)throw new EsignError('insufficient_scope');
      input=parse(CreateSignatureRequestSchema,input);
      const create = async (tx:AccountTx)=>{
        const r=await insertDraft(tx,c,o,input,senderConfirmation(input.senderConfirmation.confirmedBy));
        return input.send?send(tx,r,c,o,{capacityChecked:true,confirmedBy:undefined}):shown(r);
      };
      return existingTx ? create(existingTx) : store.forAccount(c.accountId,create);
    },
    planFilling:(c,input,tx)=>planFilling(tx,c,input),
    async createRequestFromTemplate(c,input,o,existingTx,before) {
      if(c.person)throw new EsignError('insufficient_scope');
      const {senderConfirmation:confirmed,send:sendNow,...wanted}=parse(CreateRequestFromTemplateSchema,input);
      const create=async(tx:AccountTx,filled?:FilledDocument)=>{
        const r=await fromTemplate(tx,c,o,wanted,senderConfirmation(confirmed.confirmedBy),filled);
        return sendNow?send(tx,r,c,o,{capacityChecked:true}):shown(r);
      };
      return planned(c,existingTx,before,tx=>planFilling(tx,c,wanted),create);
    },
    getRequest: (c,id)=>store.forAccount(c.accountId,async tx=>withAnswers(tx,await request(tx,c,id))),
    listRequests: (c,q)=>store.forAccount(c.accountId,async tx=>{
      const page=await tx.listStoredRequests(parse(ListRequestsQuerySchema,q),c.person?.role==='sender'?c.person.id:null);
      return {data:page.data.map(shown),nextCursor:page.nextCursor};
    }),
    planCorrection,
    async createOfficeDraft(c,input,metadata,o,existingTx,before){
      const person=office(c);
      const wanted=parse(OfficeDraftSchema,input),{replaces,values,fromStart,...draft}=wanted;
      const create=async(tx:AccountTx,filled?:FilledDocument)=>{
        if(!replaces){
          // The PDF that the software made belongs to nobody. What the session was opened with allows it, once.
          const startKey=fromStart&&await takeStart(tx,c,start=>'documentId' in start&&start.documentId===draft.documentId);
          return officeRequest(c,await insertDraft(tx,c,o,{...draft,placement:{mode:'signature_page'},metadata},null,undefined,startKey?{startKey,allowed:true}:{}));
        }
        // One step, so the old draft is never lost without its correction and a sent document is never cancelled.
        const old=await lock(tx,c,replaces);
        if(old.owner?.id!==person.id)throw new EsignError('not_found');
        state(old.request.status==='draft');
        // The same texts need no new PDF.
        if(values&&!filled&&!isDeepStrictEqual(pdf.layoutValues((await correctable(tx,old,draft)).blanks??[],values).values,old.request.template?.values))throw new EsignError('internal_error');
        if(filled){await correctable(tx,old,draft);await tx.insertFilledDocument(filled);}
        // With another PDF it is no longer the template's document.
        const template=filled?.document.filled??(draft.documentId===old.request.documentId?old.request.template:undefined);
        // Whoever was in the old draft keeps the language that was settled there.
        const signers=draft.signers.map(s=>{const before=old.request.signers.find(({key})=>key===s.key);return before?{...s,language:languageOf(before)?.code??ENGLISH}:s;});
        const r=await insertDraft(tx,c,o,{...draft,signers,remindEveryDays:draft.remindEveryDays===undefined?old.remindEveryDays:draft.remindEveryDays,documentId:filled?.document.id??draft.documentId,placement:await boxesFrom(tx,old,draft),metadata:old.request.metadata},null,template,{...(old.startKey?{startKey:old.startKey}:{}),allowed:draft.documentId===old.request.documentId});
        await terminate(tx,old,'voided',{...actor(c,o),reason:'Replaced by a corrected draft'});
        return officeRequest(c,r);
      };
      return planned(c,existingTx,before,tx=>planCorrection(c,wanted,tx),create);
    },
    async createOfficeDraftFromTemplate(c,input,metadata,o,existingTx,before){
      office(c);
      const wanted=parse(OfficeTemplateDraftSchema,input);
      return planned(c,existingTx,before,tx=>planFilling(tx,c,wanted),async(tx,filled)=>{
        const startKey=wanted.fromStart&&await takeStart(tx,c,start=>'template' in start&&isDeepStrictEqual(start.template,wanted.template));
        return officeRequest(c,await fromTemplate(tx,c,o,{...wanted,metadata},null,filled,startKey?{startKey}:{}));
      });
    },
    async readOfficeDocument(c,id){
      if(office(c).role!=='manager')throw new EsignError('insufficient_scope');
      const {presentedBlobKey,presentedSha256}=await store.forAccount(c.accountId,tx=>document(tx,id));
      return streamBlob(c.accountId,presentedBlobKey,presentedSha256,LIMITS.presentedBytes,undefined,()=>store.forAccount(c.accountId,tx=>document(tx,id)));
    },
    getOfficeRequest: (c,id)=>store.forAccount(c.accountId,async tx=>{
      office(c);
      const r=await request(tx,c,id),{template,status}=r.request;
      const blanks=status==='draft'&&template?.values?(await tx.getTemplateVersion(template))?.blanks:undefined;
      return {...officeRequest(c,r),...(blanks?{blanks}:{})};
    }),
    listOfficeRequests: (c,q)=>store.forAccount(c.accountId,async tx=>{
      const person=office(c);
      const page=await tx.listStoredRequests(parse(ListRequestsQuerySchema,q),person.role==='manager'?null:person.id);
      return {data:page.data.map(r=>officeRequest(c,r)),nextCursor:page.nextCursor};
    }),
    openOfficePlacement: (c,id)=>store.forAccount(c.accountId,async tx=>{office(c);return officePlacement(tx,await request(tx,c,id));}),
    saveOfficePlacement: (c,id,input,o)=>store.forAccount(c.accountId,async tx=>{
      office(c);
      const {revision,placement:boxes}=parse(SavePlacementSchema,input);
      const r=await lock(tx,c,id);
      state(r.request.status==='draft');
      if(revision!==(r.placementRevision??0))throw new EsignError('placement_changed');
      await changePlacement(tx,r,boxes,{...actor(c,o),reason:'Office screens'});
      return officePlacement(tx,r);
    }),
    sendOfficeRequest: (c,id,input,o)=>store.forAccount(c.accountId,async tx=>{
      const person=office(c);
      const seen=parse(OfficeSendSchema,input);
      const r=await lock(tx,c,id);
      state(r.request.status==='draft');
      if(seen.documentSha256!==r.request.hashes.presented||seen.placementRevision!==(r.placementRevision??0))throw new EsignError('placement_changed');
      if(seen.remindEveryDays!==undefined)setReminders(r,seen.remindEveryDays);
      await send(tx,r,c,o,{confirmedBy:person.name});
      return officeRequest(c,r);
    }),
    replacePlacement: (c,id,p)=>store.forAccount(c.accountId,async tx=>changePlacement(tx,await lock(tx,c,id),p,c.person?{...actor(c,{ip:null,userAgent:null}),reason:'Office screens'}:{apiKeyId:c.apiKeyId,reason:'API key'})),
    sendRequest: (c,id,o)=>store.forAccount(c.accountId,async tx=>send(tx,await lock(tx,c,id),c,o)),
    resendRequest: async(c,id,o)=>{
      const result=await store.forAccount(c.accountId,async tx=>{
        const r=await lock(tx,c,id);
        if(await expireLocked(tx,r))return null;
        state(r.request.status==='in_progress');
        const last=(await tx.listEvidence(id)).filter(e=>e.type==='sent'||e.type==='resent').at(-1);
        if(last&&clock.now().getTime()-Date.parse(last.occurredAt)<LIMITS.resendWaitSeconds*1000)throw new EsignError('email_limit');
        const active=r.request.signers.filter(s=>s.status==='invited'||s.status==='viewed');
        await reserveEmails(tx,active);
        for(const s of active)await invite(tx,r,s);
        await evidence(tx,r,'resent',actor(c,o));
        await tx.updateRequest(r);
        return shown(r);
      });
      if(!result)throw new EsignError('invalid_state');
      return result;
    },
    changeReminders: async(c,id,everyDays)=>shown(await changeReminders(c,id,everyDays)),
    changeOfficeReminders: async(c,id,everyDays)=>{office(c);return officeRequest(c,await changeReminders(c,id,everyDays));},
    voidRequest: (c,id,reason,o,onlyDraft)=>store.forAccount(c.accountId,async tx=>{
      const r=await lock(tx,c,id);
      if(onlyDraft)state(r.request.status==='draft');
      if(await expireLocked(tx,r))return shown(r);
      state(r.request.status==='draft'||r.request.status==='in_progress');
      await terminate(tx,r,'voided',{...actor(c,o),reason:parse(VoidRequestSchema,{reason}).reason});
      return shown(r);
    }),
    listEvidence: (c,id)=>store.forAccount(c.accountId,async tx=>{await request(tx,c,id);const events=await tx.listEvidence(id);if(!events.length)throw new EsignError('not_found');return events;}),
    async readFile(c,id,file) {
      const checkRequest=()=>store.forAccount(c.accountId,tx=>request(tx,c,id));
      const r=await checkRequest();
      if(file==='original'||file==='presented'){
        const key=await store.forAccount(c.accountId,async tx=>documentKey(tx,await lock(tx,c,id),file==='presented'));
        return streamBlob(c.accountId,key,r.request.hashes[file],file==='presented'||r.request.template?.values?LIMITS.presentedBytes:LIMITS.documentBytes,undefined,checkRequest);
      }
      if(r.request.status!=='completed')throw new EsignError('not_ready');
      return signedFile(r,file,checkRequest);
    },
    async openFiles(id,t){
      const {r,s,expiresAt}=await filesLink(id,t);
      const files=await Promise.all((['sealed','certificate','proof'] as const).map(async file=>({file,size:(await signedFile(r,file,()=>filesLink(id,t))).size,sha256:required(r.request.hashes[file],'not_ready')})));
      return {title:r.request.title,senderName:r.request.senderName,signerName:s.name,completedAt:r.request.completedAt!,expiresAt,files,...(languageOf(s)?{language:s.language}:{})};
    },
    async readSignedFile(id,t,file){const {r}=await filesLink(id,t);return signedFile(r,parse(SignedFileSchema,file),()=>filesLink(id,t));},
    createPlacementSession: (c,id)=>store.forAccount(c.accountId,async tx=>{
      const r=await lock(tx,c,id);
      state(r.request.status==='draft');
      const t=randomBytes(32).toString('base64url');
      r.placementTokenHash=hash(t);
      r.placementTokenCreatedAt=now();
      r.placementTokenExpiresAt=after(LIMITS.placementIdleMinutes*60000);
      await tx.updateRequest(r);
      return {url:pageUrl(baseUrl,'place',id,t),expiresAt:r.placementTokenExpiresAt};
    }),
    async accountOfLink(page,id,t){
      if(page==='files')return (await filesLink(id,t)).r.accountId;
      if(page==='place')return link(id,t,page,async(_tx,r)=>r.accountId);
      const account=required(await store.system.findAccountForRequest(id),'link_invalid');
      const r=required(await store.forAccount(account,tx=>tx.getRequest(id)),'link_invalid');
      // The link that still shows the outcome, which is the newest one.
      if(!r.signerSecrets.some(sec=>matches(sec.outcomeTokenHash??null,t)))throw new EsignError('link_invalid');
      return account;
    },
    async signingOutcome(id,t){
      const account=required(await store.system.findAccountForRequest(id),'link_invalid');
      return store.forAccount(account,async tx=>{
        const lookup=(r:StoredRequest)=>required(r.signerSecrets.find(sec=>matches(sec.outcomeTokenHash??null,t)),'link_invalid');
        const initial=required(await tx.getRequest(id),'link_invalid');
        lookup(initial);
        const r=required(await tx.lockRequest(id),'link_invalid');
        const sec=lookup(r);
        await expireLocked(tx,r);
        const s=required(r.request.signers.find(person=>person.id===sec.signerId),'link_invalid');
        const ended=['completed','declined','voided','expired'].includes(r.request.status);
        const ending=ended?(await tx.listEvidence(id)).findLast(e=>e.type===r.request.status):undefined;
        return {title:r.request.title,senderName:r.request.senderName,signerName:s.name,signerStatus:s.status,signedAt:s.signedAt,declinedAt:s.declinedAt,
          requestStatus:r.request.status,endedAt:ending?.occurredAt??null,completionFailed:isCompletionFailed(r.request,ending),...(languageOf(s)?{language:s.language}:{})};
      });
    },
    openSigning: (id,t,o)=>link(id,t,'sign',async(tx,r,s)=>{
      await recordOpened(tx,r,s,o);
      const d=await document(tx,r.request.documentId);
      const renderedNames = new Map<string,string>();
      const formatName = (name:string) => {
        let rendered=renderedNames.get(name);
        if(rendered===undefined){rendered=pdf.formatName(name);renderedNames.set(name,rendered);}
        return rendered;
      };
      const printedDate=pdf.formatDate(await recordedTime(tx,r));
      const asks=asksSigners(r.request.placement),{inputs,initialsBoxes}=askedOf(r,s);
      const earlier=asks?earlierAnswers(r,s,await tx.listEvidence(r.request.id)):undefined;
      const before=(person:Signer)=>earlier?.given.find(each=>each.person.id===person.id)?.signature;
      return {title:r.request.title,senderName:r.request.senderName,message:r.request.message,signerName:s.name,
        addsSignaturePage:r.request.placement.mode==='signature_page',printedDate,
        signers:r.request.signers.map(person=>{const sig=secret(r,person).signature;return {name:person.name,order:person.order,status:person.status,signedAt:person.signedAt,signature:sig?{method:sig.method,typedName:sig.typedName}:null};}),
        documentSha256:d.presentedSha256,pages:d.pages,fields:r.request.placement.mode==='fields'?r.request.placement.fields.filter(f=>f.signerId===s.id).map(f=>({...f,...(f.type==='name'?{text:formatName(s.name)}:f.type==='date'?{text:printedDate}:{})})):[],
        otherFields:r.request.placement.mode==='fields'?r.request.placement.fields.filter(f=>f.signerId!==s.id).map(f=>{
          const person=required(r.request.signers.find(signer=>signer.id===f.signerId));
          const {id,signerId,...box}=f;
          const initials=f.type==='initials'?before(person)?.initials:undefined;
          return {...box,signerName:person.name,...(f.type==='name'?{text:formatName(person.name)}:initials!==undefined?{text:initials}:{})};
        }):[],
        ...(earlier?{inputs:inputs.map(({signerId:_signerId,...asked})=>asked),...(initialsBoxes.length?{initials:{proposal:pdf.proposeInitials(s.name)}}:{}),
          otherInputs:r.request.signers.filter(person=>person.id!==s.id).flatMap(person=>askedOf(r,person).inputs.map(({key,label,kind,boxes})=>{
            const answer=before(person)?.answers?.[key];
            return {signerName:person.name,label,kind,boxes,...(answer===undefined?{}:{answer})};
          })),
          earlierLines:earlier.given.flatMap(each=>pdf.layoutAnswers(each.inputs,each.initialsBoxes,{answers:each.signature.answers,initials:each.signature.initials},false).lines),
          earlierAnswersSha256:earlier.sha256}:{}),
        ...agreedView(s,asks),expiresAt:r.request.expiresAt!};
    },true),
    readSigningDocument: (id,t,o)=>readLinkDocument(id,t,o),
    // No event: the choice says nothing about what somebody agrees to, and nobody can fill the evidence with it.
    chooseLanguage:(id,t,input)=>link(id,t,'sign',async(tx,r,s)=>{
      const {language}=parse(ChooseLanguageSchema,input);
      if(language!==(s.language??ENGLISH)){keepLanguage(s,switchedOn(language,'language'));await tx.updateRequest(r);}
      return agreedView(s,asksSigners(r.request.placement));
    },true),
    accountLanguage:c=>store.forAccount(c.accountId,accountLanguage),
    saveAccountLanguage:(c,input)=>store.forAccount(c.accountId,async tx=>{
      const {language}=parse(SaveAccountLanguageSchema,input);
      await tx.saveAccountLanguage(switchedOn(language,'language')??null);
      return accountLanguage(tx);
    }),
    previewAnswers:(id,t,input)=>link(id,t,'sign',async(_tx,r,s)=>{
      const {inputs,initialsBoxes}=askedOf(r,s),{lines,issues}=pdf.layoutAnswers(inputs,initialsBoxes,parse(PreviewAnswersSchema,input),false);
      return {lines,issues};
    }),
    async submitSignature(id,t,input,o) {
      const checked=await link(id,t,'sign',async(tx,r,s)=>{
        if(s.status!=='viewed')throw new EsignError('document_not_opened');
        const parsed=parse(SubmitSignatureSchema,input),asks=asksSigners(r.request.placement);
        const reload=(path:string)=>new EsignError('invalid_request',{issues:[{path,message:'Reload the document before signing.'}]});
        // The words come from here and never from the browser. What counts is the language in which the button was pressed,
        // also when another window has changed the one that is stored.
        const language=parsed.consent.language===undefined?undefined:languages.get(parsed.consent.language);
        if(parsed.consent.language!==undefined&&parsed.consent.language!==ENGLISH&&!language)throw reload('consent.language');
        const consent=statementIn(language,asks?'answers':'ordinary',s.name);
        if(parsed.consent.version!==consent.version)throw reload('consent.version');
        const earlierAnswersSha256=asks?earlierAnswers(r,s,await tx.listEvidence(id)).sha256:undefined;
        if(parsed.earlierAnswersSha256!==earlierAnswersSha256)throw reload('earlierAnswersSha256');
        // Everything that can be refused is refused before the drawing is looked at.
        const {inputs,initialsBoxes}=askedOf(r,s),{answers,initials,issues}=pdf.layoutAnswers(inputs,initialsBoxes,{answers:parsed.answers,initials:parsed.initials},true);
        if(issues.length)throw new EsignError('invalid_request',{issues});
        const filledIn={...(initials===undefined?{}:{initials}),...(inputs.length?{answers}:{}),...(asks?{earlierAnswersSha256}:{})};
        const fold=(name:string)=>name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
        if(parsed.signature.method==='typed'&&fold(parsed.signature.typedName)!==fold(s.name)&&!parsed.signature.nameDifferenceAccepted)throw new EsignError('typed_name_differs');
        if(parsed.documentSha256!==r.request.hashes.presented) throw new EsignError('invalid_request',{issues:[{path:'documentSha256',message:'Reload the document before signing.'}]});
        const boxes=r.request.placement.mode==='fields'?r.request.placement.fields.filter(f=>f.signerId===s.id&&f.type==='signature'):[];
        return {parsed,filledIn,consent,difference:statementIn(language,'name',s.name),accountId:r.accountId,signerId:s.id,key:await documentKey(tx,r),boxes};
      });
      const sig=checked.parsed.signature;
      const png=sig.method==='drawn'?Buffer.from(sig.imagePng.split(',')[1]!,'base64'):null;
      if(sig.method==='typed') pdf.assertTypedSignature(sig.typedName,checked.boxes);
      else if(png) await pdf.assertSignatureImage(png);
      const imageKey=sig.method==='drawn'?checked.signerId+'-'+hash(sig.imagePng):null;
      await link(id,t,'sign',async(tx,r,s)=>{
        if(s.id!==checked.signerId||r.accountId!==checked.accountId) invalidLink();
        if(s.status!=='viewed')throw new EsignError('document_not_opened');
        if(checked.parsed.documentSha256!==r.request.hashes.presented||await documentKey(tx,r)!==checked.key) throw new EsignError('invalid_request',{issues:[{path:'documentSha256',message:'Reload the document before signing.'}]});
        const signedAt=await recordedTime(tx,r);
        if(checked.parsed.printedDate!==pdf.formatDate(signedAt))throw new EsignError('date_changed');
        if(png)await putRecordBlob(tx,imageKey!,png);
        const sec=secret(r,s);
        sec.signature={method:sig.method,typedName:sig.method==='typed'?sig.typedName:null,imageBlobKey:imageKey};
        sec.tokenHash=null;
        noReminder(sec);
        s.status='signed';
        // Later emails and pages follow the language in which the button was pressed.
        keepLanguage(s,checked.consent.language);
        const fold=(name:string)=>name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
        const differs=sig.method==='typed'&&fold(sig.typedName)!==fold(s.name),{version,language,english}=checked.difference;
        s.signedAt=await evidence(tx,r,'signed',{...o,occurredAt:signedAt,signerId:s.id,signature:{method:sig.method,typedName:sig.method==='typed'?sig.typedName:null,imageSha256:png?hash(png):null,nameDifferenceStatement:differs?checked.difference.text:null,
          ...(differs&&language&&english?{nameDifference:{version,language,english}}:{}),...checked.filledIn},statement:{...checked.consent,agreedBy:s.name}});
        await advance(tx,r);
        await event(tx,r,'request.signer_signed',s.signedAt,s.id);
        await tx.updateRequest(r);
      },true);
    },
    decline: (id,t,input,o)=>link(id,t,'sign',async(tx,r,s)=>{
      input=parse(DeclineSchema,input);
      s.status='declined';
      await terminate(tx,r,'declined',{...o,signerId:s.id,reason:input.reason??null});
    },true),
    openPlacement: (id,t)=>link(id,t,'place',refreshPlacement,true),
    keepPlacement: (id,t)=>link(id,t,'place',refreshPlacement,true),
    async readPlacementDocument(id,t){
      const {accountId,key,expected}=await link(id,t,'place',async(tx,r)=>({accountId:r.accountId,key:await documentKey(tx,r),expected:r.request.hashes.presented}));
      return streamBlob(accountId,key,expected,LIMITS.presentedBytes,()=>link(id,t,'place',async(tx,r)=>{await refreshPlacement(tx,r);},true),()=>link(id,t,'place',async()=>{}));
    },
    savePlacement: (id,t,input)=>link(id,t,'place',async(tx,r)=>{
      const {revision,placement}=parse(SavePlacementSchema,input);
      if(revision!==(r.placementRevision??0))throw new EsignError('placement_changed');
      await changePlacement(tx,r,placement,{reason:'Placement link'});return refreshPlacement(tx,r);
    },true),
    runInviteSigner: (j,signal,tries=1)=>worker(j,async()=>{
      signal?.throwIfAborted();
      const invitation=await store.forAccount(j.accountId,async tx=>{
        const r=await tx.getRequest(j.requestId);
        if(!r||r.request.status!=='in_progress')return null;
        const current=await tx.lockRequest(j.requestId);
        signal?.throwIfAborted();
        if(!current||current.request.status!=='in_progress')return null;
        if(await expireLocked(tx,current))return null;
        const s=current.request.signers.find(person=>person.id===j.signerId);
        if(!s)return null;
        const sec=secret(current,s);
        if(!sec.tokenHash||sec.linkGeneration!==j.linkGeneration||sec.sentGeneration>=j.linkGeneration)return null;
        if(!matches(sec.tokenHash,token(current,s.id,j.linkGeneration))){
          await invite(tx,current,s);
          await evidence(tx,current,'resent',{reason:'Link key changed',signerId:s.id});
          await tx.updateRequest(current);
          return null;
        }
        return {r:current,s};
      });
      if(!invitation)return;
      signal?.throwIfAborted();
      const pending=await store.forAccount(j.accountId,async tx=>{
        const current=await tx.lockRequest(j.requestId);
        signal?.throwIfAborted();
        const signer=current?.request.signers.find(person=>person.id===j.signerId);
        if(!current||!signer||current.request.status!=='in_progress'||current.request.expiresAt!<=now())return null;
        const sec=secret(current,signer);
        if(sec.linkGeneration!==j.linkGeneration||sec.sentGeneration>=j.linkGeneration||!matches(sec.tokenHash,token(current,signer.id,j.linkGeneration)))return null;
        const attemptedAt=await recordedTime(tx,current);
        signal?.throwIfAborted();
        sec.attemptedGeneration=Math.max(sec.attemptedGeneration??0,j.linkGeneration);
        sec.attemptedAt=attemptedAt;
        await tx.updateRequest(current);
        return {r:current,s:signer};
      });
      if(!pending)return;
      // Once committed, even cancellation before SMTP starts leaves an uncertain attempt.
      const {r,s}=pending;
      const url=pageUrl(baseUrl,'sign',r.request.id,token(r,s.id,j.linkGeneration),languageOf(s)?.code);
      let failure:MailDeliveryError|undefined;
      try {
        await mail(r,s,`${r.request.id}.${s.id}.${j.linkGeneration}`,
          invitationSubject(r,s),invitationText(r,s),url,undefined,signal,tries);
      } catch(error) { failure=mailDiagnostic(error); }
      await store.forAccount(j.accountId,async tx=>{
        const current=await tx.lockRequest(j.requestId);
        if(!current)return;
        const signer=current.request.signers.find(x=>x.id===j.signerId);
        if(!signer)return;
        const sec=secret(current,signer);
        const alreadyAccepted=sec.sentGeneration>=j.linkGeneration;
        if(!failure)sec.sentGeneration=Math.max(sec.sentGeneration,j.linkGeneration);
        if(await expireLocked(tx,current))return;
        if(current.request.status==='in_progress'&&sec.linkGeneration===j.linkGeneration&&!alreadyAccepted){
          if(failure){if(!signal?.aborted&&sec.tokenHash)await evidence(tx,current,'invite_failed',{signerId:s.id});}
          else {await evidence(tx,current,'invited',{signerId:s.id});planReminder(current,signer);}
        }
        await tx.updateRequest(current);
      });
      if(failure)throw failure.code||failure.responseCode?failure:new EsignError('unavailable');
    }),
    runRemindSigner: (j,signal)=>worker(j,async()=>{
      signal?.throwIfAborted();
      const due=await store.forAccount(j.accountId,async tx=>{
        const r=await tx.lockRequest(j.requestId),s=r?.request.signers.find(person=>person.id===j.signerId);
        signal?.throwIfAborted();
        if(!r||!s||r.request.status!=='in_progress'||r.request.expiresAt!<=now())return null;
        const sec=secret(r,s),reminder=sec.reminder;
        // Anything that changed since the job was made has changed one of these, so an old job and a second copy of it do nothing.
        if(!r.remindEveryDays||sec.linkGeneration!==j.linkGeneration||reminder?.nextAt!==j.dueAt||reminder.sent+1!==j.number)return null;
        const linkWorks=matches(sec.tokenHash,token(r,s.id,j.linkGeneration));
        if(!linkWorks)logger.warn('reminder_link_key_changed',{requestId:r.request.id});
        const wanted=linkWorks&&sec.sentGeneration>=sec.linkGeneration&&timeToRemind(r,now()),ready=wanted&&await roomForReminder(tx,s);
        if(wanted&&!ready)logger.warn('reminder_waits_for_email_allowance',{requestId:r.request.id});
        // Moved on before the email goes out. So whatever happens next, nobody gets this reminder twice on one day. The first one that fails is
        // tried again a day later, and any other after the usual days, because an email can arrive although the mail server seemed to fail.
        const firstFailure=reminder.tries===reminder.sent;
        if(ready)reminder.tries++;
        // Without room it waits for the allowance of the new day, and not for the same hour. Otherwise an account that uses its allowance up every morning would never remind anybody.
        planReminder(r,s,ready?(firstFailure?after(86400000):undefined):wanted?newAllowance():after(86400000));
        await tx.updateRequest(r);
        return ready?{r,s}:null;
      });
      if(!due)return;
      const {r,s}=due;
      try{
        await mail(r,s,`${r.request.id}.${s.id}.${j.linkGeneration}.r${j.number}`,sayTo(s)('email.reminder_subject',{subject:invitationSubject(r,s)}),
          invitationText(r,s).trimEnd()+'\n'+sayTo(s)('email.sign_until',{time:spokenTime(s,r.request.expiresAt!)})+'\n'+sayTo(s)('email.can_decline'),
          // Each try has a job of its own. After one that failed, the logo stays out of all later reminders to this person.
          pageUrl(baseUrl,'sign',r.request.id,token(r,s.id,j.linkGeneration),languageOf(s)?.code),undefined,signal,secret(r,s).reminder!.tries-secret(r,s).reminder!.sent);
      }catch(error){
        logger.warn('reminder_not_accepted',{requestId:r.request.id,error:mailDiagnostic(error)});
        return;
      }
      await store.forAccount(j.accountId,async tx=>{
        const current=await tx.lockRequest(j.requestId),signer=current?.request.signers.find(person=>person.id===j.signerId);
        if(!current||!signer||current.request.status!=='in_progress')return;
        const sec=secret(current,signer);
        if(sec.linkGeneration!==j.linkGeneration||!sec.reminder||sec.reminder.sent>=j.number)return;
        await evidence(tx,current,'reminded',{signerId:signer.id});
        sec.reminder.sent=j.number;
        planReminder(current,signer);
        await tx.updateRequest(current);
      });
    }),
    runNotifyOutcome: (j,signal,tries=1)=>worker(j,async()=>{
      signal?.throwIfAborted();
      const outcome=await store.forAccount(j.accountId,async tx=>{
        const r=await tx.lockRequest(j.requestId);
        signal?.throwIfAborted();
        if(!r)return null;
        const s=r.request.signers.find(s=>s.id===j.signerId);
        if(!s||s.status==='declined'||(r.request.status!=='completed'&&!contacted(secret(r,s))))return null;
        if(r.request.status==='completed'&&secret(r,s).filesTokenExpiresAt!>now()&&!matches(secret(r,s).filesTokenHash,filesToken(r,s))){
          const sec=secret(r,s);
          if(sec.filesTokenExpiresAt&&sec.filesTokenExpiresAt>now()){
            sec.filesTokenHash=hash(filesToken(r,s));
            await tx.updateRequest(r);
          }
        }
        const title=r.request.title;
        const ending=r.request.status==='voided'?(await tx.listEvidence(r.request.id)).findLast(e=>e.type==='voided'):undefined;
        const failedSealing=isCompletionFailed(r.request,ending);
        const wording={completed:'email.completed',declined:'email.declined',voided:failedSealing?'email.no_pdf':'email.cancelled',expired:'email.expired'};
        const status=r.request.status;
        if(status==='draft'||status==='in_progress'||status==='completing')return null;
        const messageId=outcomeId(r,s);
        if(secret(r,s).outcomeMessageId===messageId)return null;
        return {r,s,text:(say:Say)=>say(wording[status],{title,sender:r.request.senderName}),messageId};
      });
      if(outcome){
        const {text,messageId}=outcome;
        signal?.throwIfAborted();
        const pending=await store.forAccount(j.accountId,async tx=>{
          const current=await tx.getRequest(j.requestId);
          const signer=current?.request.signers.find(person=>person.id===j.signerId);
          if(!current||!signer||signer.status==='declined'||(current.request.status!=='completed'&&!contacted(secret(current,signer)))||
            outcomeId(current,signer)!==messageId||secret(current,signer).outcomeMessageId===messageId)return null;
          return {r:current,s:signer};
        });
        signal?.throwIfAborted();
        if(!pending)return;
        const {r,s}=pending,say=sayTo(s);
        const sec=secret(r,s);
        const completed=r.request.status==='completed';
        const linkAvailable=completed&&sec.filesTokenExpiresAt!>now();
        const url=linkAvailable&&matches(sec.filesTokenHash,filesToken(r,s))?pageUrl(baseUrl,'files',r.request.id,filesToken(r,s),languageOf(s)?.code):undefined;
        if(linkAvailable&&!url)throw new EsignError('unavailable');
        const body=completed?text(say)+' '+(linkAvailable?say('email.download_by',{time:sec.filesTokenExpiresAt!}):say('email.link_expired'))+
          '\n'+say('email.sealed_hash',{hash:r.request.hashes.sealed!})+'\n'+say('email.certificate_hash',{hash:r.request.hashes.certificate!}):text(say);
        await mail(r,s,messageId,say('email.outcome_subject'),body,url,say('email.download'),signal,tries);
        await store.forAccount(j.accountId,async tx=>{
          const current=await tx.lockRequest(j.requestId);
          const signer=current?.request.signers.find(person=>person.id===j.signerId);
          if(!current||!signer||outcomeId(current,signer)!==messageId||secret(current,signer).outcomeMessageId===messageId)return;
          secret(current,signer).outcomeMessageId=messageId;
          await tx.updateRequest(current);
        });
      }
    }),
    runFinalise: (j,signal)=>worker(j,async()=>{
      signal?.throwIfAborted();
      const snapshot=await store.forAccount(j.accountId,async tx=>{
        const r=await tx.getRequest(j.requestId);
        if(!r||r.request.status!=='completing')return null;
        return {r,events:await tx.listEvidence(r.request.id),key:await documentKey(tx,r),account:await tx.getAccount()};
      });
      if(!snapshot)return;
      signal?.throwIfAborted();
      pdfSigner?.assertValid(clock.now());
      const {r,events,key,account}=snapshot;
      const allSignedAt=r.request.signers.map(s=>s.signedAt!).sort().at(-1)!;
      const signers:SealSigner[]=await Promise.all(r.request.signers.map(async s=>{
        const sig=required(secret(r,s).signature);
        return {signerId:s.id,name:s.name,email:s.email,signedAt:s.signedAt!,ip:events.find(e=>e.type==='signed'&&e.signerId===s.id)?.ip??null,
          signature:sig.method==='typed'?{method:'typed',typedName:sig.typedName!}:{method:'drawn',imagePng:await readBlob(r.accountId,sig.imageBlobKey!,LIMITS.signatureImageChars)}};
      }));
      const bytes=await readVerifiedBlob(r.accountId,key,r.request.hashes.presented,true);
      signal?.throwIfAborted();
      const files=await pdf.seal({requestId:r.request.id,title:r.request.title,senderName:r.request.senderName,
        confirmedBy:required(senderStatement(events)).agreedBy,presented:bytes,presentedSha256:r.request.hashes.presented,originalSha256:r.request.hashes.original,
        placement:r.request.placement,signers,evidence:events,allSignedAt,account:{id:account.id,name:r.accountName??account.name}},
        pdfSigner&&{signer:pdfSigner,signedAt:now(),signal});
      signal?.throwIfAborted();
      if(hash(files.sealed)!==files.sealedSha256||hash(files.certificate)!==files.certificateSha256)throw new EsignError('internal_error');
      const sealedKey=r.request.id+'.'+hash(files.sealed)+'.sealed', certificateKey=r.request.id+'.'+hash(files.certificate)+'.certificate';
      const alreadyFinished=new Error('Already finished');
      try{await store.forAccount(j.accountId,async tx=>{
        const current=await tx.lockRequest(j.requestId);
        if(!current||current.request.status!=='completing')throw alreadyFinished;
        signal?.throwIfAborted();
        if(!isDeepStrictEqual(r.request,current.request)||
          !isDeepStrictEqual(r.signerSecrets.map(s=>[s.signerId,s.signature]),current.signerSecrets.map(s=>[s.signerId,s.signature]))||
          !isDeepStrictEqual(events,await tx.listEvidence(r.request.id))||
          key!==await documentKey(tx,current)) throw new EsignError('unavailable');
        signal?.throwIfAborted();
        await putRecordBlob(tx,sealedKey,files.sealed);
        signal?.throwIfAborted();
        await putRecordBlob(tx,certificateKey,files.certificate);
        signal?.throwIfAborted();
        current.sealedBlobKey=sealedKey;current.certificateBlobKey=certificateKey;
        current.request.hashes.sealed=files.sealedSha256;current.request.hashes.certificate=files.certificateSha256;
        const completionTime=now();
        const completedAt=await recordedTime(tx,current,completionTime);
        const filesExpiresAt=new Date(Date.parse(completionTime)+LIMITS.filesLinkDays*86400000).toISOString();
        const payload=Buffer.from(JSON.stringify(ProofPayloadSchema.parse({version:1,requestId:r.request.id,accountId:r.accountId,originalSha256:r.request.hashes.original,presentedSha256:r.request.hashes.presented,sealedSha256:files.sealedSha256,certificateSha256:files.certificateSha256,completedAt})));
        const active=required(proofSigner.keys().find(k=>k.status==='active'),'not_ready');
        current.proof=JSON.stringify(ProofSchema.parse({algorithm:'Ed25519',keyId:active.keyId,payload:payload.toString('base64url'),signature:proofSigner.sign(payload)}));
        current.request.hashes.proof=hash(current.proof);
        current.request.status='completed';current.request.completedAt=completedAt;current.request.problem=null;
        for(const s of current.request.signers){const sec=secret(current,s);sec.filesTokenHash=hash(filesToken(current,s));sec.filesTokenExpiresAt=filesExpiresAt;}
        const occurredAt=await evidence(tx,current,'completed',{occurredAt:completedAt,files:{sealedSha256:files.sealedSha256,certificateSha256:files.certificateSha256},
          ...(pdfSigner?{signingCertificate:pdfSigner.certificate}:{})});
        await event(tx,current,'request.completed',occurredAt);
        await notify(tx,current);
        await tx.updateRequest(current);
        signal?.throwIfAborted();
      });}catch(error){if(error!==alreadyFinished)throw error;}
    }),
    async recordCompletionFailed(j){
      await store.forAccount(j.accountId,async tx=>{
        const r=await tx.lockRequest(j.requestId);
        if(!r||r.request.status!=='completing'||r.request.problem==='completion_failed')return;
        r.request.problem='completion_failed';
        const occurredAt=await evidence(tx,r,'completion_failed',{reason:'Finalisation retries exhausted'});
        await event(tx,r,'request.completion_failed',occurredAt);
        await tx.updateRequest(r);
      });
    },
    async remindDue(limit){
      let count=0;
      for(const {accountId,requestId} of await store.system.listRemindersDue(now(),limit)){
        try{
          count+=await store.forAccount(accountId,async tx=>{
            const r=await tx.lockRequest(requestId),at=now();
            const due=r?.signerSecrets.filter(s=>s.reminder?.nextAt&&s.reminder.nextAt<=at)??[];
            for(const {signerId,linkGeneration,reminder} of due)
              await tx.enqueue({kind:'remind_signer',accountId,requestId,signerId,linkGeneration,number:reminder!.sent+1,dueAt:reminder!.nextAt!});
            return due.length;
          });
        }catch(error){logFailure(requestId,'remind_due',error);}
      }
      return count;
    },
    async expireDue(limit){
      let count=0;
      const failed=new Set<string>();
      while(count<limit){
        const due=await store.system.listExpired(now(),limit-count+failed.size);
        const pending=due.filter(r=>!failed.has(r.requestId));
        if(!pending.length)break;
        for(const {accountId,requestId} of pending){
          try {
            count+=await store.forAccount(accountId,async tx=>{
              const r=await tx.lockRequest(requestId);
              if(!r||r.request.status!=='in_progress'||r.request.expiresAt!>now())return 0;
              await terminate(tx,r,'expired');return 1;
            });
          } catch(error) {
            failed.add(requestId);
            logFailure(requestId,'expire_due',error);
          }
        }
      }
      return count;
    },
  };
}
