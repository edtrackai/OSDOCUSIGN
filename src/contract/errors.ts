/**
 * Every error the service can return to a caller. The code is the stable part of
 * the contract; the message is a fixed English sentence and never carries
 * internal detail.
 */
export const ERROR_DEFINITIONS = {
  // 400: the request is malformed
  invalid_json: { status: 400, message: 'The request body is not valid JSON.' },
  invalid_request: { status: 400, message: 'The request did not pass validation.' },
  idempotency_key_required: { status: 400, message: 'An Idempotency-Key header is required.' },

  account_required: { status: 400, message: 'This API key serves many accounts. Name one in the X-Signing-Account header.' },

  // 401 / 403: who is calling, and what the key may do
  unauthorized: { status: 401, message: 'A valid API key is required.' },
  /** The one answer for every office link or session that cannot be used. */
  office_session_ended: { status: 401, message: 'This page was open for too long or its link was already used. Open it again from your software.' },
  insufficient_scope: { status: 403, message: 'This API key does not have the required scope.' },

  // 404: also returned for another account's records, so ids cannot be probed
  not_found: { status: 404, message: 'The requested record was not found.' },
  /** Also for a reference that belongs to another product. */
  account_unknown: { status: 404, message: 'There is no account with this reference yet. Make it with PUT /v1/accounts/{accountReference}.' },
  /** The one answer for every bad signing or placement link: wrong, used, replaced or expired. */
  link_invalid: { status: 404, message: 'This link is not valid or has expired.' },

  // 409: the record is not in a state that allows the action
  invalid_state: { status: 409, message: 'The request is not in a state that allows this action.' },
  not_your_turn: { status: 409, message: 'Another signer must sign first.' },
  idempotency_conflict: {
    status: 409,
    message: 'This Idempotency-Key was already used with a different request.',
  },
  idempotency_in_progress: {
    status: 409,
    message: 'A request with this Idempotency-Key is still being processed.',
  },
  not_ready: { status: 409, message: 'This file is not ready yet.' },
  placement_changed: { status: 409, message: 'The boxes were changed in another window. Compare them before you save again.' },
  date_changed: { status: 409, message: 'The printed date has changed. Check the new date and sign again.' },
  document_not_opened: { status: 409, message: 'Open the whole document before signing.' },

  // 413 / 415 / 422: the uploaded document cannot be used
  document_too_large: { status: 413, message: 'The uploaded or presented PDF is too large. Reduce its size or split it into smaller documents.' },
  unsupported_media_type: { status: 415, message: 'Only PDF files are accepted. Send a PDF with Content-Type application/pdf.' },
  document_unreadable: { status: 422, message: 'The document is not a readable PDF. Open it in a PDF reader and export or print it to a new PDF.' },
  document_encrypted: { status: 422, message: 'Password-protected PDFs cannot be signed. Remove the password protection with permission and upload the unlocked PDF.' },
  document_already_signed: {
    status: 422,
    message: 'This PDF already contains a digital signature, which stamping would break. Upload an unsigned original.',
  },
  document_page_too_large: { status: 422, message: 'A page is too large. Resize it to at most 5000 points on each side and upload the document again.' },
  typed_name_differs: { status: 422, message: 'The typed name differs from the signer’s name. Confirm the difference or enter your name again.' },
  document_too_many_pages: { status: 422, message: 'The document has too many pages. Split it into PDFs of at most 200 pages.' },
  document_active_content: { status: 422, message: 'PDFs containing active content cannot be signed. Print the document to a new PDF and upload that.' },
  document_hidden_content: {
    status: 422,
    message: 'This PDF has layers that are hidden, or that look different on screen and in print. Print it to a new PDF and upload that.',
  },
  document_incomplete_appearance: { status: 422, message: 'A form value or annotation has no usable stored appearance. Print the document to a new PDF and upload that.' },
  field_out_of_bounds: { status: 422, message: 'A field does not fit on its page.' },
  template_changed: { status: 409, message: 'Somebody else changed this template in the meantime. Open it again to see the newest version.' },
  template_archived: { status: 409, message: 'This template was put away. It has to be taken back before it can be used or changed.' },
  template_reference_used: { status: 409, message: 'This account already has a template with this reference. Change that one, or choose another reference.' },
  template_limit: { status: 409, message: 'This account already has the largest allowed number of templates, with the ones that were put away. Take back one that is no longer needed and change it.' },
  webhook_endpoint_limit: { status: 409, message: 'This account already has the largest allowed number of webhook endpoints.' },
  webhook_url_not_allowed: { status: 422, message: 'This webhook address is not allowed.' },

  // 429 / 500 / 503
  email_limit: { status: 429, message: 'The email limit has been reached. Try again later.' },
  rate_limited: { status: 429, message: 'Too many requests. Try again later.' },
  internal_error: { status: 500, message: 'Something went wrong.' },
  unavailable: { status: 503, message: 'The service is temporarily unavailable.' },
  signing_certificate_invalid: { status: 503, message: 'Documents cannot be sent at the moment, because the certificate that signs the finished PDFs is not valid. Ask the operator of the service to replace it.' },
  storage_limit: { status: 507, message: 'This account has reached its storage limit. Ask the operator to increase the storage allowance before uploading or creating or sending a request.' },
} as const satisfies Record<string, { status: number; message: string }>;

export type ErrorCode = keyof typeof ERROR_DEFINITIONS;

/** A field-level validation problem. `path` is dotted, for example `signers.0.email`. */
export interface ErrorIssue {
  path: string;
  message: string;
  /** Only for people who sign: the name of the message in src/languages and what stands in it, so that the page can say it in their language. */
  text?: { name: string; values?: Record<string, string | number> };
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string; requestId?: string; issues?: ErrorIssue[] };
}

/** The only error type modules throw on purpose. Anything else becomes `internal_error`. */
export class EsignError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly issues: ErrorIssue[] | undefined;

  constructor(code: ErrorCode, options: { issues?: ErrorIssue[]; cause?: unknown } = {}) {
    super(ERROR_DEFINITIONS[code].message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EsignError';
    this.code = code;
    this.status = ERROR_DEFINITIONS[code].status;
    this.issues = options.issues;
  }

  toBody(requestId?: string): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(requestId ? { requestId } : {}),
        // Nobody reads more of them, and a long answer costs time and memory.
        ...(this.issues ? { issues: this.issues.slice(0, 50) } : {}),
      },
    };
  }
}
