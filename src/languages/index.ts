import { readFileSync } from 'node:fs';
import type { ErrorIssue } from '../contract/index.js';
import { speaker, type Say, type Texts } from './say.mjs';

export const ENGLISH = 'en-GB';
const plurals = ['zero', 'one', 'two', 'few', 'many', 'other'];
type Forms = Record<string, string>;
const aboutFile = /^(name|state): (.*\S)\s*$/;
/** What stands at the top of a file, before the first text: the name of the language in its own words, and whether people have confirmed it. */
export const headerOf = (file: string): { name?: string; state?: string } => Object.fromEntries((file.split(/^[a-z]+\./m)[0]!).split(/\r?\n/).flatMap(line => { const [, what, value] = aboutFile.exec(line) ?? []; return what ? [[what, value]] : []; }));

/**
 * Reads a file with texts. Each has a name at the start of a line, and moved in below it its words, or one line for each
 * plural form. A translation also has the English words that it was made from.
 */
function entriesOf(file: string): Record<string, Forms> {
  const entries: Record<string, Forms> = {};
  let name: string | undefined;
  for (const [index, line] of file.split(/\r?\n/).entries()) {
    const fail = (why: string): never => { throw new Error(`Line ${index + 1}: ${why}`); };
    if (!line.trim() || line.startsWith('#') || name === undefined && aboutFile.test(line)) continue;
    if (/^\S/.test(line)) {
      name = /^[a-z]+\.[a-z_]+$/.test(line.trimEnd()) ? line.trimEnd() : fail('This is not the name of a text: ' + line);
      if (Object.hasOwn(entries, name)) fail('This text is there twice: ' + name);
      entries[name] = {};
      continue;
    }
    const [, form, words] = /^\s+((?:English)?(?: ?[a-z]+)?):\s*(.*?)\s*$/.exec(line) ?? fail('This is neither a name nor words: ' + line.trim());
    const forms = name === undefined ? fail('These words have no name') : entries[name]!;
    const [, english, kind] = /^(English)? ?(\w+)?$/.exec(form!)!;
    if (!words) fail('There are no words');
    if (!english && kind !== 'text' && !plurals.includes(kind!) || english && kind && !plurals.includes(kind)) fail('There is no plural form with the name ' + kind);
    // Either one sentence, or one for each plural form.
    const alone = (each: string) => each === 'text' || each === 'English';
    if (Object.keys(forms).some(each => each === form || each.startsWith('English') === Boolean(english) && alone(each) !== alone(form!) || each.startsWith('English') === Boolean(english) && alone(each) && alone(form!)))
      fail('These words are there twice: ' + name);
    forms[form!] = words!;
  }
  return entries;
}
const wordsOf = (forms: Forms): string | Forms => forms.text ?? Object.fromEntries(Object.entries(forms).filter(([form]) => plurals.includes(form)));

export function readTexts(file: string): Texts {
  return Object.fromEntries(Object.entries(entriesOf(file)).map(([name, forms]) => {
    if (!forms.text && !forms.other) throw new Error('The words are missing: ' + name);
    return [name, wordsOf(forms)];
  }));
}

/** What a translation has to keep out: signs nobody can see or that turn the direction of the writing, code for a page, and addresses. */
export function unwanted(words: string): string | undefined {
  const [sign] = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Variation_Selector}]/u.exec(words) ?? [];
  if (sign) return 'a sign that nobody can see: U+' + sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
  if (/[<>]/.test(words)) return 'a sign that is not for texts: < or >';
  if (/:\/\/|@|\bwww\.|\.\p{L}+\/|[\p{L}\d-]{2,}\.\p{L}{2,}/iu.test(words)) return 'something like a web or email address, or no space after a full stop';
  return words === words.normalize('NFC') ? undefined : 'letters that are put together from several signs';
}
/** In another language, this stands with the statements. */
const apart = new Set(['signing.certificate_records']);
const places = (words: string) => new Set([...words.matchAll(/\{([^{}]*)\}/g)].map(([, place]) => place!));

/**
 * Reads a translation. `texts` has only what is there and still fits the English words of today: what is `missing` or
 * `outdated` is shown in English. `faults` are mistakes that CI refuses.
 */
export function readTranslation(language: string, file: string, from: Texts = english) {
  const texts: Texts = {}, faults: string[] = [], outdated: string[] = [], rules = new Intl.PluralRules(language);
  // The plural forms that whole numbers need in this language, with one number for each, and whether it is the only one.
  const needed = new Map<string, number[]>();
  for (let count = 0; count <= 1000; count++) needed.set(rules.select(count), [...needed.get(rules.select(count)) ?? [], count]);
  const entries = entriesOf(file);
  for (const [name, forms] of Object.entries(entries)) {
    const fault = (why: string) => { faults.push(`${name}: ${why}`); }, before = faults.length;
    if (!Object.hasOwn(from, name)) { fault('there is no text with this name'); continue; }
    if (apart.has(name)) { fault('this belongs to the statements, in the folder of its own'); continue; }
    const now = from[name]!, words = wordsOf(forms), old = Object.entries(forms).filter(([form]) => form.startsWith('English'));
    const given = typeof words === 'string' ? { text: words } : words, sentences = typeof now === 'string' ? [now] : Object.values(now);
    if (!old.length) fault('the English words are missing that it was made from');
    if (!Object.keys(given).length) fault('the translation is missing');
    const wanted = new Set(sentences.flatMap(each => [...places(each)]));
    if (typeof words === 'string' ? typeof now !== 'string' : typeof now === 'string' && !wanted.has('count')) fault(typeof now === 'string' ? 'it has no number, so it has only one form' : 'it depends on a number, so it needs the plural forms ' + [...needed.keys()].join(', '));
    else if (typeof words !== 'string') {
      for (const form of needed.keys()) if (!Object.hasOwn(words, form)) fault(`the plural form "${form}" is missing, for example for ${needed.get(form)![0]}`);
      for (const form of Object.keys(words)) if (!rules.resolvedOptions().pluralCategories.includes(form as Intl.LDMLPluralRule)) fault(`this language has no plural form "${form}"`);
    }
    const changed = typeof now === 'string' ? forms.English !== now : old.length !== Object.keys(now).length || Object.entries(now).some(([form, each]) => forms['English ' + form] !== each);
    for (const [form, each] of Object.entries(given)) {
      const bad = unwanted(each), here = places(each);
      if (bad) fault(`it has ${bad}`);
      for (const place of here) if (!wanted.has(place)) fault(`{${place}} is not in the English text`);
      // "One page" may say the number in words, when the form is for this one number alone.
      for (const place of wanted) if (!changed && !here.has(place) && !(place === 'count' && needed.get(form)?.length === 1)) fault(`{${place}} is missing`);
      if (/[{}]/.test(each.replace(/\{\w+\}/g, ''))) fault('a bracket { or } is alone');
    }
    if (changed && old.length) outdated.push(name);
    else if (faults.length === before) texts[name] = words;
  }
  // Everything that stands in the file, also what no longer fits the English words of today.
  const written = Object.keys(entries).sort().map(name => [name, Object.entries(entries[name]!).sort()] as const);
  return { texts, faults, written, outdated, missing: Object.keys(from).filter(name => !Object.hasOwn(entries, name) && !apart.has(name)) };
}

export const english: Texts = readTexts(readFileSync(new URL(`./${ENGLISH}.txt`, import.meta.url), 'utf8'));
export const sayEnglish: Say = speaker(english, ENGLISH);

/** A refusal in English, as the API says it, and beside it what the page for signing needs to say it in another language. */
export function refusal(path: string, name: string, values: Record<string, string | number> = {}): ErrorIssue {
  return { path, message: sayEnglish('refused.' + name, values), text: { name: 'refused.' + name, values } };
}
const fixed = new Map(Object.entries(english).flatMap(([name, words]) => name.startsWith('refused.') && typeof words === 'string' && !words.includes('{') ? [[words, name]] : []));
/** Gives a refusal that always has the same words its name. What has no name stays English on every page. */
export const named = (issue: ErrorIssue): ErrorIssue => issue.text || !fixed.has(issue.message) ? issue : { ...issue, text: { name: fixed.get(issue.message)! } };
