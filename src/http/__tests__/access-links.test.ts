import { expect,test } from 'vitest';
import { LINK_ROUTES, SIGNER_CONSENT_VERSION, SignedFileSchema, type LinkRouteName } from '../../contract/index.js';
import { databaseUrl } from '../../store/__tests__/database.js';
import { accessFixture,request,token,sameRefusal,nonexistent,fileMatches,type Tenant } from './access-fixture.js';

type LinkCase={id:(a:Tenant)=>string;link:(a:Tenant)=>string;kind:'sign'|'place'|'files';body?:(a:Tenant)=>unknown;file?:boolean};
const cases={
  signingOutcome:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign'},
  signingLogo:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign'},
  openSigning:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign'},
  readSigningDocument:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign',file:true},
  chooseLanguage:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign',body:()=>({language:'en-GB'})},
  submitSignature:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign',body:a=>({signature:{method:'typed',typedName:a.active.signers[0]!.name},consent:{version:SIGNER_CONSENT_VERSION,accepted:true},documentSha256:a.document.presentedSha256,printedDate:new Date().toISOString().slice(0,10)+' UTC'})},
  previewAnswers:{id:a=>a.active.id,link:a=>a.activeLink,kind:'sign',body:()=>({})},
  decline:{id:a=>a.declined.id,link:a=>a.declineLink,kind:'sign',body:()=>({reason:'Fixture decline'})},
  placementLogo:{id:a=>a.draft.id,link:a=>a.placement.url,kind:'place'},
  openPlacement:{id:a=>a.draft.id,link:a=>a.placement.url,kind:'place'},
  readPlacementDocument:{id:a=>a.draft.id,link:a=>a.placement.url,kind:'place',file:true},
  savePlacement:{id:a=>a.draft.id,link:a=>a.placement.url,kind:'place',body:()=>({revision:0,placement:{mode:'signature_page'}})},
  keepPlacement:{id:a=>a.draft.id,link:a=>a.placement.url,kind:'place'},
  filesLogo:{id:a=>a.finished.id,link:a=>a.files[0]!,kind:'files'},
  openFiles:{id:a=>a.finished.id,link:a=>a.files[0]!,kind:'files'},
  readSignedFile:{id:a=>a.finished.id,link:a=>a.files[0]!,kind:'files',file:true},
} satisfies Record<LinkRouteName,LinkCase>;

test.skipIf(!databaseUrl)('every link route restricts tokens to the correct request, kind and person',async()=>{
  expect(Object.keys(cases).sort()).toEqual(Object.keys(LINK_ROUTES).sort());
  const t=await accessFixture();const {a,b,f}=t;
  try{
    const base=f.config.baseUrl;
    // All exclusions precede mutations so every foreign or wrong-purpose link is still live.
    for(const [name,route] of Object.entries(LINK_ROUTES)){
      const c:LinkCase=cases[name as LinkRouteName];
      const path=(id:string)=>route.path.replace(':requestId',id).replace(':file','sealed');
      // Access tests are independent of the separate rate-limit tests.
      await t.admin.query('DELETE FROM esign.rate_limits');
      for(const [mine,other] of [[a,b],[b,a]] as const){
        const ownToken=token(c.link(mine)),foreign=token(c.link(other)),body=c.body?.(mine);
        const missing=()=>request(base,route.method,path(nonexistent(c.id(mine))),ownToken,body);
        await sameRefusal(await request(base,route.method,path(c.id(mine)),foreign,body),await missing());
        await sameRefusal(await request(base,route.method,path(c.id(other)),ownToken,body),await missing());
        const localDifferent=token(c.id(mine)===mine.declined.id?mine.activeLink:mine.declineLink);
        await sameRefusal(await request(base,route.method,path(c.id(mine)),localDifferent,body),await missing());
        const otherKinds=[['sign',mine.activeLink],['place',mine.placement.url],['files',mine.files[0]!]] as const;
        for(const [purpose,link] of otherKinds)if(purpose!==c.kind)await sameRefusal(await request(base,route.method,path(c.id(mine)),token(link),body),await missing());
      }
    }
    for(const mine of [a,b]){
      await t.admin.query('DELETE FROM esign.rate_limits');
      for(const [name,route] of Object.entries(LINK_ROUTES)){
        const kind=name as LinkRouteName,c:LinkCase=cases[kind];
        const path=route.path.replace(':requestId',c.id(mine)).replace(':file','sealed');
        const response=await request(base,route.method,path,token(c.link(mine)),c.body?.(mine));
        expect(response.status,name).toBe(route.status);
        if(kind==='readSignedFile'){
          await fileMatches(response,mine.finished,'sealed');
          const other=mine===a?b:a;
          for(const file of SignedFileSchema.options){
            const filePath=(id:string)=>route.path.replace(':requestId',id).replace(':file',file);
            await fileMatches(await request(base,'GET',filePath(mine.finished.id),token(mine.files[1]!)),mine.finished,file);
            await sameRefusal(await request(base,'GET',filePath(other.finished.id),token(mine.files[1]!)),await request(base,'GET',filePath(nonexistent(other.finished.id)),token(mine.files[1]!)));
          }
        }
        else if(c.file)await fileMatches(response,mine.active,'presented');
        else if(['signingLogo','placementLogo','filesLogo'].includes(kind)){
          expect(response.headers.get('content-type')).toBe('image/png');
          expect(Buffer.from(await response.arrayBuffer()).equals(await t.keptLogo(mine))).toBe(true);
        }
        else if(kind==='signingOutcome')expect(await response.json()).toMatchObject({title:mine.active.title,signerName:mine.active.signers[0]!.name,signerStatus:'invited',completionFailed:false});
        else if(kind==='previewAnswers')expect(await response.json()).toEqual({lines:[],issues:[]});
        else if(kind==='chooseLanguage')expect((await response.json()).consent.version).toBe(SIGNER_CONSENT_VERSION);
        else if(kind==='openSigning')expect((await response.json()).signerName).toBe(mine.active.signers[0]!.name);
        else if(kind==='openFiles'){
          const first=await response.json();expect(first.signerName).toBe(mine.finished.signers[0]!.name);
          const second=await request(base,'GET',path,token(mine.files[1]!));
          expect(second.status).toBe(200);expect((await second.json()).signerName).toBe(mine.finished.signers[1]!.name);
        }else if(route.status===204)expect(await response.text()).toBe('');
        else expect((await response.json()).title).toBe(mine.draft.title);
      }
      if(mine===a)expect((await b.client.getRequest(b.active.id)).signers.map(s=>s.status)).toEqual(['invited','waiting']);
    }
    const active=await a.client.getRequest(a.active.id);
    expect(active.signers.map(s=>s.status)).toEqual(['signed','invited']);
    const secondLink=await import('../../__tests__/integration-fixture.js').then(m=>m.until(()=>f.mailbox(active.signers[1]!.email)));
    const open=LINK_ROUTES.openSigning.path.replace(':requestId',active.id);
    const first=await request(base,'GET',open,token(a.activeLink));
    const missing=await request(base,'GET',LINK_ROUTES.openSigning.path.replace(':requestId',nonexistent(active.id)),token(a.activeLink));
    await sameRefusal(first,missing);
    const outcome=await request(base,'GET',LINK_ROUTES.signingOutcome.path.replace(':requestId',active.id),token(a.activeLink));
    expect(outcome.status).toBe(200);expect(await outcome.json()).toMatchObject({signerStatus:'signed',signerName:active.signers[0]!.name,completionFailed:false});
    expect((await (await request(base,'GET',open,token(secondLink))).json()).signerName).toBe(active.signers[1]!.name);
    expect((await b.client.getRequest(b.active.id)).signers.map(s=>s.status)).toEqual(['signed','invited']);
  }finally{await t.close();}
},55_000);
