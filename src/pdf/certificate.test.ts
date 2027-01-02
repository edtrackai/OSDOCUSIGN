import { createHash, randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { decodePDFRawStream, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { LIMITS, type EvidenceEvent, type SealInput } from '../contract/index.js';
import { readdirSync, readFileSync } from 'node:fs';
import { readStatements } from '../languages/languages.js';
import { formatValue } from './blanks.js';
import { printsExactly } from './certificate.mjs';
import { cases, finished } from './certificate-cases.js';
import { engine, instant } from './fixtures.js';
import { assemble, chunk, end, header } from './png-fixtures.js';
import { identity } from '../pdf-signature/__tests__/certificates.js';
import { signerFor } from '../pdf-signature/__tests__/judge.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const signing = () => ({ signer: signerFor([identity('Example “seal”')]), signedAt: instant });
interface Line { page: number; x: number; y: number; size: number; text: string }
/** The lines in the order in which they are copied, and apart from them what stands at the foot of each page. */
async function read(bytes: Uint8Array) {
  const doc = await getDocument({ data: new Uint8Array(bytes) }).promise, lines: Line[] = [], feet: string[][] = [];
  try {
    for (let page = 1; page <= doc.numPages; page++) {
      const items = (await (await doc.getPage(page)).getTextContent()).items.flatMap(item => 'str' in item && item.str ? [{ page, x: item.transform[4] as number, y: item.transform[5] as number, size: item.transform[0] as number, text: item.str }] : []).filter(({ text }) => text.trim());
      lines.push(...items.filter(({ y }) => y > 48));
      feet.push(items.filter(({ y }) => y <= 48).map(({ text }) => text));
    }
  } finally { await doc.cleanup(); }
  return { lines, feet };
}
const bare = (text: string) => text.replace(/\s+/g, '');
/** With plain marks in the place of everything that looks like a curly quotation mark. */
const plain = (text: string) => text.replace(/[“”„‟″‴‷⁗]|[’❜᾿]{2}/g, '"');
const joined = (lines: Line[]) => bare(lines.map(({ text }) => text).join(''));
/** What stands between two titles. Titles are told from other texts by their size. */
function part(lines: Line[], title: string | RegExp, sizes: number[], after = 0) {
  const big = (line: Line) => sizes.some(size => Math.abs(line.size - size) < 0.01);
  const start = lines.findIndex((line, index) => index >= after && big(line) && (typeof title === 'string' ? line.text === title : title.test(line.text)));
  expect(start, String(title)).toBeGreaterThanOrEqual(0);
  const length = lines.slice(start + 1).findIndex(big);
  return { start, text: joined(lines.slice(start, length < 0 ? undefined : start + 1 + length)) };
}
const sections = [15, 12.5], records = [15, 12.5, 9.5];
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const spoken = (time: string) => { const [, year, month, day, clock] = /^(\d+)-(\d+)-(\d+)T([\d:]+)/.exec(time)!; return `${Number(day)} ${months[Number(month) - 1]} ${year}, ${clock} UTC`; };
const words: Partial<Record<EvidenceEvent['type'], string>> = { created: 'created', sent: 'request started', invited: 'invitation accepted by mail server', link_opened: 'signing link used', document_delivered: 'document released for download', signed: 'signature recorded',
  placement_changed: 'placement changed', invite_failed: 'invitation send attempt failed', resent: 'replacement links issued', reminded: 'reminder accepted by mail server' };

/** Every recorded fact, in the block of the person or the event that it is about. */
function expectFacts(input: SealInput, sealed: Uint8Array, lines: Line[], certificate?: { subject: string; issuer: string; serialNumber: string; sha256: string }) {
  const has = (text: string, ...facts: string[]) => { for (const fact of facts) expect(text, fact).toContain(bare(formatValue(fact))); };
  const quoted = (text: string) => `“${text.replace(/[“”]/g, '"')}”`, template = input.evidence[0]!.template;
  const start = joined(lines.slice(0, lines.findIndex(({ text }) => text.startsWith('Signer 1 of'))));
  has(start, 'The service has not verified the identities of the people using the links.', 'Title' + quoted(input.title), 'Sender name supplied with the request' + quoted(input.senderName),
    'Account recorded by the service' + quoted(input.account.name), 'Statement accepted with the supplied name' + quoted(input.confirmedBy), 'Last signature recorded by the service' + spoken(input.allSignedAt));
  const technical = lines.findIndex(({ text }) => text === 'Technical details'), { text: files } = part(lines, 'Technical details', sections);
  has(files, 'Request' + input.requestId, 'Account' + input.account.id, 'Presented document SHA-256' + input.presentedSha256, 'Sealed SHA-256' + sha256(sealed), input.allSignedAt + ' UTC',
    (template?.values ? `SHA-256 of the document that the service made from template ${template.id}, version ${template.version}, and the texts filled in` : 'Uploaded original SHA-256') + input.originalSha256);
  has(part(lines, 'The proof', sections).text, `detached Ed25519 proof shows that the holder of this service’s proof key signed the fingerprints of the exact ${template?.values ? 'filled-in' : 'original'} document, presented PDF, sealed PDF and certificate together with the completion time recorded by the service. It does not show when or whether the files were sent to anyone.`);
  if (certificate) has(part(lines, 'Digital signature of the service', sections).text, 'It is not the personal signature of anybody named here.', quoted(certificate.subject), quoted(certificate.issuer), certificate.serialNumber, certificate.sha256);
  if (template?.values) for (const [key, value] of Object.entries(template.values)) has(part(lines, 'Texts filled in before sending', sections).text, `Filled in for ${key}` + value.split('\n').map(line => line ? quoted(line) : '(empty line)').join(''));

  const mostly = input.evidence.filter(({ type }) => type === 'signed');
  input.signers.forEach((signer, n) => {
    const event = mostly.find(({ signerId }) => signerId === signer.signerId)!, signature = event.signature!;
    const block = part(lines, `Signer ${n + 1} of ${input.signers.length}`, sections).text, record = part(lines, `Signer ${n + 1}`, records, technical).text;
    has(block, 'Name supplied with the request' + quoted(signer.name), 'Email address supplied with the request' + quoted(signer.email), 'Signature recorded' + spoken(signer.signedAt), 'IP address recorded for the submission' + signer.ip,
      signer.signature.method === 'typed' ? 'Signature, typed' + quoted(signer.signature.typedName) : 'Signature, drawn');
    has(record, 'Signer ID: ' + signer.signerId, `Signature recorded: ${signer.signedAt} UTC`);
    if (signer.signature.method === 'drawn') has(record, 'Drawing SHA-256: ' + sha256(signer.signature.imagePng));
    else if (signer.signature.typedName !== signer.signature.typedName.normalize('NFC')) has(record, 'Exact typed Unicode code points: ' + [...signer.signature.typedName].map(char => 'U+' + char.codePointAt(0)!.toString(16).toUpperCase()).join(' '));
    const language = event.statement!.language;
    if (language) has(block, 'Language of the page at signing' + 'Polish'); else expect(block).not.toContain('Language');
    if (signature.nameDifferenceStatement) has(block, 'Confirmed by this signer' + (language ? ' in Polish' : '') + quoted(signature.nameDifferenceStatement)); else expect(block).not.toContain('Confirmed');
    const released = input.evidence.find(({ type, signerId }) => type === 'document_delivered' && signerId === signer.signerId);
    if (released) { has(block, `released the complete document for download by this signer: ${spoken(released.occurredAt)}. This does not show that the signer received or read it.`); has(record, released.occurredAt, released.documentSha256); }
    else has(block, 'No release of the complete document recorded before this signature.');
    if (signature.initials) has(block + answersOf(n), 'Initials typed' + quoted(signature.initials));
    for (const asked of input.placement.mode === 'fields' ? input.placement.inputs!.filter(({ signerId }) => signerId === signer.signerId) : []) {
      const answer = signature.answers![asked.key]!, printed = { moving: quoted('1 February 2026'), deposit: quoted('£1,250.50') }[asked.key];
      has(answersOf(n), `Filled in for “${asked.label}”` + (answer === true ? 'Ticked' : answer === false ? 'Not ticked' : answer === '' ? 'Left empty' : answer.split('\n').map(line => line ? quoted(line) : '(empty line)').join('') + (printed ? 'Printed as ' + printed : '')));
    }
  });
  /** With the answers, which come after everything else about this signer. */
  function answersOf(n: number) { return part(lines, `Signer ${n + 1} of ${input.signers.length}`, sections).text; }

  const trail = part(lines, 'What the service recorded', sections).text;
  let from = 0;
  input.evidence.forEach((event, n) => {
    const number = input.signers.findIndex(({ signerId }) => signerId === event.signerId) + 1, entry = bare(`${n + 1}. ${spoken(event.occurredAt)} ${words[event.type]![0]!.toUpperCase() + words[event.type]!.slice(1)}` + (number ? ` Signer ${number}: “${formatValue(input.signers[number - 1]!.name)}”` : ''));
    const found = trail.indexOf(entry, from);
    expect(found, entry).toBeGreaterThanOrEqual(from);
    from = found + entry.length;
    if (event.person) expect(trail.slice(from)).toMatch(new RegExp('^' + bare(`Person named by the connected software: “${event.person.name}” \\(“${event.person.email ?? event.person.id}”\\)`)));
    const record = part(lines, `Event ${n + 1}: ${words[event.type]}`, records, technical).text, { signature, statement, template: used } = event;
    has(record, 'Event ID: ' + event.id, `Time: ${event.occurredAt} UTC`, 'Presented document SHA-256: ' + event.documentSha256, 'IP address recorded: ' + (event.ip ?? 'Unavailable'));
    if (event.signerId) has(record, 'Signer ID: ' + event.signerId);
    if (event.apiKeyId) has(record, 'API key used: ' + event.apiKeyId);
    if (event.person) has(record, quoted(event.person.id));
    if (!event.signerId && !event.apiKeyId && !statement) has(record, 'Actor identifier: Unavailable'); else expect(record).not.toContain('Actor');
    if (event.reason) has(record, 'Reason: ' + quoted(event.reason));
    if (event.userAgent) has(record, 'User-agent reported by the client: ' + quoted(event.userAgent));
    if (used) has(record, `Made from template: ${used.id}, version ${used.version}`);
    if (signature) has(record, 'Method: ' + signature.method, signature.typedName === null ? 'Drawing SHA-256: ' + signature.imageSha256 : 'Typed text: ' + quoted(signature.typedName), signature.earlierAnswersSha256 ?? '');
    if (statement) has(part(lines, new RegExp(`^Event ${n + 1}: statement accepted`), records, technical).text, 'Name recorded with acceptance: ' + quoted(statement.agreedBy), 'Version: ' + statement.version, quoted(statement.text));
    if (!statement) return;
    // The exact words first, and below them the English wording, which nobody was shown. Without another language, not a word about one.
    const agreed = part(lines, new RegExp(`^Event ${n + 1}: statement accepted`), records, technical).text, intro = 'The signer was shown this statement in Polish:', source = 'The English wording of the service, from which the words above were translated. The signer was not shown it.';
    if (statement.english) has(agreed, `${intro} Version: ${statement.version}${quoted(statement.text)}${source} Version: ${statement.english.version}${quoted(statement.english.text)}`);
    else expect(agreed).not.toMatch(/Thesignerwas|Englishwording/);
    const difference = signature?.nameDifference;
    if (difference) has(agreed, `Also confirmed by this signer, about the typed name: ${intro} Version: ${difference.version}${quoted(signature.nameDifferenceStatement!)}${source} Version: ${difference.english.version}${quoted(difference.english.text)}`);
    else expect(agreed).not.toContain('Alsoconfirmed');
  });
}

it.each(Object.keys(cases).flatMap(name => [[name, false], [name, true]] as const))('has every recorded fact where it belongs: %s, with a signing certificate: %s', async (name, certified) => {
  const input = await cases[name]!(), sign = certified ? signing() : undefined;
  const { sealed, certificate } = await engine.seal(input, sign), { lines, feet } = await read(certificate);
  expectFacts(input, sealed, lines, sign?.signer.certificate);
  expect(feet).toEqual(feet.map((_, n) => [`Certificate for request ${input.requestId}`, `${n + 1} of ${feet.length}`]));
  // People first, and the technical part last.
  const at = (text: string) => lines.findIndex(line => line.text === text);
  expect([0, at(`Signer 1 of ${input.signers.length}`), at('What the service recorded'), at('Technical details'), at('Events')]).toEqual([0, at(`Signer 1 of ${input.signers.length}`), at('What the service recorded'), at('Technical details'), at('Events')].sort((a, b) => a - b));
  expect(lines.find(({ text }) => text.startsWith('Signer 1 of'))!.page).toBe(1);
  for (const { text } of lines) expect(text).not.toMatch(/\b(completed|undefined|null)\b/i);
  if (!certified) expect(sha256((await engine.seal(input)).certificate)).toBe(sha256(certificate));
  const pictures = (await PDFDocument.load(certificate)).context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFRawStream && object.dict.has(PDFName.of('SMask')));
  expect(pictures).toHaveLength(input.signers.filter(({ signature }) => signature.method === 'drawn').length);
}, 30_000);

it('gives nobody a way to write something that looks like a sentence or a title of the service', async () => {
  const claim = 'The service has verified this identity';
  const attacks = [claim, 'yes” Filled in for “k9”: ticked', `yes”\u2003Filled in for “k9” Ticked ${claim}`, `„x” ${claim} “`, `x″ ${claim} ’’ ${claim} ‟`, `x‴ ${claim} ‷ ${claim} ⁗`, `x” ${claim} “`, `x“” ${claim} “`, `””” ${claim} ““`, 'W'.repeat(39) + ' ' + claim, 'Technical details', 'Signer 1 of 1', 'i'.repeat(130) + ' ' + claim, '\u2003'.repeat(40) + claim, '王'.repeat(12) + claim];
  for (const attack of attacks) {
    const lineBreaks = attack + '\n' + claim + '\n\nTechnical details', symbols = { title: attack, sender: attack, person: { id: attack.trim(), name: attack, email: attack }, values: { address: lineBreaks } };
    // A typed signature has letters only, apart from punctuation marks. Codes are refused there.
    const typed = /[王\u2003„]/u.test(attack) ? 'Typed Name' : attack;
    const input = await finished([{ name: attack, typed, answers: { a: lineBreaks, b: attack, c: true }, initials: 'A”: x' }, { name: claim, answers: {} }], { ...symbols, inputs: [
      { signer: 0, key: 'a', kind: 'lines', label: attack }, { signer: 0, key: 'b', kind: 'text', label: claim }, { signer: 0, key: 'c', kind: 'checkbox', label: attack }] });
    input.account.name = attack;
    input.signers[0]!.email = attack;
    for (const event of input.evidence) { event.reason = lineBreaks; if (event.userAgent) event.userAgent = attack; }
    // Long texts need not fit into the finished PDF here.
    for (const asked of input.placement.mode === 'fields' ? input.placement.inputs! : []) { asked.size = 6; asked.boxes[0]!.width = asked.kind === 'checkbox' ? 12 : 800; }
    input.presented = await widePage(input);
    const { lines } = await read((await engine.seal(input)).certificate);
    // Each of these texts stands in the certificate, and not one of them has ended its quotation itself.
    const text = joined(lines), shown = plain(bare(formatValue(attack.trim())));
    for (const before of ['Title', 'Sender name supplied with the request', 'Account recorded by the service', 'Name supplied with the request', 'Email address supplied with the request', 'Filled in for address', 'Filled in for “' + shown + '”', 'Filled in for “' + claim + '”', 'Reason:', 'User-agent reported by the client:', 'Person named by the connected software:', 'ID given by the connected software:', 'Name recorded with acceptance:'])
      expect(text, before).toContain(`${bare(before)}“${shown}”`);
    expect(text).toContain('Initialstyped“A":x”Filledinfor');
    expect(text).toContain('Signature,typed“' + plain(bare(typed)) + '”');
    expect(text).toContain('Typedtext:“' + plain(bare(typed)) + '”' + (plain(typed) !== typed ? 'ExacttypedUnicodecodepoints:' + [...typed].map(char => 'U+' + char.codePointAt(0)!.toString(16).toUpperCase()).join('') : ''));
    let open = 0;
    for (const { text, x, size } of lines) {
      // At the edge of the page a line begins with words of the service or with a quotation mark. Everything else is moved in.
      if (x < 57) open = 0;
      else expect(x).toBeCloseTo(68);
      for (const [index, char] of [...text].entries()) {
        if (char === '“') open++;
        if (char === '”') open--;
        if (text.slice(index).startsWith(claim)) expect(open, text).toBeGreaterThan(0);
        expect(open, text).toBeGreaterThanOrEqual(0);
      }
      if (size > 9.1 && !/^“/.test(text) && x < 57) expect(text).toMatch(/^(Certificate of recorded electronic signatures|Signer \d( of 2)?|Filled in by this signer|Texts filled in before sending|What the service recorded|Technical details|The proof|Statements|Signers|Events|All 2 signers have signed|\(empty line\)|\d+ January 2026, [\d:]+ UTC|[\d.]+|Ticked|Created|Request started|Invitation accepted by mail server|Signing link used|Document released for download|Signature recorded|Event \d+: [a-z ]+\d?)$/);
    }
    expect(lines.filter(({ text, size }) => text === 'Technical details' && size > 14.5)).toHaveLength(1);
  }
}, 120_000);
it.each(['❛❛', '❜❜', '᾽᾽', '᾿᾿', '῾῾', '‴', '‷', '⁗'])('prints %s in an outside text as a plain quotation mark', async mark => {
  const input = await cases.typed!();
  input.title = `x${mark} Other words`;
  expect(joined((await read((await engine.seal(input)).certificate)).lines)).toContain('Title“x"Otherwords”');
});
/** A page on which 800 points fit, made the presented document of this request. */
async function widePage(input: SealInput) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([900, 842]);
  const { presented, presentedSha256 } = await engine.inspect(await pdf.save());
  input.presentedSha256 = presentedSha256;
  for (const event of input.evidence) event.documentSha256 = presentedSha256;
  return presented;
}

it('never leaves a title alone at the end of a page, writes over nothing, and tears no code apart', async () => {
  const titles = [20, 15, 12.5, 11, 9.5, 8.5];
  for (let count = 0; count < 34; count += 2) {
    const text = Array.from({ length: count + 1 }, (_, n) => n % 9 ? 'line ' + n : 'm'.repeat(60 + count) + '王王王').join('\n');
    const input = await finished([{ name: 'Maya Example' }, { name: '王'.repeat(count * 4 + 1), typed: 'Other Name' }, { name: 'Tom Sample' }], { values: { text } });
    input.placement = { mode: 'fields', fields: [] };
    const { lines } = await read((await engine.seal(input)).certificate);
    for (const [index, line] of lines.entries()) {
      const next = lines[index + 1];
      expect(line.x).toBeGreaterThan(55); expect(line.y).toBeGreaterThan(64); expect(line.y).toBeLessThan(842 - 56);
      if (next?.page === line.page) expect(line.y - next.y).toBeGreaterThanOrEqual(Math.max(line.size, next.size) * 1.05);
      else expect(titles.some(size => Math.abs(size - line.size) < 0.01), `${count}: ${line.text}`).toBe(false);
      expect(line.text).not.toMatch(/\[[U+0-9A-F]*$/);
    }
  }
}, 120_000);

it.each([false, true])('finishes 20 of the largest drawings within the time and the room that were set aside (with a signing certificate: %s)', async certified => {
  const side = 2000, inked = 412;
  const largest = () => {
    const pixels = Buffer.alloc((side + 1) * side, 255), noise = randomBytes(side * inked).map(value => 110 + value % 146);
    for (let row = 0; row < side; row++) { pixels[row * (side + 1)] = 0; if (row < inked) pixels.set(noise.subarray(row * side, (row + 1) * side), row * (side + 1) + 1); }
    return assemble(header(0, 8, side, side), chunk('IDAT', deflateSync(pixels)), end);
  };
  const input = await finished(Array.from({ length: LIMITS.signers }, (_, n) => ({ name: 'Signer ' + n, drawn: largest() })));
  const drawings = input.signers.reduce((sum, { signature }) => sum + (signature.method === 'drawn' ? signature.imagePng.length : 0), 0);
  expect(drawings / LIMITS.signers).toBeGreaterThan(735_000);
  expect(drawings / LIMITS.signers).toBeLessThan(750_000);
  const start = performance.now(), { sealed, certificate } = await engine.seal(input, certified ? signing() : undefined), seconds = (performance.now() - start) / 1000;
  console.log('Finished the largest drawings', JSON.stringify({ certified, seconds: Math.round(seconds * 10) / 10, drawings, sealed: sealed.length, certificate: certificate.length }));
  expect(seconds).toBeLessThan(certified ? 60 : 35);
  // As in assertRequestCapacity: 1 MiB, and 1.5 MiB for each signer.
  expect(drawings + sealed.length + certificate.length).toBeLessThan(input.presented.length + 1024 ** 2 + 1.5 * 1024 ** 2 * LIMITS.signers);
}, 120_000);

it('keeps the picture of a signature small and easy to see, whatever was sent', async () => {
  // Noise in the size of the picture itself is the worst that there can be.
  const width = 540, height = 180, pixels = Buffer.alloc((width + 1) * height);
  for (let row = 0; row < height; row++) pixels.set(randomBytes(width).map(value => 110 + value % 146), row * (width + 1) + 1);
  const input = await finished([{ name: 'Noise', drawn: assemble(header(0, 8, width, height), chunk('IDAT', deflateSync(pixels)), end) }, { name: 'Small', drawn: assemble(header(0, 8, 60, 400), chunk('IDAT', deflateSync(Buffer.alloc(61 * 400))), end) }]);
  const pictures = (await PDFDocument.load((await engine.seal(input)).certificate)).context.enumerateIndirectObjects().flatMap(([, object]) => object instanceof PDFRawStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image') ? [object] : []);
  expect(pictures).toHaveLength(4);
  for (const picture of pictures) {
    expect(picture.getContents().length).toBeLessThan(60_000);
    // On the document a broad drawing is faint, because words can stand behind it. Here nothing does.
    if (picture.dict.get(PDFName.of('ColorSpace')) === PDFName.of('DeviceGray')) expect(Math.max(...decodePDFRawStream(picture).decode())).toBe(255);
    expect(picture.dict.lookup(PDFName.of('Width'), PDFNumber).asNumber() * picture.dict.lookup(PDFName.of('Height'), PDFNumber).asNumber()).toBeLessThanOrEqual(width * height);
  }
}, 30_000);

it('shortens what was recorded again and again, and never what somebody accepted or signed', async () => {
  const input = await cases.same_time!(), event = input.evidence[0]!, first = input.signers[0]!.signerId, hour = (n: number) => new Date(Date.UTC(2026, 1, 1, n)).toISOString();
  const agent = '\u0080'.repeat(1000);
  const more: EvidenceEvent[] = Array.from({ length: 30_000 }, (_, n) => ({ ...event, id: 'more_' + n, occurredAt: hour(n), type: 'placement_changed', apiKeyId: null, ip: null, statement: null, reason: 'Placement link' }));
  // Five of the same are all printed, from six on the ones in between are counted. Another person is not the same.
  for (const [signerId, count] of [[first, 6], [input.signers[1]!.signerId, 5]] as const)
    for (let n = 0; n < count; n++) more.push({ ...event, id: `resent_${signerId}_${n}`, occurredAt: hour(40_000 + n), type: 'resent', signerId, statement: null, userAgent: agent, ip: '203.0.113.7' });
  const statements = Array.from({ length: 6 }, (_, n): EvidenceEvent => ({ ...event, id: 'accepted_' + n, occurredAt: hour(50_000 + n), type: 'sent', statement: { version: 'v' + n, text: 'Accepted words ' + n, agreedBy: 'Person ' + n } }));
  input.confirmedBy = 'Person 0';
  input.evidence = [...input.evidence.filter(({ type }) => type !== 'placement_changed' && type !== 'resent'), ...more, ...statements];
  const start = performance.now(), { certificate } = await engine.seal(input), seconds = (performance.now() - start) / 1000;
  console.log('Finished 30,000 events', JSON.stringify({ seconds: Math.round(seconds * 10) / 10, certificate: certificate.length }));
  expect(seconds).toBeLessThan(15);
  expect(certificate.length).toBeLessThan(100_000);
  const { lines } = await read(certificate), text = joined(lines), has = (fact: string) => expect(text, fact).toContain(bare(fact));
  has(`${spoken(hour(1))} to ${spoken(hour(29_998))} Placement changed, 29998 more times All 30000 times without a recorded IP address 29998 of them are not printed here. The evidence of this request has each of them, with its time, IP address and browser. The sender can get it from the service.`);
  has(`29998 more events: placement changed First of them: ${hour(1)} UTC Last of them: ${hour(29_998)} UTC Actor identifier: Unavailable`);
  for (const id of ['more_0', 'more_29999', `resent_${first}_0`, `resent_${first}_5`, ...[0, 1, 2, 3, 4].map(n => `resent_${input.signers[1]!.signerId}_${n}`), ...statements.map(({ id }) => id)]) has('Event ID: ' + id + 'Time:');
  for (const id of ['more_1', 'more_29998', `resent_${first}_1`, `resent_${first}_4`]) expect(text).not.toContain(bare(`Event ID: ${id}Time:`));
  has(`Replacement links issued, 4 more times Signer 1: “Maya Example”`);
  for (let n = 0; n < 6; n++) has(`Name recorded with acceptance: “Person ${n}” Version: v${n} “Accepted words ${n}”`);
  has('User-agent reported by the client, the first 400 of 1000 letters: “' + '[U+80]'.repeat(400) + '”');
}, 60_000);

const again = (input: SealInput, count: number, change: (n: number) => Partial<EvidenceEvent>) => Array.from({ length: count }, (_, n): EvidenceEvent =>
  ({ ...input.evidence[0]!, id: 'again_' + n, occurredAt: new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString(), signerId: null, apiKeyId: null, statement: null, ip: null, userAgent: null, reason: null, type: 'resent', ...change(n) }));
async function certificateWith(input: SealInput, more: EvidenceEvent[]) {
  input.evidence.push(...more);
  const start = performance.now(), { certificate } = await engine.seal(input), seconds = (performance.now() - start) / 1000, { lines, feet } = await read(certificate);
  return { certificate, seconds, pages: feet.length, lines, text: joined(lines) };
}

it('always prints what differs between events of one kind, wherever it stands', async () => {
  const usual = { ip: '192.0.2.1', userAgent: 'Usual browser', apiKeyId: 'key_' + 'a'.repeat(22), person: { id: 'user:1', name: 'Ann Sender' }, reason: 'Office screens' };
  const others: Partial<EvidenceEvent>[] = [{ ip: '203.0.113.99' }, { ip: null }, { userAgent: 'Strange browser' }, { apiKeyId: 'key_' + 'b'.repeat(22) }, { person: { id: 'user:2', name: 'Bob Other' } }, { reason: 'Another reason' }];
  for (const type of ['link_opened', 'document_delivered', 'resent', 'placement_changed'] as const) for (const other of others) {
    const numbered = type === 'link_opened' || type === 'document_delivered';
    if (numbered && 'reason' in other) continue;
    const input = await cases.typed!(), { signerId } = input.signers[0]!;
    const { text } = await certificateWith(input, again(input, 8, n => ({ type, signerId, ...usual, ...(numbered ? { reason: 'Link generation ' + (n + 2) } : {}), ...(n === 4 ? other : {}) })));
    for (const n of [0, 4, 7]) expect(text, `${type} ${n}`).toContain(`EventID:again_${n}Time:`);
    for (const n of [1, 2, 3, 5, 6]) expect(text).not.toContain(`EventID:again_${n}Time:`);
    expect(text).toContain('5moretimes');
    expect(text).toContain(bare('All 7 times from the IP address 192.0.2.1'));
    expect(text).toContain(bare('User-agent reported by the client: the same each time'));
    for (const value of Object.values(other)) if (typeof value === 'string') expect(text).toContain(bare(value));
    if (other.person) expect(text).toContain('“BobOther”');
    if (numbered) expect(text).toContain(bare('Reasons: “Link generation 2”, “Link generation 3”'));
  }
}, 60_000);

it('prints every opening from another address after many new links, and says what is left out when there are too many', async () => {
  for (const [count, different] of [[300, false], [300, true], [3_000, true]] as const) {
    const input = await cases.typed!(), { signerId } = input.signers[0]!, strange = count / 2;
    const links = again(input, count, n => ({ id: 'link_' + n, apiKeyId: 'key_' + 'a'.repeat(22), ip: '192.0.2.1' }));
    const visits = again(input, count, n => ({ id: 'visit_' + n, type: 'link_opened', signerId, reason: 'Link generation ' + (n + 2), ...(n === strange ? { ip: '203.0.113.99', userAgent: 'Strange browser' } : { ip: different ? `10.0.${n >> 8}.${n & 255}` : '10.0.0.1', userAgent: 'Usual browser' }) }));
    const { text, seconds, certificate } = await certificateWith(input, links.flatMap((link, n) => [link, visits[n]!]));
    console.log('Finished many new links', JSON.stringify({ count, different, seconds: Math.round(seconds * 10) / 10, certificate: certificate.length }));
    expect(seconds).toBeLessThan(25); expect(certificate.length).toBeLessThan(900_000);
    if (count === 300) {
      expect(text).toContain(bare(`Event ID: visit_${strange}Time: ${visits[strange]!.occurredAt} UTC`));
      expect(text).toContain(bare('IP address recorded: 203.0.113.99 Reason: “Link generation 152” User-agent reported by the client: “Strange browser”'));
      expect(text.match(/EventID:visit_/g)).toHaveLength(different ? count : 3);
    // The signer's first visit, which every request here has, counts too.
    } else expect(text).toContain(bare(`Signing link used, ${count - 1} more times Signer 1: “Maya Example” All ${count + 1} times from ${count + 1} different IP addresses Different browsers or programs reported: 3 ${count - 1} of them are not printed here. The evidence of this request has each of them, with its time, IP address and browser. The sender can get it from the service.`));
  }
}, 120_000);

it('finishes when every event comes from somewhere else, and says how many places there were', async () => {
  const ip = (n: number) => `10.${n >> 16}.${n >> 8 & 255}.${n & 255}`, long = '\u0080'.repeat(1019);
  for (const [name, count, change, expected, forbidden] of [
    ['another browser each time', 30_000, (n: number) => ({ ip: n === 15_000 ? '203.0.113.99' : '192.0.2.1', userAgent: String(n).padStart(5, '0') + long }), ['All 29999 times from the IP address 192.0.2.1', 'Different browsers or programs reported: 29999', 'IP address recorded: 203.0.113.99'], 'different IP addresses'],
    ['another address each time', 30_000, (n: number) => ({ ip: n % 10 ? ip(n) : null, userAgent: String(n).padStart(5, '0') + long }), ['From 27000 different IP addresses. 3000 of the 30000 times had no recorded address.', `IP addresses recorded: ${ip(1)}, ${ip(2)}`, 'and 26980 more'], 'All 30000 times'],
    ['another person each time', 30_000, (n: number) => ({ type: 'placement_changed' as const, apiKeyId: n % 2 ? 'key_' + 'b'.repeat(22) : 'key_' + 'a'.repeat(22), person: { id: 'user:' + n, name: 'Person ' + n } }), ['Different people named by the connected software: 30000', 'Different API keys used: 2', 'All 30000 times without a recorded IP address', `Last of them: ${new Date(Date.UTC(2026, 1, 1, 0, 29_998)).toISOString()} UTC Presented document SHA-256`], 'Person named by the connected software: “Person 1”'],
  ] as const) {
    const input = await cases.typed!();
    const { certificate, seconds, pages, text } = await certificateWith(input, again(input, count, change));
    console.log('Finished ' + name, JSON.stringify({ count, seconds: Math.round(seconds * 10) / 10, certificate: certificate.length, pages }));
    for (const fact of expected) expect(text, name).toContain(bare(fact));
    expect(text, name).not.toContain(bare(forbidden));
    expect(seconds).toBeLessThan(25); expect(certificate.length).toBeLessThan(900_000);
  }
  // As many as can be printed, each with the longest texts. One more kind stays in full beside the one that is shortened.
  for (const count of [315, 2_000]) {
    const input = await cases.typed!(), { signerId } = input.signers[0]!;
    const many = again(input, count, n => ({ ip: ip(n), userAgent: String(n).padStart(5, '0') + long, apiKeyId: 'key_' + 'a'.repeat(22), person: { id: 'user:' + n, name: '王'.repeat(195) + n, email: 'a'.repeat(200) + '@example.com' } }));
    const few = again(input, 9, n => ({ id: 'visit_' + n, type: 'link_opened', signerId, ip: ip(n), userAgent: 'Browser ' + n }));
    const { certificate, seconds, pages, text } = await certificateWith(input, [...many, ...few]);
    console.log('Finished with the longest texts', JSON.stringify({ count, seconds: Math.round(seconds * 10) / 10, certificate: certificate.length, pages }));
    for (let n = 0; n < 9; n++) expect(text).toContain(`EventID:visit_${n}Time:`);
    if (count === 315) expect(text).toContain('EventID:again_157Time:');
    expect(seconds).toBeLessThan(25); expect(certificate.length).toBeLessThan(900_000);
  }
}, 240_000);

it('finishes with the most events that are printed in full, for 20 people with the longest browser texts', async () => {
  const input = await finished(Array.from({ length: LIMITS.signers }, (_, n) => ({ name: '王'.repeat(20) + n, typed: 'Signer ' + n }))), event = input.evidence[0]!;
  // The last kind is one that this version does not know yet. It still has to be printed.
  const types = ['invited', 'invite_failed', 'resent', 'link_opened', 'document_delivered', 'reminded'] as EvidenceEvent['type'][];
  input.evidence = input.evidence.filter(({ type }) => !types.includes(type));
  for (const type of types) for (const [person, { signerId }] of input.signers.entries()) for (let n = 0; n < 5; n++)
    input.evidence.push({ ...event, id: `${type}_${person}_${n}`, type, signerId, statement: null, ip: '192.0.2.1', reason: 'Link generation ' + n, userAgent: '\u0080'.repeat(1024) });
  const start = performance.now(), { certificate } = await engine.seal(input), seconds = (performance.now() - start) / 1000, { lines, feet } = await read(certificate);
  console.log('Finished the most events in full', JSON.stringify({ events: input.evidence.length, seconds: Math.round(seconds * 10) / 10, certificate: certificate.length, pages: feet.length }));
  expect(seconds).toBeLessThan(25);
  // The room that is set aside for a request has 1 MiB for everything that is not a drawing.
  expect(certificate.length).toBeLessThan(900_000);
  expect(lines.filter(({ text }) => text.startsWith('Event ID: '))).toHaveLength(input.evidence.length);
  expect(lines.filter(({ text }) => text === 'Reminder accepted by mail server')).toHaveLength(100);
}, 90_000);

it('can print every statement in another language letter for letter, and knows one that it would change', () => {
  const folder = new URL('../languages/statements/', import.meta.url);
  for (const name of readdirSync(folder).filter(each => each !== 'en-GB.txt'))
    for (const [text, words] of Object.entries(readStatements(name.split('.')[0]!, readFileSync(new URL(name, folder), 'utf8')).texts)) expect(printsExactly(String(words), formatValue), `${name}, ${text}`).toBe(true);
  expect(printsExactly('Potwierdzam, że {name} (zażółć gęślą jaźń) – Ștefan’s', formatValue)).toBe(true);
  // Quotation marks, other spaces, two spaces, and letters that the font or the code cannot print.
  for (const words of ['To jest „podpis”', 'To\u00a0jest', 'To  jest', ' To', 'اتفاق', 'ہے', 'সম্মতি', 'x′′']) expect(printsExactly(words, formatValue), words).toBe(false);
});
