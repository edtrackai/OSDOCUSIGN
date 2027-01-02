import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { RequestHandler } from 'express';
import { english, ENGLISH } from '../languages/index.js';
import { noLanguages, type Languages } from '../languages/languages.js';
import { LINK_ROUTES, OFFICE_ROUTES, PAGE_ROUTES, SENDER_CONFIRMATION } from '../contract/index.js';

const root = fileURLToPath(new URL('../page/client/', import.meta.url));
const pdf = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
interface Asset { raw: Buffer; gzip: Buffer; type: string }
const cached = new WeakMap<Languages, { version: string; assets: Map<string, Asset> }>();

function buildAssets(languages: Languages) {
  const assets = new Map<string, Asset>();
  function add(name: string, raw: Buffer) {
    assets.set(name, { raw, gzip: gzipSync(raw), type: name.endsWith('.css') ? 'text/css' : name.endsWith('.json') ? 'application/json' : 'application/javascript' });
  }
  for (const name of readdirSync(root).sort()) {
    if (/\.(?:m?js|css)$/.test(name)) add(name, readFileSync(join(root, name)));
  }
  add('routes.js', Buffer.from('export const routes = ' + JSON.stringify(LINK_ROUTES) + ';'));
  add('office-routes.js', Buffer.from('export const routes = ' + JSON.stringify(OFFICE_ROUTES) + ';\nexport const confirmation = ' + JSON.stringify(SENDER_CONFIRMATION) + ';'));
  add('texts.js', Buffer.from('export const texts = ' + JSON.stringify(english) + ';'));
  // The pages offer a language in its own words, before they have the rest of its texts.
  const list = [{ code: ENGLISH, name: 'English', offer: english['language.offer'] }, ...[...languages.values()].map(({ code, name, draft, say }) => ({ code, name, offer: say('language.offer'), ...(draft ? { draft } : {}) }))];
  add('languages.js', Buffer.from('export const languages = ' + JSON.stringify(languages.size ? list : []) + ';'));
  for (const { code, texts } of languages.values()) add(`texts-${code}.json`, Buffer.from(JSON.stringify(texts)));
  add('say.js', readFileSync(new URL('../languages/say.mjs', import.meta.url)));
  for (const name of ['pdf', 'pdf.worker']) {
    const bytes = readFileSync(join(pdf, 'legacy/build', name + '.min.mjs'));
    add('pdf/' + name + '.mjs', bytes);
    add('pdf/' + name + '.min.mjs', bytes);
  }
  for (const name of ['openjpeg_nowasm_fallback.js', 'jbig2_nowasm_fallback.js'])
    add('pdf/decoders/' + name, readFileSync(join(pdf, 'wasm', name)));
  const hash = createHash('sha256');
  for (const [name, asset] of assets) hash.update(name).update('\0').update(asset.raw);
  return { version: hash.digest('hex').slice(0, 24), assets };
}

export function pageAssets(languages: Languages = noLanguages): RequestHandler {
  if (!cached.has(languages)) cached.set(languages, buildAssets(languages));
  const { version, assets } = cached.get(languages)!;
  const prefix = PAGE_ROUTES.assets + '/';
  return (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !req.path.startsWith(prefix)) return next();
    const name = req.path.slice(prefix.length);
    if (assets.has(name)) {
      res.redirect(302, prefix + version + '/' + name);
      return;
    }
    if (!name.startsWith(version + '/')) return next();
    const asset = assets.get(name.slice(version.length + 1));
    if (!asset) return next();
    const encoding = req.acceptsEncodings('gzip', 'identity');
    if (!encoding) return next();
    const data = encoding === 'gzip' ? asset.gzip : asset.raw;
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.vary('Accept-Encoding');
    if (encoding === 'gzip') res.set('Content-Encoding', 'gzip');
    res.type(asset.type).send(data);
  };
}
