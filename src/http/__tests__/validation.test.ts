import { expect, test } from 'vitest';
import { SENDER_CONFIRMATION } from '../../contract/index.js';
import { fixture, id, token } from './fixture.js';

test('malformed paths, JSON and unknown fields produce validation errors', async () => {
  const f = await fixture();
  try {
    expect((await f.call('/v1/documents/bad')).status).toBe(400);
    const create = '/v1/signature-requests';
    const headers = { 'content-type': 'application/json' };
    const malformed = await f.call(create, { method: 'POST', headers, body: '{' });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error.code).toBe('invalid_json');
    const unknown = await f.call(create, { method: 'POST', headers, body: '{"unknown":true}' });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.issues).toContainEqual({ path: 'unknown', message: 'Unknown field' });
    const file = await f.call('/v1/signature-requests/' + id + '/files/signed.pdf');
    expect(file.status).toBe(400);
    expect((await file.json()).error.issues[0].path).toBe('file');
    expect(f.signing.readFile).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('control characters in text are rejected before creation', async () => {
  const f = await fixture();
  try {
    const body = {
      documentId: 'doc_' + 'a'.repeat(26), title: 'Agreement', senderName: 'Sender',
      signers: [{ key: 'one', name: 'Signer\u0000Name', email: 'signer@example.com' }],
      senderConfirmation: { version: SENDER_CONFIRMATION.version, accepted: true, confirmedBy: 'Sender' },
    };
    const response = await f.call('/v1/signature-requests', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'control' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.issues[0].path).toBe('signers.0.name');
    expect(f.signing.createRequest).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('unexpected query parameters and bodies are rejected', async () => {
  const f = await fixture();
  try {
    for (const path of ['/v1/signature-requests?extra=1', '/v1/documents/doc_' + 'a'.repeat(26) + '?extra=1']) {
      const response = await f.call(path);
      expect(response.status).toBe(400);
      expect((await response.json()).error.issues).toContainEqual({ path: 'extra', message: 'Unknown field' });
    }
    const link = await f.call('/link/sign/' + id + '?extra=1', { headers: { authorization: 'Bearer ' + token } });
    expect(link.status).toBe(400);
    const body = await f.call('/v1/signature-requests/' + id + '/send', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(body.status).toBe(400);
    expect((await body.json()).error.code).toBe('invalid_request');
  } finally { await f.close(); }
});

test('seed 2: an object in a text field is rejected without an internal error', async () => {
  const f = await fixture();
  try {
    const response = await f.call('/v1/signature-requests/' + id + '/void', {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({reason:{length:{toString:1}}}),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('invalid_request');
    expect(f.logger.error).not.toHaveBeenCalled();
  } finally {await f.close();}
});

test('a refusal has a name for the page for signing, and nobody else gets one', async () => {
  const f = await fixture();
  try {
    const send = async (path: string, body: unknown, headers = {}) => (await (await f.call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json()).error.issues;
    const plain = { path: 'reason', message: 'Use plain text' };
    expect(await send('/link/sign/' + id + '/decline', { reason: 'a\u0000' }, { authorization: 'Bearer ' + token })).toEqual([{ ...plain, text: { name: 'refused.plain' } }]);
    const issues = await send('/v1/signature-requests/' + id + '/void', { reason: 'a\u0000' }, { 'idempotency-key': 'k' });
    expect(issues).toEqual([plain]);
  } finally { await f.close(); }
});
