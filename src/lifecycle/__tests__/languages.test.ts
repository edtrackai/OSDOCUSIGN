import { expect, it } from 'vitest';
import { databaseUrl } from '../../store/__tests__/database.js';
import { madeLanguages } from '../../languages/__tests__/made.js';
import { SIGNER_CONSENT_VERSION, type SubmitSignatureInput } from '../../contract/index.js';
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
