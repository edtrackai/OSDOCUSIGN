import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { english, named, readTexts, sayEnglish } from '../index.js';

const client = new URL('../../page/client/', import.meta.url);
/** The pages for people who sign. The screens of the office and the page for placing boxes have their own words. */
const pages = readdirSync(client).filter(name => name.endsWith('.js') && !/^(office|place|pdf-warnings)/.test(name));
const code = (file: string) => file.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$|(?<=[;{}),]\s*)\/\/ .*$/gm, '');
const sources = Object.fromEntries(pages.map(name => [name, code(readFileSync(new URL(name, client), 'utf8'))]));
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const service = read('../../lifecycle/index.ts');
const inCode = (text: string) => [...text.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map(([, one, two, three]) => one ?? two ?? three ?? '');
/** Words for people: two of them with a space between, or one that begins with a capital letter. */
const forPeople = (text: string) => /\p{L}{2,}[,.:]? \p{L}/u.test(text) || /^\s?\p{Lu}\p{Ll}+[.:…]?\s?$/u.test(text);

it('finds no words in the pages for signing that are not in the file with the texts', () => {
  expect(pages).toEqual(expect.arrayContaining(['sign.js', 'sign-inputs.js', 'next-bar.js', 'files.js', 'document.js', 'outcome-view.js', 'main.js', 'api.js']));
  const allowed: Record<string, string[]> = {
    // What only programs read.
    'api.js': ['Bearer ', 'Logo'], 'document.js': ['Warning: ', 'Incomplete document', 'Enter', 'actions offers', 'box-handle move-handle', 'box-handle resize-handle'],
    'next-bar.js': ['Enter', 'button.primary, input[type=checkbox]'], 'main.js': ['input, canvas'],
  };
  const found: string[] = [];
  for (const [name, source] of Object.entries(sources)) {
    const own = name === 'inputs.js' ? source.slice(source.indexOf('export const answerLength')) : name === 'form-issues.js' ? source.slice(source.indexOf('export function signingIssueLabel')) : source;
    for (const text of inCode(own.replace(/^import .*$/gm, ''))) if (forPeople(text) && !text.startsWith('clamp(') && !allowed[name]?.includes(text)) found.push(name + ': ' + text);
  }
  expect(found).toEqual([]);
});

it('has every text that the pages and the emails ask for, and no others', () => {
  const groups = new Set(Object.keys(english).map(name => name.split('.')[0]));
  const asked = new Set(inCode(Object.values(sources).join('\n') + service + read('../../http/page-assets.ts')).filter(text => /^[a-z]+\.[a-z_]+$/.test(text) && groups.has(text.split('.')[0])));
  // Names that are put together in the code.
  const made = [...(/new Set\((\['link_invalid'[^)]*)\)/.exec(sources['logic.js']!)![1]!.matchAll(/'(\w+)'/g))].map(([, code]) => 'errors.' + code).concat('errors.other',
    [...sources['outcome-view.js']!.matchAll(/show\('(\w+)'/g)].map(([, name]) => 'outcome.' + name), [...sources['outcome-view.js']!.matchAll(/wordsAt\('([\w.]+)'/g)].map(([, name]) => name + '_at'),
    ['signature', 'name', 'date', 'initials'].map(name => 'box.' + name), ['waiting', 'invited', 'viewed', 'signed', 'signed_at', 'signed_typed', 'signed_drawn', 'declined'].map(name => 'people.' + name),
    ['tick_more', 'fill_in_more'].map(name => 'step.' + name), ['sealed', 'certificate', 'proof'].map(name => 'files.' + name));
  // The refusals of the service: those with a name are put together here, and the others are known by their words.
  const blanks = read('../../pdf/blanks.ts'), refusing = [...blanks.matchAll(/refusal\([^,]+, '(\w+)'(?! \+)/g)].map(([, name]) => 'refused.' + name).concat([...blanks.matchAll(/'(date|amount)'|wrong\('(\w+)'|'(plain)' : '(one_line)'/g)].flatMap(found => found.slice(1).filter(Boolean)).map(name => 'refused.answer_' + name));
  const refusals = ['../../pdf/index.ts', '../../pdf/engine.mjs', '../../contract/model.ts', '../../lifecycle/index.ts'].map(read).join('\n');
  const fixed = Object.entries(english).filter(([name, words]) => named({ path: '', message: String(words) }).text?.name === name);
  expect(fixed.length).toBeGreaterThan(8);
  expect(fixed.filter(([, words]) => !refusals.includes(`'${String(words)}'`)), 'the service says something else').toEqual([]);
  const wanted = new Set([...asked, ...made, ...refusing, ...fixed.map(([name]) => name)]);
  expect(Object.keys(english).filter(name => !wanted.has(name)), 'never used').toEqual([]);
  expect([...wanted].filter(name => !Object.hasOwn(english, name)), 'missing').toEqual([]);
});

it('puts numbers and names into the words, each only once', () => {
  expect([1, 2, 0].map(count => sayEnglish('step.read_more', { count }))).toEqual(['Read 1 more page', 'Read 2 more pages', 'Read 0 more pages']);
  expect(sayEnglish('signing.sender', { name: '{name} $& $1' })).toBe('Sender named on the invitation: {name} $& $1');
  expect(() => sayEnglish('signing.sender')).toThrow('The text signing.sender needs name');
  expect(() => sayEnglish('signing.nobody')).toThrow('There is no text with the name signing.nobody');
  expect(() => sayEnglish('constructor')).toThrow('There is no text');
});

it.each([
  ['a.b\n  text: x\na.b\n  text: y', 'Line 3: This text is there twice: a.b'], ['a.b\n  text: x\n  text: y', 'Line 3: These words are there twice'], ['a.b\n  text: x\n  one: y', 'Line 3: These words are there twice'],
  ['Some words', 'Line 1: This is not the name of a text'], ['  text: x', 'Line 1: These words have no name'], ['a.b\n  text:', 'Line 2: There are no words'], ['a.b\n  some: x', 'Line 2: There is no plural form'],
  ['a.b\n  one: x', 'The words are missing: a.b'], ['a.b\na.c\n  text: x', 'The words are missing: a.b'], ['a.b\n  only words', 'Line 2: This is neither a name nor words'],
])('refuses a file with a mistake and says where: %j', (file, message) => { expect(() => readTexts(file)).toThrow(message); });
