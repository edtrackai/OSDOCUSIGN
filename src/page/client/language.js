import { languages } from './languages.js';
import { button, element, heading } from './dom.js';
import { errorMessage } from './logic.js';
import { ENGLISH, language, words } from './words.js';

/** The first language of the browser that the page can be in. */
const preferred = () => {
  for (const wanted of navigator.languages ?? [navigator.language]) {
    const found = languages.find(({ code }) => code.split('-')[0] === String(wanted).split('-')[0].toLowerCase());
    if (found) return found;
  }
};
/** Before anything is known about the signer: the language in the address of the link, then the one of the browser. */
export const firstLanguage = () => {
  const asked = new URLSearchParams(location.search).get('language');
  return (languages.find(({ code }) => code === asked) ?? preferred())?.code ?? ENGLISH;
};

let area, choices, offer, draft, said, change, changing = false;
function build() {
  area = document.createElement('div'); area.id = 'languages';
  choices = element('div', undefined, area); choices.className = 'choices'; choices.setAttribute('role', 'group');
  // Buttons and no drop-down list: there the arrow keys would already change the page on the way to the right language.
  for (const { code, name } of languages) { const each = button(name, choices, () => choose(code)); each.lang = code; each.dataset.language = code; }
  offer = button('', area, () => choose(offer.lang)); offer.className = 'offer';
  draft = element('p', '', area); draft.className = 'draft';
  said = element('p', '', area); said.setAttribute('role', 'status');
  heading.before(area);
}
function refresh() {
  choices.setAttribute('aria-label', words('language.label'));
  for (const each of choices.children) each.setAttribute('aria-pressed', String(each.dataset.language === language()));
  const wanted = preferred();
  offer.hidden = !wanted || wanted.code === language();
  if (wanted) { offer.textContent = wanted.offer; offer.lang = wanted.code; }
  draft.hidden = !languages.find(({ code }) => code === language())?.draft;
  draft.textContent = draft.hidden ? '' : words('language.draft');
}
async function choose(code) {
  if (changing || code === language()) return;
  changing = true; said.textContent = '';
  let message;
  try {
    const more = await change(code);
    if (more !== undefined) message = [words('language.changed'), more].filter(Boolean).join(' ');
  } catch (error) { message = errorMessage(error.code); }
  changing = false; refresh();
  [...choices.children].find(each => each.dataset.language === code).focus();
  said.textContent = message ?? '';
}
/**
 * The list of languages at the top, or none without `next`. That one writes the page again in the language that somebody
 * chose. It gives back what else has to be said, and undefined when nothing was changed.
 */
export function showLanguages(next) {
  if (languages.length < 2) return;
  if (!area) build();
  change = next; area.hidden = !next;
  refresh();
}
