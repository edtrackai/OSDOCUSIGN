/**
 * The public vocabulary and wire formats of the e-signature service.
 *
 * Nothing here knows what business the caller is in. A caller's own references
 * travel in `metadata` and come back unchanged.
 */
import { z } from 'zod';
import type { ErrorIssue } from './errors.js';

export const LIMITS = {
  documentBytes: 20 * 1024 * 1024,
  presentedBytes: 25 * 1024 * 1024,
  downloadPieceBytes: 512 * 1024,
  documentPages: 200,
  signers: 20,
  fields: 200,
  /** Base64 length of a drawn signature PNG data URL. */
  signatureImageChars: 1_000_000,
  /** The logo of an account, as it is sent and as it is kept. */
  logoBytes: 200_000,
  logoWidth: 600,
  logoHeight: 200,
  metadataKeys: 20,
  expiryDaysDefault: 14,
  expiryDaysMax: 90,
  pageSidePt: 5000,
  /** Minimum time between sending a request and resending it, or between resends. */
  resendWaitSeconds: 60,
  /** Automatic reminders, for each person and request. None goes out in the last hours before the end. */
  reminders: 5,
  /** One more, because a mail server can send an email and still fail to say so. */
  reminderTries: 6,
  reminderEveryDaysMax: 30,
  reminderQuietHours: 12,
  /** Per account and recipient, using a UTC calendar day and a case-folded email address. */
  emailsPerRecipientPerDay: 20,
  /** Measured from the last successful placement-link use. */
  placementIdleMinutes: 60,
  /** Absolute lifetime from placement-session creation. */
  placementMaxHours: 12,
  /** Measured from actual completion. */
  filesLinkDays: 90,
  /** Largest boxes, in points, so that one person's mark takes up only a small part of a page. `textBoxPt` is for names and dates. */
  signatureBoxPt: { width: 300, height: 120 },
  signatureBoxMinPt: { width: 60, height: 18 },
  textBoxMinPt: { width: 40, height: 10 },
  textBoxPt: { width: 300, height: 40 },
  /** Blanks on a template. A blank can hold several lines, so its boxes may be larger than those for signing. */
  blanks: 50,
  blankBoxes: 100,
  blankBoxPt: { width: 800, height: 800 },
  blankBoxMinPt: { width: 20, height: 8 },
  blankTextPt: { min: 6, max: 24, default: 11 },
  /** What signers fill in. Texts and amounts have boxes like blanks, and count together with the blanks of the same template. */
  checkboxPt: { width: 40, height: 40 },
  checkboxMinPt: { width: 8, height: 8 },
  /** Five wide letters fit in the smallest box. */
  initialsBoxPt: { width: 150, height: 40 },
  initialsBoxMinPt: { width: 30, height: 10 },
  initials: 5,
  /** The longest answer when `maxLength` is left out. */
  answerChars: { text: 200, lines: 1000 },
  /** All filled-in texts of one document together, because they stay in its evidence. */
  valueChars: 10_000,
  /** The same text counts for every box that it is printed in, and a letter without a glyph counts as its code. */
  printedChars: 100_000,
  webhookEndpoints: 20,
  /** For each account, with the ones that were put away. */
  templates: 200,
  /** How long the one-time code in an office link can be used. */
  officeCodeSeconds: 60,
  /** An office session ends after this long without use, */
  officeIdleMinutes: 30,
  officeConfirmMinMinutes: 5,
  officeConfirmMaxMinutes: 60,
  /** and always after this long. */
  officeMaxHours: 8,
} as const;

// --- ids -------------------------------------------------------------------

export const ID_PREFIX = {
  account: 'acc',
  apiKey: 'key',
  document: 'doc',
  request: 'req',
  signer: 'sgn',
  field: 'fld',
  evidence: 'evd',
  webhookEndpoint: 'whe',
  event: 'evt',
  delivery: 'dlv',
  officeSession: 'ofs',
  template: 'tpl',
} as const;
export type IdKind = keyof typeof ID_PREFIX;

export function idSchema(kind: IdKind) {
  return z.string().regex(new RegExp(`^${ID_PREFIX[kind]}_[0-9a-z]{26}$`), `Not a valid ${kind} id`);
}

const IsoInstantSchema = z.iso.datetime();

/** Refuse control characters, broken Unicode and the listed invisible or direction-changing characters before trimming. Keep the joiners and direction marks that real names need. */
const ONE_LINE = /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\u200b\u2060-\u2064\ufeff]*$/u;
const PLAIN_TEXT = /^(?:[^\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069\u200b\u2060-\u2064\ufeff]|[\n\r\t])*$/u;
const lineSchema = (max: number) => z.string().regex(ONE_LINE, 'Use plain text on one line').trim().max(max);
/** Something that leaves a mark, so not only spaces, invisible characters and the empty braille pattern. */
const VISIBLE = /[^\p{Default_Ignorable_Code_Point}\p{Cf}\p{White_Space}\u2800]/u;
export const canBeSeen = (text: string) => VISIBLE.test(text);
/** A name or title that people see standing alone. For new input only: what is stored already stays readable. */
const nameSchema = lineSchema(200).min(1).refine((value) => value === '' || canBeSeen(value), 'Use at least one character that can be seen');
const textSchema = (max: number) => z.string().regex(PLAIN_TEXT, 'Use plain text').trim().max(max);

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const SignerKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const RESERVED_KEYS = ['__proto__','constructor','prototype'];

function duplicateIndexes(values: string[]): number[] {
  const seen = new Set<string>();
  return values.flatMap((value, index) => {
    if (seen.has(value)) return [index];
    seen.add(value);
    return [];
  });
}

// --- API keys --------------------------------------------------------------

export const ApiScopeSchema = z.enum([
  'documents:write',
  'documents:read',
  'requests:write',
  'requests:read',
  'webhooks:manage',
  'templates:read',
  /** Make and change templates, and put them away. Using one needs `requests:write`. */
  'templates:write',
  /** Open the office screens for one of the caller's own users, as a sender. */
  'sessions:create',
  /** Also open them as a manager, who sees every document in the account. Needs `sessions:create` too. */
  'sessions:create_manager',
  /**
   * For software with many customers: one key that makes an account for each customer and works in all of
   * them. Every other call with such a key has to name the customer's account in `X-Signing-Account`.
   */
  'accounts:manage',
  /** Choose the logo and the colour that people see on the pages and in the emails of an account. */
  'look:manage',
]);
export type ApiScope = z.infer<typeof ApiScopeSchema>;

// --- accounts of one product ------------------------------------------------

/** The connecting software's own permanent id for a customer. It names an account only together with that software's key. */
export const AccountReferenceSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/,
  'Use 1 to 128 letters, numbers and . _ : - and start with a letter, a number or _');
export const SaveAccountSchema = z.object({ name: nameSchema }).strict();
export type SaveAccountInput = z.infer<typeof SaveAccountSchema>;
export const CustomerAccountSchema = z.object({
  /** The id that certificates show and that operator commands need. */
  id: idSchema('account'), reference: AccountReferenceSchema, name: z.string(), createdAt: IsoInstantSchema,
});
export type CustomerAccount = z.infer<typeof CustomerAccountSchema>;

// --- languages of the people who sign -----------------------------------------

/** The code of a language, for example `pl`. English is `en-GB`. */
export const LanguageSchema = z.string().regex(/^(?:en-GB|[a-z]{2,3})$/, 'Use the code of a language, for example pl, or en-GB for English');
export const SaveAccountLanguageSchema = z.object({ language: LanguageSchema }).strict();
export type SaveAccountLanguageInput = z.infer<typeof SaveAccountLanguageSchema>;
/** `language` is for every new request that does not say another one. `available` has every language that the service has switched on. */
export const AccountLanguageSchema = z.object({ language: LanguageSchema, available: z.array(LanguageSchema) });
export type AccountLanguage = z.infer<typeof AccountLanguageSchema>;

// --- logo and colour of an account -------------------------------------------

export const SaveLookSchema = z.object({
  accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Write the colour as # and six digits, such as #174a80').nullable()
    .describe('Every colour can be used. Where it would be hard to read, the pages use a darker or lighter one. null takes it away.'),
}).strict();
export type SaveLookInput = z.infer<typeof SaveLookSchema>;
/** As the service keeps it. What was transparent in the picture is filled, with a small edge, so this can be larger than what was sent. */
export const LogoSizeSchema = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });
export const AccountLookSchema = z.object({
  accentColor: z.string().nullable(), logo: LogoSizeSchema.nullable(),
  /** When the logo or the colour was last saved or taken away, and the key that did it. Null when that never happened. */
  changedAt: IsoInstantSchema.nullable(), changedByApiKeyId: z.string().nullable(),
});
export type AccountLook = z.infer<typeof AccountLookSchema>;
const ColourSchema = z.string().regex(/^#[0-9a-f]{6}$/);
const LookColoursSchema = z.object({
  button: ColourSchema, buttonText: ColourSchema,
  /** For words and lines on a light and on a dark page. */
  light: ColourSchema, dark: ColourSchema,
});
export type LookColours = z.infer<typeof LookColoursSchema>;
/** What a page shows of the sending account. The logo has its own address, and its size is here to keep the room for it free. */
export const LookSchema = z.object({
  colours: LookColoursSchema.optional(), logo: LogoSizeSchema.optional(),
  /** The account's name, to stand next to the logo where the answer has no other name of the sender. */
  name: z.string().optional(),
})
  .describe('The logo and the colour of the account. Left out when it has neither.');
export type Look = z.infer<typeof LookSchema>;

// --- documents -------------------------------------------------------------

/** Page size as a reader sees it: after the crop box and page rotation are applied. */
export const PageInfoSchema = z.object({
  widthPt: z.number().positive().max(LIMITS.pageSidePt),
  heightPt: z.number().positive().max(LIMITS.pageSidePt),
});
export type PageInfo = z.infer<typeof PageInfoSchema>;

export const DocumentSchema = z.object({
  id: idSchema('document'),
  filename: z.string(),
  /** Hash of the exact uploaded bytes, retained as the original. */
  sha256: Sha256Schema,
  /** Hash of the clean PDF presented to every signer and used for sealing. */
  presentedSha256: Sha256Schema,
  byteSize: z.number().int().positive(),
  pages: z.array(PageInfoSchema).min(1),
  createdAt: IsoInstantSchema,
});
export type Document = z.infer<typeof DocumentSchema>;

// --- fields ----------------------------------------------------------------

/**
 * `signature` is the signer's mark. `name` and `date` are filled in by the
 * service from the signer's name and the moment they signed. `initials` are typed
 * once by the signer and stand in all their boxes of this type.
 */
export const FieldTypeSchema = z.enum(['signature', 'name', 'date', 'initials']);
export type FieldType = z.infer<typeof FieldTypeSchema>;
/** The smallest and the largest box for each type. */
export const FIELD_BOX_PT = {
  signature: { min: LIMITS.signatureBoxMinPt, max: LIMITS.signatureBoxPt },
  name: { min: LIMITS.textBoxMinPt, max: LIMITS.textBoxPt },
  date: { min: LIMITS.textBoxMinPt, max: LIMITS.textBoxPt },
  initials: { min: LIMITS.initialsBoxMinPt, max: LIMITS.initialsBoxPt },
} as const satisfies Record<FieldType, unknown>;

/**
 * Position in PDF points (72 per inch) from the TOP-LEFT corner of the page as a
 * reader sees it. Page numbers start at 1. The PDF engine alone converts this to
 * the file's internal coordinates.
 */
const FieldBoxShape = {
  type: FieldTypeSchema,
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().min(8).max(LIMITS.signatureBoxPt.width),
  height: z.number().min(8).max(LIMITS.signatureBoxPt.height),
};

function boxLimits(box: { type: FieldType; width: number; height: number }, ctx: z.RefinementCtx) {
  const { min: minimum, max: limit } = FIELD_BOX_PT[box.type];
  for (const dimension of ['width', 'height'] as const) {
    if (box[dimension] < minimum[dimension])
      ctx.addIssue({ code: 'custom', path: [dimension], message: `Box ${dimension} must be at least ${minimum[dimension]} points` });
    if (box[dimension] > limit[dimension])
      ctx.addIssue({ code: 'custom', path: [dimension], message: `Box ${dimension} must be at most ${limit[dimension]} points` });
  }
}

/** `signer` is the caller's own `key` for a signer in the same request. */
export const FieldInputSchema = z.object({ signer: z.string().min(1).max(64), ...FieldBoxShape }).strict().superRefine(boxLimits);
export type FieldInput = z.infer<typeof FieldInputSchema>;

export const FieldSchema = z.object({
  id: idSchema('field'),
  signerId: idSchema('signer'),
  ...FieldBoxShape,
}).superRefine(boxLimits);
export type Field = z.infer<typeof FieldSchema>;

/** `text` is one line and `lines` can have more. A `date` is filled in as 2027-01-31 and a `money` amount as 1250.50. */
export const BlankKindSchema = z.enum(['text', 'lines', 'date', 'money']);
export type BlankKind = z.infer<typeof BlankKindSchema>;
/** As with the boxes for signing: points from the top-left corner of the page as a reader sees it. */
type Side = 'width' | 'height';
const side = (name: Side, min: Record<Side, number>, max: Record<Side, number>) => z.number()
  .min(min[name], `Box ${name} must be at least ${min[name]} points`).max(max[name], `Box ${name} must be at most ${max[name]} points`);
const BoxPlaceShape = { page: z.number().int().min(1), x: z.number().min(0), y: z.number().min(0) };
const blankSide = (name: Side) => side(name, LIMITS.blankBoxMinPt, LIMITS.blankBoxPt);
export const BlankBoxSchema = z.object({ ...BoxPlaceShape, width: blankSide('width'), height: blankSide('height') }).strict();
export type BlankBox = z.infer<typeof BlankBoxSchema>;
const overlaps = (a: BlankBox, b: BlankBox) =>
  a.page === b.page && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** `checkbox` is ticked or not, and printed as a drawn cross. The others are typed in, as in a blank. */
export const InputKindSchema = z.enum([...BlankKindSchema.options, 'checkbox']);
export type InputKind = z.infer<typeof InputKindSchema>;
/** Something that one signer fills in while signing. */
const InputShape = {
  /** The caller's own name for the answer. Each signer's are different, and two signers can have the same. */
  key: SignerKeySchema.refine((key) => !RESERVED_KEYS.includes(key), 'This key is reserved. Choose another key'),
  /** What the signer is asked. */
  label: lineSchema(200).min(1),
  kind: InputKindSchema,
  /** A required checkbox has to be ticked. */
  required: z.boolean().default(true),
  /** The text is printed at exactly this size. Nothing that does not fit is accepted. A checkbox does not use it. */
  size: z.number().min(LIMITS.blankTextPt.min).max(LIMITS.blankTextPt.max).default(LIMITS.blankTextPt.default),
  /** Printed in front of an amount, for example £. */
  symbol: lineSchema(5).min(1).optional(),
  /** The longest answer, for `text` and `lines`, as `answerLength` counts it. Without it 200 and 1000. */
  maxLength: z.number().int().min(1).max(LIMITS.valueChars).optional(),
  /** The same answer is printed in every box. */
  boxes: z.array(z.object({ ...BoxPlaceShape, width: z.number(), height: z.number() }).strict()).min(1).max(LIMITS.blankBoxes),
};
export const InputFieldInputSchema = z.object({ signer: z.string().min(1).max(64), ...InputShape }).strict();
export type InputFieldInput = z.infer<typeof InputFieldInputSchema>;
export const InputFieldSchema = z.object({ signerId: idSchema('signer'), ...InputShape });
export type InputField = z.infer<typeof InputFieldSchema>;
export const longestAnswer = ({ kind, maxLength }: Pick<InputFieldInput, 'kind' | 'maxLength'>): number =>
  kind === 'text' || kind === 'lines' ? maxLength ?? LIMITS.answerChars[kind] : LIMITS.answerChars.text;
/**
 * The one way to count against `maxLength`: UTF-16 units (what `length` is in JavaScript) of the trimmed text in the form NFC. So 王 is 1 and 😀 is 2.
 * With this count a typed letter never prints more than 8: the code of a letter of two units, such as [U+10FFFF], has at most 10.
 */
export const answerLength = (text: string): number => text.trim().normalize('NFC').length;
/** The most letters that an answer can take on the pages, when every letter is printed as its code. */
const mostPrinted = (input: InputFieldInput) =>
  ({ text: 8 * longestAnswer(input), lines: 8 * longestAnswer(input), date: '30 September 2000'.length, money: 25, checkbox: 0 })[input.kind] * input.boxes.length;

function checkInputs(inputs: InputFieldInput[], fields: FieldInput[], ctx: z.RefinementCtx) {
  const issue = (path: PropertyKey[], message: string) => ctx.addIssue({ code: 'custom', path: ['inputs', ...path], message });
  for (const index of duplicateIndexes(inputs.map(({ signer, key }) => JSON.stringify([signer, key])))) issue([index, 'key'], 'Everything that one signer fills in needs a different key');
  if (inputs.reduce((sum, input) => sum + input.boxes.length, 0) > LIMITS.blankBoxes) {
    issue([], `Everything that signers fill in can have at most ${LIMITS.blankBoxes} boxes together`);
    return;
  }
  // The room is settled now, so nobody can use up what a later signer needs.
  if (inputs.reduce((sum, input) => sum + mostPrinted(input), 0) > LIMITS.printedChars)
    issue([], `The longest answers could print more than ${LIMITS.printedChars} letters, when a letter that cannot be printed counts as 8. Use fewer boxes or a smaller maxLength`);
  const taken: { box: BlankBox; what: string }[] = fields.map((box, index) => ({ box, what: `box ${index + 1}` }));
  for (const [index, input] of inputs.entries()) {
    if (input.symbol !== undefined && input.kind !== 'money') issue([index, 'symbol'], 'Only an amount of money has a symbol');
    if (input.maxLength !== undefined && input.kind !== 'text' && input.kind !== 'lines') issue([index, 'maxLength'], 'Only a text has a maxLength');
    const [min, max] = input.kind === 'checkbox' ? [LIMITS.checkboxMinPt, LIMITS.checkboxPt] : [LIMITS.blankBoxMinPt, LIMITS.blankBoxPt];
    for (const [place, box] of input.boxes.entries()) {
      for (const name of ['width', 'height'] as const) {
        const { error } = side(name, min, max).safeParse(box[name]);
        if (error) issue([index, 'boxes', place, name], error.issues[0]!.message);
      }
      const other = taken.find((each) => overlaps(box, each.box));
      if (other) issue([index, 'boxes', place], `The box for ${input.label} overlaps ${other.what} on page ${box.page}`);
      taken.push({ box, what: `the box for ${input.label}` });
    }
  }
}

/**
 * Where people sign.
 * - `signature_page`: the service adds a page at the end with one block per signer. Works with any PDF.
 * - `fields`: exact boxes, sent by the caller or saved from the hosted placement page. `inputs` is what signers fill in themselves.
 */
const inputsNeedBoxes = { error: (issue: { code?: string; keys?: string[] }) => issue.code === 'unrecognized_keys' && issue.keys?.includes('inputs')
  ? 'What signers fill in needs exact boxes. Use the mode fields, with a signature box for everybody, or leave inputs out' : undefined };
export const PlacementInputSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('signature_page') }, inputsNeedBoxes).strict(),
  z.object({ mode: z.literal('fields'), fields: z.array(FieldInputSchema).max(LIMITS.fields), inputs: z.array(InputFieldInputSchema).max(LIMITS.blanks).optional() }).strict(),
]).superRefine((placement, ctx) => {
  if (placement.mode !== 'fields') return;
  if (placement.inputs) checkInputs(placement.inputs, placement.fields, ctx);
  for (const [index, box] of placement.fields.entries()) {
    for (let previous = 0; previous < index; previous++) {
      const other = placement.fields[previous]!;
      if (box.page === other.page && box.x < other.x + other.width && other.x < box.x + box.width &&
          box.y < other.y + other.height && other.y < box.y + box.height)
        ctx.addIssue({ code: 'custom', path: ['fields', index], message: `Box ${index + 1} overlaps box ${previous + 1}` });
    }
  }
});
export type PlacementInput = z.infer<typeof PlacementInputSchema>;

export const SavePlacementSchema = z.object({revision:z.number().int().min(0),placement:PlacementInputSchema}).strict();
export type SavePlacementInput = z.infer<typeof SavePlacementSchema>;

export const PlacementSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('signature_page') }),
  z.object({ mode: z.literal('fields'), fields: z.array(FieldSchema), inputs: z.array(InputFieldSchema).optional() }),
]);
export type Placement = z.infer<typeof PlacementSchema>;
/** Whether signers fill in something themselves. Only these requests have the newer wording and the answers. */
export const asksSigners = (placement: PlacementInput | Placement): boolean =>
  placement.mode === 'fields' && (Boolean(placement.inputs?.length) || placement.fields.some(({ type }) => type === 'initials'));

// --- statements people agree to ---------------------------------------------

/**
 * The service cannot tell whether an uploaded PDF must be a deed or be witnessed,
 * so a named person on the sender's side has to confirm it needs neither, for every
 * document. The exact wording, its version and that name are stored in the evidence
 * trail. The certificate shows it as the sender's statement, never as something the
 * service checked. Changing the words means adding a new version.
 */
export const SENDER_CONFIRMATION = {
  version: '2026-12-31.v1',
  statement:
    'I confirm that this document is not a deed, does not need a witness, and does not have to be signed in any other special way by law (as a will does, for example). I understand that this service does not check this, and that I am responsible for it.',
} as const;

export const SIGNER_CONSENT_VERSION = '2026-12-31.v1';
export function signerConsentStatement(signerName: string): string {
  return `I confirm that I am ${signerName.trim()}, that I have read and agree to this document, and that I intend my electronic signature to be my legal signature, in the same way as signing on paper.`;
}

/** For every signer of a request in which somebody fills in something. */
export const ANSWERS_CONSENT_VERSION = '2027-01-02.v2';
/** One of the two above. In another language it has the language and a number at the end, for example `2026-12-31.v1/pl.1`. */
const ConsentVersionSchema = z.string().max(64).regex(/^[\w.-]+(?:\/[a-z]{2,3}\.\d{1,6})?$/, 'Use the version from the view');
/** Words that somebody agrees to. In another language than English, with the English wording that they were translated from. */
export interface AgreedWords { version: string; text: string; language?: string; english?: { version: string; text: string } }
export function signerConsent(signerName: string, asks: boolean): { version: string; text: string } {
  return asks ? { version: ANSWERS_CONSENT_VERSION,
    text: `I confirm that I am ${signerName.trim()}, that I have read and agree to this document together with what other signers filled in and was shown to me, that what I filled in is correct, and that I intend my electronic signature to be my legal signature, in the same way as signing on paper.` }
    : { version: SIGNER_CONSENT_VERSION, text: signerConsentStatement(signerName) };
}

export const NAME_DIFFERENCE_VERSION = '2026-12-31.name.v1';
export function nameDifferenceStatement(signerName:string):string {
  return `I confirm that the typed signature differs from the name on this invitation (${signerName.trim()}), and I intend to use it as my signature.`;
}

// --- signature requests -----------------------------------------------------

/**
 * draft -> in_progress -> completing -> completed
 * in_progress -> declined | voided | expired. A draft can also be voided.
 * `completing` means all required signatures have been recorded and the final files are being produced.
 */
export const RequestStatusSchema = z.enum([
  'draft',
  'in_progress',
  'completing',
  'completed',
  'declined',
  'voided',
  'expired',
]);
export type RequestStatus = z.infer<typeof RequestStatusSchema>;

/** `waiting`: not their turn yet. `invited`: their link is live. `viewed`: the service recorded release of the complete verified presented document for download by this signer, immediately before yielding its last piece. This does not establish receipt or reading. `signed` means a signature submission was recorded; `declined` means a decline was recorded. */
export const SignerStatusSchema = z.enum(['waiting', 'invited', 'viewed', 'signed', 'declined']);
export type SignerStatus = z.infer<typeof SignerStatusSchema>;

export const SignatureMethodSchema = z.enum(['drawn', 'typed']);
export type SignatureMethod = z.infer<typeof SignatureMethodSchema>;

export const SignerInputSchema = z
  .object({
    /** The caller's own label, unique in the request, for example `buyer`. */
    key: SignerKeySchema,
    name: nameSchema,
    email: z.email().max(254),
    /** Lower signs first. Signers with the same number can sign at the same time. */
    order: z.number().int().min(1).max(LIMITS.signers).default(1),
    /** The language of the page for signing and of the emails. Without it, the one of the account. The signer can choose another one. */
    language: LanguageSchema.optional(),
  })
  .strict();
/** The office screens do not know languages yet, and would lose one without a word. So there it is refused. */
const OfficeSignerSchema = SignerInputSchema.omit({ language: true });
export type SignerInput = z.infer<typeof SignerInputSchema>;

/** True or false for a checkbox, and an empty text for what was left empty. */
const AnswerSchema = z.union([z.string().max(LIMITS.valueChars), z.boolean()]);
export const SignerSchema = z.object({
  id: idSchema('signer'),
  key: z.string(),
  name: z.string(),
  email: z.string(),
  order: z.number().int(),
  status: SignerStatusSchema,
  /** The first recorded release of the complete verified document for download for the current link generation, or null before release. */
  viewedAt: IsoInstantSchema.nullable(),
  signedAt: IsoInstantSchema.nullable(),
  declinedAt: IsoInstantSchema.nullable(),
  /** The language of the page for signing and of the emails. Absent for English. */
  language: LanguageSchema.optional(),
  /** What this signer filled in, by key. Only when one request is read, and only after they signed. */
  answers: z.record(z.string(), AnswerSchema).optional(),
});
export type Signer = z.infer<typeof SignerSchema>;

const metadataRecord = z
  .record(z.string().min(1).max(64).regex(ONE_LINE, 'Use plain text on one line'), z.string().max(500).regex(PLAIN_TEXT, 'Use plain text'))
  .refine((value) => Object.keys(value).length <= LIMITS.metadataKeys, {
    message: `At most ${LIMITS.metadataKeys} metadata entries are allowed`,
  });

/** Check the original keys before the record parser can discard a reserved property, and before it spends time on more than there can be. */
const withoutReservedKeys=<T extends z.ZodType>(schema:T,kind:string,most:number)=>z.preprocess((value,ctx)=>{
  const keys=value&&typeof value==='object'&&!Array.isArray(value)?Object.keys(value):[];
  if(keys.length>most)ctx.addIssue({code:'custom',message:'There can be at most '+most+' keys'});
  else for(const key of keys)
    if(RESERVED_KEYS.includes(key))ctx.addIssue({code:'custom',path:[key],message:kind+' '+key+' is reserved. Choose another key.'});
  return value;
},schema);
export const MetadataSchema = withoutReservedKeys(metadataRecord,'Metadata key',LIMITS.metadataKeys);

const SenderConfirmationSchema = z
  .object({
    version: z.literal(SENDER_CONFIRMATION.version),
    accepted: z.literal(true),
    confirmedBy: nameSchema,
  })
  .strict();
const ExpiryDaysSchema = z.number().int().min(1).max(LIMITS.expiryDaysMax);
/** Days between two reminders, or null for none. */
const RemindDaysSchema = z.number().int().min(1).max(LIMITS.reminderEveryDaysMax).nullable();

/** Everybody needs a signature box, and every box has to belong to somebody. */
function checkBoxes(placement: PlacementInput, people: readonly { key: string; name: string }[], path: string, complete: boolean, ctx: z.RefinementCtx) {
  if (placement.mode !== 'fields') return;
  const keys = new Set(people.map((person) => person.key));
  for (const list of ['fields', 'inputs'] as const) placement[list]?.forEach(({ signer }, index) => {
    if (!keys.has(signer)) {
      ctx.addIssue({
        code: 'custom',
        path: ['placement', list, index, 'signer'],
        message: path === 'signers' ? 'No signer has this key' : 'No role has this key',
      });
    }
  });
  if (!complete) return;
  for (const [index, person] of people.entries()) {
    const hasSignature = placement.fields.some(
      (field) => field.signer === person.key && field.type === 'signature',
    );
    if (!hasSignature) {
      ctx.addIssue({
        code: 'custom',
        path: [path, index],
        message: (path === 'signers' ? 'Each signer needs at least one signature field before sending: ' : 'Each role needs at least one signature box: ')+person.name,
      });
    }
  }
}

export const CreateSignatureRequestSchema = z
  .object({
    documentId: idSchema('document'),
    title: nameSchema,
    /** Shown to signers in the invitation email, as plain text. */
    message: textSchema(2000).optional(),
    /** Who the signers see as the sender. */
    senderName: nameSchema,
    signers: z.array(SignerInputSchema).min(1).max(LIMITS.signers),
    placement: PlacementInputSchema.default({ mode: 'signature_page' }),
    expiresInDays: ExpiryDaysSchema.default(LIMITS.expiryDaysDefault),
    /** Reminds everybody whose turn it is every so many days. Without it nobody is reminded. */
    remindEveryDays: RemindDaysSchema.optional(),
    metadata: MetadataSchema.default({}),
    /** False keeps the request as a draft, so signing spots can be chosen first. */
    send: z.boolean().default(true),
    /** Show the sender the current wording first. `confirmedBy` is the person who agreed to it. */
    senderConfirmation: SenderConfirmationSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const index of duplicateIndexes(value.signers.map((signer) => signer.key))) {
      ctx.addIssue({ code: 'custom', path: ['signers', index, 'key'], message: 'Each signer needs a different key' });
    }
    checkBoxes(value.placement, value.signers, 'signers', value.send, ctx);
  });
export type CreateSignatureRequestInput = z.infer<typeof CreateSignatureRequestSchema>;

// --- templates ----------------------------------------------------------------

/**
 * A document that was set up once: the PDF, the roles and where each role signs. Making a request from it
 * only needs a person for each role. A change makes a new version and never touches an earlier one, so a
 * request keeps pointing at exactly what it was made from.
 */
const TemplateVersionSchema = z.number().int().min(1).max(2_147_483_647);
/** The connecting software's own name for a template, unique in the account and never changed. */
export const TemplateReferenceSchema = AccountReferenceSchema;
export const TemplateRoleSchema = z
  .object({ key: SignerKeySchema, label: lineSchema(200).min(1), order: SignerInputSchema.shape.order })
  .strict();
export type TemplateRole = z.infer<typeof TemplateRoleSchema>;

/** A place in the PDF of a template that gets its text when somebody uses the template. */
export const BlankSchema = z
  .object({
    key: InputShape.key,
    label: lineSchema(200).min(1),
    kind: BlankKindSchema,
    required: z.boolean().default(true),
    /** The text is printed at exactly this size. What does not fit is refused, never made smaller. */
    size: z.number().min(LIMITS.blankTextPt.min).max(LIMITS.blankTextPt.max).default(LIMITS.blankTextPt.default),
    /** Printed in front of an amount, for example £. */
    symbol: lineSchema(5).min(1).optional(),
    /** The same text is printed in every box. */
    boxes: z.array(BlankBoxSchema).min(1).max(LIMITS.blankBoxes),
  })
  .strict();
export type Blank = z.infer<typeof BlankSchema>;
/** What was filled in, by the key of the blank. An empty text is the same as leaving it out. */
export const ValuesSchema = withoutReservedKeys(z.record(SignerKeySchema, z.string().max(LIMITS.valueChars)), 'The key', LIMITS.blanks)
  .refine((values) => Object.values(values).reduce((sum, value) => sum + value.length, 0) <= LIMITS.valueChars, `All texts together can have at most ${LIMITS.valueChars} characters`);
export type Values = z.infer<typeof ValuesSchema>;
/** The same rules for plain text as everywhere else, for one value. */
export const ValueTextSchema = { line: lineSchema(LIMITS.valueChars), lines: textSchema(LIMITS.valueChars) } as const;

const TemplateContentShape = {
  name: nameSchema,
  documentId: idSchema('document'),
  /** Title, message, days and reminders are a start for each new request and can be changed there. */
  title: nameSchema,
  message: textSchema(2000).optional(),
  expiresInDays: ExpiryDaysSchema.default(LIMITS.expiryDaysDefault),
  remindEveryDays: RemindDaysSchema.optional(),
  /** Lower order signs first, as with signers. */
  roles: z.array(TemplateRoleSchema).min(1).max(LIMITS.signers),
  /** `signer` of a box is the key of a role. */
  placement: PlacementInputSchema.default({ mode: 'signature_page' }),
  /** What is filled in before anybody signs. Leaving it out is the same as none. */
  blanks: z.array(BlankSchema).max(LIMITS.blanks).optional(),
};
function checkBlanks(blanks: Blank[], placement: PlacementInput, ctx: z.RefinementCtx) {
  for (const index of duplicateIndexes(blanks.map((blank) => blank.key)))
    ctx.addIssue({ code: 'custom', path: ['blanks', index, 'key'], message: 'Each blank needs a different key' });
  const inputs = placement.mode === 'fields' ? placement.inputs ?? [] : [];
  if (blanks.length + inputs.length > LIMITS.blanks)
    ctx.addIssue({ code: 'custom', path: ['blanks'], message: `There can be at most ${LIMITS.blanks} blanks and inputs together` });
  if ([...blanks, ...inputs].reduce((sum, blank) => sum + blank.boxes.length, 0) > LIMITS.blankBoxes) {
    ctx.addIssue({ code: 'custom', path: ['blanks'], message: `All blanks together can have at most ${LIMITS.blankBoxes} boxes${inputs.length ? ', with those that signers fill in' : ''}` });
    return;
  }
  const taken: { box: BlankBox; what: string }[] = placement.mode === 'fields'
    ? [...placement.fields.map((box, index) => ({ box, what: `signature box ${index + 1}` })),
      ...inputs.flatMap(({ label, boxes }) => boxes.map((box) => ({ box, what: `the box for ${label}` })))] : [];
  for (const [index, blank] of blanks.entries()) {
    if (blank.symbol !== undefined && blank.kind !== 'money')
      ctx.addIssue({ code: 'custom', path: ['blanks', index, 'symbol'], message: 'Only an amount of money has a symbol' });
    for (const [place, box] of blank.boxes.entries()) {
      const other = taken.find((each) => overlaps(box, each.box));
      if (other) ctx.addIssue({ code: 'custom', path: ['blanks', index, 'boxes', place], message: `The blank ${blank.label} overlaps ${other.what} on page ${box.page}` });
      taken.push({ box, what: `the blank ${blank.label}` });
    }
  }
}
function checkTemplate(value: { roles: TemplateRole[]; placement: PlacementInput; blanks?: Blank[] | undefined }, ctx: z.RefinementCtx) {
  if (value.blanks) checkBlanks(value.blanks, value.placement, ctx);
  for (const index of duplicateIndexes(value.roles.map((role) => role.key)))
    ctx.addIssue({ code: 'custom', path: ['roles', index, 'key'], message: 'Each role needs a different key' });
  checkBoxes(value.placement, value.roles.map(({ key, label }) => ({ key, name: label })), 'roles', true, ctx);
}
/** The office screens cannot choose a reference, so nobody can take a name that the connected software uses. */
export const OfficeTemplateSchema = z.object(TemplateContentShape).strict().superRefine(checkTemplate);
export const CreateTemplateSchema = z.object({ reference: TemplateReferenceSchema.optional(), ...TemplateContentShape }).strict().superRefine(checkTemplate);
export type CreateTemplateInput = z.infer<typeof CreateTemplateSchema>;
/** `baseVersion` is the version that was changed. Refused when somebody else saved a newer one. */
export const SaveTemplateSchema = z.object({ baseVersion: TemplateVersionSchema, ...TemplateContentShape }).strict().superRefine(checkTemplate);
export type SaveTemplateInput = z.infer<typeof SaveTemplateSchema>;

export const TemplateSummarySchema = z.object({
  id: idSchema('template'),
  reference: TemplateReferenceSchema.nullable(),
  name: z.string(),
  /** The newest version. */
  version: TemplateVersionSchema,
  /** Put away: it cannot be used or changed until it is taken back. */
  archived: z.boolean(),
  createdAt: IsoInstantSchema,
  /** When the newest version was saved. */
  savedAt: IsoInstantSchema,
});
export type TemplateSummary = z.infer<typeof TemplateSummarySchema>;
/** `name`, `version` and `savedAt` are those of the version that was asked for. */
export const TemplateSchema = TemplateSummarySchema.extend({
  documentId: idSchema('document'),
  title: z.string(),
  message: z.string().nullable(),
  expiresInDays: z.number().int(),
  /** Absent when the template says nothing about reminders. */
  remindEveryDays: z.number().int().optional(),
  roles: z.array(TemplateRoleSchema),
  placement: PlacementInputSchema,
  /** Absent when the template has none. */
  blanks: z.array(BlankSchema).optional(),
});
export type Template = z.infer<typeof TemplateSchema>;
/** A template as the office screens see it, with what the box editor needs. */
export type OfficeTemplate = Template & { filename: string; pages: PageInfo[]; documentSha256: string };
/** Without a version, the newest. */
export const TemplateQuerySchema = z.object({ version: z.coerce.number().pipe(TemplateVersionSchema).optional() }).strict();

/** The exact version a request was made from. */
export const TemplateUseSchema = z.object({ id: idSchema('template'), version: TemplateVersionSchema });
export type TemplateUse = z.infer<typeof TemplateUseSchema>;
/** With what was filled in, when the template has blanks. */
export const TemplateRecordSchema = TemplateUseSchema.extend({ values: z.record(z.string(), z.string()).optional() });
export type TemplateRecord = z.infer<typeof TemplateRecordSchema>;

const FromTemplateShape = {
  /** Exactly one person for each role. */
  people: z.array(z.object({ role: SignerKeySchema, name: SignerInputSchema.shape.name, email: SignerInputSchema.shape.email }).strict()).min(1).max(LIMITS.signers),
  /** More people than the template has roles. Their keys have to differ from those of the roles. When the template has boxes, this needs `signaturePage`. */
  extraPeople: z.array(OfficeSignerSchema).max(LIMITS.signers).default([]),
  /** True leaves the boxes of the template out. Everybody then signs on a page added at the end. */
  signaturePage: z.boolean().default(false),
  /** The texts for the blanks of the template, by key. */
  values: ValuesSchema.optional(),
  senderName: nameSchema,
};
/** The same with a language for each person. */
const FromTemplateWithLanguages = { ...FromTemplateShape,
  people: z.array(FromTemplateShape.people.element.extend({ language: LanguageSchema.optional() }).strict()).min(1).max(LIMITS.signers),
  extraPeople: z.array(SignerInputSchema).max(LIMITS.signers).default([]),
};
function checkPeople(value: { people: { role: string }[]; extraPeople: { key: string }[] }, ctx: z.RefinementCtx) {
  for (const index of duplicateIndexes(value.people.map((person) => person.role)))
    ctx.addIssue({ code: 'custom', path: ['people', index, 'role'], message: 'Each role can have only one person' });
  for (const index of duplicateIndexes([...value.people.map((person) => person.role), ...value.extraPeople.map((person) => person.key)]))
    if (index >= value.people.length) ctx.addIssue({ code: 'custom', path: ['extraPeople', index - value.people.length, 'key'], message: 'Each signer needs a different key' });
  if (value.people.length + value.extraPeople.length > LIMITS.signers)
    ctx.addIssue({ code: 'custom', path: ['extraPeople'], message: `At most ${LIMITS.signers} people can sign` });
}
const TemplateChoiceSchema = z.union([
  z.object({ id: idSchema('template'), version: TemplateVersionSchema.optional() }).strict(),
  z.object({ reference: TemplateReferenceSchema, version: TemplateVersionSchema.optional() }).strict(),
], { error: 'Name the template by its id or by its reference, and add a version only to use an earlier one' });
/** What is left out of `title`, `message`, `expiresInDays` and `remindEveryDays` comes from the template. An empty `message` sends none, and `null` reminds nobody. */
export const CreateRequestFromTemplateSchema = z
  .object({
    template: TemplateChoiceSchema,
    ...FromTemplateWithLanguages,
    title: nameSchema.optional(),
    message: textSchema(2000).optional(),
    expiresInDays: ExpiryDaysSchema.optional(),
    remindEveryDays: RemindDaysSchema.optional(),
    metadata: MetadataSchema.default({}),
    /** False keeps the request as a draft. */
    send: z.boolean().default(true),
    /** As in `CreateSignatureRequestSchema`. A template never stores it. */
    senderConfirmation: SenderConfirmationSchema,
  })
  .strict()
  .superRefine(checkPeople);
export type CreateRequestFromTemplateInput = z.infer<typeof CreateRequestFromTemplateSchema>;
/** This is the document that the session was opened with, completed by the person. It can be made once. */
const FromStartSchema = z.literal(true).optional();
/** Always makes a draft, from exactly the version the person saw. */
export const OfficeTemplateDraftSchema = z
  .object({
    template: TemplateUseSchema.strict(),
    ...FromTemplateShape,
    title: nameSchema,
    message: textSchema(2000),
    expiresInDays: ExpiryDaysSchema,
    /** Without it, as the template says. */
    remindEveryDays: RemindDaysSchema.optional(),
    fromStart: FromStartSchema,
  })
  .strict()
  .superRefine(checkPeople);
export type OfficeTemplateDraftInput = z.infer<typeof OfficeTemplateDraftSchema>;

// --- office screens -----------------------------------------------------------

/**
 * A user of the connecting software, as that software describes them. `id` is that
 * software's own permanent id for the person. People are only ever matched by it,
 * within one account, and never by email address, which can change hands.
 */
const PersonIdSchema = z.string().regex(/^(?!\s)(?![\s\S]*\s$)/, 'No spaces at the start or end').pipe(lineSchema(200).min(1));
export const OfficePersonSchema = z
  .object({ id: PersonIdSchema, name: nameSchema, email: z.email().max(254).optional() })
  .strict();
export type OfficePerson = z.infer<typeof OfficePersonSchema>;

/** A sender sees and changes only what they made. A manager sees everything in the account. */
export const OfficeRoleSchema = z.enum(['sender', 'manager']);
export type OfficeRole = z.infer<typeof OfficeRoleSchema>;

/** Text from the user's own record. It may be wrong or missing, so it is only checked strictly when the draft is made. */
const looseText = (max: number) => z.string().max(max).regex(/^[^\0\p{Cs}]*$/u, 'Use plain text');
const StartShape = {
  message: textSchema(2000).optional(),
  expiresInDays: ExpiryDaysSchema.optional(),
  remindEveryDays: RemindDaysSchema.optional(),
  /** Without it, the name of the account. */
  senderName: nameSchema.optional(),
};
const TemplateStartSchema = z
  .object({
    template: TemplateChoiceSchema,
    people: z.array(z.object({ role: SignerKeySchema, name: looseText(300).nullish(), email: looseText(300).nullish() }).strict()).max(LIMITS.signers).optional(),
    /** `null` is the same as leaving it out. */
    values: withoutReservedKeys(z.record(SignerKeySchema, looseText(LIMITS.valueChars).nullable()), 'The key', LIMITS.blanks)
      .refine((values) => Object.values(values).reduce((sum, value) => sum + (value?.length ?? 0), 0) <= LIMITS.valueChars, `All texts together can have at most ${LIMITS.valueChars} characters`)
      .optional(),
    title: nameSchema.optional(),
    ...StartShape,
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const index of duplicateIndexes(value.people?.map((person) => person.role) ?? []))
      ctx.addIssue({ code: 'custom', path: ['people', index, 'role'], message: 'Each role can have only one person' });
  });
const DocumentStartSchema = z
  .object({
    documentId: idSchema('document'),
    title: nameSchema,
    signers: z.array(OfficeSignerSchema).min(1).max(LIMITS.signers).optional(),
    placement: PlacementInputSchema.optional(),
    ...StartShape,
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const index of duplicateIndexes(value.signers?.map((signer) => signer.key) ?? []))
      ctx.addIssue({ code: 'custom', path: ['signers', index, 'key'], message: 'Each signer needs a different key' });
    if (value.placement && !value.signers) ctx.addIssue({ code: 'custom', path: ['placement'], message: 'Boxes need the signers they belong to' });
    else if (value.placement) checkBoxes(value.placement, value.signers!, 'signers', true, ctx);
  });
/** What the office screens open with: a template, or a PDF that the connecting software uploaded. */
export const OfficeStartSchema = z.union([DocumentStartSchema, TemplateStartSchema]);
export type OfficeStart = z.infer<typeof OfficeStartSchema>;
/** As it is kept with the session: the exact version of the template, and no empty entries. */
export type StoredOfficeStart = z.infer<typeof DocumentStartSchema> | (Omit<z.infer<typeof TemplateStartSchema>, 'template' | 'people' | 'values'> & {
  template: TemplateUse; people: { role: string; name: string; email: string }[]; values: Values;
});

export const CreateOfficeSessionSchema = z
  .object({
    /** An email address of `null` is the same as none. */
    person: OfficePersonSchema.extend({ email: OfficePersonSchema.shape.email.nullable() }).strict(),
    role: OfficeRoleSchema.default('sender'),
    /** Saved with every request made in this session, and sent back in webhooks. */
    metadata: MetadataSchema.default({}),
    /** Opens the screens with this document filled in, ready to check and send. */
    start: OfficeStartSchema.optional(),
    /** The session ends by itself when your server does not say within this time that the person may still use it. Without it, only the other ends count. */
    confirmEveryMinutes: z.number().int().min(LIMITS.officeConfirmMinMinutes).max(LIMITS.officeConfirmMaxMinutes).optional(),
  })
  .strict();
export type CreateOfficeSessionInput = z.infer<typeof CreateOfficeSessionSchema>;

/** Load `url` in the browser straight away. It works once, and only until `expiresAt`. */
export const OfficeSessionLinkSchema = z.object({ url: z.url(), expiresAt: IsoInstantSchema });
export type OfficeSessionLink = z.infer<typeof OfficeSessionLinkSchema>;

export const EndOfficeSessionsSchema = z.object({ personId: PersonIdSchema }).strict();
/** With `role`, a session in another role is left out, so it ends when a manager became a sender in the meantime. */
export const ConfirmOfficeSessionsSchema = z.object({ personId: PersonIdSchema, role: OfficeRoleSchema.optional() }).strict();
export type ConfirmOfficeSessionsInput = z.infer<typeof ConfirmOfficeSessionsSchema>;
export const ConfirmedOfficeSessionsSchema = z.object({ confirmed: z.number().int().min(0) });
export const EndedOfficeSessionsSchema = z.object({ ended: z.number().int().min(0) });

export const StartOfficeSessionSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const OfficeViewSchema = z.object({
  accountName: z.string(),
  person: OfficePersonSchema,
  role: OfficeRoleSchema,
  /** When the session ends at the latest. It ends sooner when it is not used. */
  expiresAt: IsoInstantSchema,
  /** Only when the session was made with a `start`. */
  start: z.literal(true).optional(),
  look: LookSchema.optional(),
});
export type OfficeView = z.infer<typeof OfficeViewSchema>;

/** Always makes a draft. The sender confirms the document when sending it. */
export const OfficeDraftSchema = z
  .object({
    documentId: idSchema('document'),
    title: nameSchema,
    message: textSchema(2000).optional(),
    senderName: nameSchema,
    signers: z.array(OfficeSignerSchema).min(1).max(LIMITS.signers),
    expiresInDays: ExpiryDaysSchema.default(LIMITS.expiryDaysDefault),
    /** Without it, a correction keeps what the old draft has. */
    remindEveryDays: RemindDaysSchema.optional(),
    /**
     * Corrects this draft of the same person: the new draft takes its place in one step and keeps its
     * metadata. With the same document, signers with the same key keep their boxes, and a draft made from
     * a template stays one. Refused when the old one is no longer a draft.
     */
    replaces: idSchema('request').optional(),
    /** Only to correct a draft whose PDF was filled in: fills in the same version of the template again. Without it the PDF stays as it is. */
    values: ValuesSchema.optional(),
    fromStart: FromStartSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.fromStart && value.replaces)
      ctx.addIssue({ code: 'custom', path: ['fromStart'], message: 'A correction does not use what the session was opened with' });
    if (value.values && !value.replaces)
      ctx.addIssue({ code: 'custom', path: ['values'], message: 'Only the correction of a filled-in draft can have values' });
    for (const index of duplicateIndexes(value.signers.map((signer) => signer.key)))
      ctx.addIssue({ code: 'custom', path: ['signers', index, 'key'], message: 'Each signer needs a different key' });
  });
export type OfficeDraftInput = z.infer<typeof OfficeDraftSchema>;

/** What the sender saw when they pressed Send. Anything else is refused. */
export const OfficeSendSchema = z
  .object({
    documentSha256: Sha256Schema,
    placementRevision: z.number().int().min(0),
    /** The choice on the screen. Without it, the draft stays as it is. */
    remindEveryDays: RemindDaysSchema.optional(),
    confirmation: z.object({ version: z.literal(SENDER_CONFIRMATION.version), accepted: z.literal(true) }).strict(),
  })
  .strict();
export type OfficeSendInput = z.infer<typeof OfficeSendSchema>;

export const ReplacePlacementSchema = z.object({ placement: PlacementInputSchema }).strict();
export const ChangeRemindersSchema = z.object({ everyDays: RemindDaysSchema }).strict();
export const VoidRequestSchema = z.object({ reason: textSchema(500).min(1) }).strict();
/** `onlyDraft` refuses to cancel a request that was sent in the meantime. */
export const OfficeVoidSchema = VoidRequestSchema.extend({ onlyDraft: z.boolean().default(false) }).strict();

export const SignatureRequestSchema = z.object({
  id: idSchema('request'),
  documentId: idSchema('document'),
  title: z.string(),
  message: z.string().nullable(),
  senderName: z.string(),
  status: RequestStatusSchema,
  signers: z.array(SignerSchema),
  placement: PlacementSchema,
  metadata: MetadataSchema,
  /** The template this was made from. Absent for everything else. */
  template: TemplateRecordSchema.optional(),
  expiresAt: IsoInstantSchema.nullable(),
  /**
   * Absent when reminders were never asked for, and null when they were stopped. `sent` counts all people together.
   * `nextAt` is the earliest one that is planned, or null when none is. `undelivered` is only there when too many tries to send them
   * failed: the number of people who still have to sign and get no more reminders because of that. Earlier ones may have arrived.
   */
  reminders: z.object({ everyDays: z.number().int(), sent: z.number().int(), nextAt: IsoInstantSchema.nullable(), undelivered: z.number().int().min(1).optional() }).nullable().optional(),
  createdAt: IsoInstantSchema,
  sentAt: IsoInstantSchema.nullable(),
  /** The real finishing time, after all final files are produced. */
  completedAt: IsoInstantSchema.nullable(),
  /** A request with a failed finalisation stays completing and may be retried. */
  problem: z.literal('completion_failed').nullable(),
  /** Names and filled-in texts that will be printed using character codes where the font lacks glyphs. `blank` is the key of the blank. */
  warnings: z.array(z.discriminatedUnion('code',[
    z.object({code:z.literal('name_printed_as_codes'),signerId:idSchema('signer'),printed:z.string()}),
    z.object({code:z.literal('value_printed_as_codes'),blank:z.string(),printed:z.string()}),
  ])),
  /** SHA-256 of each file, so a caller can check what it downloads. */
  hashes: z.object({
    original: Sha256Schema,
    presented: Sha256Schema,
    sealed: Sha256Schema.nullable(),
    certificate: Sha256Schema.nullable(),
    proof: Sha256Schema.nullable(),
  }),
});
export type SignatureRequest = z.infer<typeof SignatureRequestSchema>;

export const ListRequestsQuerySchema = z
  .object({
    status: RequestStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: lineSchema(200).min(1).optional(),
  })
  .strict();
export type ListRequestsQuery = z.infer<typeof ListRequestsQuerySchema>;
/** Any user of the connected software can ask for this, so a page stays small. */
export const OfficeListQuerySchema = ListRequestsQuerySchema.extend({ limit: z.coerce.number().int().min(1).max(25).default(25) }).strict();

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/** Original upload, clean presented PDF, sealed PDF, certificate and detached JSON proof. */
export const RequestFileSchema = z.enum(['original', 'presented', 'sealed', 'certificate', 'proof']);
export type RequestFile = z.infer<typeof RequestFileSchema>;

export const PlacementSessionSchema = z.object({ url: z.url(), expiresAt: IsoInstantSchema });
export type PlacementSession = z.infer<typeof PlacementSessionSchema>;

/** The placement link exposes only the details needed to place boxes. It expires after 60 minutes of inactivity or 12 hours in total, whichever comes first. */
export const PlacementViewSchema = z.object({
  revision: z.number().int().min(0),
  title: z.string(),
  signers: z.array(SignerSchema.pick({id:true,key:true,name:true,order:true})),
  placement: PlacementSchema,
  pages: z.array(PageInfoSchema),
  expiresAt: IsoInstantSchema,
  look: LookSchema.optional(),
});
export type PlacementView = z.infer<typeof PlacementViewSchema>;

/** The same details for the office screens, where the session decides how long they stay open. */
export type OfficePlacementView = Omit<PlacementView, 'expiresAt'> & { filename: string };

/** A request as the office screens see it. */
export type OfficeRequest = SignatureRequest & {
  placementRevision: number;
  /** Who made it in the office screens, or null when other software made it. */
  ownerName: string | null;
  /** Whether the person in this session made it. */
  mine: boolean;
  /** For a draft that was filled in from a template: what can be filled in, to correct it. Only when one request is asked for. */
  blanks?: Blank[];
};

/**
 * The answer when the screens were opened with a document. Either the newest request that was made from it, or
 * the form with what is known and what is wrong with it. `again` says whether another one can be made.
 */
export type OfficeStarted =
  | { request: OfficeRequest; again: boolean }
  | { form: OfficeStartForm; issues: ErrorIssue[] };
export type OfficeStartForm = { title: string; message: string; expiresInDays: number; remindEveryDays?: number | null; senderName: string } & (
  | { template: OfficeTemplate; people: { role: string; name: string; email: string }[]; values: Values }
  | { documentId: string; filename: string; signers: SignerInput[]; placement: PlacementInput });

// --- detached proof and signed files ---------------------------------------

/** Unpadded base64url bytes. The decoded payload must separately pass ProofPayloadSchema. */
const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, 'Use base64url without padding').refine(value=>value.length%4!==1,'Use base64url without padding');
const ProofKeyIdSchema = z.string().regex(/^[0-9a-f]{16}$/, 'Use a 16-character lower-case hexadecimal key ID');
export const ProofPayloadSchema = z.object({
  version: z.literal(1), requestId: idSchema('request'), accountId: idSchema('account'),
  originalSha256: Sha256Schema, presentedSha256: Sha256Schema, sealedSha256: Sha256Schema,
  certificateSha256: Sha256Schema, completedAt: IsoInstantSchema,
}).strict();
export type ProofPayload = z.infer<typeof ProofPayloadSchema>;

/** The signature covers the decoded payload bytes exactly. It establishes that the proof key holder signed the four file fingerprints and the completion time recorded by the service. It establishes neither transmission nor receipt of any file. */
export const ProofSchema = z.object({
  algorithm: z.literal('Ed25519'),
  /** First 16 lower-case hex characters of SHA-256 of the raw 32-byte public key. */
  keyId: ProofKeyIdSchema,
  /** UTF-8 JSON of ProofPayloadSchema, encoded as unpadded base64url. */
  payload: Base64UrlSchema,
  /** Raw 64-byte Ed25519 signature encoded as unpadded base64url. */
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/, 'Use a 64-byte signature in base64url'),
}).strict();
export type Proof = z.infer<typeof ProofSchema>;

const ProofKeyFields = {
  keyId: ProofKeyIdSchema, algorithm: z.literal('Ed25519'),
  /** Raw 32-byte public key, encoded as unpadded base64url. */
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/, 'Use a 32-byte public key in base64url'),
};
export const ProofKeySchema = z.discriminatedUnion('status', [
  z.object({
    ...ProofKeyFields,
    /** Retired keys verify existing proofs but never sign new ones. */
    status: z.enum(['active','retired']),
  }).strict(),
  z.object({ ...ProofKeyFields, status: z.literal('compromised'), compromisedAt: IsoInstantSchema }).strict(),
]);
export type ProofKey = z.infer<typeof ProofKeySchema>;
export const ProofKeysSchema = z.object({keys:z.array(ProofKeySchema)}).strict();
export type ProofKeys = z.infer<typeof ProofKeysSchema>;

export const SignedFileSchema = z.enum(['sealed','certificate','proof']);
export type SignedFile = z.infer<typeof SignedFileSchema>;
/** A completed request's files are available to the named signer for 90 days after completion. */
export const FilesViewSchema = z.object({
  title:z.string(), senderName:z.string(), signerName:z.string(), completedAt:IsoInstantSchema, expiresAt:IsoInstantSchema,
  files:z.array(z.object({file:SignedFileSchema,size:z.number().int().positive(),sha256:Sha256Schema})),
  /** The language of this signer. Absent for English. */
  language:LanguageSchema.optional(),look:LookSchema.optional(),
});
export type FilesView = z.infer<typeof FilesViewSchema>;

// --- evidence ----------------------------------------------------------------

export const EvidenceTypeSchema = z.enum([
  'created',
  'sent',
  'invited',
  'invite_failed',
  'reminded',
  'link_opened',
  'document_delivered',
  'placement_changed',
  'signed',
  'declined',
  'resent',
  'voided',
  'expired',
  'completed',
  'completion_failed',
]);
export type EvidenceType = z.infer<typeof EvidenceTypeSchema>;

/** Append-only. `documentSha256` is the presented document's hash at that moment. */
/** Only for words that somebody agreed to in another language than English: that language, and the English wording they were translated from, as it was then. Nobody was shown the English wording. */
const TranslatedSchema = z.object({ language: LanguageSchema, english: z.object({ version: z.string(), text: z.string() }) });
export const EvidenceEventSchema = z.object({
  id: idSchema('evidence'),
  type: EvidenceTypeSchema,
  /** The time recorded by the service in evidence order. For completed, the recorded finishing time. */
  occurredAt: IsoInstantSchema,
  documentSha256: Sha256Schema,
  signerId: idSchema('signer').nullable(),
  /** The API key that acted, when a caller did it. */
  apiKeyId: idSchema('apiKey').nullable(),
  /** The office user who acted, as stated by the software that holds the API key. Absent for everything else. */
  person: OfficePersonSchema.optional(),
  /** IP address recorded for the request, not a verified identity. */
  ip: z.string().max(64).nullable(),
  /** User-agent text reported by the client. */
  userAgent: z.string().max(1024).nullable(),
  /** The exact words recorded with acceptance and the supplied name, for `created` or `sent` (sender) and `signed` (signer). */
  statement: z.object({ version: z.string(), text: z.string(), agreedBy: z.string(), ...TranslatedSchema.partial().shape }).nullable(),
  /** Present only for signed evidence. Drawn marks record the hash of the PNG rather than its bytes. */
  signature: z.object({method:SignatureMethodSchema,typedName:z.string().nullable(),imageSha256:Sha256Schema.nullable(),nameDifferenceStatement:z.string().nullable(),
    /** About the words in `nameDifferenceStatement`, when they are not in English. */
    nameDifference:z.object({version:z.string(),...TranslatedSchema.shape}).optional(),
    /** What the signer filled in: every key they were asked for, also what they did not tick or left empty. */
    initials:z.string().optional(),answers:z.record(z.string(),AnswerSchema).optional(),
    /** The answers of earlier signers that the page showed. */
    earlierAnswersSha256:Sha256Schema.optional()}).nullable(),
  /** Present only for completed evidence. */
  files: z.object({sealedSha256:Sha256Schema,certificateSha256:Sha256Schema}).nullable(),
  reason: z.string().nullable(),
  /** Only for `created`, and only when the request was made from a template. */
  template: TemplateRecordSchema.optional(),
  /** Only for `completed`, and only when the service put a digital signature into the finished PDFs: the certificate that it is from. */
  signingCertificate: z.object({subject:z.string(),issuer:z.string(),serialNumber:z.string(),sha256:Sha256Schema}).optional(),
}).superRefine((event,ctx)=>{
  if((event.type==='signed')!==(event.signature!==null))ctx.addIssue({code:'custom',path:['signature'],message:'Only a signed event records a signature'});
  if((event.type==='completed')!==(event.files!==null))ctx.addIssue({code:'custom',path:['files'],message:'Only a completed event records the finished file hashes'});
  if(event.type!=='completed'&&event.signingCertificate)ctx.addIssue({code:'custom',path:['signingCertificate'],message:'Only a completed event records the signing certificate'});
  const signature=event.signature;
  if(signature&&(signature.method==='typed'?(signature.typedName===null||signature.imageSha256!==null):(signature.typedName!==null||signature.imageSha256===null)))
    ctx.addIssue({code:'custom',path:['signature'],message:'Record the typed name or the drawing hash, according to the signature method'});
});
export type EvidenceEvent = z.infer<typeof EvidenceEventSchema>;

// --- what a signer sees and sends --------------------------------------------

export const ChooseLanguageSchema = z.object({ language: LanguageSchema }).strict();
export type ChooseLanguageInput = z.infer<typeof ChooseLanguageSchema>;

/** Only the newest signing link can read this result, including after it is used or the request ends. */
export const SigningOutcomeSchema = z.object({
  title:z.string(),senderName:z.string(),signerName:z.string(),signerStatus:SignerStatusSchema,
  signedAt:IsoInstantSchema.nullable(),declinedAt:IsoInstantSchema.nullable(),
  requestStatus:RequestStatusSchema,endedAt:IsoInstantSchema.nullable(),
  completionFailed:z.boolean().describe('True only for a completing request with problem completion_failed or one ended by the operator after failed completion. False otherwise.'),
  /** The language of this signer. Absent for English. */
  language:LanguageSchema.optional(),
  look:LookSchema.optional(),
}).strict();
export type SigningOutcome = z.infer<typeof SigningOutcomeSchema>;

/** One printed line: where its letters start and stand, from the top-left corner of the page, and how wide it is. */
export const AnswerLineSchema = z.object({ page: z.number().int(), x: z.number(), y: z.number(), size: z.number(), width: z.number(), text: z.string() });
export type AnswerLine = z.infer<typeof AnswerLineSchema>;
/** What is left out is left empty. Nothing is ticked unless it says true. */
const AnswersSchema = withoutReservedKeys(z.record(SignerKeySchema, AnswerSchema), 'The key', LIMITS.blanks);
const InitialsSchema = lineSchema(40);
export const PreviewAnswersSchema = z.object({ answers: AnswersSchema.optional(), initials: InitialsSchema.optional() }).strict();
export type PreviewAnswersInput = z.infer<typeof PreviewAnswersSchema>;
/** The name of an English message and what stands in it, for the page for signing in another language. */
export const MessageTextSchema = z.object({ name: z.string(), values: z.record(z.string(), z.union([z.string(), z.number()])).optional() });
/** Exactly what would be printed, and what is wrong with the rest. An answer that is still missing is not a mistake here. */
export const AnswersPreviewSchema = z.object({ lines: z.array(AnswerLineSchema), issues: z.array(z.object({ path: z.string(), message: z.string(), text: MessageTextSchema.optional() })) });
export type AnswersPreview = z.infer<typeof AnswersPreviewSchema>;

/** Everything on the page that depends on its language and is not in the files with the texts. */
export const AgreedViewSchema = z.object({
  nameDifferenceStatement: z.string(),
  /** What the signer agrees to, in the language of the page. */
  consent: z.object({ version: ConsentVersionSchema, text: z.string() }),
  /** The language of the page, when it is not English. Send it back with the signature. */
  language: LanguageSchema.optional(),
  /** Only with another language: two notes that stand right above what the signer agrees to. */
  notes: z.object({ notTranslated: z.string(), records: z.string() }).optional(),
});
export type AgreedView = z.infer<typeof AgreedViewSchema>;
export const SigningViewSchema = z.object({
  title: z.string(),
  senderName: z.string(),
  message: z.string().nullable(),
  signerName: z.string(),
  /** Hash of the presented PDF made available to the signer and used for sealing. */
  documentSha256: Sha256Schema,
  pages: z.array(PageInfoSchema),
  /** Whether a new signature page will be appended to the presented PDF. */
  addsSignaturePage: z.boolean(),
  /** The date a signature made now would print, including the UTC label. */
  printedDate: z.string().endsWith(' UTC', 'The printed date must end in UTC'),
  /** Every signer, without email addresses or drawn image bytes. */
  signers: z.array(z.object({name:z.string(),order:z.number().int(),status:SignerStatusSchema,signedAt:IsoInstantSchema.nullable(),
    signature:z.object({method:SignatureMethodSchema,typedName:z.string().nullable()}).nullable()})),
  /** This signer's own boxes, with the exact printed text for name and date fields. Empty when a signature page is used. */
  fields: z.array(FieldSchema.safeExtend({ text: z.string().optional() }).superRefine((field,ctx)=>{
    if((field.type==='name'||field.type==='date')&&field.text===undefined)
      ctx.addIssue({code:'custom',path:['text'],message:'A name or date box requires its printed text'});
  })),
  /** Other signers' boxes, the exact printed name for name fields, and the initials of everybody with a lower order. */
  otherFields: z.array(z.object({ ...FieldBoxShape, signerName: z.string(), text: z.string().optional() })
    .superRefine((field, ctx) => {
      if (field.type === 'name' && field.text === undefined)
        ctx.addIssue({ code: 'custom', path: ['text'], message: 'A name box requires its printed text' });
    })),
  /** What this signer fills in. Absent when nobody is asked for anything. */
  inputs: z.array(z.object(InputShape)).optional(),
  /** Only when this signer has boxes for initials. The proposal comes from the name, or is null when that cannot be printed. */
  initials: z.object({ proposal: z.string().nullable() }).optional(),
  /** What others fill in. `answer` is there for everybody with a lower order. People with the same order do not see each other's. */
  otherInputs: z.array(z.object({ signerName: z.string(), label: z.string(), kind: InputKindSchema, boxes: InputShape.boxes, answer: AnswerSchema.optional() })).optional(),
  /** What everybody with a lower order typed, as it will be printed, with their initials. */
  earlierLines: z.array(AnswerLineSchema).optional(),
  /** Send it back with the signature. It stands for all answers of earlier signers. */
  earlierAnswersSha256: Sha256Schema.optional(),
  ...AgreedViewSchema.shape,
  expiresAt: IsoInstantSchema,
  look: LookSchema.optional(),
});
export type SigningView = z.infer<typeof SigningViewSchema>;

const PngDataUrlSchema = z
  .string()
  .max(LIMITS.signatureImageChars)
  .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, 'The signature must be a PNG data URL');

export const SubmitSignatureSchema = z
  .object({
    signature: z.discriminatedUnion('method', [
      z.object({ method: z.literal('drawn'), imagePng: PngDataUrlSchema }).strict(),
      z.object({ method: z.literal('typed'), typedName: lineSchema(200).min(1),
        /** Required when typedName differs from the signer's name after NFKC normalisation, lowercasing, trimming and replacing runs of whitespace with one space. */
        nameDifferenceAccepted: z.literal(true).optional() }).strict(),
    ]),
    /** The version and the language that the view showed. Without a language it is English. Any other pair than the one in use is refused. */
    consent: z.object({ version: ConsentVersionSchema, language: LanguageSchema.optional(), accepted: z.literal(true) }).strict(),
    ...PreviewAnswersSchema.shape,
    /** The value from the view. Required when the view has one. */
    earlierAnswersSha256: Sha256Schema.optional(),
    /** The presented PDF hash the page showed, so acceptance binds to the document read. */
    documentSha256: Sha256Schema,
    printedDate: z.string().endsWith(' UTC', 'The printed date must end in UTC'),
  })
  .strict();
export type SubmitSignatureInput = z.infer<typeof SubmitSignatureSchema>;

export const DeclineSchema = z.object({ reason: textSchema(500).optional() }).strict();
export type DeclineInput = z.infer<typeof DeclineSchema>;

// --- webhooks -----------------------------------------------------------------

export const WebhookEventTypeSchema = z.enum([
  'request.sent',
  /** The service recorded release of the complete verified presented document for download by this signer, immediately before yielding its last piece. This does not establish receipt or reading. */
  'request.viewed',
  'request.signer_signed',
  'request.completed',
  'request.completion_failed',
  'request.declined',
  'request.voided',
  'request.expired',
]);
export type WebhookEventType = z.infer<typeof WebhookEventTypeSchema>;

export const CreateWebhookEndpointSchema = z
  .object({
    url: z.url({ protocol: /^https$/ }).max(2000),
    events: z.array(WebhookEventTypeSchema).min(1),
  })
  .strict();
export type CreateWebhookEndpointInput = z.infer<typeof CreateWebhookEndpointSchema>;

/** False retains the previous readable secret for the normal overlap; true revokes it at once. */
export const RotateWebhookSecretSchema = z.object({revokePrevious:z.boolean().default(false)}).strict();
export type RotateWebhookSecretInput = z.infer<typeof RotateWebhookSecretSchema>;

export const WebhookEndpointSchema = z.object({
  id: idSchema('webhookEndpoint'),
  url: z.string(),
  events: z.array(WebhookEventTypeSchema),
  createdAt: IsoInstantSchema,
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpointSchema>;

/**
 * The body posted to a webhook endpoint. It is signed the Standard Webhooks way:
 * headers `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64>`,
 * where the signature is HMAC-SHA256 over `{id}.{timestamp}.{raw body}`.
 *
 * A secret is `whsec_` followed by base64, and the HMAC key is the decoded bytes.
 * While a rotated secret is still valid the header holds both signatures,
 * separated by a space. `webhook-id` stays the same across retries.
 * `examples/outside-client/client.mjs` shows the receiving side.
 */
export const WebhookEventSchema = z.object({
  id: idSchema('event'),
  type: WebhookEventTypeSchema,
  occurredAt: IsoInstantSchema,
  data: z.object({
    requestId: idSchema('request'),
    status: RequestStatusSchema,
    signerId: idSchema('signer').nullable(),
    metadata: MetadataSchema,
  }),
});
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;
