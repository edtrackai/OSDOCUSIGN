import { expect,test } from 'vitest';
import pg from 'pg';
import { integration } from '../../__tests__/integration-fixture.js';
import { API_ROUTES, type ApiRouteName, type ApiScope, RequestStatusSchema, RequestFileSchema, SENDER_CONFIRMATION } from '../../contract/index.js';
import { databaseUrl } from '../../store/__tests__/database.js';
import { accessFixture,request,refusal,sameRefusal,nonexistent,fileMatches,type Tenant } from './access-fixture.js';

type Case = {path:(a:Tenant)=>string;body?:(a:Tenant)=>unknown;file?:true;idempotent?:true};
const requestPath=(id:string)=>'/v1/signature-requests/'+id;
const templatePath=(id:string)=>'/v1/templates/'+id;
const endpointPath=(id:string)=>'/v1/webhook-endpoints/'+id;
const cases={
  uploadDocument:{path:()=>'/v1/documents?filename=scoped.pdf',body:()=>new Uint8Array(),idempotent:true},
  getDocument:{path:a=>'/v1/documents/'+a.document.id},
  createRequest:{path:()=>'/v1/signature-requests',body:a=>a.input('scoped'),idempotent:true},
  listRequests:{path:()=>'/v1/signature-requests'},
  getRequest:{path:a=>requestPath(a.finished.id)},
  replacePlacement:{path:a=>requestPath(a.draft.id)+'/placement',body:()=>({placement:{mode:'signature_page'}})},
  createPlacementSession:{path:a=>requestPath(a.draft.id)+'/placement-session'},
  sendRequest:{path:a=>requestPath(a.sendDraft.id)+'/send'},
  resendRequest:{path:a=>requestPath(a.active.id)+'/resend'},
  changeReminders:{path:a=>requestPath(a.active.id)+'/reminders',body:()=>({everyDays:3})},
  voidRequest:{path:a=>requestPath(a.voidDraft.id)+'/void',body:()=>({reason:'Fixture cancellation'})},
  listEvidence:{path:a=>requestPath(a.finished.id)+'/evidence'},
  readFile:{path:a=>requestPath(a.finished.id)+'/files/sealed',file:true},
  createTemplate:{path:()=>'/v1/templates',body:a=>a.templateInput('Made here'),idempotent:true},
  listTemplates:{path:()=>'/v1/templates'},
  getTemplate:{path:a=>templatePath(a.template.id)},
  saveTemplate:{path:a=>templatePath(a.template.id)+'/versions',body:a=>({...a.templateInput('Changed'),baseVersion:1}),idempotent:true},
  archiveTemplate:{path:a=>templatePath(a.template.id)+'/archive'},
  restoreTemplate:{path:a=>templatePath(a.template.id)+'/restore'},
  createRequestFromTemplate:{path:()=>'/v1/signature-requests/from-template',body:a=>a.fromTemplate({id:a.template.id}),idempotent:true},
  saveAccount:{path:()=>'/v1/accounts/customer-1',body:a=>({name:'Customer of '+a.accountId})},
  getAccountLanguage:{path:()=>'/v1/account/language'},
  saveAccountLanguage:{path:()=>'/v1/account/language',body:()=>({language:'en-GB'})},
  getLook:{path:()=>'/v1/account/look'},
  saveLook:{path:()=>'/v1/account/look',body:a=>({accentColor:a.accentColor})},
  saveLogo:{path:()=>'/v1/account/look/logo',body:a=>a.logo},
  // The links are tested with logos in another file.
  deleteLogo:{path:()=>'/v1/account/look/logo'},
  createOfficeSession:{path:()=>'/v1/office-sessions',body:a=>({person:{id:'user-1',name:'Office user',email:a.accountId.slice(0,10)+'@example.com'}})},
  confirmOfficeSessions:{path:()=>'/v1/office-sessions/confirm',body:()=>({personId:'user-1'})},
  endOfficeSessions:{path:()=>'/v1/office-sessions/end',body:()=>({personId:'user-1'})},
  createWebhookEndpoint:{path:()=>'/v1/webhook-endpoints',body:a=>({url:'https://example.com/scoped-'+a.accountId,events:['request.completed']})},
  listWebhookEndpoints:{path:()=>'/v1/webhook-endpoints'},
  rotateWebhookSecret:{path:a=>endpointPath(a.endpoint.id)+'/rotate-secret',body:()=>({revokePrevious:true})},
  deleteWebhookEndpoint:{path:a=>endpointPath(a.endpoint.id)},
} satisfies Record<ApiRouteName,Case>;
test.skipIf(!databaseUrl)('every API route enforces account and scope boundaries including body, cursor and replay keys',async()=>{
  expect(Object.keys(cases).sort()).toEqual(Object.keys(API_ROUTES).sort());
  const t=await accessFixture();const {a,b,f}=t;
  try{
    const base=f.config.baseUrl;
    for(const tenant of [a,b]){
      const list=await tenant.client.listRequests('?limit=100');
      expect(new Set(list.data.map(r=>r.status))).toEqual(new Set(RequestStatusSchema.options));
      expect(list.data.map(r=>r.id).sort()).toEqual([tenant.draft,tenant.sendDraft,tenant.voidDraft,tenant.active,tenant.declined,tenant.terminalDeclined,tenant.finished,tenant.expired,tenant.completing,tenant.voided].map(r=>r.id).sort());
    }
    // A deleted endpoint cannot serve as a foreign-existing fixture for a later rotation.
    const routeNames=(Object.keys(API_ROUTES) as ApiRouteName[]).sort((x,y)=>Number(x==='deleteWebhookEndpoint')-Number(y==='deleteWebhookEndpoint'));
    for(const kind of routeNames){
      const route=API_ROUTES[kind],c:Case=cases[kind];
      for(const [mine,other] of [[a,b],[b,a]] as const){
        const path=c.path(mine),body=kind==='uploadDocument'?f.bytes:c.body?.(mine);
        const wrongScope=Object.keys(mine.keys).find(scope=>scope!==route.scope) as ApiScope;
        const denied=await request(base,route.method,path,mine.keys[wrongScope],body,'scope-denied-'+kind);
        expect((await refusal(denied,403)).code,kind).toBe('insufficient_scope');
        if(c.path(mine)!==c.path(other)){
          const foreign=c.path(other),missing=foreign.replace(/(?:doc|req|whe|tpl)_[a-z0-9]{26}/,id=>nonexistent(id));
          expect(missing).not.toBe(foreign);
          const key=c.idempotent&&'foreign-'+kind;
          await sameRefusal(await request(base,route.method,foreign,mine.keys[route.scope],body,key),
            await request(base,route.method,missing,mine.keys[route.scope],body,key));
        }
        if(kind==='createRequest'){
          await sameRefusal(await request(base,route.method,path,mine.keys[route.scope],other.input('foreign-body'),'foreign-body'),
            await request(base,route.method,path,mine.keys[route.scope],{...mine.input('missing-body'),documentId:nonexistent(other.document.id)},'missing-body'));
        }
        if(kind==='createRequestFromTemplate')for(const [theirs,nobodys] of [[{id:other.template.id},{id:nonexistent(other.template.id)}],[{reference:other.template.reference!},{reference:'missing'}],[{id:mine.template.id,version:99},{id:mine.template.id,version:98}]])
          await sameRefusal(await request(base,route.method,path,mine.keys[route.scope],mine.fromTemplate(theirs!),'foreign-'+JSON.stringify(theirs)),
            await request(base,route.method,path,mine.keys[route.scope],mine.fromTemplate(nobodys!),'missing-'+JSON.stringify(nobodys)));
        if(kind==='createTemplate')await sameRefusal(await request(base,route.method,path,mine.keys[route.scope],other.templateInput('foreign'),'foreign-document'),
          await request(base,route.method,path,mine.keys[route.scope],{...mine.templateInput('missing'),documentId:nonexistent(other.document.id)},'missing-document'));
        if(kind==='getRequest'){
          for(const record of [mine.draft,mine.sendDraft,mine.voidDraft,mine.active,mine.declined,mine.terminalDeclined,mine.expired,mine.completing,mine.voided]){
            const owned=await request(base,'GET',requestPath(record.id),mine.keys[route.scope]);
            expect(owned.status).toBe(200);expect((await owned.json()).id).toBe(record.id);
            await sameRefusal(await request(base,'GET',requestPath(record.id),other.keys[route.scope]),await request(base,'GET',requestPath(nonexistent(record.id)),other.keys[route.scope]));
          }
        }
        if(kind==='readFile'){
          for(const file of RequestFileSchema.options.filter(file=>file!=='sealed')){
            const filePath=(id:string)=>requestPath(id)+'/files/'+file;
            await fileMatches(await request(base,'GET',filePath(mine.finished.id),mine.keys[route.scope]),mine.finished,file);
            await sameRefusal(await request(base,'GET',filePath(other.finished.id),mine.keys[route.scope]),await request(base,'GET',filePath(nonexistent(other.finished.id)),mine.keys[route.scope]));
          }
        }

      }
      const answers=[];
      for(const mine of [a,b]){
        const path=c.path(mine),body=kind==='uploadDocument'?f.bytes:c.body?.(mine);
        if(kind==='resendRequest')await t.admin.query("UPDATE esign.evidence SET data=jsonb_set(data,'{occurredAt}',to_jsonb($2::text)) WHERE request_id=$1 AND data->>'type'='sent'",[mine.active.id,new Date(Date.now()-120000).toISOString()]);
        const good=await request(base,route.method,path,mine.keys[route.scope],body,c.idempotent?'scoped-'+kind:undefined);
        expect(good.status,kind).toBe(route.status);
        if(c.file){await fileMatches(good,mine.finished,'sealed');continue;}
        if(route.status===204){expect(await good.text()).toBe('');continue;}
        const answer=await good.json();
        if(kind==='getDocument')expect(answer.id).toBe(mine.document.id);
        if(kind==='getTemplate')expect(answer).toEqual(mine.template);
        if(kind==='listTemplates')expect(answer.map((t:{reference:string|null})=>t.reference).filter(Boolean)).toEqual([mine.template.reference]);
        if(kind==='getRequest')expect(answer.id).toBe(mine.finished.id);
        if(kind==='listRequests')expect(answer.data.every((r:{title:string})=>r.title.startsWith(mine===a?'alpha':'beta'))).toBe(true);
        if(kind==='listWebhookEndpoints')expect(answer.every((e:{id:string})=>e.id!==(mine===a?b:a).endpoint.id)).toBe(true);
        if(['getLook','saveLook','saveLogo'].includes(kind))expect(answer).toEqual({accentColor:mine.accentColor,logo:mine.logoSize,changedAt:expect.any(String),changedByApiKeyId:expect.any(String)});
        if(kind==='listEvidence')expect(answer.every((e:{documentSha256:string})=>e.documentSha256===mine.document.presentedSha256)).toBe(true);
        if(c.idempotent){
          answers.push(answer);
          expect(await (await request(base,route.method,path,mine.keys[route.scope],body,'scoped-'+kind)).json()).toEqual(answer);
        }
      }
      if(c.idempotent)expect(answers[0].id).not.toBe(answers[1].id);
    }
  }finally{await t.close();}
},55_000);


test.skipIf(!databaseUrl)('issued cursors stay account-bound after their record is deleted',async()=>{
  const f=await integration();
  const admin=new pg.Client({connectionString:f.db.adminUrl});
  try{
    const service=await f.start(false);
    await admin.connect();
    async function tenant(label:string){
      const account=await f.account(service);
      const document=await account.client.uploadPdf(f.bytes,label+'.pdf');
      const records=[];
      for(let n=0;n<3;n++)records.push(await account.client.createRequest({
        documentId:document.id,title:label+' '+n,senderName:'Sender',send:false,
        signers:[{key:'one',name:'Signer',email:label+'@example.com',order:1}],
        senderConfirmation:{version:SENDER_CONFIRMATION.version,accepted:true,confirmedBy:'Sender'},
      }));
      return {...account,records};
    }
    const first=await tenant('alpha'),second=await tenant('beta');
    for(const [mine,other] of [[first,second],[second,first]] as const){
      const foreignPage=await other.client.listRequests('?limit=1');
      expect(foreignPage.nextCursor).toBeTruthy();
      const foreign=foreignPage.nextCursor!;
      const invented=foreign.startsWith('req_')?nonexistent(foreign):foreign.slice(0,-1)+(foreign.endsWith('a')?'b':'a');
      const page=await mine.client.listRequests('?limit=1');
      const removed=page.data[0]!;
      expect(page.nextCursor).toBeTruthy();
      const ownIds=new Set(mine.records.map(record=>record.id));
      const read=async(cursor:string,owned=false)=>{
        const reply=await request(f.config.baseUrl,'GET','/v1/signature-requests?cursor='+encodeURIComponent(cursor),mine.apiKey);
        if(owned)expect(reply.status).toBe(200);
        if(reply.status!==200){
          expect(reply.status).toBe(400);
          const error=await refusal(reply,400);
          expect(error).toMatchObject({code:'invalid_request'});
          return {status:reply.status,error};
        }
        const result=await reply.json();
        expect(result.data.every((record:{id:string})=>ownIds.has(record.id))).toBe(true);
        return {status:reply.status,result};
      };
      const refused=await read(foreign);
      expect(refused.status).toBe(400);
      expect(refused).toEqual(await read(invented));
      expect((await read(page.nextCursor!,true)).result?.data.length).toBeGreaterThan(0);
      await admin.query('DELETE FROM esign.evidence WHERE account_id=$1 AND request_id=$2',[mine.accountId,removed.id]);
      expect((await admin.query('DELETE FROM esign.requests WHERE account_id=$1 AND id=$2',[mine.accountId,removed.id])).rowCount).toBe(1);
      ownIds.delete(removed.id);
      await read(page.nextCursor!,true);
    }
  }finally{await admin.end();await f.close();}
},30_000);
