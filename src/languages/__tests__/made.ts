import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Texts } from '../say.mjs';
import { english } from '../index.js';
import { englishStatements, readLanguage, readStatements, type Languages } from '../languages.js';

/** Every text with a mark in front, so that a test sees at once which language it is from. */
export const entries = (texts: Texts, mark: string, forms: string[]) => Object.entries(texts).filter(([name]) => name !== 'signing.certificate_records').map(([name, words]) =>
  typeof words === 'string' ? `${name}\n  English: ${words}\n  text: ${mark} ${words}` : `${name}\n${Object.entries(words).map(([form, each]) => `  English ${form}: ${each}\n`).join('')}${forms.map(form => `  ${form}: ${mark} ${words.other}`).join('\n')}`).join('\n') + '\n';
export const made = { pl: { name: 'Polski', forms: ['one', 'few', 'many'] }, ro: { name: 'Română', forms: ['one', 'few', 'other'] } };
export type Made = keyof typeof made;
export const statements = (code: Made, state?: string, mark = `ż-${code}`) => {
  const file = (line: string) => `state: ${line}\n` + entries(englishStatements, mark, []);
  return file(state ?? `confirmed on 2027-01-02 by A, B, fingerprint ${readStatements(code, file('draft')).fingerprint}`);
};
export const texts = (code: Made, state = 'confirmed on 2027-01-02 by A') => `name: ${made[code].name}\nstate: ${state}\n` + entries(english, `ż-${code}`, made[code].forms);

export function makeFolder(files: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), 'languages-'));
  mkdirSync(join(folder, 'statements'));
  for (const [name, file] of Object.entries(files)) writeFileSync(join(folder, name), file);
  return pathToFileURL(folder + '/');
}
/** Languages that only exist in tests. */
export function madeLanguages(...codes: Made[]): Languages {
  const folder = makeFolder(Object.fromEntries(codes.flatMap(code => [[code + '.txt', texts(code)], [`statements/${code}.1.txt`, statements(code)]])));
  return new Map(codes.map(code => [code, readLanguage(code, folder)!]));
}
