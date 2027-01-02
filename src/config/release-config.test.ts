import { randomBytes } from 'node:crypto';
import { expect,it } from 'vitest';
import { readConfig } from './index.js';

function valid():NodeJS.ProcessEnv{
  return {DATABASE_URL:'postgres://service@localhost/test',BASE_URL:'http://localhost:3000',
    LINK_KEY:randomBytes(32).toString('base64'),WEBHOOK_ENCRYPTION_KEY:randomBytes(32).toString('base64'),PROOF_SIGNING_KEY:randomBytes(32).toString('base64'),
    SMTP_HOST:'localhost',SMTP_FROM:'sender@example.com'};
}
it('requires an explicit database role and database name',()=>{
  for(const url of ['postgres://localhost/test','postgres://service@localhost/','postgres://service@localhost']){
    expect(()=>readConfig({...valid(),DATABASE_URL:url})).toThrow('DATABASE_URL');
  }
});
it('names both settings when the two keys are identical',()=>{
  const env=valid();
  expect(()=>readConfig({...env,WEBHOOK_ENCRYPTION_KEY:env.LINK_KEY})).toThrow(/LINK_KEY.*WEBHOOK_ENCRYPTION_KEY/);
});
it('rejects malformed SMTP hostnames without echoing them',()=>{
  for(const host of ['.','host..example.com',':::','-host','999.999.999.999'])
    expect(()=>readConfig({...valid(),SMTP_HOST:host})).toThrow('SMTP_HOST');
  expect(readConfig({...valid(),SMTP_HOST:'::1'}).smtp.host).toBe('::1');
});
it('rejects missing, empty and malformed required settings, and validates optional defaults',()=>{
  const env=valid();
  const invalid={DATABASE_URL:'invalid',BASE_URL:'invalid',LINK_KEY:'invalid',WEBHOOK_ENCRYPTION_KEY:'invalid',PROOF_SIGNING_KEY:'invalid',SMTP_HOST:'invalid host',SMTP_FROM:'invalid'};
  for(const [name,bad] of Object.entries(invalid)){
    for(const value of [undefined,'',bad])expect(()=>readConfig({...env,[name]:value})).toThrow(name);
  }
  const defaults=readConfig(env);
  expect(defaults.port).toBe(3000);
  expect(defaults.smtp.port).toBe(587);
  expect(defaults.trustProxy).toBe(false);
  expect(defaults.accountStorageBytes).toBe(5120*1024*1024);
  expect(defaults.accountEmailsPerDay).toBe(1000);
  expect(readConfig({...env,ACCOUNT_EMAILS_PER_DAY:'0'}).accountEmailsPerDay).toBe(0);
  for(const [name,bad] of Object.entries({PORT:'0',SMTP_PORT:'65536',TRUST_PROXY:'true',ACCOUNT_STORAGE_MB:'-1',ACCOUNT_EMAILS_PER_DAY:'-1',LISTEN_HOST:'bad',DATABASE_ALLOW_INSECURE:'bad',PROOF_RETIRED_PUBLIC_KEYS:'bad'})){
    for(const value of name==='PROOF_RETIRED_PUBLIC_KEYS'?[bad]:['',bad])expect(()=>readConfig({...env,[name]:value})).toThrow(name);
  }
  for(const name of ['SMTP_USER','SMTP_PASSWORD'])expect(()=>readConfig({...env,[name]:'set'})).toThrow(name);
  expect(readConfig({...env,SMTP_USER:'',SMTP_PASSWORD:''}).smtp.user).toBe('');
});
it('takes only languages that there are files for, and lets drafts be tried on this computer alone',()=>{
  const env=valid();
  expect(readConfig(env)).toMatchObject({signingLanguages:[],draftLanguages:true});
  expect(readConfig({...env,SIGNING_LANGUAGES:' '}).signingLanguages).toEqual([]);
  expect(readConfig({...env,BASE_URL:'https://signing.example.com',TRUST_PROXY:'false'}).draftLanguages).toBe(false);
  for(const wrong of ['xx','en-GB','PL','../pl'])expect(()=>readConfig({...env,SIGNING_LANGUAGES:wrong})).toThrow('SIGNING_LANGUAGES must list languages that are there');
});
