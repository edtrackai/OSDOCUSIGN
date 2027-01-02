/**
 * A stand-in for somebody else's software.
 *
 * It uses only what any language has: HTTP, JSON and SHA-256. It imports nothing
 * from this package, so it proves the service can be used from outside. It is also
 * the shortest worked example of the API.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * One client per API key. With one key for a whole product, `account` is your own id of the customer.
 * Throws an error carrying `status` and `code` when a call is refused.
 */
export function createClient({ baseUrl, apiKey, account }) {
  async function call(method, path, { json, body, headers = {}, raw = false } = {}) {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(account === undefined ? {} : { 'x-signing-account': account }),
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: json === undefined ? body : JSON.stringify(json),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      const code = problem.error?.code ?? 'unknown';
      throw Object.assign(new Error(`${method} ${path} answered ${response.status} ${code}`), {
        status: response.status,
        code,
        retryAfter: response.headers.get('retry-after'),
        issues: problem.error?.issues,
        requestId: response.headers.get('x-request-id'),
      });
    }
    if (raw) return new Uint8Array(await response.arrayBuffer());
    return response.status === 204 ? null : response.json();
  }

  const once = (key = randomUUID()) => ({ 'idempotency-key': key });

  return {
    uploadPdf: (bytes, filename, key) =>
      call('POST', `/v1/documents?filename=${encodeURIComponent(filename)}`, {
        body: bytes,
        headers: { 'content-type': 'application/pdf', ...once(key) },
      }),
    getDocument: (id) => call('GET', `/v1/documents/${id}`),
    createRequest: (input, key) => call('POST', '/v1/signature-requests', { json: input, headers: once(key) }),
    /** `input.template` is `{ id }` or `{ reference }`, and `input.people` has one `{ role, name, email }` for each role. `input.values` has the texts for its blanks, by key. */
    createRequestFromTemplate: (input, key) => call('POST', '/v1/signature-requests/from-template', { json: input, headers: once(key) }),
    getRequest: (id) => call('GET', `/v1/signature-requests/${id}`),
    listRequests: (query = '') => call('GET', `/v1/signature-requests${query}`),
    replacePlacement: (id, placement) => call('PUT', `/v1/signature-requests/${id}/placement`, { json: { placement } }),
    createPlacementSession: (id) => call('POST', `/v1/signature-requests/${id}/placement-session`),
    sendRequest: (id) => call('POST', `/v1/signature-requests/${id}/send`),
    resendRequest: (id) => call('POST', `/v1/signature-requests/${id}/resend`),
    /** `null` stops the reminders. */
    changeReminders: (id, everyDays) => call('PUT', `/v1/signature-requests/${id}/reminders`, { json: { everyDays } }),
    voidRequest: (id, reason) => call('POST', `/v1/signature-requests/${id}/void`, { json: { reason } }),
    evidence: (id) => call('GET', `/v1/signature-requests/${id}/evidence`),
    download: (id, file) => call('GET', `/v1/signature-requests/${id}/files/${file}`, { raw: true }),
    createTemplate: (input, key) => call('POST', '/v1/templates', { json: input, headers: once(key) }),
    listTemplates: () => call('GET', '/v1/templates'),
    getTemplate: (id, version) => call('GET', `/v1/templates/${id}${version === undefined ? '' : `?version=${version}`}`),
    saveTemplate: (id, input, key) => call('POST', `/v1/templates/${id}/versions`, { json: input, headers: once(key) }),
    archiveTemplate: (id) => call('POST', `/v1/templates/${id}/archive`),
    restoreTemplate: (id) => call('POST', `/v1/templates/${id}/restore`),
    saveAccount: (reference, name) => call('PUT', `/v1/accounts/${encodeURIComponent(reference)}`, { json: { name } }),
    /** One colour such as `#174a80`, or null to take it away. */
    getAccountLanguage: () => call('GET', '/v1/account/language'),
    /** For the people who sign: 'en-GB', or one of `available` in the answer. */
    saveAccountLanguage: (language) => call('PUT', '/v1/account/language', { json: { language } }),
    saveLook: (accentColor) => call('PUT', '/v1/account/look', { json: { accentColor } }),
    getLook: () => call('GET', '/v1/account/look'),
    /** `png` has the bytes of a PNG picture. */
    saveLogo: (png) => call('PUT', '/v1/account/look/logo', { body: png, headers: { 'content-type': 'image/png' } }),
    deleteLogo: () => call('DELETE', '/v1/account/look/logo'),
    createOfficeLink: (person, options = {}) => call('POST', '/v1/office-sessions', { json: { person, ...options } }),
    /** For a link made with `confirmEveryMinutes`: says that the person may go on, in the role they have now. */
    confirmOfficeSessions: (personId, role) => call('POST', '/v1/office-sessions/confirm', { json: { personId, role } }),
    endOfficeSessions: (personId) => call('POST', '/v1/office-sessions/end', { json: { personId } }),
    addWebhook: (url, events) => call('POST', '/v1/webhook-endpoints', { json: { url, events } }),
    listWebhooks: () => call('GET', '/v1/webhook-endpoints'),
    deleteWebhook: (id) => call('DELETE', `/v1/webhook-endpoints/${id}`),
    rotateWebhookSecret: (id, options) => call('POST', `/v1/webhook-endpoints/${id}/rotate-secret`, options === undefined ? {} : { json: options }),
  };
}

/** Recover the recorded outcome without re-submitting a signature. */
export async function signingOutcomeFromLink(link) {
  const url=new URL(link);
  const token=new URLSearchParams(url.hash.slice(1)).get('t');
  const requestId=url.pathname.split('/').pop();
  const response=await fetch(new URL(`/link/sign/${requestId}/outcome`,url.origin),{headers:{authorization:`Bearer ${token}`}});
  if(!response.ok)throw Object.assign(new Error('The signing outcome link was refused'),{status:response.status});
  return response.json();
}

/**
 * Automates a disposable test invitation. A real integration must display the document and collect the signer’s deliberate consent and signature.
 * `filledIn` has `answers` by key and `initials`, when the signer is asked for them.
 */
export async function signFromLink(link, signature, filledIn = {}) {
  const url = new URL(link);
  const token = new URLSearchParams(url.hash.slice(1)).get('t');
  const requestId = url.pathname.split('/').pop();
  const endpoint = new URL(`/link/sign/${requestId}`, url.origin);
  const headers = { authorization: `Bearer ${token}` };

  const opened = await fetch(endpoint, { headers });
  if (!opened.ok) throw Object.assign(new Error('The signing link was refused'), { status: opened.status });
  let view = await opened.json();

  const shown = await fetch(new URL(`${endpoint.pathname}/document`, url.origin), { headers });
  if (!shown.ok) throw Object.assign(new Error('The document was refused'), { status: shown.status });
  if (sha256(new Uint8Array(await shown.arrayBuffer())) !== view.documentSha256) {
    throw new Error('The downloaded PDF does not match the presented document hash');
  }

  // The example automates test consent. A real signer must inspect a changed printed date.
  for (let attempt = 0; attempt < 3; attempt++) {
    let signed;
    try {
      signed = await fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          signature: signature ?? { method: 'typed', typedName: view.signerName },
          consent: { version: view.consent.version, ...(view.language ? { language: view.language } : {}), accepted: true },
          documentSha256: view.documentSha256, printedDate: view.printedDate,
          ...filledIn, ...(view.earlierAnswersSha256 ? { earlierAnswersSha256: view.earlierAnswersSha256 } : {}),
        }),
      });
    } catch {
      const outcome = await signingOutcomeFromLink(link);
      if (outcome.signerStatus === 'signed') return view;
      throw Object.assign(new Error('Signature answer was lost; check the recorded outcome'), { outcome });
    }
    if (signed.ok) return view;
    const outcome = await signingOutcomeFromLink(link);
    if (outcome.signerStatus === 'signed') return view;
    const failure = await signed.json().catch(() => null);
    if (failure?.error?.code !== 'date_changed' || outcome.requestStatus !== 'in_progress')
      throw Object.assign(new Error('The signature was refused'), { status: signed.status, outcome });
    const refreshed = await fetch(endpoint, { headers });
    if (!refreshed.ok) throw Object.assign(new Error('The signing link was refused'), { status: refreshed.status });
    const next = await refreshed.json();
    if (next.documentSha256 !== view.documentSha256) throw new Error('The presented document changed');
    view = next;
  }
  throw new Error('Signing date did not settle');
}

/**
 * Checks that a webhook really came from the service and is recent. `rawBody` must
 * be the exact bytes received. Returns the event, or throws.
 */
export function verifyWebhook({ secret, headers, rawBody, now = Date.now() }) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  if (!id || !timestamp || !/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)) || Math.abs(now / 1000 - Number(timestamp)) > 300) {
    throw new Error('The webhook is missing its headers or is too old');
  }
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (!secret.startsWith('whsec_') || key.length !== 32) throw new Error('Invalid webhook secret');
  const body = Buffer.from(rawBody);
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest();
  // During a secret rotation the header carries more than one signature.
  const matches = String(headers['webhook-signature'] ?? '')
    .split(' ')
    .filter((part) => part.startsWith('v1,'))
    .map((part) => Buffer.from(part.slice(3), 'base64'))
    .some((given) => given.length === expected.length && timingSafeEqual(given, expected));
  if (!matches) throw new Error('The webhook signature does not match');
  return JSON.parse(body.toString('utf8'));
}
