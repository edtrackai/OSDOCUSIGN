import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ANSWERS_CONSENT_VERSION, NAME_DIFFERENCE_VERSION, SENDER_CONFIRMATION, SIGNER_CONSENT_VERSION } from '../../contract/index.js';
import { readTexts } from '../index.js';
import { createLanguages, englishStatements, languageCodes, readLanguage, readStatements, stateOf, statementIn } from '../languages.js';
import { madeLanguages, makeFolder, statements, texts } from './made.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * People have agreed to these words, and their certificates name the version. So no letter of them may ever change, and
 * none may go away. Other words are a new version, with a new line here.
 */
it('keeps every version of what people agreed to as it is', () => {
  expect({
    ['sender ' + SENDER_CONFIRMATION.version]: hash(SENDER_CONFIRMATION.statement),
    [SIGNER_CONSENT_VERSION]: hash(String(englishStatements['statement.ordinary'])),
    [ANSWERS_CONSENT_VERSION]: hash(String(englishStatements['statement.answers'])),
    [NAME_DIFFERENCE_VERSION]: hash(String(englishStatements['statement.name'])),
  }).toEqual({
    '2026-12-31.name.v1': 'e18589a291594fcf49927de0679995ad',
    '2026-12-31.v1': 'c2553aac3a41cfc110f525c959bce825',
    '2027-01-02.v2': 'd039b3362723a77fa745590ee1052132',
    'sender 2026-12-31.v1': 'b69b7eb408338ba0e4bb50d0569657c9',
  });
});
it('gives translators the same English words as the program has', () => {
  expect(readTexts(readFileSync(new URL('../statements/en-GB.txt', import.meta.url), 'utf8'))).toEqual(englishStatements);
});
/** The same for every confirmed edition in the folder statements: its name without the ending, and its fingerprint. */
const confirmed: Record<string, string> = {};
it('keeps every confirmed edition of the statements in other languages', () => {
  const folder = new URL('../statements/', import.meta.url), found: Record<string, string> = {};
  for (const name of readdirSync(folder).filter(each => each !== 'en-GB.txt')) {
    expect(name).toMatch(/^[a-z]{2,3}\.[1-9]\d*\.txt$/);
    const edition = readStatements(name.split('.')[0]!, readFileSync(new URL(name, folder), 'utf8'));
    expect(edition.faults, name).toEqual([]);
    if (edition.confirmed) found[name.slice(0, -4)] = edition.fingerprint;
    // Somebody changed a letter, or the fingerprint has to be written down: this is the one that fits the words of today.
    else expect(stateOf(readFileSync(new URL(name, folder), 'utf8')).confirmed, `${name} says it is confirmed, but its fingerprint is ${edition.fingerprint}`).toBe(false);
  }
  expect(found).toEqual(confirmed);
  for (const code of languageCodes()) {
    const editions = readdirSync(folder).filter(name => name.startsWith(code + '.')).map(name => readStatements(code, readFileSync(new URL(name, folder), 'utf8')));
    expect(editions.some(({ faults, missing }) => !faults.length && !missing.length), code + ' has no complete statements').toBe(true);
    // Nobody has to wait for translators here either: until there is a new edition, the whole page is in English.
    if (!readLanguage(code)) console.info(code + ' is not in use: its statements were translated from older English words');
  }
});

it('gives the words, their version and language, and the English words they are from', () => {
  const polish = madeLanguages('pl').get('pl')!;
  expect(polish).toMatchObject({ code: 'pl', name: 'Polski', draft: false });
  expect(polish.statement('ordinary', ' Ada $& {name} ')).toEqual({ version: '2026-12-31.v1/pl.1', language: 'pl', text: 'ż-pl ' + String(englishStatements['statement.ordinary']).replace('{name}', () => 'Ada $& {name}'),
    english: { version: '2026-12-31.v1', text: String(englishStatements['statement.ordinary']).replace('{name}', () => 'Ada $& {name}') } });
  expect([polish.statement('answers', 'A').version, polish.statement('name', 'A').version]).toEqual(['2027-01-02.v2/pl.1', '2026-12-31.name.v1/pl.1']);
  expect(polish.notes.notTranslated).toMatch(/^ż-pl The document itself/);
  // English stays as it was, without a language.
  expect(statementIn(undefined, 'ordinary', 'Ada')).toEqual({ version: '2026-12-31.v1', text: String(englishStatements['statement.ordinary']).replace('{name}', 'Ada') });
  expect(polish.texts).not.toHaveProperty('signing.certificate_records');
});

it('is a draft until people have confirmed the page and the statements, and again after one letter has changed', () => {
  const read = (page: string, ...editions: string[]) => readLanguage('pl', makeFolder({ 'pl.txt': page, ...Object.fromEntries(editions.map((file, n) => [`statements/pl.${n + 1}.txt`, file])) }));
  expect(read(texts('pl'), statements('pl'))!.draft).toBe(false);
  expect(read(texts('pl', 'draft, written by a machine, nobody has confirmed it'), statements('pl'))!.draft).toBe(true);
  expect(read(texts('pl'), statements('pl', 'draft, written by a machine'))!.draft).toBe(true);
  expect(read(texts('pl'), statements('pl').replace('ż-pl I confirm', 'ż-pl I Confirm'))!.draft).toBe(true);
  expect(read(texts('pl'), statements('pl').replace(/, fingerprint .*/, ''))!.draft).toBe(true);
  // A note is as important as the statement.
  expect(read(texts('pl'), statements('pl').replace('ż-pl The document itself', 'ż-pl This document itself'))!.draft).toBe(true);
});

it('uses nothing when one of the statements is missing, outdated or wrong', () => {
  const good = statements('pl');
  for (const file of [good.replace(/note\.records[\s\S]*/, ''), good.replace('English: I confirm that I am', 'English: I say that I am'), good.replace('text: ż-pl I confirm', 'text: ż-pl {wrong} I confirm')])
    expect(readLanguage('pl', makeFolder({ 'pl.txt': texts('pl'), 'statements/pl.1.txt': file }))).toBeUndefined();
});

it('keeps the last confirmed edition in use while somebody works on a new one', () => {
  const folder = makeFolder({ 'pl.txt': texts('pl'), 'statements/pl.9.txt': statements('pl'), 'statements/pl.10.txt': statements('pl'), 'statements/pl.11.txt': statements('pl', 'draft', 'ź') });
  const version = (drafts: boolean) => readLanguage('pl', folder, drafts)!.statement('ordinary', 'A').version;
  expect([version(false), version(true)]).toEqual(['2026-12-31.v1/pl.10', '2026-12-31.v1/pl.11']);
});

it('leaves a confirmed edition as it is when the English words get a new version, and does not use it any more', () => {
  const older = (state: string) => statements('pl', state).replace('English: I confirm that I am', 'English: I hereby confirm that I am'), { fingerprint } = readStatements('pl', older('draft'));
  const file = older(`confirmed on 2027-01-02 by A, B, fingerprint ${fingerprint}`);
  expect(readStatements('pl', file)).toMatchObject({ confirmed: true, complete: false, outdated: ['statement.ordinary'], faults: [], fingerprint });
  expect(readLanguage('pl', makeFolder({ 'pl.txt': texts('pl'), 'statements/pl.1.txt': file }))).toBeUndefined();
  expect(readStatements('pl', file.replace('ż-pl I confirm that I am', 'ż-pl I Confirm that I am')).confirmed).toBe(false);
  // Only what stands in the file counts, and not the English words of today.
  expect(readStatements('pl', 'state: draft\nstatement.name\n  English: x\n  text: y').fingerprint).toBe(createHash('sha256').update('[["statement.name",[["English","x"],["text","y"]]]]').digest('hex'));
  // Also a change in the English line is a change of the file.
  expect(readStatements('pl', file.replace('I hereby confirm', 'I confirm')).confirmed).toBe(false);
});

it.each(['', 'state: ready\n', 'state: confirmed\n', 'state: confirmed by A\n', 'state: confirmed on 2027-01-02\n'])('refuses a file that does not say whether it is confirmed: %j', state => {
  expect(() => stateOf(state + 'a.b\n  text: state: draft')).toThrow('The state has to begin');
});

it('leaves a draft out on a real address and says so in the log, and only tries it where the operator sits', () => {
  const folder = makeFolder({ 'pl.txt': texts('pl', 'draft, written by a machine'), 'statements/pl.1.txt': statements('pl', 'draft'), 'ro.txt': texts('ro'), 'statements/ro.1.txt': statements('ro') }), log: unknown[] = [];
  const codes = (drafts: boolean) => [...createLanguages(['ro', 'pl'], drafts, { warn: (...line) => { log.push(line); } }, folder).keys()];
  expect(codes(false)).toEqual(['ro']);
  expect(log).toEqual([['signing_language_not_confirmed', { kind: 'pl' }]]);
  expect(codes(true)).toEqual(['ro', 'pl']);
  expect(log).toHaveLength(1);
});
