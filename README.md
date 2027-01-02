# OS-EDOCSIGN

An open-source, self-hosted service for simple electronic signatures. Software connects through an HTTP API; signers use private browser links. The sender decides whether simple electronic signatures meet the legal requirements for each document.

Send it a PDF and the people who need to sign. It emails each person a private link, collects their
signatures in the order you choose, and gives you back:

- a **sealed PDF** with every signature on it,
- a **certificate** showing recorded signer details, submitted signatures, statements and event times,
- an **evidence trail** you can keep, and
- a separate **Ed25519 proof file** that binds all four PDF hashes to the service key and recorded completion time.

> **Early version.** Try it with disposable documents and review it before using it for real contracts.

## Not included and not tested

Not included:

- Signer identity checks, multi-factor signer authentication, witnessing or notarisation.
- Its own sign-in, or screens for operators. Your software signs people in and opens the office screens for them; operators use the command line.
- Bulk sending, and reminders by text message. Reminders go out by email.
- Translations that people have confirmed. Polish and Romanian are there as [drafts](docs/translating.md) for the people who sign, and can be tried on your own computer only. Everything else is in English.
- The certificate for a [digital signature inside the PDFs](docs/operators.md#a-digital-signature-inside-the-finished-pdfs). You can set one of your own; whether Adobe Reader and other programs trust it depends on who issued it.
- Sender-facing webhook delivery-failure reports. Failed deliveries are visible to the operator through logs only.
- Outcome notices to people who were never contacted about a request. An invitation skipped before its sending attempt is recorded does not count as contact. Once the sending attempt is recorded, delivery may have begun and the person can receive an outcome notice.

Not tested on physical phones, with screen readers, with a commercial email provider, in print, under very heavy load, or by an outside security company. Browser and bounded load tests are included, but their results do not establish production capacity.

## How it works

1. Your software uploads a supported PDF: `POST /v1/documents`.
2. It names the signers and where they sign: `POST /v1/signature-requests`. You can give exact
   positions, let a person pick them on a hosted page, or have a signature page added at the end.
3. Each signer can open their link, download and read the presented document, see where other signatures will be placed, and draw or type a signature.
4. Your software can receive signed webhooks and download the finished files.

For a document you send again and again, make a [template](#templates) once. After that you only name the people.

Or let people do it themselves: show the ready-made **office screens** inside your own software, for
example behind a sidebar item. They upload a PDF, name the people who sign, put the boxes on the pages,
check, send, follow progress and download the signed files. [Connect your software](docs/connect.md)
explains it in about twenty lines of code, with a [working example](examples/connect).

[`examples/outside-client/client.mjs`](examples/outside-client/client.mjs) shows the whole
conversation using nothing but HTTP. The exact formats are in [`src/contract`](src/contract).

## Running it

Use Git, Node 22, pnpm 10.14.0, Docker, Docker Compose and curl. Start with 2 GiB of memory for the service, plus memory for PostgreSQL, and measure your workload. Two PDF workers may each use up to 384 MiB of heap; simultaneous uploads, downloads and the runtime require additional memory. Clone the repository into a new directory, enter it, and run the local trial. Ports 3000 and 8025 must be free. On Windows, run the commands in Git Bash, which comes with Git.

```sh
git clone https://github.com/edtrackai/OS-EDOCSIGN.git
cd OS-EDOCSIGN
bash scripts/compose-demo.sh
```

The script installs dependencies, builds the container, creates a local `.env` with
random credentials and starts PostgreSQL 16. It creates separate migration and application database roles, applies migrations using the admin connection and starts the service
and mail catcher. It creates a test account and API key, sends a sample PDF to
`first@example.com` and then `second@example.com`, checks the second invitation is
withheld until the first signature, signs both test invitations over HTTP and verifies
the hashes of downloaded PDFs. Keep the proof key in a secure environment file for future starts. Results, request metadata and evidence are in
`dist/demo/`. This automated signing is for disposable test documents only.

Open http://localhost:8025 to see the caught invitations. The service listens on
http://localhost:3000. The script discards the plaintext of its test key when the trial finishes. Its key record remains in the disposable database. To send another test PDF, create your own account and key:

```sh
account_id=$(docker compose exec -T app node dist/index.js create-account "Test account")
key_result=$(docker compose exec -T app node dist/index.js create-key "$account_id" "Test key" documents:write,documents:read,requests:write,requests:read,webhooks:manage)
API_KEY=$(printf '%s' "$key_result" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).plaintext)')
unset key_result
export API_KEY
node examples/outside-client/send.mjs dist/demo/original.pdf signer@example.com
```

Use the request ID printed by the command to look up its status:

```sh
request_id=REPLACE_WITH_PRINTED_REQUEST_ID
curl --fail --silent -H "Authorization: Bearer $API_KEY" "http://localhost:3000/v1/signature-requests/$request_id"
```

Open the invitation for that request in the mail catcher at http://localhost:8025. Read every page and use the page controls to make small text readable. The page writes extracted text that is too small at the current zoom below the page in full. This extracted text can differ from the rendered document; ask the sender for a readable version if you cannot check the document. Choose a typed or drawn signature, accept the displayed consent statement and select **Sign document**. After all signatures are recorded, the service prepares the signed files and tries to email each signer a private files link. Open that link and download the signed document, certificate and proof. The API key is shown only once at creation; keep it private.

Once the status is `completed`, the API caller can download and verify all five files using Python 3 with its standard library:

```sh
mkdir -p dist/manual-download
(cd dist/manual-download && python3 ../../examples/outside-client/download.py "$request_id")
curl --fail --silent --show-error http://localhost:3000/.well-known/esign-proof-keys.json > dist/manual-download/keys.json
node dist/cli/index.js verify dist/manual-download/sealed.pdf dist/manual-download/certificate.pdf dist/manual-download/proof.json dist/manual-download/keys.json
```

The local HTTP key list is for this disposable trial; use a trusted HTTPS key list in production.

### Try the office screens

While the local trial is running, start the small example software that has the signing screens in its sidebar:

```sh
account_id=$(docker compose exec -T app node dist/index.js create-account "Example product")
key_result=$(docker compose exec -T app node dist/index.js create-key "$account_id" "Office screens" accounts:manage,sessions:create,documents:write,templates:write)
SIGNING_API_KEY=$(printf '%s' "$key_result" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).plaintext)')
unset key_result
export SIGNING_API_KEY
node examples/connect/server.mjs
```

Open http://localhost:4000 and choose **Documents to sign**, or **Flat 4** for a record with "Send for signing" buttons. The emails arrive in the mail catcher at http://localhost:8025. To put the screens into your own software, follow [Connect your software](docs/connect.md).

### Update a local trial

Get the new version and keep what is already in the trial. Read the [changelog](CHANGELOG.md) first:

```sh
git pull
docker compose stop app
docker compose build app
docker compose run --rm -e ADMIN_DATABASE_URL app migrate
docker compose up -d app
```

This is for the disposable trial only. For a service with real documents, follow [Upgrade](docs/operators.md#upgrade) and make a backup first.

### Place boxes before sending

With the same account key, create an unsent test request and a private placement session. The example uses the disposable PDF from the demo and the current sender confirmation version.

```sh
node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
import { createClient } from './examples/outside-client/client.mjs';
const client = createClient({ baseUrl: 'http://localhost:3000', apiKey: process.env.API_KEY });
const document = await client.uploadPdf(await readFile('dist/demo/original.pdf'), 'placement.pdf');
const draft = await client.createRequest({
  documentId: document.id, title: 'Placement trial', senderName: 'Sender',
  signers: [{ key: 'one', name: 'Signer', email: 'placement@example.com', order: 1 }],
  placement: { mode: 'fields', fields: [] }, send: false,
  senderConfirmation: { version: '2026-12-31.v1', accepted: true, confirmedBy: 'Sender' },
});
console.log(JSON.stringify({ requestId: draft.id, ...await client.createPlacementSession(draft.id) }));
JS
```

Open the returned private `url` in a browser. Select the signer and box type, choose **Add box to this page**, then drag or enter the box coordinates. Add a signature box for each signer and choose **Save boxes**. The request remains a draft. Unsaved box positions stay in the tab across redraws and reloads. If the saved boxes change in another window, compare the two versions and explicitly choose which to keep. Placement links expire after 60 minutes of inactivity or 12 hours in total. Send only after saving and reviewing the boxes:

```sh
request_id=REPLACE_WITH_DRAFT_REQUEST_ID
curl --fail --silent -X POST -H "Authorization: Bearer $API_KEY" "http://localhost:3000/v1/signature-requests/$request_id/send"
```

For a machine integration you can set exact boxes with `PUT /v1/signature-requests/{requestId}/placement` while the request is a draft. See the OpenAPI schema for box dimensions and signer keys. Follow the invitation as above.

To stop the trial, run `docker compose down`. Its database volume and private
`.env` remain available for later starts. Use `docker compose up -d` to resume them.
If the Docker image build fails, the script may already have created the database and `.env`. Check Docker's access to the npm registry. Run `docker compose down` from the failed checkout to stop its containers. After correcting the build environment, use a fresh checkout and a unique Compose project name (`export COMPOSE_PROJECT_NAME=osedocsign-trial-2`) to repeat the disposable trial. The script refuses to run if `.env` already exists. Do not delete existing database volumes
containing real documents. The direct Node setup below also works without building an image.

For a real deployment use an HTTPS public origin, a trusted SMTP server and a database role
without ownership or row-security bypass. Set `TRUST_PROXY` only to the number of trusted proxy
hops, and prevent direct access around those proxies. Back up the database and all three keys securely.
Run schema migrations with a separate admin connection. Never give the running application that
connection. See `/openapi.json` for the API description.

## Put it on a server

For a Linux server that has [Docker](https://docs.docker.com/engine/install/) with Compose 2.30 or newer, and nothing else. You need an address such as
`signing.example.com` whose DNS record points at the server, and a mail account that the service may send from.
Ports 80 and 443 must be open. Allow 4 GB of memory and 10 GB of free disk space to begin with.
On the server, run:

```sh
curl --fail --location --output osedocsign.tar.gz https://github.com/edtrackai/OS-EDOCSIGN/archive/refs/tags/v0.11.0.tar.gz
mkdir osedocsign-download
tar -xzf osedocsign.tar.gz -C osedocsign-download --strip-components=1
sudo bash osedocsign-download/server/osedocsign.sh install
```

The script asks for the address and the mail account, signs in to the mail server to check them, makes all keys and passwords,
starts the service with its own database and HTTPS certificate, and shows the key for your software. If it stops, correct
what it says and run it again: it goes on with the same keys. After that there is one command for everything:

```sh
sudo osedocsign status
sudo osedocsign allow https://app.example.com   # your software may show the screens
sudo osedocsign export signing.backup           # a backup with a password, for another computer
sudo osedocsign upgrade VERSION
```

It makes a backup every day, on the same server. **Copy an `export` to another computer regularly:** it holds the documents and
the keys, and `restore` turns it back into a running service on an empty server.

Is there a web server on that computer already? Answer `behind`, and the script prints the lines for nginx or Caddy.
[A server made with the script](docs/operators.md#a-server-made-with-the-script) explains everything else: installing
without questions, restoring, going back after an upgrade, several installations and removing one.

## Direct Node setup

Install Node 22, pnpm 10.14.0, PostgreSQL 16 and its `psql`, `pg_dump` and `pg_restore` clients, plus `curl` and `openssl`. Start PostgreSQL before proceeding. Use a fresh checkout if the Compose trial has already created `.env`. If pnpm is missing, enable Corepack with `corepack enable` or install pnpm 10.14.0 using npm.

For local email delivery, obtain the Mailpit binary for your operating system from its [official releases](https://github.com/axllent/mailpit/releases/tag/v1.27.8). Unpack it and place the executable on your PATH. Start it in a separate terminal with both SMTP and its web interface listening only on loopback:

```sh
mailpit --listen 127.0.0.1:8025 --smtp 127.0.0.1:1025 --disable-version-check
```

If you already have Docker, the equivalent command is:

```sh
docker run --rm -d --name osedocsign-mail -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit:v1.27.8
```

From the project directory:

```sh
pnpm install --frozen-lockfile
pnpm build
umask 077
cp .env.example .env
```

### Database roles

Set `POSTGRES_ADMIN_URL` to your PostgreSQL administrator connection in your private shell, then connect with `psql "$POSTGRES_ADMIN_URL"`, and create two separate roles and an empty database. The role and database names below are examples. Choose fresh names if they already exist. Replace each password placeholder with a different random password and
keep both outside version control.

```sql
CREATE ROLE osedocsign_migrator LOGIN NOSUPERUSER BYPASSRLS PASSWORD 'migration-password-placeholder';
CREATE ROLE osedocsign LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'service-password-placeholder';
CREATE DATABASE osedocsign OWNER osedocsign_migrator;
```

Edit `.env`. Set `DATABASE_URL` and `ADMIN_DATABASE_URL` to the two connections
(for example `postgres://osedocsign:password@127.0.0.1:5432/osedocsign`).
Use the migration role for ADMIN_DATABASE_URL and the restricted service role for DATABASE_URL, with the actual PostgreSQL port. URL-encode passwords. Generate each key independently with `openssl rand -base64 32` and set the outputs as `LINK_KEY`, `WEBHOOK_ENCRYPTION_KEY` and `PROOF_SIGNING_KEY` (generate three independent keys). Keep the default
`BASE_URL=http://localhost:3000` and the loopback SMTP host and port for the mail catcher.
Set `SMTP_FROM` to a valid email address. Leave both SMTP login settings empty for the local trial.

```sh
node --env-file=.env dist/index.js migrate
```

Save the migration connection in a separate private file called `.env.admin`, with the single line `ADMIN_DATABASE_URL=...`. Clear the ADMIN_DATABASE_URL value in .env after migration, then start the service:

```sh
node --env-file=.env dist/index.js serve
```

In another terminal in the same project directory:

```sh
curl --fail http://localhost:3000/readyz
account_id=$(node --env-file=.env dist/index.js create-account "Test account")
key_result=$(node --env-file=.env dist/index.js create-key "$account_id" "Test key" documents:write,documents:read,requests:write,requests:read,webhooks:manage)
API_KEY=$(printf '%s' "$key_result" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).plaintext)')
unset key_result
export API_KEY
node examples/outside-client/compose-demo.mjs
```

The demo runs the two-person signing workflow and writes all four verified PDFs, the proof, public keys, request metadata and evidence to `dist/demo/`. It uses only HTTP, Node and the local mail catcher's API. Never automate a real person's consent in this way.

To send your own disposable sample and use the hosted signing page, run `node examples/outside-client/send.mjs dist/demo/original.pdf signer@example.com` and open the invitation at http://localhost:8025.

You can repeat the file verification from Python 3 (standard library only):

```sh
request_id=$(node -p 'require("./dist/demo/request.json").id')
mkdir -p dist/python-demo
(cd dist/python-demo && python3 ../../examples/outside-client/download.py "$request_id")
```

Use the same account's key. The example retrieves the request, streams the four PDFs and proof into temporary files, compares each SHA-256 with the request record and renames each file only after verification.

For the optional hosted-browser journey, install Chromium or Chrome and point CHROME_EXECUTABLE to its executable, then run the current test with the same API key and local mail catcher:

```sh
BASE_URL=http://localhost:3000 CHROME_EXECUTABLE=/path/to/chrome node examples/outside-client/browser-joined.mjs
```

The additional browser-test.mjs journey checks exact PDF mark positions, reading progress, drafts, keyboard and mouse placement, narrow layouts, signer separation and link replacement. If no API_KEY is supplied it creates a disposable account and key in the Compose trial.

### Configuration and shutdown

| Setting | Required or default |
|---|---|
| `DATABASE_URL` | Required application-role PostgreSQL URL with explicit role and database name |
| `ADMIN_DATABASE_URL` | Required for `migrate` and operator deletion |
| `BASE_URL` | Required public HTTPS origin; loopback HTTP allowed |
| `LINK_KEY`, `WEBHOOK_ENCRYPTION_KEY` | Required distinct random 32-byte base64 keys |
| `SMTP_HOST`, `SMTP_FROM` | Required hostname/IP and sender email address |
| `SMTP_PORT` | 587; 1025 in the local .env example |
| `SMTP_USER`, `SMTP_PASSWORD` | Both empty or both supplied |
| `TRUST_PROXY` | Explicitly false or number of trusted proxy hops for HTTPS; false by default for localhost |
| `OFFICE_FRAME_ORIGINS` | Empty; exact https addresses of the software that may show the office screens, separated by commas |
| `LISTEN_HOST` | 127.0.0.1; containers may require 0.0.0.0 |
| `PROOF_SIGNING_KEY` | Required independent random 32-byte Ed25519 seed in base64 |
| `PDF_SIGNING_CERTIFICATE` | Empty; PEM file with the signing certificate and its chain, in base64. The finished PDFs then get a [digital signature](docs/operators.md#a-digital-signature-inside-the-finished-pdfs) |
| `PDF_SIGNING_KEY` | Its private key, as a PEM file without a password, in base64 |
| `PDF_SIGNING_URL`, `PDF_SIGNING_TOKEN` | Instead of the key: address and secret of your own adapter to an outside signer |
| `PDF_TIMESTAMP_URL` | Empty; RFC 3161 timestamp server for that signature |
| `PROOF_RETIRED_PUBLIC_KEYS` | Comma-separated raw public keys in base64url; keep keys for existing proofs |
| `PROOF_COMPROMISED_PUBLIC_KEYS` | JSON array of objects with `publicKey` (raw base64url) and `compromisedAt` (UTC timestamp); defaults to `[]` |
| `DATABASE_ALLOW_INSECURE` | false; true explicitly permits remote `sslmode=disable` or `sslmode=no-verify` |
| `PORT` | 3000 |
| `ACCOUNT_STORAGE_MB` | 5120 MiB; zero disables the limit |
| `SIGNING_LANGUAGES` | Empty; languages that people who sign can choose besides English, separated by commas, for example `pl,ro`. See [Languages](#languages) |
| `ACCOUNT_EMAILS_PER_DAY` | 1000 invitation emails per account per UTC day; zero prevents sending invitations. Reminders use at most half of it |

Invalid required settings fail at startup. Remote SMTP uses TLS with certificate verification (implicit TLS on port 465, STARTTLS otherwise). An unreachable, empty or outdated database fails
startup too. DATABASE_URL diagnostics distinguish an unreachable database, refused sign-in, missing initial setup and an older schema. For missing or older schemas, run the migration with the admin role. SMTP
connectivity and credentials are checked when the worker sends mail. Confirm delivery
with harmless test data before sending real invitations.

Press Ctrl+C or send SIGTERM to stop the direct service. Allow up to 35 seconds for
shutdown; the service stops accepting new connections and gives active HTTP work and
workers up to 30 seconds to drain before closing connections. The worker allows running jobs up to 20 seconds to drain and releases unfinished claims when possible. A claim stranded by a crash becomes eligible again after its lease expires (10 minutes from the last renewal). Compose allows 40 seconds for stopping
the app; use `docker stop --time 40` for a manually run container.

## HTTP API

Fetch `GET /openapi.json` from a running service for the schemas, status codes and
webhook format. API requests use `Authorization: Bearer <API key>`. Link requests
use the invitation or placement token in the same header, taken from the URL's
`#t=` fragment. Keep API keys, link URLs and webhook secrets private.

A key normally belongs to one account and works only there. Software with many customers can use one key for
all of them: a key with the scope `accounts:manage` makes an account for each customer with
`PUT /v1/accounts/{accountReference}`, under the software's own id for that customer. Every other call with such
a key has to name the customer in the header `X-Signing-Account`, and is refused without it. Accounts of different
customers stay apart, and another product cannot reach them even if it uses the same ids.

The following are the machine endpoints. Braces mark path parameters.

| Method and path | Key scope or caller |
|---|---|
| `POST /v1/documents` | documents:write |
| `GET /v1/documents/{documentId}` | documents:read |
| `POST /v1/signature-requests` | requests:write |
| `GET /v1/signature-requests` | requests:read |
| `GET /v1/signature-requests/{requestId}` | requests:read |
| `PUT /v1/signature-requests/{requestId}/placement` | requests:write |
| `POST /v1/signature-requests/{requestId}/placement-session` | requests:write |
| `POST /v1/signature-requests/{requestId}/send` | requests:write |
| `POST /v1/signature-requests/{requestId}/resend` | requests:write |
| `PUT /v1/signature-requests/{requestId}/reminders` | requests:write |
| `POST /v1/signature-requests/{requestId}/void` | requests:write |
| `GET /v1/signature-requests/{requestId}/evidence` | requests:read |
| `GET /v1/signature-requests/{requestId}/files/{file}` | requests:read |
| `POST /v1/signature-requests/from-template` | requests:write |
| `POST /v1/templates` | templates:write |
| `GET /v1/templates` | templates:read |
| `GET /v1/templates/{templateId}` | templates:read |
| `POST /v1/templates/{templateId}/versions` | templates:write |
| `POST /v1/templates/{templateId}/archive` | templates:write |
| `POST /v1/templates/{templateId}/restore` | templates:write |
| `PUT /v1/accounts/{accountReference}` | accounts:manage |
| `GET /v1/account/language` | look:manage |
| `PUT /v1/account/language` | look:manage |
| `GET /v1/account/look` | look:manage |
| `PUT /v1/account/look` | look:manage |
| `PUT /v1/account/look/logo` | look:manage |
| `DELETE /v1/account/look/logo` | look:manage |
| `POST /v1/office-sessions` | sessions:create, and documents:write to open a PDF of your own |
| `POST /v1/office-sessions/confirm` | sessions:create |
| `POST /v1/office-sessions/end` | sessions:create |
| `POST /v1/webhook-endpoints` | webhooks:manage |
| `GET /v1/webhook-endpoints` | webhooks:manage |
| `DELETE /v1/webhook-endpoints/{endpointId}` | webhooks:manage |
| `POST /v1/webhook-endpoints/{endpointId}/rotate-secret` | webhooks:manage |
| `GET /link/sign/{requestId}/outcome` | newest signing link (outcome only) |
| `GET /link/sign/{requestId}/logo` | newest signing link (the sender's logo only) |
| `GET /link/sign/{requestId}` | signing link |
| `GET /link/sign/{requestId}/document` | signing link |
| `PUT /link/sign/{requestId}/language` | signing link (stores the language that the signer chose) |
| `POST /link/sign/{requestId}/answers` | signing link |
| `POST /link/sign/{requestId}` | signing link |
| `POST /link/sign/{requestId}/decline` | signing link |
| `GET /link/place/{requestId}/logo` | placement link |
| `GET /link/place/{requestId}` | placement link |
| `GET /link/place/{requestId}/document` | placement link |
| `PUT /link/place/{requestId}` | placement link |
| `POST /link/place/{requestId}/keep` | placement link |
| `GET /link/files/{requestId}/logo` | signed files link |
| `GET /link/files/{requestId}` | signed files link |
| `GET /link/files/{requestId}/{file}` | signed files link |
| `GET /.well-known/esign-proof-keys.json` | public proof keys |
| `GET /healthz` | public liveness |
| `GET /readyz` | public database readiness |
| `GET /openapi.json` | public API description |

### Reminders

People forget. With `remindEveryDays` (1 to 30) when you make a request, everybody whose turn it is and who has not signed gets
the invitation again every so many days, with "Reminder:" in front, the same link and the date until which it can be signed.
Without the field nobody is reminded. The office screens suggest every 3 days for a document that somebody makes by hand.

- Each person gets at most 5 for a request, counted from their own invitation. None goes out in the last 12 hours before the end, or after somebody signed or declined, or after the request was cancelled.
- `PUT /v1/signature-requests/{requestId}/reminders` with `{ "everyDays": 3 }` starts or changes them, for a draft or a request in progress, and `{ "everyDays": null }` stops them. A change counts from that moment. The same value again changes nothing.
- The request then has `reminders`: `everyDays`, how many were `sent` to all people together, and `nextAt`, the next one that is planned. `undelivered` is the number of people who get no more because too many tries to send them one failed; earlier ones may have arrived. `reminders` is `null` after you stopped them. A request that never had reminders does not have the field.
- A resend makes new links and starts the days again, but not the 5. A reminder never makes a new link.
- When the service was off, a reminder that is late is sent once, and the next one is counted from then.
- Reminders use at most half of the account's daily email allowance, so the other half is always there for invitations. A reminder waits until the next day begins (midnight UTC) when that half or the whole allowance is used up, or when its address already got 16 emails on that day. The log then has `reminder_waits_for_email_allowance`. When the mail server refuses one, it is tried again a day later, and after further failures at the usual interval.
- A reminder that the mail server accepted is in the evidence and on the certificate. It can be missing there when somebody sent new links, cancelled, signed last or declined at the moment it was on its way, or when the service stopped at that moment. What is recorded did happen. There is no webhook for it.
- A mail server can send an email and still fail to say so, or the service can stop at that moment. So each person is tried at most 6 times in total, and never twice on one day.

### Languages

People who sign can read the page and the emails in another language than English, when the operator has switched it on with
`SIGNING_LANGUAGES`. Without that setting nothing changes. The document, its title, your message and your questions are never translated.

There are two languages so far, Polish (`pl`) and Romanian (`ro`), both as **drafts that nobody has confirmed**. On a real address the service does not use a draft:
it writes `signing_language_not_confirmed` to its log and goes on in English. With `BASE_URL` on your own computer a draft can be tried, and every page says that it
is one. [Translating for people who sign](docs/translating.md) says how a language is corrected, confirmed or added.

- `signers[].language` when a request is made, for example `"language":"pl"`. With a template, it stands with the person in `people` or `extraPeople`.
- `PUT /v1/account/language` with `{"language":"pl"}` sets it for every new request that does not say another one. The key needs the scope `look:manage`. `GET /v1/account/language` also lists the languages that are switched on. `en-GB` is English.
- The signer has the last word and can choose another language on the page. Requests show the one that is in use as `signers[].language`, and nothing for English.
- A language that is not switched on is refused. When the operator switches one off, its signers see English from then on.
- The person signs the statement in the language of the page. The evidence and the certificate have exactly those words and, marked as not shown, the English ones that they were translated from. The certificate itself is in English.
- The office screens are in English, and a person there cannot choose a language for a signer yet. The language of the account counts there too.

### Logo and colour

An account can have a logo and one colour. People see them on every page for signing, placing boxes and downloading the
finished files, in the office screens and in the emails. The key needs the scope `look:manage`:

```sh
curl -X PUT https://signing.example.com/v1/account/look \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" -d '{"accentColor":"#174a80"}'
curl -X PUT https://signing.example.com/v1/account/look/logo \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: image/png" --data-binary @logo.png
```

- The logo is a PNG of at most 200 kB and 600 by 200 pixels. The service makes a new picture of it and keeps only that one.
- Transparent parts are filled with white, or with a dark colour when the logo is easier to see on that. The same picture is used on light and dark screens.
- Every colour can be used. Buttons have exactly that colour, with black or white letters. Links and lines get a darker or lighter tone of it where it would be hard to read.
- The logo stands next to the name of the sender and never replaces it. Warnings, mistakes and the words that people agree to look the same for everybody, and the finished PDF and its certificate never have the logo.
- `GET /v1/account/look` also says when the logo or the colour was last changed, and with which key.
- A page or an email without its logo still works. An email that could not be delivered at the first try goes without it. Whoever sees a page sees only the logo of the account that sent it.
- `{"accentColor":null}` takes the colour away, and `DELETE /v1/account/look/logo` the logo.

### Templates

A template is a PDF that was set up once: the roles, for example landlord and tenant, the order in which they sign, the
boxes for each role, and a title, a message and a number of days to start from. People can make templates in the office
screens, and software can make them with the scope `templates:write`:

```json
{ "reference": "lease", "name": "Lease", "documentId": "doc_…", "title": "Lease agreement",
  "roles": [{ "key": "landlord", "label": "Landlord", "order": 1 }, { "key": "tenant", "label": "Tenant", "order": 2 }],
  "placement": { "mode": "fields", "fields": [
    { "signer": "landlord", "type": "signature", "page": 1, "x": 40, "y": 600, "width": 160, "height": 50 },
    { "signer": "tenant", "type": "signature", "page": 1, "x": 300, "y": 600, "width": 160, "height": 50 }] } }
```

To send it, call `POST /v1/signature-requests/from-template` with a key that has `requests:write`:

```json
{ "template": { "reference": "lease" }, "senderName": "Example Ltd",
  "people": [{ "role": "landlord", "name": "Ada Example", "email": "ada@example.com" }, { "role": "tenant", "name": "Ben Example", "email": "ben@example.com" }],
  "senderConfirmation": { "version": "…", "accepted": true, "confirmedBy": "Ann Example" } }
```

- Every role needs exactly one person. With `send: false` the result is a draft like any other. The sender confirmation is needed each time; a template never stores it.
- `title`, `message`, `expiresInDays` and `remindEveryDays` come from the template unless you give others. `"remindEveryDays": null` reminds nobody, whatever the template says.
- The boxes are only for the roles. To add `extraPeople` to a template with boxes, also set `signaturePage: true`. All boxes are then left out and everybody signs on a page added at the end.
- `reference` is your own name for the template. It is unique in the account and can never be changed. When one key serves many customers, each customer has templates of their own, and the same reference can name one in each.
- A change makes a new version with `POST /v1/templates/{templateId}/versions`. Send the version you changed as `baseVersion`; the answer is `template_changed` if somebody else saved in the meantime. Versions are permanent, and the request, its evidence and the certificate name the one that was used.
- A new version does not withdraw an earlier one: software, and somebody who already has the template open, can still use that version by its number. To stop all versions, put the template away.
- The PDF, title, message and blanks of every version are kept for good. Do not put personal details in them. What is filled in later is never kept in a template.
- A template is put away and taken back, never deleted. While it is put away, nobody can use or change it. An account can have 200 templates, with the ones that were put away.

#### Blanks

A blank is a place in the PDF of a template that gets its text for each document, for example an address or a rent. Give
the version of a template `blanks`, and everybody who uses it gives the `values`:

```json
"blanks": [
  { "key": "address", "label": "Address of the flat", "kind": "text", "boxes": [{ "page": 1, "x": 140, "y": 86, "width": 300, "height": 18 }] },
  { "key": "rent", "label": "Rent each month", "kind": "money", "symbol": "£", "boxes": [{ "page": 1, "x": 140, "y": 166, "width": 200, "height": 18 }] }]
```

```json
"values": { "address": "4 Main Street", "rent": "1250.50" }
```

- The service prints the texts on a new PDF. That one is what people read and sign, and all hashes, the proof and the certificate are about it. The PDF of the template is never changed.
- `kind` is `text` for one line, `lines` for more, `date` or `money`. A date is given as `2027-01-31` and printed as 31 January 2027. An amount is given as `1250.50` and printed as £1,250.50.
- A blank is `required` unless you say `false`. Its text is printed in every one of its boxes, at exactly its `size` in points (6 to 24, normally 11). One line stands just above the bottom of its box, so put that on the dotted line.
- A text that is missing, wrong or too long is refused with the path `values.<key>`, and nothing is saved. Nothing is ever shortened or printed smaller. All texts together can have 10,000 characters, and everything that is printed 100,000, counted in every place.
- Letters that the font does not have are printed as their code, as in names. `warnings` in the answer says which. Software that sends at once sees this only afterwards: use `send: false` to look first.
- A box may cover dots and underscores, but a version is refused when a box covers words. The service cannot read words in a picture, such as a scan, and it lets a line pass that has both dots and words in it. Look at the first document yourself.
- The request and its evidence keep the texts, and the certificate prints them. The template never does. In the office screens a correction fills the form in again, in the version that the draft was made from.

### A button on a record of your software

`POST /v1/office-sessions` takes an optional `start`, which names one document: a template with what your record knows, or a
PDF that your software uploaded before. The office screens then open with that document ready to check and send, or with the
form filled in when something is missing. Nothing is sent before a person confirms it.
[Connect your software](docs/connect.md#a-button-on-your-own-record) explains it with samples.

### What signers fill in

Besides signing, people can be asked for a tick, a text, a date, an amount or their initials. That needs exact boxes, so it
works with `"mode": "fields"`, in a request, in a template and in the `start` of an office session:

```json
"placement": {
  "mode": "fields",
  "fields": [
    { "signer": "tenant", "type": "signature", "page": 3, "x": 60, "y": 600, "width": 220, "height": 50 },
    { "signer": "tenant", "type": "initials", "page": 1, "x": 500, "y": 780, "width": 60, "height": 20 }
  ],
  "inputs": [
    { "signer": "tenant", "key": "pets", "label": "Which pets do you have?", "kind": "text", "required": false, "maxLength": 60,
      "boxes": [{ "page": 2, "x": 60, "y": 300, "width": 300, "height": 20 }] },
    { "signer": "tenant", "key": "keys", "label": "I received two keys", "kind": "checkbox",
      "boxes": [{ "page": 2, "x": 60, "y": 340, "width": 14, "height": 14 }] }
  ]
}
```

- `kind` is `text`, `lines`, `date`, `money` or `checkbox`. `size` and `symbol` work as in a blank. An input is `required` unless you say `false`; a required checkbox has to be ticked.
- `key` is your own name for the answer. It has to be different from the other keys of the same signer. The same answer stands in every one of its boxes.
- `maxLength` is the longest text, normally 200 and for `lines` 1000. It counts UTF-16 units of the text in the form NFC, like `text.normalize('NFC').length` in JavaScript: 王 counts 1 and 😀 counts 2. A request is refused when the longest answers of all signers together could print more than 100,000 letters, counted in every place and with 8 for a letter without a picture. So nobody can use up the room of somebody who signs later.
- There can be 50 inputs with 100 boxes, in a template together with its blanks. Initials are 1 to 5 letters, typed once for all boxes of that signer.
- The signer sees on the page exactly what will be printed, before signing. What does not fit is refused then, and the message names the box.
- Every signer and the sender get the finished PDF and the certificate with all answers. Somebody who signs later sees what was filled in before. People with the same `order` do not see each other's answers while they sign.
- `signers[].answers` has the answers by key after somebody signed: a text, `true` or `false`, and `""` for what was left empty. They are only in `GET /v1/signature-requests/{requestId}` and, with the initials, in the evidence. Lists, webhooks and emails never have them, so read the request after `request.signer_signed`.
- A template that asks for something can only be used with its own roles, and not with `signaturePage: true`.
- An own signing page shows `inputs`, `initials`, `otherInputs` and `earlierLines` of the signing view, asks `POST /link/sign/{requestId}/answers` for the printed lines when a field is left, and sends `answers`, `initials` and `earlierAnswersSha256` with the signature.

The newest signing link can retrieve its recorded outcome even after signing or request termination at `/link/sign/{requestId}/outcome`. Replaced links and deleted requests cannot use it. A placement save includes the view’s `revision`; reload and review the latest boxes after `placement_changed`. Signature submission includes `printedDate` from the signing view. On `date_changed`, obtain the signing view again and review the new printed date before signing. The hosted page refreshes the date and asks the signer to check it and press **Sign document** again.

HTTP HEAD requests to link routes are refused without recording evidence. Use the listed GET operations for link access.

The hosted browser pages are `/sign/{requestId}`, `/place/{requestId}`, `/files/{requestId}` and `/office`. Their
HTML, the `/office/` addresses the office screens call and static assets under `/assets/` are for the hosted UI, not machine endpoints.

Upload PDF bytes with Content-Type application/pdf and an optional `filename`
query parameter. Uploading, creating a signature request, and creating or changing a template all require an
`Idempotency-Key` header (1–200 printable ASCII characters, excluding spaces).
Reuse the same idempotency key and body on retry. Keys are account-scoped and completed records are retained for roughly 30 days. The example client generates a fresh key by default. Supply your own key if the same upload or creation may need to be retried. Other mutations use JSON only where the
OpenAPI request body is specified. Webhook secret rotation normally retains a readable previous secret for 24 hours. An optional JSON body with `revokePrevious: true` revokes it immediately. List requests accept `status`, `limit` (1–100,
default 25) and the previous page's `nextCursor` as `cursor`. Keep the same account and status filter; the cursor still works if the record at the page boundary is deleted.

Show the exact sender confirmation from OpenAPI and collect acceptance before
creating a real request. For a signing-link integration, retrieve the consent
statement and displayed document hash from the link API, show the complete hashed PDF
and statement, and submit only the actual signer's deliberate consent and mark. If the typed name differs, show the returned `nameDifferenceStatement` and obtain explicit acceptance of it before submitting.
Downloads accept `original`, `presented`, `sealed`, `certificate` and `proof`. The last three become available on completion. Proof is JSON. Compare each SHA-256 with `hashes` in the
request record, and retain the files and evidence together. A request moves from `draft` to `in_progress` to `completing` and `completed`, or ends as `declined`, `voided` or `expired`. A permanently failed finalisation remains `completing` with `problem: "completion_failed"` until operator action. The signing outcome includes `completionFailed: true` in this state and after an operator ends a failed completion (`voided`). The signing page explains that the signed PDF could not be produced and directs signers to the sender without asking them to sign again. Successful completion after a retry clears the problem and the flag. An ordinary cancellation, including one with a similar reason, has `completionFailed: false` and is reported as a cancellation.

API errors contain `error.code`, `error.message`, a request ID and optional validation issues. Capacity and temporary service failures return `unavailable` (503) with `Retry-After: 5`; email allowance or resend limits return `email_limit` (429) with `Retry-After: 60`. A daily allowance may require waiting until the next UTC day. Malformed or excessive HTTP connections can be refused before the API handles a request.

### Webhooks

The local mail trial needs no public network endpoint. Real webhook delivery
requires a public HTTPS receiver with a trusted certificate. The included
`examples/outside-client/webhook-receiver.mjs` is a local example listening on
127.0.0.1:8787/webhook; put your own HTTPS reverse proxy in front of it for a
disposable external test. Do not forward internal addresses as webhook targets.

With an API key containing webhooks:manage, set `WEBHOOK_URL` to your own
public receiver and register it before creating the test request:

```sh
export WEBHOOK_URL='https://receiver.example.com/webhook' # Replace with your public HTTPS receiver.
endpoint=$(curl --fail --silent -X POST http://localhost:3000/v1/webhook-endpoints \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d "$(node -e 'console.log(JSON.stringify({url:process.env.WEBHOOK_URL,events:["request.sent","request.signer_signed","request.completed"]}))')")
endpoint_id=$(printf '%s' "$endpoint" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).id)')
WEBHOOK_SECRET=$(printf '%s' "$endpoint" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).secret)')
unset endpoint
export WEBHOOK_SECRET
node examples/outside-client/webhook-receiver.mjs
```

Replace WEBHOOK_URL with your own public HTTPS receiver first. The secret is returned only on creation or rotation. Start the receiver, then run `node examples/outside-client/compose-demo.mjs` in another terminal with the same account’s `API_KEY` exported and the local mail catcher running. The receiver verifies the exact raw
body using HMAC-SHA256 and prints accepted event IDs and types. Details and
required headers are in the OpenAPI webhooks section. Webhook receivers have the remainder of the 10-second delivery budget to return any final HTTP 2xx status, which counts as success, and the same event may arrive more than once with the same webhook-id. Verify timestamps and signatures, acknowledge after processing or durable acceptance, deduplicate persistently by event.id, and use the API to reconcile current state because deliveries can arrive out of order. The example uses in-memory deduplication for testing only.

Localhost is intentionally refused as a webhook destination. To exercise the signed receiver locally without a public HTTPS endpoint, use the isolated integration test described in [Operator procedures](docs/operators.md#local-webhook-verification).

## Failed jobs

The service logs a `job_failed` message with the job ID, kind and safe error details when
the retry limit is reached. On the local trial, inspect these messages with:

```sh
docker compose logs app | grep job_failed
```

After fixing the cause, make all permanently failed jobs due again:

```sh
docker compose exec app node dist/index.js retry-failed
```

The command prints the number of jobs made due. The worker processes them normally. Ordinary jobs have up to eight execution tries and webhook deliveries up to ten. For direct Node deployments use `node --env-file=.env dist/index.js retry-failed`. Failed webhook deliveries are visible to the operator through logs only. The sender has no delivery-failure screen or API listing.

The `create-key` command accepts an optional expiry date after the scopes (YYYY-MM-DD). The key expires at midnight UTC at the start of that date. See [Operator procedures](docs/operators.md) for every command, key rotation, deletion, backups, restoration and upgrades.

## Limits

- Typed signatures support Latin, Greek and Cyrillic letters, with supported common punctuation and precomposed accents in the bundled font. Other scripts, unsupported characters and combining marks without precomposed glyphs require drawing a signature. Names written in scripts without an available font are printed as character codes.
- On completion the service queues an email for each named signer with a private link to the signed files, certificate and proof and both final file hashes. Mail acceptance does not establish receipt. For requests that end without completion, notices go only to people whose invitation was sent or may have been sent, except the person who declined. Completed-file links expire 90 days after completion. The service checks their expiry before sending the notice and an expired link is replaced by instructions to ask the sender for a copy.
- The office screens have no sign-in of their own, and there are no screens for operators. Operators use the command line.
- Simple electronic signatures and evidence records. The sender must confirm that each document
  can legally be signed this way. The service gives no legal advice or identity verification.
- PDFs must be readable, no more than 20 MiB and at most 200 pages. Adobe usage rights alone are accepted and removed from the presented copy. Filled forms and notes become plain page content; attachments and form fields are not kept in the signed copy. PDF inspection checks stored field values against the available appearance text before making the presented copy. It refuses a filled field when it cannot establish that the text is completely visible, and a list when its highlighted entries cannot be matched with the stored selection. It cannot reliably detect text obscured by later drawing operations, text in the same colour as its background or hidden by a mask, or glyph shapes when a font's character map is misleading. Review the presented PDF before sending it to signers.
- Drawn signatures must contain a visible mark with sufficient ink and span. A tap is insufficient.
- If a signer's browser cannot display a page completely, the signing page blocks signing and asks the signer to contact the sender. Extracted text too small to read at the current zoom is written in full below the page. Text extraction does not read scanned images.
- Requests support up to 20 signers and 200 fields. Signers with the same order may sign concurrently; later orders wait. Expiry is 1–90 days after sending (default 14). Signature boxes must be between 60 × 18 and 300 × 120 points, and name and date boxes between 40 × 10 and 300 × 40 points. Text must fit legibly at six points or larger. Boxes cannot overlap, but edges may touch.
- SMTP and webhook delivery may be repeated after a retry. Webhook consumers must verify signatures
  and deduplicate by event ID. Deliveries may arrive out of order. Keep the computer’s clock synchronised, because backwards clock adjustments preserve evidence order and may affect recorded signing dates. If the webhook encryption key is lost, replace it and rotate each endpoint’s secret with `revokePrevious: true`. Distribute the new secret securely. An already initiated webhook HTTP request cannot be recalled.
- A JSON body can have at most 256 kB and 5,000 values, in UTF-8. Submitting a signature takes 1.1 MB because of the drawing. The largest request that the other limits allow fits. Send a very large body without indentation, because spaces and line breaks count too.
- Webhook targets must be public HTTPS addresses, with at most 20 endpoints per account.
- `GET /openapi.json` allows 60 calls per minute for each address. Send back its `ETag` in `If-None-Match` to ask only whether it changed.
- Per minute, API authentication allows 3000 calls per address, 120 per key and 30 failed key checks per address. A product's key (`accounts:manage`) may make 120 calls for each customer and 600 in total, and have five uploads at a time. Confirming office sessions has limits of its own: 600 calls for each customer and 1200 for a key. Link routes allow 120 calls per address and 60 per address and request pair. Logos do not count there and have a limit of their own of 120 per address. IPv6 addresses are grouped by /64.
- In the office screens each session may make 240 calls per minute, and refused attempts are limited to 1200 per address. Each person may upload one file at a time, download three, and have eight answers on the way. At most two of an account's three upload places and six of the service's eight go to the office screens, so software with an API key always finds a place; the screens wait their turn. An upload there has five minutes, and ends after 20 seconds without data. The storage and email allowances are shared by everybody in the account.
- Invitations, resends and reminders count against daily email allowances (default 1000 per account, 20 per recipient), reset on the UTC date. Wait at least 60 seconds before resending.
- Uploads allow 8 in progress per service and 3 per account. Busy uploads and downloads return HTTP 503 with `Retry-After`.
- Stored files are never deleted automatically. Operators must monitor disk space and are responsible for database backups, secure deployment, data retention and privacy.
- The service keeps both the exact uploaded file and a clean presented PDF (up to 25 MiB). The uploaded file hash identifies the exact input bytes. The presented hash identifies the PDF made available for download to signers and the bytes used as the basis for sealing. The certificate records both hashes and the sealed-file hash. The service records release of the complete verified document for download immediately before yielding its last piece. This does not show that the signer received or read it.

### Upload refusals

The API returns a stable error code with a message explaining what to do.

| Code | Action |
|---|---|
| `unsupported_media_type` | Send a PDF using the application/pdf content type. |
| `document_unreadable` | Open the document in a PDF reader and export or print a new PDF. |
| `unavailable` | Retry after the Retry-After interval. If it persists, ask the operator to investigate service capacity or PDF worker failures. |
| `document_encrypted` | With permission, remove password protection and upload the unlocked PDF. |
| `document_already_signed` | Upload an unsigned original. |
| `document_too_many_pages` | Split the document into PDFs of at most 200 pages. |
| `document_page_too_large` | Resize each page to at most 5000 points on each side. |
| `document_too_large` | Reduce the size or split the document. Uploads are limited to 20 MiB and presented files to 25 MiB. |
| `document_active_content` | Print interactive XFA forms or PDFs with scripts to a new PDF. |
| `document_hidden_content` | Print a PDF with hidden or environment-dependent layers to a new PDF. |
| `document_incomplete_appearance` | Print a form with values or notes lacking a usable stored appearance to a new PDF. |
| `storage_limit` | Ask the operator to increase the account storage allowance. |

### Account storage

`ACCOUNT_STORAGE_MB` defaults to 5120 MiB per account. Set it to zero to disable the limit.
Uploads, request creation and sending a draft return HTTP 507 (`storage_limit`) if stored files and reservations would exceed the allowance. Each sent, unfinished request reserves its presented document size plus 1 MiB and 1.5 MiB per signer for signature images. Draft creation checks for room without reserving it, and sending checks again. With the storage allowance enabled, creation and sending wait up to the normal three-second database lock timeout for an upload holding the account admission lock, then return unavailable. Already sent requests can sign, seal, decline, cancel, resend and download even above the allowance. Downloads use bounded 512 KiB pieces. The API allows 8 simultaneous downloads per account and 32 per service. Signing, placement and signed-files links allow 2 per link, 32 per account and 128 per service. Storage reads have a 20-second time limit; downloads have a 30-second idle limit and a 60-minute total limit.

## Before using this for real contracts

This is an early simple electronic-signature service. Review these gaps in order
of importance for your own use case:

1. Identity assurance and legal suitability. There is no identity check of signers, multi-factor signer authentication, qualified electronic
   signature, witnessing or notarisation. The caller must decide whether simple
   signing is legally sufficient.
2. Independent evidence and long-term validation. The sealed PDF and certificate
   contain recorded evidence and file hashes. There is no independent timestamp
   authority or certificate-based PAdES signature unless you set them, and no externally anchored
   tamper-evident audit log. Preserve the original, presented, sealed, certificate
   and evidence files together and control access to backups.
3. Data retention and privacy operations. There is no automatic deletion of request or document records,
   retention policy, legal hold, per-person export or self-service erasure
   workflow. Operators must arrange these processes and meet applicable
   privacy and retention obligations.
4. Administration and access controls. The service trusts the connected software to say who
   is using the office screens and whether they are a sender or a manager. It has no sign-in,
   user directory or account recovery of its own. Operators provision and revoke scoped API
   keys with the CLI.
5. Production operations. There is no bundled high-availability deployment, monitoring
   dashboard, or independent availability guarantee. The [server script](#put-it-on-a-server) runs one copy
   on one computer, with HTTPS and a daily backup on that same computer. Operators must copy backups to another
   computer, and arrange monitoring, disk capacity and recovery. Without the script they
   must also configure TLS and database backups.
6. Advanced workflows. Templates hold a fixed PDF with roles, signature boxes, blanks that are filled in before sending and boxes that signers fill in. Signers cannot choose one of several answers or attach a file, and there are no parts that come and go or amounts that are worked out. There is no bulk sending, delegation or approval roles. The API caller can resend invitations. Completed signers receive private file links.
7. Language and accessibility. People who sign can have [other languages](#languages) once somebody has confirmed a translation; nobody has yet. The office screens, the page for placing boxes and the certificate are in English only. There is no certified accessibility conformance. Names in scripts without a font are printed as character codes. See the untested environments listed near the top.


### Production deployment example

The [server script](#put-it-on-a-server) does all of this for one server. This example is for a database of your own.

Use `compose.production.example.yaml` with an independently provisioned PostgreSQL 16
database and a real SMTP account. Set `BASE_URL` to a public HTTPS origin and direct
its DNS record at the proxy. The example publishes only Caddy's HTTP and HTTPS
ports; Caddy is the single trusted proxy hop. Keep port 3000 inaccessible to
clients. The service, migration and operator commands default remote PostgreSQL
connections to `sslmode=verify-full`. Configure a trusted database certificate.
Leave `NODE_TLS_REJECT_UNAUTHORIZED` unset or set it to `1`; verified remote
database connections are refused when it is `0`.
Only `DATABASE_ALLOW_INSECURE=true` permits `sslmode=disable` (unencrypted) or
`sslmode=no-verify` (encrypted without server certificate and identity checks);
each command warns at startup when either is used. Restrict these options to
isolated development. Set `ADMIN_DATABASE_URL` separately for migrations and
operator deletion.

Create a private `.env.production` from `.env.example` and fill the settings using the database role instructions above. The database and SMTP addresses must be reachable from inside the container; container `localhost` refers to that container. Supply both SMTP login values, a public `BASE_URL`, fresh keys and a TLS database URL. In a separate private `.env.admin` keep the migration connection. Then build, migrate and start:

```sh
docker compose --env-file .env.production -f compose.production.example.yaml build app
ADMIN_DATABASE_URL=$(node --env-file=.env.admin -p 'process.env.ADMIN_DATABASE_URL')
export ADMIN_DATABASE_URL
docker compose --env-file .env.production -f compose.production.example.yaml run --rm -e ADMIN_DATABASE_URL app migrate
unset ADMIN_DATABASE_URL
docker compose --env-file .env.production -f compose.production.example.yaml up -d app proxy
```

Check `https://YOUR_PUBLIC_HOST/readyz` using your actual hostname and create an account and key in the same manner as the demo. For example:

```sh
account_id=$(docker compose --env-file .env.production -f compose.production.example.yaml exec -T app node dist/index.js create-account "My account")
key_result=$(docker compose --env-file .env.production -f compose.production.example.yaml exec -T app node dist/index.js create-key "$account_id" "Integration key" documents:write,documents:read,requests:write,requests:read,webhooks:manage)
API_KEY=$(printf '%s' "$key_result" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).plaintext)')
unset key_result
export API_KEY
```

Keep it private and set your integration's base URL to the public HTTPS origin. Stop with `docker compose --env-file .env.production -f compose.production.example.yaml down`.

For a disposable local HTTPS trial, use a separate fresh checkout with ports 80, 443 and 8025 free. Install dependencies with `pnpm install --frozen-lockfile`, then run `bash .github/ci/production.sh`. It provisions a test database, local mail catcher and Caddy local certificate, uses that certificate to verify HTTPS, signs a test request through the proxy, verifies the downloaded files, and removes the temporary containers and volumes on exit. Use `jq`, `curl` and `openssl` as well as the demo prerequisites. The local configuration deliberately permits unencrypted database traffic inside the isolated test network. If your Docker installation uses an outbound HTTP proxy, exempt the local service names and loopback addresses from that proxy. Keep certificate verification enabled. Do not use the test configuration for real documents.

One application instance admits up to 512 TCP connections, including up to
384 connections that have yet to deliver their first request headers. For
untrusted peers the latter limit is 64 per peer. Oldest connections awaiting
their first headers are closed at these waiting limits. Trusted proxy peers
are exempt from the per-peer limit. With the hop-count `TRUST_PROXY` setting,
the immediate peer is trusted, so the application port must be inaccessible
except from the configured proxy. Previously used idle connections have their
own keep-alive deadline. Request headers have a 10-second deadline, a 16 KiB
byte limit and a 100-line limit. Receiving the whole request has a 20-minute
deadline, allowing a maximum-size 20 MiB upload at sustained speeds of
approximately 18 KiB/s or faster. The existing per-account and per-operation
limits also apply. The public link routes hold at most 128 unfinished request
bodies, 16 per client address (per /64 network for IPv6), for up to two
minutes each. Further ones are answered with `unavailable`. After a request
has been answered, the rest of its body may still arrive for up to two minutes
at 16 KiB per second or faster. Slower connections are closed.

The Caddy example caps upstream connections at 384 and applies matching header
size, header time and request-body time limits. Its upstream keep-alive is
10 seconds, shorter than the application's 15 seconds. For nginx, set the
upstream `keepalive_timeout` below the application's 15 seconds. For other
load balancers, set the backend idle connection timeout below 15 seconds.
Put a connection-limiting load balancer or firewall in front of the public
proxy, with per-source and aggregate concurrent connection limits sized for
the host. A distributed connection flood can exhaust the proxy itself. Add
instances only after measuring database and memory capacity. These configured
connection limits are ceilings, and do not establish how many signers a host
can serve simultaneously. Bounded Caddy tests exercise concurrent page requests, upstream idle pauses and a 200-signer load trial. Very heavy load and production network capacity remain untested.

Protect the three independent service keys and keep backups of them separately
from the database. Set `BACKUP_DATABASE_URL` in the private `.env.production` to a `postgres://` URL for a separate authorised backup role with access to all account data. Unless `DATABASE_ALLOW_INSECURE=true`, the job always encrypts the connection and checks the certificate and name of the server against the public certificate authorities. Write special characters in the password in their encoded form (`%3F` for a question mark) and do not end the URL with `?` or `&`. Schedule a database backup:

```sh
docker compose --env-file .env.production -f compose.production.example.yaml run --rm backup
```

If a private authority signed the certificate of your database, add `sslrootcert=/database-ca.crt` to the query of that URL and give the job the file: `run --rm -v "$PWD/database-ca.crt:/database-ca.crt:ro" backup`.

Copy the backup volume to encrypted off-site storage, restrict access, and regularly test restoration into a separate database using the [backup and restore procedure](docs/operators.md#backup-and-restore). Retain the Ed25519 public keys when rotating the private proof seed.

### Verify completed files

The API file selector includes `proof`, which returns JSON. Completed signers
can also download `sealed`, `certificate` and `proof` from their private files
link for 90 days. Obtain the current public key list directly from the trusted
service's HTTPS origin at `/.well-known/esign-proof-keys.json` each time you
verify files. Save the response as `keys.json`; for example, replacing the
origin with your known service origin:

```sh
curl --fail --silent --show-error https://example.com/.well-known/esign-proof-keys.json > keys.json
```

An older saved list can still contain a key marked active or retired that has
subsequently been reported compromised. Use the current list, even when checking
old files. For the local disposable demo use `curl --fail --silent --show-error http://localhost:3000/.well-known/esign-proof-keys.json > keys.json`. The first verifier uses only Node’s standard library; the second is the built operator CLI:

```sh
node examples/outside-client/proof.mjs dist/demo/proof.json keys.json dist/demo/sealed.pdf dist/demo/certificate.pdf
node dist/cli/index.js verify dist/demo/sealed.pdf dist/demo/certificate.pdf dist/demo/proof.json keys.json
```

The Ed25519 proof shows that the holder of this service’s proof key signed the
fingerprints of the exact original document, presented PDF, sealed PDF and
certificate together with the completion time recorded
by the service. It does not show when or whether the files were sent to anyone.
It is not the digital signature inside a PDF that Adobe Reader checks. For that one, set a
[certificate for the finished PDFs](docs/operators.md#a-digital-signature-inside-the-finished-pdfs).
The trusted public key is essential to verification. These two commands check the sealed PDF and certificate against the signed hashes. Compare the original and presented PDF hashes with the signed proof payload as well if you retain those files; the demo checks all four.

### Rotate or report a compromised proof key

1. Obtain and retain the old raw `publicKey` from the service key list. Stop all
   instances using the old private seed, and generate a new independent seed
   with `openssl rand -base64 32`. Replace `PROOF_SIGNING_KEY` securely.
2. For an ordinary rotation, put the old public key in
   `PROOF_RETIRED_PUBLIC_KEYS`. If the old key is suspected of being stolen,
   remove it from that setting and put it in `PROOF_COMPROMISED_PUBLIC_KEYS`
   instead. The latter is a JSON array; replace the placeholder with the
   exact old `publicKey` and use the UTC time from which you no longer trust
   the key:

   ```json
   [{"publicKey":"OLD_RAW_BASE64URL_PUBLIC_KEY","compromisedAt":"2026-01-01T12:00:00Z"}]
   ```

3. Restart every instance with the new settings and check the current HTTPS key
   list. The new key must be active, and the compromised key and its reported
   time must be present. The service rejects an active key listed as compromised,
   malformed values and duplicate historical keys.
4. A proof signed with a compromised key can still have matching files and a
   mathematically correct signature, including files apparently signed earlier.
   Someone who stole the key can choose any timestamp in a new proof. The two
   verification commands report the compromise time and exit with code 2 when
   the files and signature match a compromised key. Establish the date and
   origin using other evidence, such as independently retained delivery and
   evidence records. A hash or signature mismatch exits with code 1.

### Operator recovery and deletion

Follow the [operator procedures](docs/operators.md) for link key rotation and reissuing invitations, proof key rotation, webhook secret changes, ending failed finalisation, deleting requests and documents, and testing backups and upgrades. Stop service instances before changing service keys or deleting records.

Stop old service instances and rotate `LINK_KEY` before running `node dist/cli/index.js reissue-links`. Revoked placement sessions require a new placement link. Outcome-only signing links issued under the previous key are revoked as well.

Use `node dist/cli/index.js end-failed ACCOUNT_ID REQUEST_ID REASON` to end a permanently failed finalisation instead of retrying it.

The commands `node dist/cli/index.js delete-request ACCOUNT_ID REQUEST_ID REASON` and `node dist/cli/index.js delete-document ACCOUNT_ID DOCUMENT_ID REASON` require the administrative database connection and typed confirmation of the record ID. Deletion refuses while outcome notices are waiting or failed. Wait for delivery or run `retry-failed`. To override, append `--without-notices`; the command reports how many people may miss an outcome notice before requesting confirmation. Deletion removes request-specific files and records. Documents require their own deletion once no request references them.

Slow email delivery cannot occupy the dedicated finalisation workers.

## Author and licence

Created by Shah L. Released under the [MIT licence](LICENSE), so anyone can use, change and share it.

This is an independent project. It is not made by, connected to or endorsed by Docusign, Inc., whose
name is its own trademark.
