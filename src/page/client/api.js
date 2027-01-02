import { routes } from './routes.js';
import { retryDocument } from './retry-document.js';
import { captureLink } from './session.js';
import { words } from './words.js';

/** @param {Response} response @param {(message:string)=>void} progress */
export async function readBytes(response, progress = () => {}) {
  const total = Number(response.headers.get('Content-Length'));
  const reader = response.body?.getReader();
  if (!reader) return await response.arrayBuffer();
  const chunks = [];
  let size = 0;
  progress(words('page.downloading'));
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      progress(total ? words('page.downloading_percent', { percent: Math.min(100,Math.floor(100*size/total)) }) : words('page.downloaded', { size: Math.ceil(size/1024) }));
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
    return bytes.buffer;
  } finally { reader.releaseLock(); }
}

export function linkClient(location, busy = () => {}) {
  return async (name, body, options = {}) => {
    const token = captureLink(location);
    const requestId = location.pathname.split('/').pop();
    if (!token || !requestId) throw { code: 'link_invalid' };
    const route = routes[name];
    const binary = ['readSigningDocument','readPlacementDocument','readSignedFile'].includes(name);
    const picture = name.endsWith('Logo');
    const progress = options.progress ?? busy;
    try {
      const send = () => fetch(route.path.replace(':requestId', encodeURIComponent(requestId)).replace(':file',encodeURIComponent(options.file ?? '')), {
        method: route.method, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const response = binary ? await retryDocument(send, progress) : await send();
      if (!response.ok) {
        const problem = await response.json().catch(() => ({}));
        throw { code: problem.error?.code ?? 'unknown', issues: problem.error?.issues };
      }
      if (picture) return await response.blob();
      if (binary) {
        return await readBytes(response, progress);
      }
      return response.status === 204 ? null : await response.json();
    } catch (error) {
      if (typeof error?.code === 'string') throw error;
      throw { code: 'connection' };
    }
  };
}
