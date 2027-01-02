import { expect, it } from 'vitest';
import { databaseUrl } from '../../store/__tests__/database.js';
import { madeLanguages } from '../../languages/__tests__/made.js';
import { CreateSignatureRequestSchema, SENDER_CONFIRMATION, SIGNER_CONSENT_VERSION, type SubmitSignatureInput } from '../../contract/index.js';
import { collect, fixture, origin } from './fixture.js';

const languages = madeLanguages('pl', 'ro');
type Fixture = Awaited<ReturnType<typeof fixture>>;
const choose = (f: Fixture, id: string, language: string | undefined, person = 0) => f.db.store.forAccount(f.caller.accountId, async tx => { const r = (await tx.lockRequest(id))!; r.request.signers[person]!.language = language; await tx.updateRequest(r); });
const answer = (f: Fixture, consent: object, typedName = 'Signer 0'): SubmitSignatureInput => ({ signature: { method: 'typed', typedName, ...(typedName === 'Signer 0' ? {} : { nameDifferenceAccepted: true }) },
  consent: { accepted: true, ...consent } as SubmitSignatureInput['consent'], documentSha256: f.doc.presentedSha256, printedDate: '2026-01-01 UTC' });
const signed = async (f: Fixture, id: string) => (await f.service.listEvidence(f.caller, id)).find(event => event.type === 'signed');
const reload = (path: string) => ({ code: 'invalid_request', issues: [{ path, message: 'Reload the document before signing.' }] });

it.skipIf(!databaseUrl)('shows a statement in the language of the signer, and records the words of the window in which the button was pressed', async () => {
  const f = await fixture(undefined, undefined, undefined, languages);
  try {
    const r = await f.create([1]); await f.invite(); const t = f.token(0);
    const before = await f.open(r.id, t);
    expect([before.language, before.notes, before.consent.version]).toEqual([undefined, undefined, SIGNER_CONSENT_VERSION]);
    await choose(f, r.id, 'pl');
    const polish = await f.open(r.id, t);
    expect(polish).toMatchObject({ language: 'pl', consent: { version: '2026-12-31.v1/pl.1', text: expect.stringMatching(/^ż-pl I confirm that I am Signer 0,/) }, nameDifferenceStatement: expect.stringMatching(/^ż-pl .*Signer 0/), notes: { notTranslated: expect.stringMatching(/^ż-pl /), records: expect.stringMatching(/^ż-pl /) } });
    // A second window in another language changes what is stored. The first one still signs what it shows.
    await choose(f, r.id, 'ro');
    expect((await f.open(r.id, t)).language).toBe('ro');
    await f.service.submitSignature(r.id, t, answer(f, { version: polish.consent.version, language: 'pl' }, 'Another'), origin);
    expect(await signed(f, r.id)).toMatchObject({ statement: { version: '2026-12-31.v1/pl.1', text: polish.consent.text, language: 'pl', english: before.consent, agreedBy: 'Signer 0' },
      signature: { nameDifferenceStatement: polish.nameDifferenceStatement, nameDifference: { version: '2026-12-31.name.v1/pl.1', language: 'pl', english: { version: '2026-12-31.name.v1', text: before.nameDifferenceStatement } } } });
    // The evidence keeps its words, whatever is stored or switched on later. What the certificate says is only from there.
    const event = await signed(f, r.id);
    await choose(f, r.id, undefined); await f.finalise(r.id);
    const sealed = JSON.parse((await collect(await f.service.readFile(f.caller, r.id, 'sealed'))).toString()) as { input: { evidence: unknown[] } };
    expect(sealed.input.evidence).toContainEqual(event);
  } finally { await f.db.close(); }
});

it.skipIf(!databaseUrl)('refuses any pair of version and language that it did not show, and never takes words from a browser', async () => {
  const f = await fixture(undefined, undefined, undefined, new Map([...languages].slice(0, 1)));
  try {
    const r = await f.create([1]); await f.invite(); const t = f.token(0);
    await choose(f, r.id, 'pl'); await f.open(r.id, t);
    const refused = (consent: object) => expect(f.service.submitSignature(r.id, t, answer(f, consent), origin)).rejects;
    await refused({ version: '2026-12-31.v1/pl.2', language: 'pl' }).toMatchObject(reload('consent.version'));
    await refused({ version: SIGNER_CONSENT_VERSION, language: 'pl' }).toMatchObject(reload('consent.version'));
    await refused({ version: '2026-12-31.v1/pl.1' }).toMatchObject(reload('consent.version'));
    await refused({ version: '2027-01-02.v2/pl.1', language: 'pl' }).toMatchObject(reload('consent.version'));
    // Romanian is not switched on here.
    await refused({ version: '2026-12-31.v1/ro.1', language: 'ro' }).toMatchObject(reload('consent.language'));
    await refused({ version: '2026-12-31.v1/pl.1', language: 'pl', text: 'Other words' }).toMatchObject({ code: 'invalid_request' });
    expect(await signed(f, r.id)).toBeUndefined();
    await f.service.submitSignature(r.id, t, answer(f, { version: '2026-12-31.v1/pl.1', language: 'pl' }), origin);
    // The name is the one on the invitation, so nothing is said about a different one.
    expect((await signed(f, r.id))?.signature).toEqual({ method: 'typed', typedName: 'Signer 0', imageSha256: null, nameDifferenceStatement: null });
  } finally { await f.db.close(); }
});

it.skipIf(!databaseUrl)('is in English again when the language of a signer is switched off, and takes a page that says nothing about a language', async () => {
  const f = await fixture();
  try {
    const r = await f.create([1]); await f.invite(); const t = f.token(0);
    await choose(f, r.id, 'pl');
    const view = await f.open(r.id, t);
    expect([view.language, view.notes, view.consent.version]).toEqual([undefined, undefined, SIGNER_CONSENT_VERSION]);
    await f.service.submitSignature(r.id, t, answer(f, { version: SIGNER_CONSENT_VERSION }), origin);
    expect((await signed(f, r.id))?.statement).toEqual({ ...view.consent, agreedBy: 'Signer 0' });
  } finally { await f.db.close(); }
});

/** What the sender asked for, what the customer has as default, and what is then stored. */
it.skipIf(!databaseUrl).each([[undefined, undefined, undefined], [undefined, 'pl', 'pl'], ['ro', undefined, 'ro'], ['ro', 'pl', 'ro'], ['en-GB', 'pl', undefined], ['en-GB', undefined, undefined]] as const)('the sender says %s and the customer has %s', async (asked, usual, stored) => {
  const f = await fixture(undefined, undefined, undefined, languages);
  try {
    if (usual) await f.service.saveAccountLanguage(f.caller, { language: usual });
    const input = CreateSignatureRequestSchema.parse({ documentId: f.doc.id, title: 'Agreement', senderName: 'Sender', signers: [{ key: 'one', name: 'Signer 0', email: 'one@example.com', ...(asked ? { language: asked } : {}) }], senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' } });
    const made = await f.service.createRequest(f.caller, input, origin);
    expect([made.signers[0]!.language, 'language' in made.signers[0]!]).toEqual([stored, stored !== undefined]);
    // A later default is only for later requests.
    await f.service.saveAccountLanguage(f.caller, { language: usual === 'pl' ? 'en-GB' : 'pl' });
    await f.invite(); const t = f.token(0);
    expect((await f.open(made.id, t)).language).toBe(stored);
    // The signer has the last word, whatever was asked for. No event tells about it.
    for (const choice of ['pl', 'ro', 'en-GB', 'ro'] as const) {
      const before = await f.service.listEvidence(f.caller, made.id), words = await f.service.chooseLanguage(made.id, t, { language: choice });
      expect(words).toMatchObject(choice === 'en-GB' ? { consent: { version: SIGNER_CONSENT_VERSION } } : { language: choice, consent: { version: `2026-12-31.v1/${choice}.1` }, notes: { records: expect.stringMatching(`^ż-${choice} `) } });
      expect('language' in words).toBe(choice !== 'en-GB');
      expect(await f.service.listEvidence(f.caller, made.id)).toEqual(before);
      expect((await f.open(made.id, t)).consent).toEqual(words.consent);
    }
    // What counts afterwards is the language of the signature, and then nothing can be chosen any more.
    await f.service.submitSignature(made.id, t, answer(f, { version: '2026-12-31.v1/pl.1', language: 'pl' }), origin);
    expect((await f.service.getRequest(f.caller, made.id)).signers[0]!.language).toBe('pl');
    expect((await f.service.signingOutcome(made.id, t)).language).toBe('pl');
    await expect(f.service.chooseLanguage(made.id, t, { language: 'ro' })).rejects.toMatchObject({ code: 'link_invalid' });
  } finally { await f.db.close(); }
});

it.skipIf(!databaseUrl)('refuses a language that is not switched on, and keeps the default of a customer apart and through a new name', async () => {
  const f = await fixture(undefined, undefined, undefined, new Map([...languages].slice(0, 1)));
  try {
    const off = (path: string) => ({ code: 'invalid_request', issues: [{ path, message: 'This language is not switched on. Available: en-GB, pl' }] });
    await expect(f.service.saveAccountLanguage(f.caller, { language: 'ro' })).rejects.toMatchObject(off('language'));
    const input = CreateSignatureRequestSchema.parse({ documentId: f.doc.id, title: 'Agreement', senderName: 'Sender', signers: ['pl', 'ro'].map((language, n) => ({ key: 'k' + n, name: 'Signer', email: 'one@example.com', language })), senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' } });
    await expect(f.service.createRequest(f.caller, input, origin)).rejects.toMatchObject(off('signers.1.language'));
    const r = await f.create([1]); await f.invite();
    await expect(f.service.chooseLanguage(r.id, f.token(0), { language: 'ro' })).rejects.toMatchObject(off('language'));
    expect(await f.service.saveAccountLanguage(f.caller, { language: 'pl' })).toEqual({ language: 'pl', available: ['en-GB', 'pl'] });
    await f.db.store.forAccount(f.caller.accountId, tx => tx.renameAccount('Another name'));
    expect((await f.service.accountLanguage(f.caller)).language).toBe('pl');
    expect((await f.service.accountLanguage(f.other)).language).toBe('en-GB');
    expect(await f.db.store.forAccount(f.caller.accountId, tx => tx.getAccount())).toMatchObject({ name: 'Another name', language: 'pl' });
    // A default that is no longer switched on counts as English, and nobody is stopped by it.
    await f.db.store.forAccount(f.caller.accountId, tx => tx.saveAccountLanguage('ro'));
    expect((await f.service.accountLanguage(f.caller)).language).toBe('en-GB');
    expect((await f.create([1])).signers[0]).not.toHaveProperty('language');
    await f.service.saveAccountLanguage(f.caller, { language: 'en-GB' });
    expect(await f.db.store.forAccount(f.caller.accountId, tx => tx.getAccount())).not.toHaveProperty('language');
  } finally { await f.db.close(); }
});

it.skipIf(!databaseUrl)('writes every email in the language that the signer chose last, and nobody can put code into it', async () => {
  const f = await fixture(undefined, undefined, undefined, languages), day = 86_400_000;
  const work = async () => {
    await f.service.remindDue(100);
    for (const { id, attempt, job } of await f.db.store.system.claimJobs(100, 60)) {
      if (job.kind === 'remind_signer') await f.service.runRemindSigner(job); else if (job.kind === 'invite_signer') await f.service.runInviteSigner(job);
      else if (job.kind === 'finalise_request') await f.service.runFinalise(job); else if (job.kind === 'notify_outcome') await f.service.runNotifyOutcome(job);
      await f.db.store.system.completeClaim(id, attempt);
    }
    return f.messages.splice(0).sort((one, two) => one.to.email.localeCompare(two.to.email));
  };
  const link = (text: string) => new URL(/https:\S+/.exec(text)![0]);
  try {
    const title = '<img src=x> "Miete"', r = await f.create([1, 1], true, undefined, { title, senderName: '<b>Sender</b>', message: '<script>1</script>', remindEveryDays: 3, expiresInDays: 90 });
    await choose(f, r.id, 'pl');
    const [polish, plain] = await work();
    expect(polish!.subject).toBe('ż-pl Sign <img src=x> "Miete" — named sender: <b>Sender</b>');
    expect(polish!.text).toMatch(/^ż-pl A signing request for <img src=x> "Miete" names <b>Sender<\/b> as the sender/);
    expect(polish!.html).toMatch(/^<div lang="pl"><p style="[^"]+">ż-pl A signing request for &lt;img src=x&gt; &quot;Miete&quot; names &lt;b&gt;Sender&lt;\/b&gt; as the sender and asks you to sign\.<br>&lt;script&gt;1&lt;\/script&gt;<\/p><p><a href="[^"]+">ż-pl Open the document to sign<\/a><\/p><p style="[^"]+">[^<]+<\/p><\/div>$/);
    expect(link(polish!.text).search).toBe('?language=pl');
    // English emails are as they always were.
    expect([plain!.subject.startsWith('Sign <img'), plain!.html!.startsWith('<p style='), plain!.html!.includes('lang='), link(plain!.text).search]).toEqual([true, true, false, '']);

    const t = new URLSearchParams(link(polish!.text).hash.slice(1)).get('t')!;
    await f.service.chooseLanguage(r.id, t, { language: 'ro' });
    f.advance(3 * day);
    const [reminder, other] = await work();
    expect(reminder!.subject).toMatch(/^ż-ro Reminder: ż-ro Sign /);
    expect(reminder!.text).toMatch(/\nż-ro You can sign it until 1 aprilie 2026 la 00:00 UTC\.\nż-ro You do not want to sign\?/);
    expect(link(reminder!.text).search).toBe('?language=ro');
    expect(other!.text).toContain('\nYou can sign it until 1 April 2026 at 00:00 UTC.\n');

    // The signature was made in a window that was still in Polish.
    await f.open(r.id, t);
    await f.service.submitSignature(r.id, t, { ...answer(f, { version: '2026-12-31.v1/pl.1', language: 'pl' }), printedDate: '2026-01-04 UTC' }, origin);
    await f.sign(r.id, new URLSearchParams(link(other!.text).hash.slice(1)).get('t')!);
    await work();
    const [files, theirs] = [...await work(), ...f.messages];
    expect([files!.subject, theirs!.subject]).toEqual(['ż-pl Signature request update', 'Signature request update']);
    expect(files!.text).toMatch(/^ż-pl The service has recorded all required signatures .* ż-pl Download your signed files using the link below by .*\nż-pl Sealed PDF SHA-256: [0-9a-f]{64}\nż-pl Certificate SHA-256: [0-9a-f]{64}\n/);
    expect(files!.html).toContain('>ż-pl Download your signed files</a>');
    expect([link(files!.text).pathname.startsWith('/files/'), link(files!.text).search]).toEqual([true, '?language=pl']);
    expect((await f.service.openFiles(r.id, new URLSearchParams(link(files!.text).hash.slice(1)).get('t')!)).language).toBe('pl');
  } finally { await f.db.close(); }
});
