import { texts } from './texts.js';
import { speaker } from './say.js';

/** The words for a name from src/languages. No other file of the pages for signing has words of its own. */
export const words = speaker(texts, 'en-GB');
/** What is about one time, or without it when that is not known. */
export const wordsAt = (name, time) => time ? words(name + '_at', { time }) : words(name);
