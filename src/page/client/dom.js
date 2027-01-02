export const heading = document.querySelector('#heading');
export const status = document.querySelector('#status');
export const content = document.querySelector('#content');

/** @param {string} tag @param {string} [text] @param {HTMLElement} [parent] */
export function element(tag, text, parent) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent?.append(node);
  return node;
}
export function button(text, parent, action, primary = false) {
  const node = element('button', text, parent);
  node.type = 'button';
  if (primary) node.className = 'primary';
  node.addEventListener('click', action);
  return node;
}
/** `label` is a text, or an element with one. */
export function control(parent, label, tag = 'input', type = 'text') {
  const wrapper = element('label', undefined, parent);
  wrapper.append(label);
  const node = element(tag, undefined, wrapper);
  if (tag === 'input') node.type = type;
  return node;
}
/** Puts the focus on a field and the field in the middle of the screen, clear of the bar at the bottom. */
export function goTo(node) { node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'center' }); }
/** Words of the sender or of the document. Nobody knows their language, so a screen reader must not take them for the one of the page. */
export function asWritten(node) { node.lang = ''; node.dir = 'auto'; return node; }
/** `written` says that the title is the one of the document. */
export function screen(title, message, written = false) {
  content.replaceChildren();
  heading.textContent = title;
  if (written) asWritten(heading);
  else for (const name of ['lang', 'dir']) heading.removeAttribute(name);
  document.title = title;
  status.textContent = message;
  heading.focus();
}
