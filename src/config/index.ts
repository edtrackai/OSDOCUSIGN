import { languageCodes } from '../languages/languages.js';
import { isIP } from 'node:net';
import { z } from 'zod';
import { createProofSigner, type CompromisedProofKey } from '../keys/proof.js';
import { readPdfSigning } from '../pdf-signature/settings.js';

export function isLoopback(host: string): boolean {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase());
}

export function serviceDatabaseRole(databaseUrl: string | undefined, setting = 'DATABASE_URL'): string {
  try {
    const url = new URL(databaseUrl ?? '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username) throw new Error();
    const role = decodeURIComponent(url.username);
    if (!role || /[\p{Cc}\p{Cs}]/u.test(role)) throw new Error();
    return role;
  } catch {
    throw new Error(setting==='DATABASE_URL'?'DATABASE_URL must name the service database role':setting+' must name a database role');
  }
}

export function databaseTransport(url:URL,setting:string,allowInsecure=false):string {
  if(url.searchParams.has('host')||url.searchParams.has('hostaddr'))
    throw new Error(setting+' must specify its host in the address');
  if(isLoopback(url.hostname))return url.toString();
  const modes=url.searchParams.getAll('sslmode');
  if(modes.length>1||url.searchParams.has('ssl')||url.searchParams.has('uselibpqcompat'))
    throw new Error(setting+' must use one explicit sslmode');
  const mode=modes[0]??(allowInsecure?'disable':'verify-full');
  if(mode!=='verify-full'&&(!allowInsecure||!['disable','no-verify'].includes(mode)))
    throw new Error(setting+' requires sslmode=verify-full for a remote database; only DATABASE_ALLOW_INSECURE=true permits sslmode=disable or sslmode=no-verify');
  url.searchParams.set('sslmode',mode);
  return url.toString();
}

/** The single connection policy for application, migration and operator commands. */
export function databaseConnection(setting:'DATABASE_URL'|'ADMIN_DATABASE_URL',env:NodeJS.ProcessEnv=process.env,
  warn:(message:string)=>void=console.error):string {
  const value=env[setting];
  if(!value)throw new Error(setting+' is required');
  serviceDatabaseRole(value,setting);
  const url=new URL(value);
  if(!url.pathname||url.pathname==='/')throw new Error(setting+' must name a PostgreSQL database');
  const insecure=env.DATABASE_ALLOW_INSECURE??'false';
  if(!['true','false'].includes(insecure))throw new Error('DATABASE_ALLOW_INSECURE must be true or false');
  const result=databaseTransport(url,setting,insecure==='true');
  if(!isLoopback(url.hostname)){
    const mode=url.searchParams.get('sslmode');
    if(mode==='verify-full'&&(env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0'))
      throw new Error(setting+' requires certificate verification; unset NODE_TLS_REJECT_UNAUTHORIZED');
    if(mode==='disable')warn('WARNING: '+setting+' uses an unencrypted remote database connection (sslmode=disable).');
    if(mode==='no-verify')warn('WARNING: '+setting+' does not verify the remote database server certificate or identity (sslmode=no-verify).');
  }
  return result;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  function required(name: string): string {
    const value = env[name];
    if (!value || !value.trim()) throw new Error(`${name} is required`);
    return value;
  }
  function address(name: string, protocols: string[]): URL {
    try {
      const url = new URL(required(name));
      if (!protocols.includes(url.protocol) || !url.hostname) throw new Error();
      return url;
    } catch {
      throw new Error(`${name} must be a valid ${protocols.join(' or ')} address`);
    }
  }
  function number(name: string, fallback: number): number {
    const value = env[name] ?? String(fallback);
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
      throw new Error(`${name} must be a port between 1 and 65535`);
    return Number(value);
  }
  function key(name: string): Buffer {
    const value = required(name);
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== 32 || bytes.toString('base64') !== value || new Set(bytes).size < 16)
      throw new Error(`${name} must be a base64-encoded random 32-byte key`);
    return bytes;
  }

  const databaseUrl = databaseConnection('DATABASE_URL',env);
  const base = address('BASE_URL', ['https:', 'http:']);
  if ((base.protocol !== 'https:' && !isLoopback(base.hostname)) ||
      base.username || base.password || base.search || base.hash || base.pathname !== '/')
    throw new Error('BASE_URL must be an HTTPS origin (HTTP is allowed on localhost)');
  const linkKey = key('LINK_KEY');
  const encryptionKey = key('WEBHOOK_ENCRYPTION_KEY');
  if (linkKey.equals(encryptionKey)) throw new Error('LINK_KEY and WEBHOOK_ENCRYPTION_KEY must be different');
  const proofSigningKey=key('PROOF_SIGNING_KEY');
  if(proofSigningKey.equals(linkKey)||proofSigningKey.equals(encryptionKey))
    throw new Error('PROOF_SIGNING_KEY must differ from LINK_KEY and WEBHOOK_ENCRYPTION_KEY');
  const retiredText=env.PROOF_RETIRED_PUBLIC_KEYS??'';
  const proofRetiredPublicKeys:(Uint8Array|CompromisedProofKey)[]=retiredText?retiredText.split(',').map(value=>{
    const bytes=Buffer.from(value,'base64url');
    if(bytes.length!==32||bytes.toString('base64url')!==value)
      throw new Error('PROOF_RETIRED_PUBLIC_KEYS must contain comma-separated raw 32-byte base64url public keys');
    return bytes;
  }):[];
  // Keep the historical-key list together for the existing service wiring.
  const compromisedText=env.PROOF_COMPROMISED_PUBLIC_KEYS;
  if(compromisedText!==undefined&&compromisedText!==''){
    try{
      const schema=z.array(z.object({
        publicKey:z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
        compromisedAt:z.iso.datetime().refine(value=>Date.parse(value)<=Date.now()),
      }).strict());
      const compromised=schema.parse(JSON.parse(compromisedText));
      proofRetiredPublicKeys.push(...compromised.map(key=>({publicKey:Buffer.from(key.publicKey,'base64url'),compromisedAt:key.compromisedAt})));
    }catch{
      throw new Error('PROOF_COMPROMISED_PUBLIC_KEYS must be a JSON array of raw 32-byte base64url public keys and past or present UTC compromisedAt timestamps');
    }
  }
  createProofSigner(proofSigningKey,proofRetiredPublicKeys);
  const host = required('SMTP_HOST');
  const hostname = host.endsWith('.') ? host.slice(0,-1) : host;
  if (!isIP(host) && (hostname.length > 253 || /^[0-9.]+$/.test(hostname) ||
    !hostname.split('.').every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))))
    throw new Error('SMTP_HOST must be a hostname or IP address');
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASSWORD;
  if (Boolean(user) !== Boolean(pass)) throw new Error('SMTP_USER and SMTP_PASSWORD must be set together');
  const from = required('SMTP_FROM');
  if (!z.email().safeParse(from).success) throw new Error('SMTP_FROM must be an email address');
  if(base.protocol==='https:'&&env.TRUST_PROXY===undefined)
    throw new Error('TRUST_PROXY must be explicitly false for direct connections or the number of trusted proxy hops for HTTPS BASE_URL');
  const trust = env.TRUST_PROXY ?? 'false';
  if (trust !== 'false' && !/^[1-9][0-9]*$/.test(trust))
    throw new Error('TRUST_PROXY must be false or a positive proxy hop count');
  const trustProxy: false | number = trust === 'false' ? false : Number(trust);
  if (typeof trustProxy === 'number' && !Number.isSafeInteger(trustProxy))
    throw new Error('TRUST_PROXY is too large');
  const storage=env.ACCOUNT_STORAGE_MB??'5120';
  if(!/^\d+$/.test(storage)||!Number.isSafeInteger(Number(storage)*1024*1024))
    throw new Error('ACCOUNT_STORAGE_MB must be a non-negative whole number of megabytes');
  const accountStorageBytes=Number(storage)*1024*1024;
  const emails=env.ACCOUNT_EMAILS_PER_DAY??'1000';
  if(!/^\d+$/.test(emails)||!Number.isSafeInteger(Number(emails)))
    throw new Error('ACCOUNT_EMAILS_PER_DAY must be a non-negative whole number');
  const accountEmailsPerDay=Number(emails);
  const listenHost=env.LISTEN_HOST??'127.0.0.1';
  if(!isIP(listenHost))throw new Error('LISTEN_HOST must be an IP address (127.0.0.1 by default)');
  const officeFrameOrigins=(env.OFFICE_FRAME_ORIGINS??'').split(',').map(value=>value.trim()).filter(Boolean);
  for(const value of officeFrameOrigins){
    const url=URL.canParse(value)?new URL(value):null;
    // The address goes into a security header, so only plain host names are accepted. No wildcards.
    if(!url||url.origin!==value||!/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/.test(value)||(url.protocol!=='https:'&&!isLoopback(url.hostname)))
      throw new Error('OFFICE_FRAME_ORIGINS must list exact https addresses separated by commas, for example https://app.example.com (http is allowed on localhost)');
  }
  const signingLanguages=[...new Set((env.SIGNING_LANGUAGES??'').split(',').map(value=>value.trim()).filter(Boolean))],known=languageCodes();
  for(const value of signingLanguages)if(!known.includes(value))
    throw new Error('SIGNING_LANGUAGES must list languages that are there, separated by commas: '+(known.join(', ')||'none')+'. English is always there');
  const pdfSigning=readPdfSigning({certificate:env.PDF_SIGNING_CERTIFICATE,key:env.PDF_SIGNING_KEY,url:env.PDF_SIGNING_URL,
    token:env.PDF_SIGNING_TOKEN,timestampUrl:env.PDF_TIMESTAMP_URL},isLoopback);
  return {
    // Words that nobody has confirmed are only for trying out on this computer.
    signingLanguages,draftLanguages:isLoopback(base.hostname),pdfSigning,officeFrameOrigins:[...new Set(officeFrameOrigins)],
    listenHost,proofSigningKey,proofRetiredPublicKeys,accountStorageBytes,accountEmailsPerDay, databaseUrl, baseUrl: base.origin, linkKey, encryptionKey,
    smtp: { host, port: number('SMTP_PORT', 587), from, user, pass },
    trustProxy, port: number('PORT', 3000),
  };
}
export type Config = ReturnType<typeof readConfig>;
