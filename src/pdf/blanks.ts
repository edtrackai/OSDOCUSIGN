import { answerLength, asksSigners, EsignError, LIMITS, longestAnswer, ValueTextSchema, type AnswerLine, type Blank, type ErrorIssue, type InputFieldInput, type PageInfo, type PreviewAnswersInput, type PrintedLine, type SealInput, type Values } from '../contract/index.js';
import { fixedLines, fontCharacters, layoutText, lineAscent, lineDescent, lineHeight, printable, textWidth } from './font-text.mjs';
import { boxFits } from './placement-check.mjs';
import { refusal, sayEnglish } from '../languages/index.js';

const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
let characters: Set<number> | undefined;
/** Exact text printed in a blank. Unlike names, it keeps symbols such as £ and +. */
export const formatValue = (text: string) => printable(text, characters ??= new Set(fontCharacters()));

function refuse(issues: ErrorIssue[]) {
  if (issues.length) throw new EsignError('invalid_request', { issues });
}

/** What can be checked before anything is filled in. Whether the boxes cover words of the PDF is checked on its own. */
export function assertBlanks(pages: PageInfo[], blanks: readonly (Blank | InputFieldInput)[], list = 'blanks'): void {
  const issues: ErrorIssue[] = [];
  for (const [index, { label, kind, size, symbol, boxes }] of blanks.entries()) {
    // A digit, a point or a minus in front of the amount would make it another amount.
    if (symbol !== undefined && (!/^(?:\p{L}|\p{Sc})(?:\p{L}|\p{Sc}|[ .](?=.))*\.?$/u.test(symbol) || formatValue(symbol) !== symbol.normalize('NFC')))
      issues.push({ path: `${list}.${index}.symbol`, message: `The symbol of ${label} has to be a currency sign or letters that can be printed, for example £ or EUR` });
    for (const [place, box] of boxes.entries()) {
      const where = { path: `${list}.${index}.boxes.${place}` }, on = `The box for ${label} on page ${box.page}`;
      if (!boxFits(pages[box.page - 1], box)) issues.push({ ...where, message: `${on} does not fit on its page` });
      else if (kind !== 'checkbox' && !fixedLines(kind === 'date' ? '30 September 2000' : '0', size, box, false))
        issues.push({ ...where, message: `${on} is too small for ${kind === 'date' ? 'a date' : 'text'} of size ${size}. Make the box larger or the text smaller` });
    }
  }
  refuse(issues);
}

function dateText(value: string): string | undefined {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
  const date = new Date(value + 'T00:00:00Z');
  if (!year || Number(year) < 1000 || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return undefined;
  return `${Number(day)} ${months[Number(month) - 1]} ${year}`;
}
/** The amount stays text all the way, so nothing is rounded. */
function moneyText(value: string, symbol = ''): string | undefined {
  const [, whole, part] = /^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/.exec(value) ?? [];
  if (!whole) return undefined;
  return symbol + (/\p{L}$/u.test(symbol) ? ' ' : '') + whole.replace(/\B(?=(?:\d{3})+$)/g, ',') + (part ? '.' + part.padEnd(2, '0') : '');
}

const unknownKeys = (blanks: readonly { key: string }[], input: object, path = 'values.', message = 'The template has no blank with this key'): ErrorIssue[] =>
  Object.keys(input).filter((key) => !blanks.some((blank) => blank.key === key)).map((key) => ({ path: path + key, message }));
/** What only a mistake in the connecting software can cause. Everything else is for the person who fills in the form. */
export function assertValueFormats(blanks: readonly Blank[], input: Values): void {
  refuse([...unknownKeys(blanks, input), ...blanks.flatMap(({ key, label, kind }) => {
    const value = Object.hasOwn(input, key) ? input[key]!.trim() : '';
    return value && kind === 'date' && !dateText(value) ? [{ path: 'values.' + key, message: sayEnglish('refused.answer_date', { question: label }) }]
      : value && kind === 'money' && !moneyText(value) ? [{ path: 'values.' + key, message: sayEnglish('refused.answer_amount', { question: label }) }] : [];
  })]);
}

/**
 * Reads what was filled in and works out every printed line. The service alone decides whether a text fits.
 * Refuses with the path `values.<key>`, and leaves empty texts out of the result.
 */
export function layoutValues(blanks: readonly Blank[], input: Values): { values: Values; lines: PrintedLine[] } {
  const { issues, values, lines } = layout(blanks, input, 'values.');
  // The screens of the sender are in English, and software reads the message.
  refuse([...unknownKeys(blanks, input), ...issues.map(({ path, message }) => ({ path, message }))]);
  return { values: Object.fromEntries(values), lines };
}

const tooManyMarks = /\p{M}{31}/u;
/** In the form NFC one letter stands for at most this many UTF-16 units, such as ᾂ for α with three marks. */
const mostUnits = 4;

/** `call` is how a message names a blank. */
function layout(blanks: readonly (Blank & { maxLength?: number })[], input: Values, path: string, call = (label: string) => label) {
  const issues: ErrorIssue[] = [], lines: PrintedLine[] = [], values: [string, string][] = [];
  let left = LIMITS.printedChars;
  for (const { key, label, kind, required, size, symbol, maxLength, boxes } of blanks) {
    const wrong = (why: string, count?: number) => { issues.push(refusal(path + key, 'answer_' + why, { question: call(label), ...(count === undefined ? {} : { count }) })); };
    const given = Object.hasOwn(input, key) ? input[key]! : '', several = kind === 'lines';
    const tooLong = () => { wrong('too_long', maxLength); };
    // Putting thousands of accents on one letter in order takes seconds, and nobody else gets an answer meanwhile. So these two come before anything that does it.
    if (maxLength !== undefined && given.trim().length > mostUnits * maxLength) { tooLong(); continue; }
    if (tooManyMarks.test(given)) { wrong('marks'); continue; }
    // One typed letter can become three, and each of them can be printed as a code. The printed form is what the room was settled for.
    if (maxLength !== undefined && answerLength(given) > maxLength) { tooLong(); continue; }
    const checked = (several ? ValueTextSchema.lines : ValueTextSchema.line).safeParse(several ? given.replace(/\r\n?/g, '\n').replaceAll('\t', ' ') : given);
    if (!checked.success) { wrong(several ? 'plain' : 'one_line'); continue; }
    const value = checked.data;
    if (!value) { if (required) wrong('missing'); continue; }
    const text = kind === 'date' ? dateText(value) : kind === 'money' ? moneyText(value, symbol) : value;
    if (text === undefined) {
      wrong(kind === 'date' ? 'date' : 'amount');
      continue;
    }
    values.push([key, value]);
    const printed = text.split('\n').map(formatValue).join('\n');
    if ((left -= printed.length * boxes.length) < 0) {
      wrong('total', LIMITS.printedChars);
      continue;
    }
    for (const box of boxes) {
      const laid = fixedLines(printed, size, box, several);
      if (!laid) { wrong('room'); break; }
      // One line stands at the bottom of its box, where a dotted line usually is. More lines start at the top.
      const first = several ? box.y + size * lineAscent : box.y + box.height - size * lineDescent;
      laid.forEach((line, index) => { if (line) lines.push({ page: box.page, x: box.x + 1, y: first + index * size * lineHeight, size, text: line }); });
    }
  }
  return { issues, values, lines };
}

type InitialsBox = { page: number; x: number; y: number; width: number; height: number };
/** Initials are refused when they cannot be printed: a small box full of codes says nothing. */
function initialsText(given: string): string | undefined {
  const text = given.trim().normalize('NFC');
  characters ??= new Set(fontCharacters());
  return [...text].length <= LIMITS.initials && /\p{L}/u.test(text) && printable(text, characters, true) === text ? text : undefined;
}
/** The first letters of the names, or nothing when they cannot be printed. */
export function proposeInitials(name: string): string | null {
  return initialsText([...name.normalize('NFC').matchAll(/(?<![\p{L}\p{M}'’])\p{L}/gu)].slice(0, LIMITS.initials).join('').toUpperCase()) ?? null;
}

/**
 * Reads what one signer filled in and works out every printed line, exactly as it will stand on the document.
 * It refuses nothing itself: what is right is laid out also when something else is wrong. `missing` says that
 * everything required has to be there. The answers have every key, also of what was left empty or not ticked.
 */
export function layoutAnswers(inputs: readonly Omit<InputFieldInput, 'signer'>[], initialsBoxes: readonly InitialsBox[], given: PreviewAnswersInput, missing: boolean) {
  const typed = given.answers ?? {}, path = 'answers.', lines: AnswerLine[] = [];
  const issues = unknownKeys(inputs, typed, path, 'Nobody asked this signer for an answer with this key');
  const answers = new Map<string, string | boolean>();
  for (const { key, label, kind, required } of inputs) {
    const answer = Object.hasOwn(typed, key) ? typed[key]! : undefined;
    answers.set(key, kind === 'checkbox' ? answer === true : '');
    const quoted = `“${label}”`;
    if (answer !== undefined && (typeof answer === 'boolean') !== (kind === 'checkbox')) issues.push({ path: path + key, message: `${quoted}: ${kind === 'checkbox' ? 'Send true or false' : 'Send a text'}` });
    else if (kind === 'checkbox' && required && missing && !answer) issues.push(refusal(path + key, 'answer_tick', { question: quoted }));
  }
  const texts = inputs.flatMap(({ kind, required, maxLength, ...rest }) => kind === 'checkbox' ? []
    : [{ ...rest, kind, required: required && missing, maxLength: longestAnswer({ kind, maxLength }) }]);
  const laid = layout(texts, Object.fromEntries(Object.entries(typed).filter((entry): entry is [string, string] => typeof entry[1] === 'string')), path, (label) => `“${label}”`);
  issues.push(...laid.issues.filter((issue) => !issues.some((other) => other.path === issue.path)));
  for (const [key, value] of laid.values) answers.set(key, value);
  lines.push(...laid.lines.map((line) => ({ ...line, width: textWidth(line.text, line.size) })));
  let initials: string | undefined;
  if (given.initials !== undefined && !initialsBoxes.length) issues.push({ path: 'initials', message: 'This signer has no box for initials' });
  else if (initialsBoxes.length && (missing || given.initials?.trim())) {
    initials = initialsText(given.initials ?? '');
    if (initials === undefined) issues.push(refusal('initials', 'initials', { count: LIMITS.initials }));
    else for (const box of initialsBoxes) {
      // Five of the widest letters there are, such as Ǆ, can be too much for a small box.
      const laid = layoutText(initials, box);
      if (!laid) { issues.push(refusal('initials', 'initials_room', { page: box.page })); break; }
      const first = laid.lines.length === 1 ? box.height * 0.75 : (box.height - laid.size * 2.5) / 2 + laid.size;
      laid.lines.forEach((text, index) => lines.push({ page: box.page, x: box.x, y: box.y + first + index * laid.size * lineHeight, size: laid.size, width: textWidth(text, laid.size), text }));
    }
  }
  return { answers: Object.fromEntries(answers), ...(initials === undefined ? {} : { initials }), lines, issues };
}

/** What the worker prints for the signers, and what the certificate says about it. */
export interface FilledIn {
  lines: PrintedLine[];
  crosses: InitialsBox[];
  /** For the certificate, for each signer. */
  entries: Record<string, FilledInEntry[]>;
}
/** One question with its answer, or the initials when there is no question. `state` is there when nothing was typed. */
interface FilledInEntry { question?: string; typed?: string; printed?: string; state?: 'Ticked' | 'Not ticked' | 'Left empty' }
/** Lays out the recorded answers in the same way as on the signer's page. Undefined when nobody was asked for anything. */
export function filledIn({ placement, signers, evidence }: SealInput): FilledIn | undefined {
  if (placement.mode !== 'fields' || !asksSigners(placement)) return undefined;
  const all: FilledIn = { lines: [], crosses: [], entries: {} };
  for (const { signerId } of signers) {
    const inputs = (placement.inputs ?? []).filter((input) => input.signerId === signerId), signature = evidence.find((event) => event.type === 'signed' && event.signerId === signerId)?.signature;
    const initialsBoxes = placement.fields.filter((field) => field.type === 'initials' && field.signerId === signerId);
    const { answers, initials, lines, issues } = layoutAnswers(inputs, initialsBoxes, { answers: signature?.answers, initials: signature?.initials }, true);
    // It was all checked when this person signed. If it is different now, no file is better than a wrong one.
    if (issues.length) throw new EsignError('internal_error');
    for (const { page, x, y, size, text } of lines) all.lines.push({ page, x, y, size, text });
    const entries: FilledInEntry[] = initials === undefined ? [] : [{ typed: initials }];
    for (const input of inputs) {
      const answer = answers[input.key]!, question = input.label;
      if (answer === true) all.crosses.push(...input.boxes);
      if (typeof answer === 'boolean' || !answer) { entries.push({ question, state: answer === true ? 'Ticked' : answer === false ? 'Not ticked' : 'Left empty' }); continue; }
      const printed = input.kind === 'date' ? dateText(answer) : input.kind === 'money' ? moneyText(answer, input.symbol) : undefined;
      entries.push({ question, typed: answer, printed });
    }
    all.entries[signerId] = entries;
  }
  return all;
}
