import { asWritten, element, button, control, goTo } from './dom.js';
import { answerLength, describeAnswer, plainAmount } from './inputs.js';
import { errorMessage } from './logic.js';
import { formIssues } from './form-issues.js';
import { words } from './words.js';

const quoted = text => words('asking.quoted', { text });
/** A question can have 200 letters. What comes next is said in a few words. */
const brief = text => { const letters = [...text]; return quoted(letters.length > 50 ? letters.slice(0, 49).join('').trimEnd() + '…' : text); };
// Boxes may touch, so the right edge already belongs to the next one.
const inside = (line, box) => line.page === box.page && line.x >= box.x && line.x < box.x + box.width && line.y >= box.y && line.y <= box.y + box.height;
/** How many pages the boxes stand on, and which. */
export const pagesOf = boxes => { const pages = [...new Set(boxes.map(box => box.page))].sort((one, two) => one - two); return { count: pages.length, pages: pages.join(', ') }; };
const crosses = boxes => boxes.map(box => ({ ...box, cross: true }));

/**
 * The boxes that one signer fills in, as an ordinary form. The service alone decides what fits and how it is printed.
 * `changed(edited)` runs after every change and after every check.
 */
export function inputForm(view, call, draft, changed) {
  const inputs = view.inputs ?? [], others = view.otherInputs ?? [], ownInitials = view.fields.filter(field => field.type === 'initials');
  const boxes = [...inputs.flatMap(input => input.boxes.map(box => ({ ...box, type: quoted(input.label) })))];
  const otherBoxes = others.flatMap(input => input.boxes.map(box => ({ ...box, type: quoted(input.label), signerName: input.signerName, filledIn: true,
    ...(input.answer === undefined ? {} : { text: describeAnswer(input.answer) }) })));
  const earlier = [...(view.earlierLines ?? []), ...others.filter(input => input.answer === true).flatMap(input => crosses(input.boxes))];
  const rows = [];
  let section, retry, state, lines = [], checkedAs = null, checking = null;

  const answers = () => Object.fromEntries(rows.filter(row => row.input).map(row => [row.input.key, row.input.kind === 'money' ? plainAmount(row.value()) : row.value()]));
  const wanted = row => (!row.input || row.input.required) && (row.value() === false || (typeof row.value() === 'string' && !row.value().trim()));
  const initialsRow = () => rows.find(row => !row.input);
  const given = () => ({ ...(inputs.length ? { answers: answers() } : {}), ...(initialsRow() ? { initials: initialsRow().value() } : {}) });
  /** Ticks are drawn by the page, so they never need the service. */
  const typed = () => JSON.stringify(rows.filter(row => row.input?.kind !== 'checkbox').map(row => row.value()));
  const nothingTyped = () => rows.every(row => row.input?.kind === 'checkbox' || row.value() === '');

  function mark(row, message) { row.issue.textContent = message; row.node.setAttribute('aria-invalid', String(Boolean(message))); }
  function mine(issue) { return rows.find(row => issue.path === (row.input ? 'answers.' + row.input.key : 'initials')); }
  /** Puts what was refused next to its field and goes to the first one. */
  function show(issues, focus = true) {
    for (const row of rows) mark(row, issues.filter(issue => mine(issue) === row).map(issue => issue.message).join(' '));
    const first = rows.find(row => row.issue.textContent);
    if (focus) first?.node.focus();
    return Boolean(first);
  }
  function describe(row) {
    const box = row.boxes[0], printed = lines.filter(line => inside(line, box)).map(line => line.text).join(' ');
    row.printed.textContent = printed && printed.replace(/\s+/g, ' ') !== row.value().trim().replace(/\s+/g, ' ') ? words('asking.printed_as', { text: printed }) : '';
  }

  /** Asks the service for the exact printed lines. One question at a time, and only the last answer counts. */
  function check() {
    return checking ??= (async () => {
      try {
        // Never before the rest of the page is there.
        await null;
        for (;;) {
          const asked = typed();
          if (asked === checkedAs) return true;
          if (nothingTyped()) { lines = []; checkedAs = asked; show([], false); return true; }
          state.textContent = words('asking.checking'); retry.hidden = true;
          const result = await call('previewAnswers', given());
          if (typed() !== asked) continue;
          lines = result.lines; checkedAs = asked;
          show(formIssues(result), false); rows.forEach(describe);
          state.textContent = result.issues.length ? '' : words('asking.as_printed');
          return !result.issues.length;
        }
      } catch (error) {
        state.textContent = errorMessage(error.code) + ' ' + words('asking.not_checked'); retry.hidden = false;
        throw error;
      } finally { checking = null; changed(false); }
    })();
  }
  const leave = () => { void check().catch(() => {}); };

  function edited(row) {
    mark(row, row.input && typeof row.value() === 'string' && row.input.maxLength && answerLength(row.value()) > row.input.maxLength
      ? words('asking.too_long', { question: quoted(row.input.label), most: row.input.maxLength, count: answerLength(row.value()) }) : '');
    // A text that is being changed no longer stands on the page as it was.
    if (row.input?.kind !== 'checkbox') { lines = lines.filter(line => !row.boxes.some(box => inside(line, box))); row.printed.textContent = ''; state.textContent = ''; checkedAs = null; }
    changed(true);
  }
  function add(parent, input, rowBoxes, documentView, node, value, hint) {
    const row = { input, node, boxes: rowBoxes, value };
    const about = element('p', hint + ' ', parent); about.className = 'hint';
    row.printed = element('p', '', parent); row.printed.className = 'hint';
    row.issue = element('p', '', parent); row.issue.className = 'issue';
    const number = rows.push(row);
    [about, row.printed, row.issue].forEach((part, index) => { part.id = 'answer-' + number + '-' + index; });
    node.setAttribute('aria-describedby', [about.id, row.printed.id, row.issue.id].join(' '));
    let place = -1;
    const look = button(words('asking.show'), about, () => {
      place = (place + 1) % rowBoxes.length;
      return documentView.reveal(rowBoxes[place]);
    });
    node.addEventListener('focus', () => { const here = rowBoxes.find(box => box.page === documentView.current); if (here) documentView.select(here); });
    look.setAttribute('aria-label', words('asking.show_on_page', { question: input ? input.label : words('asking.your_initials') }));
    node.addEventListener(input?.kind === 'checkbox' ? 'change' : 'input', () => edited(row));
    if (input?.kind !== 'checkbox') node.addEventListener('blur', leave);
    // A date that is only half there is not reported as a change.
    if (input?.kind === 'date') node.addEventListener('keyup', () => changed(false));
  }
  /** Before the signature, because the signature stands for these answers. */
  function build(parent, documentView, displayed) {
    if (!inputs.length && !ownInitials.length) return;
    section = element('section', undefined, parent);
    element('h2', words('asking.title'), section);
    element('p', words('asking.all'), section);
    element('p', words('asking.who_sees') +
      (view.signers.length > 1 ? ' ' + words('asking.later_signers') : ''), section);
    let next = 0;
    for (const input of inputs) {
      const { key, label, kind, required, symbol, maxLength } = input, ask = element('div', undefined, section); ask.className = 'ask';
      const before = draft?.answers && Object.hasOwn(draft.answers, key) ? draft.answers[key] : undefined;
      let node;
      if (kind === 'checkbox') {
        const wrapper = element('label', undefined, ask);
        node = element('input', undefined, wrapper); node.type = 'checkbox'; node.checked = before === true;
        asWritten(element('span', label, wrapper));
      } else {
        node = control(ask, symbol ? words('asking.in_currency', { question: label, symbol }) : asWritten(element('span', label)), kind === 'lines' ? 'textarea' : 'input', kind === 'date' ? 'date' : 'text');
        if (kind === 'lines') node.rows = 3;
        if (kind === 'money') node.inputMode = 'decimal';
        node.autocomplete = 'off'; node.maxLength = 10000; node.value = typeof before === 'string' ? before : '';
      }
      node.setAttribute('aria-required', String(required));
      const own = displayed.slice(next, next += input.boxes.length);
      add(ask, input, own, documentView, node, () => kind === 'checkbox' ? node.checked : node.value,
        (!required ? words('asking.can_stay_empty') + ' ' : kind === 'checkbox' ? words('asking.has_to_be_ticked') + ' ' : '') +
        (kind === 'money' ? words('asking.amount_example') + ' ' : '') + (maxLength ? words('asking.up_to', { count: maxLength }) + ' ' : '') + words('asking.on_pages', pagesOf(own)));
    }
    if (ownInitials.length) {
      const ask = element('div', undefined, section); ask.className = 'ask';
      const node = control(ask, words('asking.your_initials')); node.maxLength = 20; node.autocomplete = 'off';
      node.value = typeof draft?.initials === 'string' ? draft.initials : view.initials?.proposal ?? '';
      node.setAttribute('aria-required', 'true');
      add(ask, null, ownInitials, documentView, node, () => node.value, words('asking.initials_hint') + ' ' + words('asking.on_pages', pagesOf(ownInitials)));
    }
    state = element('p', '', section); state.setAttribute('role', 'status');
    retry = button(words('asking.check_again'), section, leave); retry.hidden = true;
    leave();
  }
  return {
    boxes, otherBoxes, build, check, show, given,
    /** Goes to the field of a box on the page. */
    open(box) {
      const row = rows.find(row => row.boxes.includes(box));
      if (row) goTo(row.node);
      return Boolean(row);
    },
    /** What stands on the pages because somebody filled it in. */
    printed: () => [...earlier, ...lines, ...rows.filter(row => row.value() === true).flatMap(row => crosses(row.boxes))],
    /** What is missing before signing, in words, and where it is done. */
    missing() {
      const empty = rows.filter(wanted), messages = [], add = (message, node) => messages.push({ message, go: () => goTo(node) });
      if (empty.length) {
        // The initials come last, so nothing is missing after them.
        const { input, node } = empty[0], left = empty.length - 1;
        add(input ? words((input.kind === 'checkbox' ? 'step.tick' : 'step.fill_in') + (left ? '_more' : ''), { question: brief(input.label), count: left }) : words('step.initials'), node);
      }
      const half = rows.find(row => row.node.validity?.badInput);
      if (half) add(words('step.complete_date', { question: brief(half.input.label) }), half.node);
      const wrong = rows.find(row => row.issue.textContent);
      if (wrong) add(words('step.correct'), wrong.node);
      else if (rows.length && typed() !== checkedAs) messages.push({ message: words('step.wait_for_check'), go() { if (retry.hidden) leave(); goTo(retry.hidden ? state : retry); } });
      return messages;
    },
    /** The last check before signing. False when something has to be looked at again. */
    async confirm() {
      if (rows.every(row => row.input?.kind === 'checkbox')) return true;
      const before = JSON.stringify(lines), known = checkedAs;
      checkedAs = null;
      try { return await check() && JSON.stringify(lines) === before; }
      // Without an answer, what was checked before still counts, so the signer can simply press the button again.
      catch (error) { checkedAs = known; retry.hidden = true; state.textContent = ''; throw error; }
    },
    busy(on) { if (section) section.inert = on; },
    label: path => { const row = mine({ path }); return row ? row.input?.label ?? words('asking.your_initials') : ''; },
    has: path => Boolean(mine({ path })),
  };
}
