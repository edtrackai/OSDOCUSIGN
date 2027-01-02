import { words } from './words.js';

// Retry only the document GET. Mutations must always remain explicit.
export async function retryDocument(send, busy, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let retries = 0; ; retries++) {
    const response = await send();
    const header = response.headers.get('Retry-After');
    if (response.status !== 503 || header === null || retries === 5) return response;
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - Date.now());
    if (!Number.isFinite(ms) || ms > 2_147_483_647) return response;
    await response.body?.cancel();
    busy(words('page.busy', { count: Math.ceil(ms / 1000) }));
    await wait(ms);
  }
}
