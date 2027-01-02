import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
const base = 'http://localhost:3000', key = { authorization: 'Bearer ' + process.env.API_KEY };
const md5 = text => createHash('md5').update(text).digest('hex');
async function call(method, path, body, type = 'application/json') {
  const response = await fetch(base + path, { method, body, headers: { ...key, 'idempotency-key': randomUUID(), ...(body ? { 'content-type': type } : {}) } });
  const text = await response.text(); if (!response.ok) throw new Error(path + ' ' + response.status + ' ' + text.slice(0, 300)); return text;
}
const confirm = { version: '2026-12-31.v1', accepted: true, confirmedBy: 'Trial' }, people = [{ role: 'one', name: 'Ann', email: 'ann@example.com' }];
const state = process.argv[3];
if (process.argv[2] === 'before') {
  const document = JSON.parse(await call('POST', '/v1/documents?filename=a.pdf', await readFile('dist/demo/original.pdf'), 'application/pdf'));
  const content = { name: 'T', documentId: document.id, title: 'T', roles: [{ key: 'one', label: 'One', order: 1 }], placement: { mode: 'signature_page' } };
  const template = JSON.parse(await call('POST', '/v1/templates', JSON.stringify(content)));
  const request = JSON.parse(await call('POST', '/v1/signature-requests/from-template', JSON.stringify({ template: { id: template.id }, people, senderName: 'S', senderConfirmation: confirm, send: false })));
  await writeFile(state, JSON.stringify({ request: request.id, template: template.id, content, requestHash: md5(await call('GET', '/v1/signature-requests/' + request.id)), templateHash: md5(await call('GET', '/v1/templates/' + template.id)) }));
  console.log('before: made', request.id, template.id);
} else {
  const old = JSON.parse(await readFile(state, 'utf8'));
  console.log('same request:', md5(await call('GET', '/v1/signature-requests/' + old.request)) === old.requestHash, 'same template:', md5(await call('GET', '/v1/templates/' + old.template)) === old.templateHash);
  const again = JSON.parse(await call('POST', '/v1/signature-requests/from-template', JSON.stringify({ template: { id: old.template }, people, senderName: 'S', senderConfirmation: confirm, send: false })));
  console.log('old template still works:', again.status, 'version', again.template.version);
  const saved = JSON.parse(await call('POST', '/v1/templates/' + old.template + '/versions', JSON.stringify({ ...old.content, baseVersion: 1, blanks: [{ key: 'rent', label: 'Rent', kind: 'money', symbol: '£', boxes: [{ page: 1, x: 20, y: 500, width: 150, height: 20 }] }] })));
  const filled = JSON.parse(await call('POST', '/v1/signature-requests/from-template', JSON.stringify({ template: { id: old.template }, people, senderName: 'S', senderConfirmation: confirm, send: true, values: { rent: '1250' } })));
  console.log('blank filled in:', filled.status, JSON.stringify(filled.template), 'version', saved.version);
  const begin = { person: { id: 'u1', name: 'Ann' }, metadata: { record: 'r1' }, start: { template: { id: old.template }, people, values: { rent: '900' } } };
  const open = async () => { const { url } = JSON.parse(await call('POST', '/v1/office-sessions', JSON.stringify(begin))); return new URL(url).pathname; };
  try { console.log('button:', await open(), await open()); } catch (error) { console.log('button not known:', String(error).slice(0, 120)); }
  const start = performance.now(), flood = await fetch(base + '/office/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' + Array.from({ length: 140000 }, (_, n) => `"k${n}":1`).join() + '}' });
  console.log('flood of fields:', flood.status, Math.round(performance.now() - start) + ' ms', (await flood.text()).length, 'bytes');
}
