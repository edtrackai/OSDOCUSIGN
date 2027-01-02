import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { integration, until } from '../../__tests__/integration-fixture.js';
import type { Languages } from '../../languages/languages.js';
import { OFFICE_ROUTES, SENDER_CONFIRMATION, type ErrorCode, type OfficePerson, type OfficeRequest, type OfficeRouteName } from '../../contract/index.js';

export const confirmation = { version: SENDER_CONFIRMATION.version, accepted: true };
export const people = {
  ann: { id: 'ann', name: 'Ann Sender', email: 'ann@example.com' },
  bob: { id: 'bob', name: 'Bob Sender', email: 'bob@example.com' },
};

/** A running service, one account, and people who open the office screens the way a browser does. */
export async function officeFixture(languages?: Languages) {
  const f = await integration({}, languages);
  const service = await f.start();
  const account = await f.account(service);
  const base = f.config.baseUrl;
  async function send(method: string, path: string, token: string, body?: unknown, key: string | null = randomUUID()) {
    const pdf = body instanceof Uint8Array;
    return fetch(base + path, {
      method, headers: { authorization: 'Bearer ' + token, ...(key === null ? {} : { 'idempotency-key': key }),
        ...(body === undefined ? {} : { 'content-type': pdf ? 'application/pdf' : 'application/json' }) },
      body: body === undefined ? undefined : pdf ? Buffer.from(body) : JSON.stringify(body),
    });
  }
  async function link(person: OfficePerson = people.ann, extra: Record<string, unknown> = {}, apiKey = account.apiKey) {
    const response = await send('POST', '/v1/office-sessions', apiKey, { person, ...extra });
    expect(response.status).toBe(201);
    const { url } = await response.json() as { url: string };
    return { url, code: new URLSearchParams(new URL(url).hash.slice(1)).get('c')! };
  }
  const start = (code: string) => fetch(base + OFFICE_ROUTES.startOffice.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  async function open(person: OfficePerson = people.ann, extra: Record<string, unknown> = {}, apiKey = account.apiKey) {
    const response = await start((await link(person, extra, apiKey)).code);
    expect(response.status).toBe(201);
    return use((await response.json() as { token: string }).token);
  }
  function use(token: string) {
    const call = (name: OfficeRouteName, params: Record<string, string> = {}, body?: unknown, key: string | null = name === 'openOfficeStart' ? null : randomUUID()) => {
      const route = OFFICE_ROUTES[name];
      return send(route.method, route.path.replace(/:(\w+)/g, (_, part: string) => params[part]!) + (params.query ?? ''), token, body, key);
    };
    const ok = async (name: OfficeRouteName, params: Record<string, string> = {}, body?: unknown, key?: string): Promise<any> => {
      const response = await call(name, params, body, key);
      const text = await response.text();
      expect(response.status, name + ' ' + text.slice(0, 200)).toBe(OFFICE_ROUTES[name].status);
      return text ? JSON.parse(text) : null;
    };
    const draft = async (title = 'Agreement', signers = [{ key: 'one', name: 'Signer', email: 'signer@example.com', order: 1 }]): Promise<OfficeRequest> => {
      const document = await ok('uploadOfficeDocument', {}, f.bytes);
      return ok('createOfficeDraft', {}, { documentId: document.id, title, senderName: 'Example Ltd', signers });
    };
    const seen = (r: OfficeRequest) => ({ documentSha256: r.hashes.presented, placementRevision: r.placementRevision, confirmation });
    return { token, call, ok, draft, seen };
  }
  return { f, service, account, base, send, link, start, open, use, close: () => f.close() };
}
export type OfficeUser = Awaited<ReturnType<Awaited<ReturnType<typeof officeFixture>>['open']>>;

export async function refused(response: Response | Promise<Response>, status: number, code: ErrorCode) {
  const settled = await response;
  const body = await settled.json() as { error: { code: string } };
  expect([settled.status, body.error.code]).toEqual([status, code]);
}

/** The text of a PDF. */
export async function words(bytes: Uint8Array) {
  const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
  const pages: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++)
    pages.push((await (await pdf.getPage(n)).getTextContent()).items.map(item => 'str' in item ? item.str : '').join(' '));
  return pages.join(' ').replace(/\s+/g, ' ');
}
export const finished = (user: OfficeUser, id: string) => until(async () => {
  const r = await user.ok('getOfficeRequest', { requestId: id }) as OfficeRequest;
  return r.status === 'completed' ? r : undefined;
});
export async function file(user: OfficeUser, requestId: string, name: string) {
  const response = await user.call('readOfficeFile', { requestId, file: name });
  expect(response.status).toBe(200);
  return new Uint8Array(await response.arrayBuffer());
}
