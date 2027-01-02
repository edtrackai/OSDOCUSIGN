import { drawPng } from '../../pdf/png-fixtures.js';
import { createHmac,randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { z } from 'zod';
import { API_ROUTES,LINK_ROUTES,SYSTEM_ROUTES,SENDER_CONFIRMATION,SIGNER_CONSENT_VERSION } from '../../contract/index.js';
import { integration,until } from '../../__tests__/integration-fixture.js';
import { databaseUrl } from '../../store/__tests__/database.js';

it.skipIf(!databaseUrl)('all explicit API and link operations have real success responses described by OpenAPI',async()=>{
  const f=await integration();
  try{
    const service=await f.start();
    const {apiKey}=await f.account(service);
    const base=f.config.baseUrl;
    const doc=await (await fetch(base+'/openapi.json')).json() as any;
    const exercised=new Set<string>();
    const routes={...API_ROUTES,...LINK_ROUTES};
    async function call(name:keyof typeof routes,params:Record<string,string>={},body?:unknown,token=apiKey){
      const route=routes[name];
      const path=route.path.replace(/:(\w+)/g,(_,key:string)=>params[key]!);
      const operation=doc.paths[route.path.replace(/:(\w+)/g,'{$1}')][route.method.toLowerCase()];
      const headers:Record<string,string>={authorization:'Bearer '+token};
      if('idempotent' in route)headers['idempotency-key']=randomUUID();
      if(body!==undefined)headers['content-type']=name==='uploadDocument'?'application/pdf':name==='saveLogo'?'image/png':'application/json';
      const response=await fetch(base+path,{method:route.method,headers,
        body:body===undefined?undefined:name==='uploadDocument'||name==='saveLogo'?Buffer.from(body as Uint8Array):JSON.stringify(body)});
      expect(response.status,name).toBe(route.status);
      const declared=operation.responses[response.status];
      expect(declared,name).toBeDefined();
      exercised.add(name);
      if(response.status===204){expect(await response.text()).toBe('');return null;}
      const contentType=response.headers.get('content-type')!.split(';')[0]!;
      expect(declared.content[contentType],name).toBeDefined();
      if(contentType==='application/pdf'||contentType==='image/png')return new Uint8Array(await response.arrayBuffer());
      const json=await response.json();
      const validator=z.fromJSONSchema(declared.content[contentType].schema);
      expect(validator.safeParse(json).success,name).toBe(true);
      return json as any;
    }
    const product=await service.keys.createAccount('Product');
    const productKey=await service.keys.createKey({accountId:product.id,label:'Product',scopes:['accounts:manage'],expiresAt:null});
    await call('saveAccount',{accountReference:'customer-1'},{name:'Customer Ltd'},productKey.plaintext);
    const document=await call('uploadDocument',{},f.bytes);
    expect(await call('saveAccountLanguage',{},{language:'en-GB'})).toEqual({language:'en-GB',available:['en-GB']});
    expect(await call('getAccountLanguage')).toEqual({language:'en-GB',available:['en-GB']});
    await call('saveLook',{},{accentColor:'#FFD400'});
    await call('saveLogo',{},drawPng(50,20,x=>[x,0,0,255]));
    expect(await call('getLook')).toEqual({accentColor:'#ffd400',logo:{width:50,height:20},changedAt:expect.any(String),changedByApiKeyId:expect.any(String)});
    await call('getDocument',{documentId:document.id});
    const content={name:'Lease',documentId:document.id,title:'Lease',roles:[{key:'tenant',label:'Tenant',order:1}],
      placement:{mode:'fields',fields:[{signer:'tenant',type:'signature',page:1,x:40,y:60,width:160,height:50}]}};
    const template=await call('createTemplate',{},{...content,reference:'lease'});
    const t={templateId:template.id};
    await call('saveTemplate',t,{...content,baseVersion:1,message:'Please sign'});
    await call('listTemplates');
    await call('getTemplate',t);
    await call('archiveTemplate',t);
    await call('restoreTemplate',t);
    await call('createRequestFromTemplate',{},{template:{reference:'lease'},people:[{role:'tenant',name:'Tess',email:'tess@example.com'}],senderName:'Sender',
      senderConfirmation:{version:SENDER_CONFIRMATION.version,accepted:true,confirmedBy:'Sender'},send:false});
    const input={documentId:document.id,title:'Agreement',senderName:'Sender',
      signers:[{key:'one',name:'Signer',order:1,email:'signer@example.com'}],
      senderConfirmation:{version:SENDER_CONFIRMATION.version,accepted:true,confirmedBy:'Sender'},send:false};
    const r=await call('createRequest',{},input);
    const p={requestId:r.id};
    await call('listRequests');
    await call('getRequest',p);
    await call('replacePlacement',p,{placement:{mode:'signature_page'}});
    const link=new URL((await call('createPlacementSession',p)).url);
    const placementToken=new URLSearchParams(link.hash.slice(1)).get('t')!;
    const placementView=await call('openPlacement',p,undefined,placementToken);
    await call('readPlacementDocument',p,undefined,placementToken);
    await call('placementLogo',p,undefined,placementToken);
    await call('savePlacement',p,{revision:placementView.revision,placement:{mode:'signature_page'}},placementToken);
    await call('keepPlacement',p,undefined,placementToken);
    await call('sendRequest',p);
    // The resend cooldown is tested separately by lifecycle tests.
    const resend=await fetch(base+'/v1/signature-requests/'+r.id+'/resend',{method:'POST',headers:{authorization:'Bearer '+apiKey}});
    expect(resend.status).toBe(429);
    expect(doc.paths['/v1/signature-requests/{requestId}/resend'].post.responses[429]).toBeDefined();
    exercised.add('resendRequest');
    const signingToken=createHmac('sha256',f.config.linkKey).update(r.id+'.'+r.signers[0].id+'.1').digest('base64url');
    const view=await call('openSigning',p,undefined,signingToken);
    await call('readSigningDocument',p,undefined,signingToken);
    await call('previewAnswers',p,{},signingToken);
    await call('chooseLanguage',p,{language:'en-GB'},signingToken);
    await call('submitSignature',p,{signature:{method:'typed',typedName:'Signer'},consent:{version:SIGNER_CONSENT_VERSION,accepted:true},documentSha256:view.documentSha256,printedDate:view.printedDate},signingToken);
    await until(async()=>{const value=await call('getRequest',p);return value.status==='completed'?value:undefined;});
    // After signing, the same page shows what was recorded.
    expect((await call('signingOutcome',p,undefined,signingToken)).look.logo).toEqual({width:50,height:20});
    await call('signingLogo',p,undefined,signingToken);
    for(const file of ['original','presented','sealed','certificate','proof'])await call('readFile',{...p,file});
    const filesToken=createHmac('sha256',f.config.linkKey).update(r.id+'.'+r.signers[0].id+'.files').digest('base64url');
    await call('openFiles',p,undefined,filesToken);
    await call('filesLogo',p,undefined,filesToken);
    await call('deleteLogo');
    for(const file of ['sealed','certificate','proof'])await call('readSignedFile',{...p,file},undefined,filesToken);
    await call('listEvidence',p);
    const decline=await call('createRequest',{}, {...input,send:true});
    const declineToken=createHmac('sha256',f.config.linkKey).update(decline.id+'.'+decline.signers[0].id+'.1').digest('base64url');
    await call('decline',{requestId:decline.id},{reason:'Test decline'},declineToken);
    const draft=await call('createRequest',{},input);
    await call('changeReminders',{requestId:draft.id},{everyDays:3});
    await call('voidRequest',{requestId:draft.id},{reason:'Test cancellation'});
    const opened=await call('createOfficeSession',{},{person:{id:'user-1',name:'Office user',email:'office@example.com'}});
    expect(new URL(opened.url).pathname).toBe('/office');
    expect(await call('confirmOfficeSessions',{},{personId:'user-1'})).toEqual({confirmed:0});
    expect(await call('endOfficeSessions',{},{personId:'user-1'})).toEqual({ended:1});
    const endpoint=await call('createWebhookEndpoint',{}, {url:'https://example.com/hook',events:['request.completed']});
    await call('listWebhookEndpoints');
    await call('rotateWebhookSecret',{endpointId:endpoint.id});
    await call('rotateWebhookSecret',{endpointId:endpoint.id},{revokePrevious:true});
    await call('deleteWebhookEndpoint',{endpointId:endpoint.id});
    expect(exercised).toEqual(new Set(Object.keys(routes)));
    for(const [name,path] of Object.entries(SYSTEM_ROUTES)){
      const response=await fetch(base+path);
      expect(response.status,name).toBe(200);
      expect(doc.paths[path].get.responses[response.status]).toBeDefined();
      await response.json();
    }
  }finally{await f.close();}
},45_000);
