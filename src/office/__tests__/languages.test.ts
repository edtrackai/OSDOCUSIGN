import { expect, test } from 'vitest';
import { SENDER_CONFIRMATION, type SignatureRequest } from '../../contract/index.js';
import { madeLanguages } from '../../languages/__tests__/made.js';
import { databaseUrl } from '../../store/__tests__/database.js';
import { officeFixture, refused } from './fixture.js';

const spoken = (r: SignatureRequest) => Object.fromEntries(r.signers.map(({ key, language }) => [key, language ?? null]));

test.skipIf(!databaseUrl)('the software says a language for each person of a template, and the office screens use the one of the customer', async () => {
  const t = await officeFixture(madeLanguages('pl', 'ro')), { client } = t.account;
  try {
    const document = await client.uploadPdf(t.f.bytes, 'lease.pdf'), box = (signer: string, x: number) => ({ signer, type: 'signature' as const, page: 1, x, y: 40, width: 120, height: 40 });
    const template = await client.createTemplate({ name: 'Lease', documentId: document.id, title: 'Lease', roles: [{ key: 'landlord', label: 'Landlord', order: 1 }, { key: 'tenant', label: 'Tenant', order: 2 }], placement: { mode: 'fields', fields: [box('landlord', 20), box('tenant', 200)] } });
    await client.saveAccountLanguage('pl');
    const person = (role: string, language?: string) => ({ role, name: 'Ada Signer', email: role + '@example.com', ...(language ? { language } : {}) });
    const guest = (language: string) => ({ key: 'guest', name: 'Cat Guest', email: 'cat@example.com', order: 3, language });
    const use = (people: ReturnType<typeof person>[], language: string) => client.createRequestFromTemplate({ template: { id: template.id }, people, extraPeople: [guest(language)], signaturePage: true, senderName: 'Example Ltd', send: false, senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Software user' } });
    expect(spoken(await use([person('tenant', 'ro'), person('landlord')], 'en-GB'))).toEqual({ landlord: 'pl', tenant: 'ro', guest: null });
    // The refusal names the place where the software wrote it, and not the one in the request that would have been made.
    await expect(use([person('tenant', 'uk'), person('landlord')], 'pl')).rejects.toMatchObject({ code: 'invalid_request', issues: [{ path: 'people.0.language' }] });
    await expect(use([person('tenant'), person('landlord')], 'uk')).rejects.toMatchObject({ code: 'invalid_request', issues: [{ path: 'extraPeople.0.language' }] });

    const ann = await t.open(), signer = (key: string, name = 'Signer') => ({ key, name, email: key + '@example.com', order: 1 });
    const draft = await ann.draft('Agreement', [signer('one'), signer('two')]);
    expect(spoken(draft)).toEqual({ one: 'pl', two: 'pl' });
    // A correction keeps what was settled. Only somebody new gets the default of today.
    await client.saveAccountLanguage('ro');
    const corrected = await ann.ok('createOfficeDraft', {}, { documentId: draft.documentId, title: 'Agreement', senderName: 'Example Ltd', signers: [signer('one', 'Corrected'), signer('three')], replaces: draft.id });
    expect(spoken(corrected)).toEqual({ one: 'pl', three: 'ro' });
    // The screens cannot show a language yet, so nobody can hand them one that would get lost.
    await refused(ann.call('createOfficeDraft', {}, { documentId: draft.documentId, title: 'Agreement', senderName: 'Example Ltd', signers: [{ ...signer('one'), language: 'pl' }] }), 400, 'invalid_request');
  } finally { await t.close(); }
}, 30_000);
