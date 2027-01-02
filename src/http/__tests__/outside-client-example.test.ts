import { execFile } from 'node:child_process';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect,it } from 'vitest';
import { createClient } from '../../../examples/outside-client/client.mjs';
import { fixture,apiKey } from './fixture.js';

it('the outside client exposes every API operation',()=>{
  const client=createClient({baseUrl:'http://127.0.0.1:1',apiKey});
  expect(Object.keys(client).sort()).toEqual([
    'uploadPdf','getDocument','createRequest','getRequest','listRequests','replacePlacement','createPlacementSession',
    'sendRequest','resendRequest','changeReminders','voidRequest','evidence','download','createRequestFromTemplate','createTemplate','listTemplates','getTemplate','saveTemplate','archiveTemplate','restoreTemplate','saveAccount','getAccountLanguage','saveAccountLanguage','getLook','saveLook','saveLogo','deleteLogo','createOfficeLink','confirmOfficeSessions','endOfficeSessions','addWebhook','listWebhooks','deleteWebhook','rotateWebhookSecret',
  ].sort());
});
it('the send example preserves the supplied PDF basename',async()=>{
  const f=await fixture();
  const directory=await mkdtemp(join(tmpdir(),'osdoc-example-'));
  try{
    const filename=join(directory,'agreement.pdf');
    const bytes=Buffer.from('PDF');
    await writeFile(filename,bytes);
    await promisify(execFile)(process.execPath,['examples/outside-client/send.mjs',filename,'signer@example.com'],
      {env:{...process.env,BASE_URL:f.baseUrl,API_KEY:apiKey}});
    expect(f.signing.uploadDocument).toHaveBeenCalledWith(expect.anything(),{filename:'agreement.pdf',bytes},expect.objectContaining({status:201,key:expect.any(String)}));
  }finally{await rm(directory,{recursive:true,force:true});await f.close();}
});
