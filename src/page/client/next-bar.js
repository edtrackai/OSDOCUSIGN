import { element, button } from './dom.js';
import { words } from './words.js';

// Somebody who presses Next twice, or holds the key, must not sign or agree with the second press.
const STILL_MS = 600;

/** Says at the bottom of the screen what comes next, and takes people there. It never signs anything. */
export function nextBar(parent) {
  const bar = element('div', undefined, parent); bar.className = 'next-bar';
  bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', words('bar.name'));
  const text = element('p', '', bar); text.id = 'next-step';
  let step, ready = false, busy = false, moved = -Infinity, led;
  const seen = new Map();
  const go = button(words('bar.next'), bar, () => { step?.go(); led = document.activeElement; moved = performance.now(); }, true); go.setAttribute('aria-describedby', text.id);
  function place() { bar.classList.toggle('away', Boolean(busy || seen.get('always') || (ready && seen.get('ready')))); }
  const watches = [];
  // The time of the press counts, not the time when a busy page gets to it or when the key is let go.
  let early = false;
  function tooSoon(event) {
    const at = event.target.closest?.('button.primary, input[type=checkbox]') ?? event.target.closest?.('label')?.control;
    if (!at?.matches('button.primary, input[type=checkbox]') || bar.contains(at)) return;
    const soon = at === led && event.timeStamp - moved < STILL_MS;
    if (event.type !== 'click' && !event.repeat) { early = soon; return; }
    if (event.type === 'click' ? !soon && !early : event.key !== 'Enter') return;
    // Whoever goes on pressing fast waits again. A short pause is enough.
    if (event.type === 'click') { early = false; moved = event.timeStamp; }
    event.preventDefault(); event.stopImmediatePropagation();
  }
  const presses = ['click', 'keydown', 'pointerdown'];
  for (const type of presses) document.addEventListener(type, tooSoon, true);
  return {
    /** The first step that is still missing, or the last one when nothing is. While something is sent there is no step. */
    show(next, isReady, isBusy) { step = next; ready = isReady; busy = isBusy; if (text.textContent !== next.message) text.textContent = next.message; place(); },
    /** Out of the way while `node` is on the screen: always, or only once everything is ready. */
    awayFor(node, when) {
      if (!('IntersectionObserver' in window)) return;
      const watch = new IntersectionObserver(entries => { seen.set(when, entries.at(-1).isIntersecting); place(); });
      watch.observe(node); watches.push(watch);
    },
    remove() {
      for (const type of presses) document.removeEventListener(type, tooSoon, true);
      for (const watch of watches) watch.disconnect();
      bar.remove();
    },
  };
}
