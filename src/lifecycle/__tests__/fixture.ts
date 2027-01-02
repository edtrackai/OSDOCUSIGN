import { createHash, generateKeyPairSync, sign as signProof, randomBytes } from 'node:crypto';
import { database } from '../../store/__tests__/database.js';
import { createSigningService, realIds } from '../index.js';
import { layoutAnswers, proposeInitials } from '../../pdf/blanks.js';
import type { Languages } from '../../languages/languages.js';
import type { CancellableMailer } from '../../mail/index.js';
import { EsignError, CreateSignatureRequestSchema, SENDER_CONFIRMATION, SIGNER_CONSENT_VERSION } from '../../contract/index.js';
import type { EmailMessage, PdfEngine, Caller, Job, BlobStore, Store } from '../../contract/index.js';
export const origin={ip:null,userAgent:null};
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export async function collect(file:import('../../contract/index.js').FileDownload){
  const chunks:Uint8Array[]=[];for await(const piece of file.pieces)chunks.push(piece);return Buffer.concat(chunks);
}
export async function fixture(accountStorageBytes?:number,accountEmailsPerDay?:number,mailer?:CancellableMailer,languages?:Languages) {
  const db=await database();
  const {store,blobs}=db;
  const caller:Caller={accountId:realIds.next('account'),apiKeyId:realIds.next('apiKey'),scopes:[]};
  const other:Caller={...caller,accountId:realIds.next('account')};
  for(const a of [caller,other])await store.system.insertAccount({id:a.accountId,name:'Account',createdAt:new Date().toISOString()});
  let instant=new Date('2026-01-01T00:00:00Z');
  const clock={now:()=>instant};
  const advance=(ms:number)=>{instant=new Date(instant.getTime()+ms);};
  const messages:EmailMessage[]=[];
  let mailFailure:Error|undefined;
  let sealFailure=false;
  let namePrinter=(name:string)=>name;
  let blockedSeal:(()=>Promise<void>)|undefined;
  let imageFailure=false;
  let blockedImage:(()=>Promise<void>)|undefined;
  let sealVersion=0;
  let blockedMail: (()=>Promise<void>)|undefined;
  let expiryFailure:string|undefined,evidenceFailure:string|undefined;
  const failures:Record<string,unknown>[]=[];
  const warnings:string[]=[];
  const warningFields:Record<string,unknown>[]=[];
  const faultStore:Store={...store,forAccount:(a,work)=>store.forAccount(a,tx=>work({...tx,async appendEvidence(id,event){
    if(event.type==='expired'&&id===expiryFailure)throw new Error('Expiry failed');
    if(event.type===evidenceFailure){evidenceFailure=undefined;throw new Error('Evidence failed');}
    await tx.appendEvidence(id,event);
  },async putRecordBlob(k:string,b:Uint8Array){
    if(blobFailure&&k.endsWith(blobFailure)){blobFailure=null;throw new Error('Storage failure');}
    await (tx as import('../../store/index.js').EmailAccountTx).putRecordBlob(k,b);
    if(afterBlobFailure&&k.endsWith(afterBlobFailure)){afterBlobFailure=null;throw new Error('Storage interruption');}
  }} as import('../../store/index.js').EmailAccountTx))};
  let blobFailure:string|null=null;
  let afterBlobFailure:string|null=null;
  const faultBlobs:BlobStore & Pick<typeof blobs,'putDocumentUpload'>={
    putDocumentUpload:(d,files,limit,answer)=>blobs.putDocumentUpload(d,files,limit,answer),
    get:(a,k,m)=>blobs.get(a,k,m),
    size:(a,k)=>blobs.size(a,k),
    readRange:(a,k,o,l)=>blobs.readRange(a,k,o,l),
    async put(a,k,b){
      if(blobFailure&&k.endsWith(blobFailure)){blobFailure=null;throw new Error('Storage failure');}
      await blobs.put(a,k,b);
      if(afterBlobFailure&&k.endsWith(afterBlobFailure)){afterBlobFailure=null;throw new Error('Storage interruption');}
    },
  };
  const pdf:PdfEngine={
    async inspect(bytes){return {sha256:digest(bytes),presented:bytes,presentedSha256:digest(bytes),pages:[{widthPt:600,heightPt:800}]};},
    assertPlacement(){},
    async redrawLogo(){throw new Error('Unexpected logo');},
    assertTypedSignature(){},
    formatName(name){return namePrinter(name);},
    canPrintName(name){return namePrinter(name)===name.normalize('NFC');},
    formatValue:text=>text,assertBlanks(){},assertValueFormats(){},async assertNoWordsCovered(){},layoutValues:(_blanks,values)=>({values,lines:[]}),layoutAnswers,proposeInitials,
    async fill(){throw new Error('Not used with this PDF engine');},
    formatDate(instant){return new Date(instant).toISOString().slice(0,10)+' UTC';},
    async assertSignatureImage(){if(blockedImage)await blockedImage();if(imageFailure)throw new EsignError('invalid_request');},
    async seal(input){
      if(blockedSeal)await blockedSeal();
      if(sealFailure){sealFailure=false;throw new Error('Sealing failure');}
      const sealed=Buffer.from(JSON.stringify({input,sealVersion}));
      const certificate=Buffer.from('Certificate '+digest(sealed));
      return {sealed,certificate,sealedSha256:digest(sealed),certificateSha256:digest(certificate)};
    },
  };
  const linkKey=randomBytes(32);
  const pair=generateKeyPairSync('ed25519');
  const raw=pair.publicKey.export({type:'spki',format:'der'}).subarray(-32);
  const proofSigner={sign:(payload:Uint8Array)=>signProof(null,payload,pair.privateKey).toString('base64url'),keys:()=>[{keyId:digest(raw).slice(0,16),algorithm:'Ed25519' as const,publicKey:raw.toString('base64url'),status:'active' as const}]};
  const service=createSigningService({store:faultStore,blobs:faultBlobs,pdf,clock,ids:realIds,linkKey,accountStorageBytes,accountEmailsPerDay,proofSigner,...(languages?{languages}:{}),baseUrl:'https://example.com',
    logger:{info(){},warn(message,fields){warnings.push(message);if(fields)warningFields.push(fields);},error(_message,fields){if(fields)failures.push(fields);}},mailer:mailer??{async send(m,signal){signal?.throwIfAborted();messages.push(m);if(blockedMail)await blockedMail();if(mailFailure){const failure=mailFailure;mailFailure=undefined;throw failure;}}}});
  const doc=await service.uploadDocument(caller,{filename:'document.pdf',bytes:Buffer.from('PDF')});
  const create=(orders:number[],send=true,tx?:import('../../contract/index.js').AccountTx,text?:{title?:string;senderName?:string;message?:string;remindEveryDays?:number|null;expiresInDays?:number})=>service.createRequest(caller,CreateSignatureRequestSchema.parse({
    documentId:doc.id,title:'Agreement <&>',senderName:'Sender',signers:orders.map((order,i)=>({order,key:'signer'+i,name:'Signer '+i,email:`signer${i}@example.com`})),
    senderConfirmation:{version:SENDER_CONFIRMATION.version,accepted:true,confirmedBy:'Sender'},send,...text,
  }),origin,tx);
  const token=(index:number)=>new URLSearchParams(new URL(messages[index]!.text.split('\n').at(-1)!).hash.slice(1)).get('t')!;
  const invite=async()=>{
    const claimed=await store.system.claimJobs(100,60);
    for(const j of claimed){if(j.job.kind==='invite_signer')await service.runInviteSigner(j.job);await store.system.completeClaim(j.id,j.attempt);}
  };
  const open=async(id:string,t:string)=>{const view=await service.openSigning(id,t,origin);await collect(await service.readSigningDocument(id,t,origin));return view;};
  const sign=async(id:string,t:string)=>{const view=await open(id,t);return service.submitSignature(id,t,{signature:{method:'typed',typedName:view.signerName},consent:{version:SIGNER_CONSENT_VERSION,accepted:true},documentSha256:doc.sha256,printedDate:view.printedDate},origin);};
  const finalise=(id:string)=>service.runFinalise({kind:'finalise_request',accountId:caller.accountId,requestId:id});
  return {db,service,caller,other,doc,linkKey,create,token,invite,sign,open,finalise,messages,advance,failures,warnings,warningFields,proofSigner,
    setNamePrinter:(fn:(name:string)=>string)=>{namePrinter=fn;},rejectImage:()=>{imageFailure=true;},blockImage:(fn?:()=>Promise<void>)=>{blockedImage=fn;},upgradeSeal:()=>{sealVersion++;},failExpiry:(id:string)=>{expiryFailure=id;},failEvidence:(type:string)=>{evidenceFailure=type;},blockMail:(fn?:()=>Promise<void>)=>{blockedMail=fn;},
    failMail:(error=new Error('Mail failed'))=>{mailFailure=error;},failSeal:()=>{sealFailure=true;},blockSeal:(fn?:()=>Promise<void>)=>{blockedSeal=fn;},failBlob:(suffix:string)=>{blobFailure=suffix;},failAfterBlob:(suffix:string)=>{afterBlobFailure=suffix;},
    claim:async()=> (await store.system.claimJobs(100,60)).map(j=>j.job).filter((j):j is Extract<Job,{kind:'invite_signer'}>=>j.kind==='invite_signer'),
  };
}
