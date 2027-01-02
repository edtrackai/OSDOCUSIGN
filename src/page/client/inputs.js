import { language, words } from './words.js';

// What signers fill in, as both placing pages and the signing page show it.
export const inputKinds = { checkbox: 'Tick box', text: 'One line of text', lines: 'Text with several lines', date: 'A date', money: 'An amount of money' };
/** The types of boxes that can be placed for a person. Those with a `size` start with it. */
export const boxTypes = [
  ['signature', 'Signature'], ['name', 'Name, printed for them'], ['date', 'Date of signing, printed for them'],
  ['initials', 'Initials, typed by them once'], ...Object.entries(inputKinds).map(([kind, label]) => ['ask:' + kind, label + (kind === 'checkbox' ? '' : ', filled in by them')]),
];
const startSizes = { initials: [60, 20], 'ask:checkbox': [14, 14], 'ask:text': [200, 20], 'ask:lines': [250, 60], 'ask:date': [150, 20], 'ask:money': [120, 20] };
export const startSize = type => { const [width, height] = startSizes[type] ?? [120, 36]; return { width, height }; };
/** What a new box asks, before somebody changes it. A tick is only required when somebody says so. */
export const newAsk = kind => ({ label: '', kind, required: kind !== 'checkbox', size: 11, ...(kind === 'text' ? { maxLength: 100 } : kind === 'lines' ? { maxLength: 500 } : {}) });

/** A key from a label, for software that reads the texts by it. */
export function keyFrom(label, kind, used) {
  const base = label.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || kind;
  let key;
  for (let n = 1; !key || used.has(key); n++) key = n === 1 && base !== kind ? base : base + n;
  return key;
}

/**
 * The pages for placing work with one flat list, in which every box of an input is a box of its own and `ask` names
 * what it belongs to. `asks` has the rest. `keyOf` gives the key of the person a box belongs to.
 */
export function openBoxes(placement, keyOf = box => box.signer) {
  const fields = [], asks = {};
  if (placement.mode !== 'fields') return { fields, asks };
  for (const box of placement.fields) { const { id: _id, signerId: _signerId, ...rest } = box; fields.push({ ...rest, signer: keyOf(box) }); }
  for (const [index, input] of (placement.inputs ?? []).entries()) {
    const { signerId: _signerId, signer: _signer, boxes, ...rest } = input, ask = 'ask' + index;
    asks[ask] = rest;
    for (const box of boxes) fields.push({ ...box, type: rest.kind === 'checkbox' ? 'checkbox' : 'answer', signer: keyOf(input), ask });
  }
  return { fields, asks };
}
/** The other way round. `at` says which box of the flat list a path of a refusal is about. */
export function closeBoxes(flat, asks) {
  const fields = [], inputs = new Map(), fieldAt = [];
  for (const [index, { ask, ...box }] of flat.entries()) {
    if (ask === undefined) { fields.push(box); fieldAt.push(index); continue; }
    if (!inputs.has(ask)) inputs.set(ask, { input: { signer: box.signer, ...asks[ask], label: asks[ask].label.trim(), boxes: [] }, at: [] });
    const { page, x, y, width, height } = box, entry = inputs.get(ask);
    entry.input.boxes.push({ page, x, y, width, height }); entry.at.push(index);
  }
  const used = new Map();
  const keysOf = signer => { if (!used.has(signer)) used.set(signer, new Set(['constructor', 'prototype'])); return used.get(signer); };
  for (const { input } of inputs.values()) if (input.key) keysOf(input.signer).add(input.key);
  for (const { input } of inputs.values()) if (!input.key) keysOf(input.signer).add(input.key = keyFrom(input.label, 'answer', keysOf(input.signer)));
  const list = [...inputs.values()];
  return { placement: { mode: 'fields', fields, ...(list.length ? { inputs: list.map(({ input }) => input) } : {}) },
    at(path) {
      const [, field, rest = ''] = /^(?:placement\.)?fields\.(\d+)(.*)$/.exec(path) ?? [];
      if (field !== undefined) return 'fields.' + fieldAt[field] + rest;
      const [, input, place = '0', tail = ''] = /^(?:placement\.)?inputs\.(\d+)(?:\.boxes\.(\d+))?(.*)$/.exec(path) ?? [];
      return input === undefined ? path : 'fields.' + list[input]?.at[place] + tail;
    } };
}
/** Whether signers have to give something besides their signature. */
export const asksSomething = placement => placement?.mode === 'fields' && (Boolean(placement.inputs?.length) || placement.fields.some(box => box.type === 'initials'));
/** How a box is called in a list. */
export const boxName = (box, asks) => box.ask === undefined ? box.type : inputKinds[asks[box.ask].kind].toLowerCase() + ' “' + (asks[box.ask].label || 'without a question') + '”';

/** The same box on every other page. Pages where it does not fit, or where another box stands, are left out and named. */
export function onEveryPage(box, pages, fields, most) {
  const added = [], skipped = [];
  for (const [index, page] of pages.entries()) {
    const copy = { ...box, page: index + 1 };
    if (copy.page === box.page) continue;
    const taken = fields.some(other => other.page === copy.page && copy.x < other.x + other.width && other.x < copy.x + copy.width && copy.y < other.y + other.height && other.y < copy.y + copy.height);
    if (taken || copy.x + copy.width > page.widthPt || copy.y + copy.height > page.heightPt || fields.length + added.length >= most) skipped.push(copy.page);
    else added.push(copy);
  }
  return { added, skipped };
}

/**
 * The service takes 1250.50 alone. In a language that writes 1250,50 the page turns that comma into a point. Any other
 * comma or point stays, and is refused: nobody can know whether 1,250 and 1.250 are a thousand or one.
 */
export const plainAmount = text => /^\s*\d+,\d{1,2}\s*$/.test(text) && (1.5).toLocaleString(language()).includes(',') ? text.replace(',', '.') : text;
/** The same count as the service uses for the longest answer. */
export const answerLength = text => text.trim().normalize('NFC').length;
/** What somebody else filled in, in quotation marks so that it never looks like a sentence of the page. */
export const describeAnswer = answer => answer === true ? words('answer.ticked') : answer === false ? words('answer.not_ticked') : answer === '' ? words('answer.empty') : words('asking.quoted', { text: answer });
