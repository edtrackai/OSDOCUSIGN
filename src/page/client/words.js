import { texts } from './texts.js';
import { speaker } from './say.js';

export const ENGLISH = 'en-GB';
const english = speaker(texts, ENGLISH), learned = new Map([[ENGLISH, english]]);
let now = ENGLISH;
/** The words for a name from src/languages, in the language of the page. No other file of the pages for signing has words of its own. */
export const words = (name, values) => learned.get(now)(name, values);
/** Whether there are words for a name that the service sent. */
export const knows = name => typeof name === 'string' && Object.hasOwn(texts, name);
/** What is about one time, or without it when that is not known. */
export const wordsAt = (name, time) => time ? words(name + '_at', { time }) : words(name);

export const language = () => now;
/** Gets the texts of a language. The page does not change yet. */
export async function learn(code) {
  if (learned.has(code)) return;
  const response = await fetch(new URL('./texts-' + code + '.json', import.meta.url)).catch(() => null), found = await response?.json().catch(() => null);
  if (!response?.ok || !found) throw { code: 'connection' };
  learned.set(code, speaker(found, code, inEnglish));
}
/** From now on everything new on the page is in this language. What stands there already has to be written again. */
export async function speak(code = ENGLISH) {
  await learn(code);
  now = code;
  document.documentElement.lang = code;
}

// A text that has no translation yet is shown in English. Then it is marked as English, so that it is read out like that.
const fallen = new Set(), marked = new WeakSet();
let watch;
function inEnglish(name, values) {
  const text = english(name, values);
  fallen.add(text);
  if (!watch) {
    watch = new MutationObserver(changes => {
      for (const { target, addedNodes } of changes) {
        mark(target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement);
        for (const node of addedNodes) if (node.nodeType === Node.ELEMENT_NODE) for (const each of [node, ...node.querySelectorAll('*')]) mark(each);
      }
    });
    watch.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-label'] });
  }
  return text;
}
function mark(node) {
  if (!node || node === document.documentElement) return;
  const own = [...node.childNodes].filter(each => each.nodeType === Node.TEXT_NODE).map(each => each.data).join('');
  if (now !== ENGLISH && (fallen.has(own) || fallen.has(node.getAttribute('aria-label')))) {
    if (node.hasAttribute('lang')) return;
    node.lang = ENGLISH; marked.add(node);
  } else if (marked.delete(node)) node.removeAttribute('lang');
}
