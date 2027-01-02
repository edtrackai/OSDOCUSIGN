import { readFileSync } from 'node:fs';
import { speaker, type Say, type Texts } from './say.mjs';

export const ENGLISH = 'en-GB';

/** Reads a file with texts. Each has a name at the start of a line, and moved in below it its words, or one line for each plural form. */
export function readTexts(file: string): Texts {
  const texts: Texts = {};
  let name: string | undefined;
  for (const [index, line] of file.split(/\r?\n/).entries()) {
    const fail = (why: string): never => { throw new Error(`Line ${index + 1}: ${why}`); };
    if (!line.trim() || line.startsWith('#')) continue;
    if (/^\S/.test(line)) {
      name = /^[a-z]+\.[a-z_]+$/.test(line.trimEnd()) ? line.trimEnd() : fail('This is not the name of a text: ' + line);
      if (Object.hasOwn(texts, name)) fail('This text is there twice: ' + name);
      texts[name] = {};
      continue;
    }
    const [, form, words] = /^\s+([a-z]+):\s*(.*?)\s*$/.exec(line) ?? fail('This is neither a name nor words: ' + line.trim());
    const forms = name === undefined ? fail('These words have no name') : texts[name]!;
    if (!words) fail('There are no words');
    if (typeof forms === 'string' || Object.hasOwn(forms, form!) || (form === 'text' && Object.keys(forms).length)) fail('These words are there twice: ' + name);
    if (form === 'text') texts[name!] = words!;
    else if (!['zero', 'one', 'two', 'few', 'many', 'other'].includes(form!)) fail('There is no plural form with the name ' + form);
    else (forms as Record<string, string>)[form!] = words!;
  }
  for (const [each, entry] of Object.entries(texts)) if (typeof entry !== 'string' && !entry.other) throw new Error('The words are missing: ' + each);
  return texts;
}

export const english: Texts = readTexts(readFileSync(new URL(`./${ENGLISH}.txt`, import.meta.url), 'utf8'));
export const sayEnglish: Say = speaker(english, ENGLISH);
