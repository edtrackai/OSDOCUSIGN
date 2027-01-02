import { z } from 'zod';
import * as c from '../contract/index.js';
import { defaultDownloadTimeouts, downloadLimits } from './downloads.js';

const schemas = {
  uploadDocument: c.DocumentSchema,
  getDocument: c.DocumentSchema,
  createRequest: c.SignatureRequestSchema,
  createRequestFromTemplate: c.SignatureRequestSchema,
  createTemplate: c.TemplateSchema,
  listTemplates: z.array(c.TemplateSummarySchema),
  getTemplate: c.TemplateSchema,
  saveTemplate: c.TemplateSchema,
  archiveTemplate: c.TemplateSummarySchema,
  restoreTemplate: c.TemplateSummarySchema,
  listRequests: z.object({ data: z.array(c.SignatureRequestSchema), nextCursor: z.string().nullable() }),
  getRequest: c.SignatureRequestSchema,
  replacePlacement: c.SignatureRequestSchema,
  createPlacementSession: c.PlacementSessionSchema,
  sendRequest: c.SignatureRequestSchema,
  resendRequest: c.SignatureRequestSchema,
  changeReminders: c.SignatureRequestSchema,
  voidRequest: c.SignatureRequestSchema,
  listEvidence: z.array(c.EvidenceEventSchema),
  saveAccount: c.CustomerAccountSchema,
  getAccountLanguage: c.AccountLanguageSchema,
  saveAccountLanguage: c.AccountLanguageSchema,
  chooseLanguage: c.AgreedViewSchema,
  getLook: c.AccountLookSchema,
  saveLook: c.AccountLookSchema,
  saveLogo: c.AccountLookSchema,
  createOfficeSession: c.OfficeSessionLinkSchema,
  confirmOfficeSessions: c.ConfirmedOfficeSessionsSchema,
  endOfficeSessions: c.EndedOfficeSessionsSchema,
  createWebhookEndpoint: c.WebhookEndpointSchema.extend({ secret: z.string() }),
  listWebhookEndpoints: z.array(c.WebhookEndpointSchema),
  rotateWebhookSecret: z.object({ secret: z.string() }),
  openSigning: c.SigningViewSchema,
  previewAnswers: c.AnswersPreviewSchema,
  signingOutcome:c.SigningOutcomeSchema,
  openPlacement: c.PlacementViewSchema,
  savePlacement: c.PlacementViewSchema,
  keepPlacement:c.PlacementViewSchema,
  openFiles:c.FilesViewSchema,
} satisfies Partial<Record<c.ApiRouteName | c.LinkRouteName, z.ZodType>>;

const inputs = {
  createRequest: c.CreateSignatureRequestSchema,
  createRequestFromTemplate: c.CreateRequestFromTemplateSchema,
  createTemplate: c.CreateTemplateSchema,
  saveTemplate: c.SaveTemplateSchema,
  replacePlacement: c.ReplacePlacementSchema,
  changeReminders: c.ChangeRemindersSchema,
  voidRequest: c.VoidRequestSchema,
  saveAccount: c.SaveAccountSchema,
  saveLook: c.SaveLookSchema,
  saveAccountLanguage: c.SaveAccountLanguageSchema,
  chooseLanguage: c.ChooseLanguageSchema,
  createOfficeSession: c.CreateOfficeSessionSchema,
  confirmOfficeSessions: c.ConfirmOfficeSessionsSchema,
  endOfficeSessions: c.EndOfficeSessionsSchema,
  createWebhookEndpoint: c.CreateWebhookEndpointSchema,
  submitSignature: c.SubmitSignatureSchema,
  previewAnswers: c.PreviewAnswersSchema,
  decline: c.DeclineSchema,
  savePlacement: c.SavePlacementSchema,
  rotateWebhookSecret:c.RotateWebhookSecretSchema,
} satisfies Partial<Record<c.ApiRouteName | c.LinkRouteName, z.ZodType>>;

function schema(value: z.ZodType, io: 'input' | 'output' = 'output') {
  const { $schema: _, ...result } = z.toJSONSchema(value, { target: 'draft-2020-12', io });
  return result;
}

function errorResponse(status:number,codes:readonly c.ErrorCode[],link=false) {
  const definitions=codes.filter(code=>c.ERROR_DEFINITIONS[code].status===status)
    .map(code=>[code,c.ERROR_DEFINITIONS[code]] as const);
  return {
    description: definitions.map(([code,error])=>code+': '+error.message).join(' '),
    content:{'application/json':{schema:schema(z.object({error:z.object({
      code:z.enum(definitions.map(([code])=>code) as [string,...string[]]),
      message:z.string(),requestId:z.string().optional(),
      issues:z.array(z.object({path:z.string(),message:z.string(),...(link?{text:c.MessageTextSchema.optional()}:{})})).optional(),
    })}))}},
  };
}

const additionalErrors:Partial<Record<c.ApiRouteName|c.LinkRouteName,c.ErrorCode[]>> = {
  uploadDocument:['document_too_large','unsupported_media_type','document_unreadable','document_encrypted',
    'document_already_signed','document_too_many_pages','document_page_too_large','document_active_content','document_hidden_content','document_incomplete_appearance','storage_limit'],
  createRequest:['field_out_of_bounds','storage_limit','email_limit','signing_certificate_invalid'],createRequestFromTemplate:['field_out_of_bounds','storage_limit','email_limit','signing_certificate_invalid','template_archived','document_too_large','document_unreadable'],
  createTemplate:['field_out_of_bounds','document_unreadable','template_limit','template_reference_used'],saveTemplate:['field_out_of_bounds','document_unreadable','template_archived','template_changed'],
  replacePlacement:['invalid_state','field_out_of_bounds'],
  createOfficeSession:['template_archived','field_out_of_bounds'],createPlacementSession:['invalid_state'],sendRequest:['invalid_state','storage_limit','email_limit','signing_certificate_invalid'],resendRequest:['invalid_state','email_limit'],changeReminders:['invalid_state'],voidRequest:['invalid_state'],
  readFile:['not_ready','document_too_large'],
  createWebhookEndpoint:['webhook_endpoint_limit','webhook_url_not_allowed'],rotateWebhookSecret:['invalid_state'],
  readSigningDocument:['not_ready','document_too_large','not_found'],readPlacementDocument:['not_ready','document_too_large','not_found'],
  openSigning:['not_found'],openPlacement:['not_found'],
  savePlacement:['invalid_state','field_out_of_bounds','not_found','placement_changed'],
  keepPlacement:['not_found'],readSignedFile:['not_ready','not_found'],openFiles:['not_found'],signingLogo:['not_found'],placementLogo:['not_found'],filesLogo:['not_found'],submitSignature:['document_not_opened','typed_name_differs','email_limit','date_changed'],
};

export function openapi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [name, route] of Object.entries({ ...c.API_ROUTES, ...c.LINK_ROUTES })) {
    const parameters: unknown[] = [];
    const path = route.path.replace(/:(\w+)/g, (_match, param: string) => {
      const kind = c.PATH_ID_KINDS[param as keyof typeof c.PATH_ID_KINDS];
      parameters.push({ in: 'path', name: param, required: true, schema: schema(kind ? c.idSchema(kind) : param==='accountReference'?c.AccountReferenceSchema:name==='readSignedFile'?c.SignedFileSchema:c.RequestFileSchema) });
      return '{' + param + '}';
    });
    if ('idempotent' in route) parameters.push({ in: 'header', name: 'Idempotency-Key', required: true, description: 'Account-scoped retry key; reuse the same key and body when retrying. A different body or an in-progress request can return 409.', schema: { type: 'string', minLength:1, maxLength: 200, pattern:'^[!-~]+$' } });
    if ('scope' in route && name !== 'saveAccount') parameters.push({ in: 'header', name: c.ACCOUNT_HEADER, required: false, description: 'Needed with a key that has the accounts:manage scope, and refused with any other: your own reference of the customer whose account this call works in. An answer with account_unknown means that the account has to be made first with PUT /v1/accounts/{accountReference}.', schema: schema(c.AccountReferenceSchema) });
    if (name === 'uploadDocument') parameters.push({ in: 'query', name: 'filename', description:'Original display filename, cleaned to at most 200 characters.', schema: { type: 'string', maxLength:1024, default:'document.pdf' } });
    if (name === 'getTemplate') parameters.push({ in: 'query', name: 'version', description: 'An earlier version. Without it, the newest.', schema: { type: 'integer', minimum: 1, maximum: 2147483647 } });
    if (name === 'listRequests') {
      for (const [key, value] of Object.entries(c.ListRequestsQuerySchema.shape)) {
        parameters.push({ in: 'query', name: key, ...(key==='cursor'?{description:'Pass the previous page’s nextCursor unchanged for the same account and status filter. It continues from the last creation time and ID, even if that record has been deleted.'}:{}), schema: schema(value, 'output') });
      }
    }
    const input = inputs[name as keyof typeof inputs];
    const output = schemas[name as keyof typeof schemas];
    const binary = { type: 'string', format: 'binary' };
    const content = output ? { 'application/json': { schema: schema(output) } } : ['signingLogo','placementLogo','filesLogo'].includes(name) ? { 'image/png': { schema: binary } } : {
      'application/pdf': { schema: binary },
      ...(['readFile','readSignedFile'].includes(name)?{'application/json':{schema:{...schema(c.ProofSchema),description:'The Ed25519 proof shows that the holder of the service proof key signed the fingerprints of the exact original document, presented PDF, sealed PDF and certificate together with the completion time recorded by the service. It does not show when or whether the files were sent to anyone.'}}}:{}),
    };
    const requestBody = name === 'uploadDocument'
      ? { required: true, content: { 'application/pdf': { schema: binary } } }
      : name === 'saveLogo' ? { required: true, description: `A PNG picture of at most ${c.LIMITS.logoBytes / 1000} kB and ${c.LIMITS.logoWidth} by ${c.LIMITS.logoHeight} pixels, without animation.`, content: { 'image/png': { schema: binary } } }
      : input ? { required: name!=='rotateWebhookSecret', ...(name==='createRequest'?{description:'Show the sender this confirmation before obtaining acceptance: '+c.SENDER_CONFIRMATION.statement+' Version: '+c.SENDER_CONFIRMATION.version+'. Signer keys must be unique within a request. Field signer values refer to those keys; a sent fields placement requires a signature box for every signer. Boxes cannot overlap. placement.inputs is what a signer fills in while signing, each with a key that is different from that signer’s other keys: a checkbox, a text, a date or an amount. Nothing that does not fit is accepted from the signer, so give a text a box that can hold its maxLength. The answers come back in signers[].answers of getRequest and nowhere else. Every signer and the sender get the finished PDF and the certificate with them. Metadata has at most '+c.LIMITS.metadataKeys+' entries.'}:name==='createRequestFromTemplate'?{description:'Name the template by id or by reference, and exactly one person for each of its roles. Without a version the newest is used. What is left out of title, message, expiresInDays and remindEveryDays comes from the template. Extra people are allowed; when the template has boxes this needs signaturePage: true, which leaves all its boxes out and lets everybody sign on a page added at the end. When the template has blanks, values has the text for each by its key: a date as 2027-01-31, an amount as 1250.50. The texts are printed on a new PDF, which is what people read and sign. A text that is missing, wrong or too long for its place is refused with the path values.<key>, and nothing is saved. Show the sender the confirmation described for createRequest first, for every request: a template never stores it.'}:name==='createTemplate'||name==='saveTemplate'?{description:'A field’s signer is the key of a role. With fields, every role needs a signature box. Boxes cannot overlap. placement.inputs works as in createRequest; such a template can only be used with its own roles and without a signature page. blanks are the places for texts that are filled in for each request. Each text is printed at exactly the size of its blank, in points. A box may cover lines of dots or underscores, but not words; words in a picture cannot be found. Every version has all its blanks, so leaving them out of a change removes them.'+(name==='saveTemplate'?' baseVersion is the version you changed. If somebody saved a newer one, the answer is template_changed and nothing is saved.':' The reference is your own name for the template. It is unique in the account and can never be changed.')}:name==='submitSignature'?{description:'Submit the current consent version and the SHA-256 of the presented PDF after the signer declares that they have read it and given consent. Include the displayed printedDate; the service checks it when recording the signature. For a different typed name, show and obtain acceptance of nameDifferenceStatement. The service requires a recorded document release. This record does not establish receipt or reading. When the view has inputs or initials, send answers by key, the initials, and earlierAnswersSha256 as the view gave it. What is wrong has the path answers.<key> or initials.'}:name==='previewAnswers'?{description:'The printed lines for what the signer typed so far, and what is wrong with the rest. Saves nothing. Call it when a field is left, not on every key: all calls of a link count towards 60 per minute.'}:name==='createWebhookEndpoint'?{description:'Use a public HTTPS receiver. The service validates the destination when registering and delivering events.'}:name==='rotateWebhookSecret'?{description:'Omit the body or use revokePrevious: false for a 24-hour overlap with the readable previous secret. Use revokePrevious: true to revoke earlier secrets immediately.'}:{}), content: { 'application/json': { schema: schema(input, 'input') } } } : undefined;
    const responses: Record<string, unknown> = {
      [route.status]: { description: 'Success', ...(route.status === 204 ? {} : { content }) },
    };
    const errors:c.ErrorCode[]=['invalid_request','rate_limited','internal_error','unavailable',
      ...('scope' in route?['unauthorized','insufficient_scope'] as const:['link_invalid'] as const),
      ...('scope' in route&&name!=='saveAccount'?['not_found','account_required','account_unknown'] as const:[]),
      ...(input?['invalid_json'] as const:[]),
      ...('idempotent' in route?['idempotency_key_required','idempotency_conflict','idempotency_in_progress'] as const:[]),
      ...(additionalErrors[name as keyof typeof additionalErrors]??[]),
    ];
    for(const status of new Set(errors.map(code=>c.ERROR_DEFINITIONS[code].status)))
      responses[status]=errorResponse(status,errors,!('scope' in route));
    for(const status of [503,...(errors.includes('email_limit')?[429]:[])]) {
      responses[status]={...errorResponse(status,errors,!('scope' in route)),headers:{'Retry-After':{description:'Seconds before retrying a busy service or email limit response',schema:{type:'integer',minimum:1}}}};
    }
    if(['readFile','readSigningDocument','readPlacementDocument','readSignedFile'].includes(name)){
      responses[route.status]={description:'File contents',content,headers:{'Content-Length':{schema:{type:'integer'}}}};
    }
    (paths[path] ??= {})[route.method.toLowerCase()] = {
      operationId: name, parameters, responses,
      ...(['uploadDocument','createRequest','createRequestFromTemplate','sendRequest'].includes(name) ? { description:
        'May be refused with storage_limit (507) if stored files and reservations would exceed the account storage allowance. Each sent, unfinished request reserves its presented document size plus 1 MiB and 1.5 MiB per signer for signature images. Draft creation checks capacity, and sending checks again. Already sent requests may finish above the allowance.' } : {}),
      ...(['readFile', 'readSigningDocument', 'readPlacementDocument','readSignedFile'].includes(name)
        ? { description: 'Downloads allow ' + downloadLimits.api.perPool + ' concurrent API transfers per process, ' +
          downloadLimits.api.perAccount + ' per account, ' + downloadLimits.link.perPool + ' concurrent link transfers per process, ' +
          downloadLimits.link.perAccount + ' per account and ' + downloadLimits.link.perLink + ' per link. Transfers may close after ' +
          defaultDownloadTimeouts.idleMs / 1000 + ' seconds without progress or after 60 minutes.' + (name==='readSigningDocument'?' The service records release of the complete verified document for download immediately before yielding the last piece. This does not establish receipt or reading.':'') } : {}),
      ...(name==='changeReminders'?{description:'Reminds everybody whose turn it is every so many days by email, with the same link as the invitation. null stops it. Works for a draft and while the request is in progress. Each person gets at most '+c.LIMITS.reminders+', and none in the last '+c.LIMITS.reminderQuietHours+' hours. A change counts from now; the same value again changes nothing. In the answer, reminders.nextAt is the next one that is planned.'}:{}),
      ...(name==='saveTemplate'?{description:'Saves a change as a new version. Earlier versions are permanent, and requests keep the one they were made from.'}:{}),
      ...(name==='archiveTemplate'?{description:'Puts the template away: it cannot be used or changed until it is taken back. Requests that were made from it go on. Templates are never deleted. Repeating the call is safe.'}:{}),
      ...(name==='restoreTemplate'?{description:'Takes back a template that was put away. Repeating the call is safe.'}:{}),
      ...(name==='saveAccount'?{description:'Makes the account of one of your customers, or gives an existing one a new name. accountReference is your own permanent id for that customer, and it only means something together with your product: another product can use the same one for somebody else. Repeating the call is safe. Everything in one account is kept apart from every other account.'}:{}),
      ...(name==='getAccountLanguage'?{description:'The language of the page for signing and of the emails for every new request that does not say another one for a signer, and every language that the service has switched on.'}:{}),
      ...(name==='saveAccountLanguage'?{description:'Sets the language for new requests. Requests that are there already keep theirs, and each signer can choose another one. A language that the service has not switched on is refused. Repeating the call is safe.'}:{}),
      ...(name==='chooseLanguage'?{description:'Stores the language that the signer chose, for this page and for later emails, and gives back what the signer agrees to in it. It makes no event in the evidence.'}:{}),
      ...(name==='getLook'?{description:'The logo and the colour that people see on the pages and in the emails of this account. The answer has the size of the logo and not the picture, and when which key last saved or took away one of the two.'}:{}),
      ...(name==='saveLook'?{description:'Sets the one colour of this account, for buttons and links on the pages and for the button in the emails. Warnings and mistakes keep their own colours. It shows at once, also for requests that were sent before. Repeating the call is safe.'}:{}),
      ...(name==='saveLogo'?{description:'Sets the logo of this account. It is shown next to the name of the sender and never instead of it. The service reads the picture and keeps one that it made itself, so nothing else that is in the file reaches anybody. Transparent parts are filled with white, or with a dark colour when the logo is easier to see on that, because pages and mail programs can be light or dark. Finished PDFs and certificates never have the logo. Repeating the call is safe.'}:{}),
      ...(name==='deleteLogo'?{description:'Takes the logo of this account away. Emails that were sent before keep it. Repeating the call is safe.'}:{}),
      ...(['signingLogo','placementLogo','filesLogo'].includes(name)?{description:'The logo of the sending account as PNG. It is there when look.logo is in the answer for the page.'}:{}),
      ...(name==='createOfficeSession'?{description:'Opens the office screens, where one of your own signed-in users can upload a PDF, place the boxes, send it and follow it. Call this from your server each time the screens are opened, and load the returned url in a frame straight away: its code works once and for '+c.LIMITS.officeCodeSeconds+' seconds. person.id must be your permanent id for that user. Role manager shows every document in the account and needs a key that also has the sessions:create_manager scope. Opening a session in another role ends the earlier ones of that person. The session ends after '+c.LIMITS.officeIdleMinutes+' minutes without use, after '+c.LIMITS.officeMaxHours+' hours, or when the key is revoked. With start, the screens open with one document ready to check and send: from a template, or from a PDF that your software uploaded before, which also needs the scope documents:write. Mistakes of your software are refused here. What is missing or wrong in people and values is not: the person completes it on the screen. Nothing is sent before a person confirms it. For the same person, start and metadata, the newest document is opened again for 30 days instead of making a second one.'}:{}),
      ...(name==='confirmOfficeSessions'?{description:'Says that one person may go on using the office screens. Only needed for sessions that were made with confirmEveryMinutes: without a confirmation within that time they end. Check on your server each time that the person still has access, and name the role they have now. Only sessions that were made with the same key count. Confirming never brings back a session that ended or ran out. It answers how many sessions go on.'}:{}),
      ...(name==='endOfficeSessions'?{description:'Ends every open office session and unused link of one person, for example when they leave or sign out of your software.'}:{}),
      ...(name==='signingOutcome'?{description:'The newest signing link retrieves only its recorded outcome, including after signing or request termination. completionFailed is true only when the request is completing with problem completion_failed, or when the operator ended it after failed completion. It is false for every other outcome, including a successful retry and ordinary cancellation. Replaced links and deleted requests are invalid.'}:{}),
      ...(name==='listEvidence'?{description:'Evidence records service events, submitted statements and file hashes. document_delivered records release of the complete verified document for download immediately before yielding the last piece. It does not establish receipt or reading.'}:{}),
      security: [{ ['scope' in route ? 'apiKey' : 'linkToken']: [] }],
      ...('scope' in route ? { 'x-required-scope': route.scope } : {}),
      ...(requestBody ? { requestBody } : {}),
    };
  }
  for (const [name, path] of Object.entries(c.SYSTEM_ROUTES)) {
    paths[path] = { get: { operationId: name, security: [], responses: {
      200: { description:'Success',content:{'application/json':{schema:name==='proofKeys'?schema(c.ProofKeysSchema):name==='openapi'
        ? {type:'object',description:'OpenAPI 3.1 description of this service.'}
        : schema(z.object({status:z.literal('ok')}))}}},
      400:errorResponse(400,['invalid_request']),500:errorResponse(500,['internal_error']),
      ...(name==='openapi'?{304:{description:'Not changed since the answer with this ETag.'},429:errorResponse(429,['rate_limited'])}:{}),
      ...(name==='ready'||name==='openapi'?{503:{...errorResponse(503,['unavailable']),headers:{'Retry-After':{schema:{type:'integer',minimum:1}}}}}:{}),
    } } };
  }
  return {
    openapi: '3.1.0', info: { title: 'OS-EDOCSIGN', version: '1.0.0',
      description:'Machine API and link API. Hosted signing, placement and completed files pages are at /sign/{requestId}, /place/{requestId} and /files/{requestId}; their static assets under /assets/ are browser implementation details.' },
    servers:[{url:'/'}], paths,
    webhooks:{signatureRequestEvent:{post:{
      operationId:'receiveSignatureRequestEvent',
      description:'Register a public HTTPS receiver using createWebhookEndpoint. Verify HMAC-SHA256 over webhook-id + "." + webhook-timestamp + "." + the exact raw request bytes, using the base64-decoded whsec_ secret. Check timestamp freshness, accept a matching v1 signature during rotation, and deduplicate by event.id. Webhook receivers have the remainder of the 10-second delivery budget to return any final HTTP 2xx status, which counts as success, and the same event may arrive more than once with the same webhook-id. Delivery order is not guaranteed. request.viewed records release of the complete verified document for download by the signer immediately before yielding its last piece. It does not establish receipt or reading.',
      parameters:[
        {in:'header',name:'webhook-id',required:true,schema:schema(c.idSchema('delivery')),description:'Stable delivery ID across retries'},
        {in:'header',name:'webhook-timestamp',required:true,schema:{type:'string',pattern:'^[0-9]+$'},description:'Unix seconds at delivery'},
        {in:'header',name:'webhook-signature',required:true,schema:{type:'string'},description:'Space-separated v1,<base64 HMAC-SHA256> values'},
      ],
      requestBody:{required:true,content:{'application/json':{schema:schema(c.WebhookEventSchema)}}},
      responses:{'2XX':{description:'Any final 2xx status within the remaining delivery budget counts as success'},default:{description:'Delivery unsuccessful; may be retried'}},
    }}},
    components: { securitySchemes: {
      apiKey: { type: 'http', scheme: 'bearer', bearerFormat:'esk_ API key',description:'Create keys with the operator CLI; the plaintext is shown once. Required scopes are listed on each operation. A key with accounts:manage serves a whole product: each call names the customer in the X-Signing-Account header.' },
      linkToken: { type: 'http', scheme: 'bearer', description:'Read the t value from the invitation or placement URL fragment and send it as a Bearer token. Keep the complete link private.' },
    } },
  };
}
