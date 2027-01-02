import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { nameDifferenceStatement, SENDER_CONFIRMATION, signerConsent, type EvidenceEvent, type InputField, type SealInput, type SealSigner } from '../contract/index.js';
import { fixture } from './fixtures.js';
import { assemble, chunk, end, header } from './png-fixtures.js';

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 9, minute, 7, 100 + minute)).toISOString();
const browser = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

/** A drawing of one long line, as it comes from the signing page. */
export function drawing(seed: number, width = 600, height = 180): Uint8Array {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let step = 0; step < 6000; step++) {
    const t = step / 6000, x = width * (0.08 + 0.8 * t + 0.05 * Math.sin(t * 40 + seed)), y = height * (0.5 + 0.28 * Math.sin(t * (22 + seed * 3)) * Math.cos(t * 7 + seed) + 0.06 * Math.sin(t * 90));
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) rows.set([70, 110, 220, 255], (Math.round(y) + dy) * (width * 4 + 1) + 1 + (Math.round(x) + dx) * 4);
  }
  return assemble(header(6, 8, width, height), chunk('IDAT', deflateSync(rows)), end);
}

interface Person { name: string; email?: string; typed?: string; drawn?: Uint8Array; answers?: Record<string, string | boolean>; initials?: string; polish?: true }
/** Made up for the tests. There is no file with an edition 7, so these words can only come from the event. */
export const polish = (name: string) => ({ version: '2026-12-31.v1/pl.7', language: 'pl', text: `Potwierdzam, że nazywam się ${name}, że zażółciłem gęślą jaźń i że mój podpis jest ważny.` });
export const polishDifference = { version: '2026-12-31.name.v1/pl.7', language: 'pl', text: 'Potwierdzam, że wpisany podpis różni się od nazwiska w zaproszeniu.' };
interface More { title?: string; sender?: string; person?: EvidenceEvent['person']; values?: Record<string, string>; template?: true; sameTime?: true; inputs?: (Omit<InputField, 'signerId' | 'boxes' | 'size' | 'required'> & { signer: number })[] }

/** A finished request with the evidence that the service records for it, each event with its own time, ID and IP address. */
export async function finished(people: Person[], { title = 'Tenancy agreement for 4 Main Street', sender = 'Example Lettings Ltd', person, values, template, sameTime, inputs }: More = {}): Promise<SealInput> {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([595, 842]);
  const input = await fixture(pdf), ids = people.map((_, n) => `sgn_${sha256('signer' + n).slice(0, 22)}`);
  const evidence: EvidenceEvent[] = [];
  const record = (type: EvidenceEvent['type'], more: Partial<EvidenceEvent> = {}) => {
    const n = evidence.length;
    evidence.push({ id: `evt_${sha256('event' + n).slice(0, 22)}`, type, occurredAt: at(n * 3), documentSha256: input.presentedSha256, signerId: null, apiKeyId: null, ip: null, userAgent: null, statement: null, signature: null, files: null, reason: null, ...more });
    return evidence[n]!;
  };
  const confirmedBy = person?.name ?? 'Ann Sender', statement = { version: SENDER_CONFIRMATION.version, text: SENDER_CONFIRMATION.statement, agreedBy: confirmedBy };
  const caller = { apiKeyId: `key_${sha256('key').slice(0, 22)}`, ip: '192.0.2.10', ...(person ? { person } : {}) };
  // The office makes a draft first, and the person who presses Send accepts the statement.
  record('created', { ...caller, statement: person ? { ...statement, agreedBy: 'Software user' } : statement, ...(values || template ? { template: { id: 'tpl_' + sha256('template').slice(0, 22), version: 3, ...(values ? { values } : {}) } } : {}) });
  record('sent', { ...caller, ...(person ? { statement } : {}) });
  for (const signerId of ids) record('invited', { signerId });
  const from = (n: number) => ({ signerId: ids[n]!, ip: `198.51.100.${n + 1}`, userAgent: browser + ' Number/' + n });
  const open = (n: number) => {
    record('link_opened', { ...from(n), reason: 'sign' });
    // The second one reads the document on the page only.
    if (n !== 1) record('document_delivered', from(n));
  };
  const sign = (n: number): SealSigner => {
    const { name, email, typed, drawn, answers, initials, polish: inPolish } = people[n]!, english = signerConsent(name, inputs !== undefined);
    const { occurredAt } = record('signed', { ...from(n), statement: { ...(inPolish ? { ...polish(name), english } : english), agreedBy: name },
      signature: { method: drawn ? 'drawn' : 'typed', typedName: drawn ? null : typed ?? name, imageSha256: drawn ? sha256(drawn) : null, nameDifferenceStatement: typed && typed !== name ? inPolish ? polishDifference.text : nameDifferenceStatement(name) : null,
        ...(inPolish && typed ? { nameDifference: { version: polishDifference.version, language: 'pl', english: { version: '2026-12-31.name.v1', text: nameDifferenceStatement(name) } } } : {}),
        ...(answers ? { answers } : {}), ...(initials ? { initials } : {}), ...(inputs && n ? { earlierAnswersSha256: sha256('answers' + n) } : {}) } });
    return { signerId: ids[n]!, name, email: email ?? `signer${n + 1}@example.com`, signedAt: occurredAt, ip: from(n).ip, signature: drawn ? { method: 'drawn', imagePng: drawn } : { method: 'typed', typedName: typed ?? name } };
  };
  let signers: SealSigner[];
  if (sameTime) {
    // Everybody has the document at once, and the last one in the list signs first. Something went wrong on the way, too.
    record('placement_changed', { reason: 'Placement link' });
    record('invite_failed', { signerId: ids[0]!, reason: 'mail_refused' });
    record('resent', { ...caller, signerId: ids[0]! });
    people.forEach((_, n) => open(n));
    signers = people.map((_, n) => sign(people.length - 1 - n)).reverse();
  } else signers = people.map((_, n) => { open(n); return sign(n); });
  return { ...input, requestId: `req_${sha256('request').slice(0, 22)}`, title, senderName: sender, account: { id: `acc_${sha256('account').slice(0, 22)}`, name: 'Example Lettings' }, confirmedBy, evidence, signers, allSignedAt: signers.map(({ signedAt }) => signedAt).sort().at(-1)!,
    placement: inputs ? { mode: 'fields', fields: people.flatMap(({ initials }, n) => initials ? [{ id: 'i' + n, signerId: ids[n]!, type: 'initials' as const, page: 1, x: 480, y: 20 + n * 30, width: 60, height: 20 }] : []),
      inputs: inputs.map(({ signer, ...rest }, n) => ({ ...rest, signerId: ids[signer]!, required: false, size: 8, boxes: [{ page: 1, x: 40, y: 20 + n * 50, width: rest.kind === 'checkbox' ? 12 : 400, height: rest.kind === 'checkbox' ? 12 : 45 }] })) } : { mode: 'signature_page' } };
}

/** Every kind of request that leads to other facts on the certificate. */
export const cases: Record<string, () => Promise<SealInput>> = {
  typed: () => finished([{ name: 'Maya Example' }]),
  drawn: () => finished([{ name: 'Maya Example', drawn: drawing(1) }, { name: 'Tom Sample', drawn: drawing(4) }]),
  different_name: () => finished([{ name: 'Maya Example', typed: 'Maya E. Married-Name' }, { name: 'Zoe\u0308 Sample', typed: 'Zoe\u0308 Sample' }]),
  polish: () => finished([{ name: 'Maya Example', polish: true }, { name: 'Tom Sample', typed: 'T. Sample', polish: true }, { name: 'Bea Third' }]),
  office: () => finished([{ name: 'Maya Example' }], { person: { id: 'user:42', name: 'Ann Sender', email: 'ann@example.com' } }),
  office_without_email: () => finished([{ name: 'Maya Example' }], { person: { id: 'user:42', name: 'Ann Sender' } }),
  template: () => finished([{ name: 'Maya Example' }, { name: 'Tom Sample', drawn: drawing(4) }], { values: { address: 'Flat 4\n4 Main Street\nExampletown', rent: '950', start: '2026-02-01' } }),
  template_without_texts: () => finished([{ name: 'Maya Example' }], { template: true }),
  same_time: () => finished([{ name: 'Maya Example', typed: 'M. Example' }, { name: 'Tom Sample', drawn: drawing(4) }, { name: 'Bea Third' }], { sameTime: true }),
  filled_in: () => finished([{ name: 'Maya Example', initials: 'ME', answers: { pets: 'Two cats\n\nand a dog 王', moving: '2026-02-01', deposit: '1250.5', rules: true, news: false, extra: '' } }, { name: 'Tom Sample', drawn: drawing(4), initials: 'TS', answers: { bank: 'Example Bank', rules: true } }, { name: 'Bea Third', answers: {} }], { inputs: [
    { signer: 0, key: 'pets', kind: 'lines', label: 'Which pets do you have?' }, { signer: 0, key: 'moving', kind: 'date', label: 'When do you move in?' }, { signer: 0, key: 'deposit', kind: 'money', symbol: '£', label: 'Deposit you have paid' },
    { signer: 0, key: 'rules', kind: 'checkbox', label: 'I have read the house rules' }, { signer: 0, key: 'news', kind: 'checkbox', label: 'I want the newsletter' }, { signer: 0, key: 'extra', kind: 'text', label: 'Anything else?' },
    { signer: 1, key: 'bank', kind: 'text', label: 'Name of your bank' }, { signer: 1, key: 'rules', kind: 'checkbox', label: 'I have read the house rules' }] }),
};
