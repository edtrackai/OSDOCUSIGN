/**
 * Every address the service answers on. The API, the pages, the emails and the
 * OpenAPI file all read this list, so they cannot drift apart.
 */
import type { ApiScope, IdKind } from './model.js';

interface ApiRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  scope: ApiScope;
  /** Success status. */
  status: 200 | 201 | 204;
  /** Needs an `Idempotency-Key` header, so a retry cannot create a second one. */
  idempotent?: true;
}

/** Called by other software with `Authorization: Bearer <api key>`. */
export const API_ROUTES = {
  /** Body is the raw PDF (`application/pdf`). The file name comes in `?filename=`. */
  uploadDocument: { method: 'POST', path: '/v1/documents', scope: 'documents:write', status: 201, idempotent: true },
  getDocument: { method: 'GET', path: '/v1/documents/:documentId', scope: 'documents:read', status: 200 },

  createRequest: { method: 'POST', path: '/v1/signature-requests', scope: 'requests:write', status: 201, idempotent: true },
  listRequests: { method: 'GET', path: '/v1/signature-requests', scope: 'requests:read', status: 200 },
  getRequest: { method: 'GET', path: '/v1/signature-requests/:requestId', scope: 'requests:read', status: 200 },
  replacePlacement: { method: 'PUT', path: '/v1/signature-requests/:requestId/placement', scope: 'requests:write', status: 200 },
  createPlacementSession: { method: 'POST', path: '/v1/signature-requests/:requestId/placement-session', scope: 'requests:write', status: 201 },
  sendRequest: { method: 'POST', path: '/v1/signature-requests/:requestId/send', scope: 'requests:write', status: 200 },
  resendRequest: { method: 'POST', path: '/v1/signature-requests/:requestId/resend', scope: 'requests:write', status: 200 },
  /** Starts, changes or stops the automatic reminders of a draft or of a request in progress. */
  changeReminders: { method: 'PUT', path: '/v1/signature-requests/:requestId/reminders', scope: 'requests:write', status: 200 },
  voidRequest: { method: 'POST', path: '/v1/signature-requests/:requestId/void', scope: 'requests:write', status: 200 },
  listEvidence: { method: 'GET', path: '/v1/signature-requests/:requestId/evidence', scope: 'requests:read', status: 200 },
  /** `file` is `original`, `presented`, `sealed`, `certificate` or `proof`. */
  readFile: { method: 'GET', path: '/v1/signature-requests/:requestId/files/:file', scope: 'requests:read', status: 200 },

  createTemplate: { method: 'POST', path: '/v1/templates', scope: 'templates:write', status: 201, idempotent: true },
  /** Everything in the account, also what was put away, without the roles and boxes. */
  listTemplates: { method: 'GET', path: '/v1/templates', scope: 'templates:read', status: 200 },
  /** The newest version, or the one in `?version=`. */
  getTemplate: { method: 'GET', path: '/v1/templates/:templateId', scope: 'templates:read', status: 200 },
  /** A change is a new version. Earlier ones stay as they are. */
  saveTemplate: { method: 'POST', path: '/v1/templates/:templateId/versions', scope: 'templates:write', status: 201, idempotent: true },
  archiveTemplate: { method: 'POST', path: '/v1/templates/:templateId/archive', scope: 'templates:write', status: 200 },
  restoreTemplate: { method: 'POST', path: '/v1/templates/:templateId/restore', scope: 'templates:write', status: 200 },
  /** The same as `createRequest`, with the document, the roles and the boxes of a template. */
  createRequestFromTemplate: { method: 'POST', path: '/v1/signature-requests/from-template', scope: 'requests:write', status: 201, idempotent: true },

  /** Makes the account of one customer, or gives it a new name. Only for a key that serves a whole product. */
  saveAccount: { method: 'PUT', path: '/v1/accounts/:accountReference', scope: 'accounts:manage', status: 200 },

  /** The logo and the colour of the account, for the pages and emails that its signers see. */
  getLook: { method: 'GET', path: '/v1/account/look', scope: 'look:manage', status: 200 },
  saveLook: { method: 'PUT', path: '/v1/account/look', scope: 'look:manage', status: 200 },
  /** Body is the raw picture (`image/png`). */
  /** The language for the people who sign, in every new request that does not say another one. */
  getAccountLanguage: { method: 'GET', path: '/v1/account/language', scope: 'look:manage', status: 200 },
  saveAccountLanguage: { method: 'PUT', path: '/v1/account/language', scope: 'look:manage', status: 200 },
  saveLogo: { method: 'PUT', path: '/v1/account/look/logo', scope: 'look:manage', status: 200 },
  deleteLogo: { method: 'DELETE', path: '/v1/account/look/logo', scope: 'look:manage', status: 204 },

  /** Opens the office screens for one of the caller's users. Call it from a server, never from a browser. */
  createOfficeSession: { method: 'POST', path: '/v1/office-sessions', scope: 'sessions:create', status: 201 },
  confirmOfficeSessions: { method: 'POST', path: '/v1/office-sessions/confirm', scope: 'sessions:create', status: 200 },
  endOfficeSessions: { method: 'POST', path: '/v1/office-sessions/end', scope: 'sessions:create', status: 200 },

  createWebhookEndpoint: { method: 'POST', path: '/v1/webhook-endpoints', scope: 'webhooks:manage', status: 201 },
  listWebhookEndpoints: { method: 'GET', path: '/v1/webhook-endpoints', scope: 'webhooks:manage', status: 200 },
  deleteWebhookEndpoint: { method: 'DELETE', path: '/v1/webhook-endpoints/:endpointId', scope: 'webhooks:manage', status: 204 },
  /** Optional RotateWebhookSecretSchema body. Omitting it keeps the normal overlap. */
  rotateWebhookSecret: { method: 'POST', path: '/v1/webhook-endpoints/:endpointId/rotate-secret', scope: 'webhooks:manage', status: 200 },
} as const satisfies Record<string, ApiRoute>;
export type ApiRouteName = keyof typeof API_ROUTES;

/**
 * Called by our own pages with `Authorization: Bearer <link token>`. No cookies
 * and no cross-origin access.
 */
export const LINK_ROUTES = {
  signingOutcome: { method: 'GET', path: '/link/sign/:requestId/outcome', status: 200 },
  signingLogo: { method: 'GET', path: '/link/sign/:requestId/logo', status: 200 },
  openSigning: { method: 'GET', path: '/link/sign/:requestId', status: 200 },
  readSigningDocument: { method: 'GET', path: '/link/sign/:requestId/document', status: 200 },
  /** Gives back what would be printed for what the signer typed so far. Saves nothing. */
  previewAnswers: { method: 'POST', path: '/link/sign/:requestId/answers', status: 200 },
  /** Stores the language that the signer chose, and gives back what they agree to in it. */
  chooseLanguage: { method: 'PUT', path: '/link/sign/:requestId/language', status: 200 },
  submitSignature: { method: 'POST', path: '/link/sign/:requestId', status: 204 },
  decline: { method: 'POST', path: '/link/sign/:requestId/decline', status: 204 },
  placementLogo: { method: 'GET', path: '/link/place/:requestId/logo', status: 200 },
  openPlacement: { method: 'GET', path: '/link/place/:requestId', status: 200 },
  readPlacementDocument: { method: 'GET', path: '/link/place/:requestId/document', status: 200 },
  /** The body is SavePlacementSchema, including the current revision. */
  savePlacement: { method: 'PUT', path: '/link/place/:requestId', status: 200 },
  /** Empty body. Refreshes the active placement session and returns PlacementView. */
  keepPlacement: { method: 'POST', path: '/link/place/:requestId/keep', status: 200 },
  /** Before the files, because `logo` is none of them. */
  filesLogo: { method: 'GET', path: '/link/files/:requestId/logo', status: 200 },
  openFiles: { method: 'GET', path: '/link/files/:requestId', status: 200 },
  /** Only sealed, certificate or proof. */
  readSignedFile: { method: 'GET', path: '/link/files/:requestId/:file', status: 200 },
} as const;
export type LinkRouteName = keyof typeof LINK_ROUTES;

/**
 * Called by our own office screens with `Authorization: Bearer <office session token>`.
 * They are part of the page, not of the public API, and can change with it.
 */
export const OFFICE_ROUTES = {
  /** The body is the one-time code. Every other route needs the token this returns. */
  startOffice: { method: 'POST', path: '/office/session', status: 201 },
  openOffice: { method: 'GET', path: '/office/session', status: 200 },
  officeLogo: { method: 'GET', path: '/office/logo', status: 200 },
  endOffice: { method: 'DELETE', path: '/office/session', status: 204 },
  /** Makes the draft that the session was opened with. Without an idempotency key, pressing the same button again finds the same one. */
  openOfficeStart: { method: 'POST', path: '/office/session/start', status: 200 },
  uploadOfficeDocument: { method: 'POST', path: '/office/documents', status: 201 },
  createOfficeDraft: { method: 'POST', path: '/office/requests', status: 201 },
  listOfficeRequests: { method: 'GET', path: '/office/requests', status: 200 },
  getOfficeRequest: { method: 'GET', path: '/office/requests/:requestId', status: 200 },
  openOfficePlacement: { method: 'GET', path: '/office/requests/:requestId/placement', status: 200 },
  saveOfficePlacement: { method: 'PUT', path: '/office/requests/:requestId/placement', status: 200 },
  sendOfficeRequest: { method: 'POST', path: '/office/requests/:requestId/send', status: 200 },
  resendOfficeRequest: { method: 'POST', path: '/office/requests/:requestId/resend', status: 200 },
  changeOfficeReminders: { method: 'PUT', path: '/office/requests/:requestId/reminders', status: 200 },
  voidOfficeRequest: { method: 'POST', path: '/office/requests/:requestId/void', status: 200 },
  listOfficeEvidence: { method: 'GET', path: '/office/requests/:requestId/evidence', status: 200 },
  /** Everybody sees the templates that can be used. Only a manager can do the rest. */
  listOfficeTemplates: { method: 'GET', path: '/office/templates', status: 200 },
  getOfficeTemplate: { method: 'GET', path: '/office/templates/:templateId', status: 200 },
  createOfficeTemplate: { method: 'POST', path: '/office/templates', status: 201 },
  saveOfficeTemplate: { method: 'POST', path: '/office/templates/:templateId/versions', status: 201 },
  archiveOfficeTemplate: { method: 'POST', path: '/office/templates/:templateId/archive', status: 200 },
  restoreOfficeTemplate: { method: 'POST', path: '/office/templates/:templateId/restore', status: 200 },
  createOfficeDraftFromTemplate: { method: 'POST', path: '/office/requests/from-template', status: 201 },
  /** The PDF for placing the boxes of a template. Only for managers: everybody else reads files through their own requests. */
  readOfficeDocument: { method: 'GET', path: '/office/documents/:documentId/file', status: 200 },
  readOfficeFile: { method: 'GET', path: '/office/requests/:requestId/files/:file', status: 200 },
} as const;
export type OfficeRouteName = keyof typeof OFFICE_ROUTES;

export const PAGE_ROUTES = {
  office: '/office',
  sign: '/sign/:requestId',
  place: '/place/:requestId',
  files: '/files/:requestId',
  assets: '/assets',
} as const;

export const SYSTEM_ROUTES = {
  /** The process is up. */
  health: '/healthz',
  /** The database answers too. */
  ready: '/readyz',
  openapi: '/openapi.json',
  proofKeys: '/.well-known/esign-proof-keys.json',
} as const;

/** Lists return `Page<T>`. A single record is returned as itself, and errors as `ErrorBody`. */
export const REQUEST_ID_HEADER = 'x-request-id';
export const IDEMPOTENCY_HEADER = 'idempotency-key';

/**
 * The link put in an email. The token goes after `#`, which browsers never send to
 * a server, so it stays out of access logs and referrers.
 */
export function pageUrl(baseUrl: string, page: 'sign' | 'place' | 'files', requestId: string, token: string, language?: string): string {
  const url = new URL(PAGE_ROUTES[page].replace(':requestId', encodeURIComponent(requestId)), baseUrl);
  // For a page that cannot tell who opened it, such as the one for a link that no longer works.
  if (language) url.searchParams.set('language', language);
  url.hash = new URLSearchParams({ t: token }).toString();
  return url.toString();
}

/** The link to the office screens. The code goes after `#`, like the token above. */
export function officeUrl(baseUrl: string, code: string): string {
  const url = new URL(PAGE_ROUTES.office, baseUrl);
  url.hash = new URLSearchParams({ c: code }).toString();
  return url.toString();
}

/** Names the customer's account on every call with an `accounts:manage` key, except the one that makes it. */
export const ACCOUNT_HEADER = 'X-Signing-Account';

/** Which kind of id each path parameter holds. */
export const PATH_ID_KINDS = {
  documentId: 'document',
  requestId: 'request',
  endpointId: 'webhookEndpoint',
  templateId: 'template',
} as const satisfies Record<string, IdKind>;
