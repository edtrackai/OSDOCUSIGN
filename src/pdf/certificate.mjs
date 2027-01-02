import { PageSizes, rgb } from 'pdf-lib';

// One font in several sizes. A second font for bold letters would make every certificate larger.
const ink = rgb(0.1, 0.11, 0.13), quiet = rgb(0.36, 0.38, 0.42), lineColour = rgb(0.8, 0.82, 0.85);
const styles = {
  title: { size: 20, height: 26, colour: ink, before: 0, keep: true },
  section: { size: 15, height: 20, colour: ink, before: 26, keep: true, rule: true },
  block: { size: 12.5, height: 17, colour: ink, before: 20, keep: true, rule: true },
  part: { size: 11, height: 15, colour: ink, before: 14, keep: true },
  record: { size: 9.5, height: 13, colour: ink, before: 10, keep: true },
  label: { size: 8.5, height: 11.5, colour: quiet, before: 8, keep: true },
  large: { size: 14, height: 19, colour: ink, before: 1 },
  value: { size: 10.5, height: 14, colour: ink, before: 1 },
  note: { size: 9, height: 12.5, colour: quiet, before: 6 },
  empty: { size: 10.5, height: 14, colour: quiet, before: 1 },
  who: { size: 9, height: 12, colour: quiet, before: 0 },
  small: { size: 8, height: 11, colour: ink, before: 1 },
};
const [pageWidth, pageHeight] = PageSizes.A4;
const left = 56, right = pageWidth - 56, top = pageHeight - 56, bottom = 66, hanging = 12;

/**
 * A text from outside always stands in quotation marks. Everything inside it that looks like them is printed as plain ones,
 * so that it cannot end its own quotation and go on like a sentence of the service.
 */
const marks = /[\u201c-\u201f\u02ba\u02dd\u02ee\u2033\u2034\u2036\u2037\u2057\u275d\u275e\u2e42\u301d-\u301f\uff02]|[\u2018-\u201b\u02b9\u02bb-\u02bd\u1fbd\u1fbf\u1ffe\u2032\u2035\u275b\u275c]{2}/g;
const quoted = text => `“${text.replace(marks, '"')}”`;

/** Whether the certificate prints a text letter for letter. Only such words may be a statement that people agree to. */
export const printsExactly = (text, printable) => quoted(printable(oneSpace(text))) === `“${text}”`;

/** Any space between words is printed as one, so that nobody can move words to another place on the page. */
const oneSpace = text => text.replace(/[\s\p{White_Space}]+/gu, ' ').trim();

/** Writes lines from the top to the bottom, in the order in which they are read and copied. */
function layout(pdf, font, printable) {
  const pages = [], widths = new Map();
  let page, y = 0, waiting = [], together = false;
  function width(char, size) {
    let one = widths.get(char);
    if (one === undefined) widths.set(char, one = font.widthOfTextAtSize(char, 1));
    return one * size;
  }
  function breakLines(text, size, exact, hang) {
    const lines = [];
    let line = '', used = 0;
    const room = () => right - left - (lines.length ? hang : 0);
    const end = () => { lines.push(line); line = ''; used = 0; };
    // The code of a letter is never torn apart.
    const add = word => {
      for (const [part] of word.matchAll(/\[U\+[0-9A-F]+\]|./gu)) {
        const more = [...part].reduce((sum, char) => sum + width(char, size), 0);
        if (line && used + more > room()) end();
        line += part; used += more;
      }
    };
    if (exact) add(text);
    else for (const word of text.split(' ')) {
      const space = line ? width(' ', size) : 0;
      if (line) {
        let more = space;
        for (const char of word) if (used + (more += width(char, size)) > room()) break;
        if (used + more > room()) end();
        else { line += ' '; used += space; }
      }
      add(word);
    }
    end();
    return lines;
  }
  const space = item => page && y < top ? item.before : 0;
  function place(items) {
    const needed = items.reduce((sum, item, index) => sum + item.height + (index ? item.before : space(item)), 0);
    if (needed > top - bottom && items.length > 1) { for (const item of items) place([item]); return; }
    if (!page || y - needed < bottom) {
      page = pdf.addPage(PageSizes.A4); pages.push(page); y = top;
      // Set once. Given with every line, it would be listed on the page as often.
      page.setFont(font);
    }
    for (const item of items) {
      if (item.rule && y < top) page.drawLine({ start: { x: left, y: y - 9 }, end: { x: right, y: y - 9 }, thickness: 0.6, color: lineColour });
      y -= space(item) + item.height;
      item.draw(y);
    }
  }
  // Whatever belongs to the next line waits for it, so that no title stands alone at the end of a page.
  function add(item) {
    waiting.push(item);
    if (!together && !item.keep) flush();
  }
  function flush() {
    const items = waiting;
    waiting = [];
    if (items.reduce((sum, item) => sum + item.before + item.height, 0) <= top - bottom) { if (items.length) place(items); return; }
    // More than a page can hold is broken where the page ends, but still never after a title.
    let group = [];
    for (const item of items) { group.push(item); if (!item.keep) { place(group); group = []; } }
    if (group.length) place(group);
  }
  function write(style, value, { exact = false, hang = 0 } = {}) {
    const { size, height, colour, before, keep, rule } = styles[style];
    const text = printable(exact ? value : oneSpace(value));
    for (const [index, line] of breakLines(text, size, exact, hang).entries())
      add({ before: index ? 0 : before, height, keep, rule: rule && !index, draw: y => page.drawText(line, { x: left + (index ? hang : 0), y: y + (height - size) / 2 + size * 0.15, size, color: colour }) });
  }
  return {
    /** A text of the service. */
    write,
    /** A text that may hold words from outside. Its further lines are moved in, so that none of them can pass for a new one. */
    quote: (style, value, options) => write(style, value, { ...options, hang: hanging }),
    picture(image, width, height) {
      add({ before: 4, height: height + 12, draw: y => {
        page.drawRectangle({ x: left, y, width: width + 12, height: height + 12, borderWidth: 0.6, borderColor: lineColour });
        page.drawImage(image, { x: left + 6, y: y + 6, width, height });
      } });
    },
    /** Keeps everything on one page, when one page can hold it. */
    together(block) {
      together = true;
      block();
      together = false;
      flush();
    },
    newPage() { y = 0; },
    /** How many pages there are is only known at the end. */
    finish(footer) {
      flush();
      for (const [index, each] of pages.entries()) {
        const count = `${index + 1} of ${pages.length}`, size = 8;
        each.drawLine({ start: { x: left, y: 48 }, end: { x: right, y: 48 }, thickness: 0.6, color: lineColour });
        each.drawText(printable(footer), { x: left, y: 34, size, color: quiet });
        each.drawText(count, { x: right - font.widthOfTextAtSize(count, size), y: 34, size, color: quiet });
      }
    },
  };
}

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** To the second. The technical part has the exact time. */
function readable(instant) {
  const date = new Date(instant), iso = date.toISOString();
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${iso.slice(11, 19)} UTC`;
}
/** More of the same than this is shortened: the first one, how many there were in between, and the last one. */
const repeated = 5;
/** So many events can be printed in the time and the room that a certificate has, even with the longest texts. One with a person counts twice. */
const mostPrinted = 650;
/** Only events that agree in all of this are the same. With too many different ones, less and less has to agree. */
const sameness = [['apiKeyId', 'person', 'reason', 'ip', 'userAgent'], ['apiKeyId', 'person', 'reason', 'ip'], ['apiKeyId', 'person', 'reason'], []];
/** Every link has its own number. That alone does not make a visit another one. */
const numbered = new Set(['link_opened', 'document_delivered']);
/**
 * The events to print, with their numbers. A request can collect tens of thousands of them, by reminders over months or
 * when boxes are saved again and again, and a certificate with all of them would never be finished. What somebody
 * accepted or signed is never shortened, and a visit from another address or browser is printed like the first one.
 * Only when that makes too many, the kind of event with the most of them is shortened further.
 */
function shorten(evidence) {
  const shown = [], kinds = new Map();
  for (const [index, event] of evidence.entries()) {
    if (event.statement || event.signature || event.files || event.template) { shown.push({ index, event }); continue; }
    const kind = JSON.stringify([event.type, event.signerId, event.documentSha256]);
    if (kinds.has(kind)) kinds.get(kind).all.push({ index, event });
    else kinds.set(kind, { all: [{ index, event }], step: 0 });
  }
  const list = [...kinds.values()], room = printed => printed.reduce((sum, { event }) => sum + (event.person ? 2 : 1), 0);
  for (const kind of list) kind.printed = shortenKind(kind);
  for (;;) {
    const open = list.filter(({ step }) => step < sameness.length - 1);
    if (!open.length || list.reduce((sum, { printed }) => sum + room(printed), room(shown)) <= mostPrinted) break;
    const largest = open.reduce((most, kind) => room(kind.printed) > room(most.printed) ? kind : most);
    largest.step++;
    largest.printed = shortenKind(largest);
  }
  for (const { printed } of list) for (const each of printed) shown.push(each);
  return shown.sort((a, b) => a.index - b.index);
}
function shortenKind({ all, step }) {
  const groups = new Map();
  for (const each of all) {
    const key = JSON.stringify(sameness[step].map(name => name === 'reason' && numbered.has(each.event.type) ? null : each.event[name]));
    if (groups.has(key)) groups.get(key).push(each);
    else groups.set(key, [each]);
  }
  return [...groups.values()].flatMap(group => group.length <= repeated ? group
    : [group[0], { ...group[1], more: group.length - 2, until: group.at(-2).event.occurredAt, all: group.length, ...compare(group) }, group.at(-1)]);
}
/** What shortened events have in common, and how much they differ. This is about the first and the last one too. */
function compare(group) {
  const different = name => [...new Map(group.flatMap(({ event }) => event[name] ? [[JSON.stringify(event[name]), event[name]]] : [])).values()];
  const without = name => group.filter(({ event }) => !event[name]).length;
  const some = values => values.slice(0, 20).join(', ') + (values.length > 20 ? ` and ${values.length - 20} more` : '');
  const ips = different('ip'), missing = without('ip'), keys = different('apiKeyId'), people = different('person'), browsers = different('userAgent'), reasons = different('reason');
  const count = group.length, place = ips.length === 1 ? `from the IP address ${ips[0]}` : `from ${ips.length} different IP addresses`;
  const from = !ips.length ? 'without a recorded IP address' : missing ? `${place}. ${missing} of the ${count} times had no recorded address.` : place;
  const mixed = (name, values) => values.length > 1 || values.length === 1 && without(name) > 0;
  const differences = [], details = [];
  if (mixed('person', people)) { differences.push(`Different people named by the connected software: ${people.length}`); details.push(['IDs given by the connected software', some(people.map(({ id }) => quoted(oneSpace(id))))]); }
  if (mixed('apiKeyId', keys)) { differences.push(`Different API keys used: ${keys.length}`); details.push(['API keys used', some(keys)]); }
  if (ips.length > 1) details.push(['IP addresses recorded', some(ips)]);
  if (mixed('userAgent', browsers)) { differences.push(`Different browsers or programs reported: ${browsers.length}`); details.push(['Different user-agents reported by the clients', String(browsers.length)]); }
  else if (browsers.length) details.push(['User-agent reported by the client', 'the same each time']);
  if (reasons.length) details.push([reasons.length > 1 ? 'Reasons' : 'Reason', some(reasons.map(reason => quoted(oneSpace(reason))))]);
  return { from, missing: ips.length ? missing : 0, differences, details, person: people.length === 1 && !without('person') ? people[0] : undefined, apiKeyId: keys.length === 1 && !without('apiKeyId') ? keys[0] : null, anyKey: keys.length > 0 };
}
const notPrinted = more => `${more} of them are not printed here. The evidence of this request has each of them, with its time, IP address and browser. The sender can get it from the service.`;
/** Browsers send up to 1,024 letters, and some of those can need a code of six. Ordinary ones are shorter than this. */
const agentLetters = 400;

const descriptions = { document_delivered: 'document released for download', link_opened: 'signing link used', signed: 'signature recorded', invited: 'invitation accepted by mail server', invite_failed: 'invitation send attempt failed', reminded: 'reminder accepted by mail server', sent: 'request started', resent: 'replacement links issued', declined: 'decline recorded', completed: 'completion recorded' };
const describe = type => descriptions[type] ?? type.replaceAll('_', ' ');
const capital = text => text[0].toUpperCase() + text.slice(1);

/** People first: what this is, who signed and what happened. Everything that is only needed for checking comes last. */
export function writeCertificate(pdf, font, { input, statement, sealedSha256, drawings, printable, printedName }) {
  const { write, quote, picture, together, newPage, finish } = layout(pdf, font, printable);
  const name = value => quoted(printedName(oneSpace(value)));
  const numbers = new Map(input.signers.map(({ signerId }, index) => [signerId, index + 1]));
  const fact = (label, value) => { write('label', label); write('value', value); };
  const text = (label, value, style = 'value') => { write('label', label); quote(style, value); };
  const lines = value => { for (const line of value.split('\n')) if (line) quote('value', quoted(line)); else write('empty', '(empty line)'); };
  const last = new Map(input.signers.map(signer => [signer.signerId, input.evidence.find(event => event.type === 'document_delivered' && event.signerId === signer.signerId
    && event.documentSha256 === input.presentedSha256 && Date.parse(event.occurredAt) <= Date.parse(signer.signedAt))]));
  const count = input.signers.length, events = shorten(input.evidence);

  write('title', 'Certificate of recorded electronic signatures');
  write('note', 'The service records signing-link use, submitted signatures and statements. The service has not verified the identities of the people using the links.');
  text('Title', quoted(input.title), 'large');
  text('Sender name supplied with the request', name(input.senderName));
  text('Account recorded by the service', name(input.account.name));
  text('Statement accepted with the supplied name', name(statement.agreedBy));
  fact('Signatures', count === 1 ? 'The only signer has signed' : `All ${count} signers have signed`);
  fact('Last signature recorded by the service', readable(input.allSignedAt));
  if (input.filledIn) write('note', 'Signers filled in some boxes themselves. What they filled in is listed with each signer, in quotation marks. Letters that cannot be printed stand there as codes. The service does not check whether it is true. Everybody was shown what people with an earlier place in the signing order had filled in. People with the same place in the order did not see what the others filled in.');

  for (const signer of input.signers) {
    const { method, typedName } = signer.signature, delivered = last.get(signer.signerId);
    const signed = input.evidence.find(event => event.type === 'signed' && event.signerId === signer.signerId);
    const difference = signed?.signature?.nameDifferenceStatement, translated = signed?.signature?.nameDifference;
    together(() => {
      write('block', `Signer ${numbers.get(signer.signerId)} of ${count}`);
      text('Name supplied with the request', name(signer.name), 'large');
      text('Email address supplied with the request', quoted(signer.email));
      fact('Signature recorded', readable(signer.signedAt));
      fact('IP address recorded for the submission', signer.ip ?? 'Unavailable');
      if (method === 'typed') { write('label', 'Signature, typed'); quote('large', quoted(typedName), { exact: true }); }
      else {
        const { image, width, height } = drawings.get(signer.signerId);
        write('label', 'Signature, drawn');
        picture(image, width, height);
      }
      if (signed?.statement?.language) fact('Language of the page at signing', languages.of(signed.statement.language));
      if (difference) text(translated ? `Confirmed by this signer in ${languages.of(translated.language)}` : 'Confirmed by this signer', quoted(difference));
      write('note', delivered ? `The service released the complete document for download by this signer: ${readable(delivered.occurredAt)}. This does not show that the signer received or read it.`
        : 'No release of the complete document recorded before this signature.');
    });
    const entries = input.filledIn?.entries[signer.signerId] ?? [];
    if (entries.length) write('part', 'Filled in by this signer');
    for (const { question, typed, state, printed } of entries) {
      quote('label', question === undefined ? 'Initials typed' : `Filled in for ${quoted(question)}`);
      if (typed === undefined) write('value', state);
      else lines(typed);
      if (printed !== undefined) quote('who', `Printed as ${quoted(printed)}`);
    }
  }

  // A filled-in PDF was never uploaded. The service made it from a template, and that is what people signed.
  const made = input.evidence.find(event => event.type === 'created')?.template, filled = made?.values && made;
  if (filled && Object.keys(filled.values).length) {
    write('section', 'Texts filled in before sending');
    for (const [blank, value] of Object.entries(filled.values)) { write('label', `Filled in for ${blank}`); lines(value); }
  }

  write('section', 'What the service recorded');
  for (const { index, event, more, until, all, from, missing, differences, ...same } of events) together(() => {
    const { person, apiKeyId } = more ? same : event;
    write('label', more ? `${readable(event.occurredAt)} to ${readable(until)}` : `${index + 1}.  ${readable(event.occurredAt)}`);
    write('value', capital(describe(event.type)) + (more ? `, ${more} more times` : ''));
    if (event.signerId) quote('who', numbers.has(event.signerId) ? `Signer ${numbers.get(event.signerId)}: ${name(input.signers[numbers.get(event.signerId) - 1].name)}` : `Signer: ${name(event.signerId)}`);
    if (person) quote('who', `Person named by the connected software: ${name(person.name)} (${person.email === undefined ? name(person.id) : quoted(person.email)})`);
    if (apiKeyId) write('who', 'An API key was used');
    if (more) { write('who', missing ? capital(from) : `All ${all} times ${from}`); for (const each of differences) write('who', each); write('who', notPrinted(more)); }
  });

  newPage();
  write('section', 'Technical details');
  write('note', 'For checking the files and the proof. Events have the same numbers as above.');
  const detail = (label, value) => quote('small', `${label}: ${value}`);
  const fingerprint = (label, value) => { write('label', label); write('small', value); };
  fingerprint('Request', input.requestId);
  fingerprint('Account', input.account.id);
  fingerprint(filled ? `SHA-256 of the document that the service made from template ${filled.id}, version ${filled.version}, and the texts filled in` : 'Uploaded original SHA-256', input.originalSha256);
  fingerprint('Presented document SHA-256', input.presentedSha256);
  fingerprint('Sealed SHA-256', sealedSha256);
  fingerprint('Last signature recorded by the service, exact time', `${input.allSignedAt} UTC`);

  write('block', 'The proof');
  write('note', 'The detached Ed25519 proof shows that the holder of this service’s proof key signed the fingerprints of the exact ' + (filled ? 'filled-in document' : 'original document') + ', presented PDF, sealed PDF and certificate together with the completion time recorded by the service. It does not show when or whether the files were sent to anyone.');
  if (input.signing) {
    const { subject, issuer, serialNumber, sha256 } = input.signing.certificate;
    write('block', 'Digital signature of the service');
    write('note', 'The sealed PDF and this certificate each contain a digital signature of the organisation that runs this service. It is not the personal signature of anybody named here.');
    write('label', 'Signing certificate of the service'); quote('small', quoted(subject));
    write('label', 'Issued by'); quote('small', quoted(issuer));
    fingerprint('Serial number', serialNumber);
    fingerprint('SHA-256 of the signing certificate', sha256);
  }

  write('block', 'Statements');
  for (const [index, event] of input.evidence.entries()) if (event.statement) together(() => {
    write('record', `Event ${index + 1}: ${event.statement === statement ? 'statement accepted for the sender' : event.signerId ? `statement accepted by signer ${numbers.get(event.signerId)}` : 'statement accepted'}`);
    detail('Name recorded with acceptance', name(event.statement.agreedBy));
    agreed(event.statement, event.statement.text);
    const difference = event.signature?.nameDifference;
    if (difference) { write('small', 'Also confirmed by this signer, about the typed name:'); agreed(difference, event.signature.nameDifferenceStatement); }
  });
  function agreed({ version, language, english }, words) {
    if (language) write('small', `The signer was shown this statement in ${languages.of(language)}:`);
    detail('Version', version);
    quote('small', quoted(words));
    if (!english) return;
    write('small', 'The English wording of the service, from which the words above were translated. The signer was not shown it.');
    detail('Version', english.version);
    quote('small', quoted(english.text));
  }

  write('block', 'Signers');
  for (const signer of input.signers) together(() => {
    const { typedName } = signer.signature, delivered = last.get(signer.signerId);
    write('record', `Signer ${numbers.get(signer.signerId)}`);
    detail('Signer ID', signer.signerId);
    detail('Signature recorded', `${signer.signedAt} UTC`);
    if (delivered) { detail('Released for download', `${delivered.occurredAt} UTC`); detail('SHA-256 of the released document', delivered.documentSha256); }
    if (typedName === undefined) detail('Drawing SHA-256', drawings.get(signer.signerId).sha256);
    else codePoints(typedName);
  });
  function codePoints(typed) {
    if (typed !== typed.normalize('NFC') || typed.match(marks)) detail('Exact typed Unicode code points', [...typed].map(char => 'U+' + char.codePointAt(0).toString(16).toUpperCase()).join(' '));
  }

  write('block', 'Events');
  for (const { index, event, more, until, all, from, details, anyKey, ...same } of events) together(() => {
    const { signature, template, files } = event, { person, apiKeyId } = more ? same : event;
    write('record', more ? `${more} more events: ${describe(event.type)}` : `Event ${index + 1}: ${describe(event.type)}`);
    if (more) { detail('First of them', `${event.occurredAt} UTC`); detail('Last of them', `${until} UTC`); }
    else { detail('Event ID', event.id); detail('Time', `${event.occurredAt} UTC`); }
    if (event.signerId) detail('Signer ID', event.signerId);
    if (person) detail('ID given by the connected software', name(person.id));
    if (apiKeyId) detail('API key used', apiKeyId);
    if (!event.signerId && !apiKeyId && !anyKey && !event.statement) detail('Actor identifier', 'Unavailable');
    detail('Presented document SHA-256', event.documentSha256);
    if (more) { detail(`All ${all} events together`, from); for (const [label, value] of details) detail(label, value); write('small', notPrinted(more)); return; }
    detail('IP address recorded', event.ip ?? 'Unavailable');
    for (const line of event.reason?.split('\n') ?? []) detail('Reason', quoted(line));
    if (event.userAgent) {
      const letters = [...oneSpace(event.userAgent)];
      detail('User-agent reported by the client' + (letters.length > agentLetters ? `, the first ${agentLetters} of ${letters.length} letters` : ''), quoted(letters.slice(0, agentLetters).join('')));
    }
    if (template) detail('Made from template', `${template.id}, version ${template.version}`);
    if (signature) {
      detail('Method', signature.method);
      if (signature.method === 'typed') { quote('small', `Typed text: ${quoted(signature.typedName)}`, { exact: true }); codePoints(signature.typedName); }
      else detail('Drawing SHA-256', signature.imageSha256);
      if (signature.earlierAnswersSha256) detail('SHA-256 of what earlier signers had filled in, as it was shown to this signer', signature.earlierAnswersSha256);
    }
    if (files) { detail('Sealed SHA-256', files.sealedSha256); detail('Certificate SHA-256', files.certificateSha256); }
  });
  finish(`Certificate for request ${input.requestId}`);
}
