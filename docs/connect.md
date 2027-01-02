# Connect your software

Your users stay in your software. They choose a sidebar item, the signing screens open inside your page,
and they can send documents without another account or password.

Your software signs people in, as it does now. When somebody opens the screens, **your server** asks the
signing service for a link for that person, and your page shows the link in a frame.

There is a [working example](../examples/connect): one small server, one page and one browser file you can copy.

## 1. Set up the signing service

Run one copy of the service for each product ([Running it](../README.md#running-it)), on its own address.
Use an address under the same domain as your software, for example `signing.example.com` for `app.example.com`.

On a server that was [set up with the script](../README.md#put-it-on-a-server) two commands do this step. The second one shows the key;
leave it out if you named your software while installing, because you have its key already:

```sh
sudo osedocsign allow https://app.example.com
sudo osedocsign product "My product"
```

Otherwise do it as follows. Say which address may show the screens. Without this setting no other website can.

```sh
OFFICE_FRAME_ORIGINS=https://app.example.com
```

Make one account and one key for your product:

```sh
node dist/index.js create-account "My product"
node dist/index.js create-key ACCOUNT_ID "My product's server" accounts:manage,sessions:create
```

This key serves all your customers. Each customer gets an account of their own in the signing service, under the
id your software already has for that customer, and everything in an account is kept apart from every other account.
Your server names the customer in the header `X-Signing-Account` on every call. A call without it is refused.

**Never send the key to a browser.** Whoever has it can open the documents of all your customers, so keep it where
you keep your other server secrets, and give it only the scopes it needs. Add `sessions:create_manager` only if you
want to open sessions for managers, who see every document of their company.

Does only one company use your software? Then make the key without `accounts:manage` and leave the header
and the account step below out. The key then works in that one account and nowhere else.

## 2. Ask for a link, on your server

```sh
curl -X POST https://signing.example.com/v1/office-sessions \
  -H "Authorization: Bearer $SIGNING_API_KEY" -H "X-Signing-Account: customer-7" -H "Content-Type: application/json" \
  -d '{"person":{"id":"user-42","name":"Ann Example","email":"ann@example.com"},"role":"sender","metadata":{"project":"17"}}'
```

The answer is `{"url":"https://signing.example.com/office#c=…","expiresAt":"…"}`.

If the answer is 404 `account_unknown`, this customer has no account yet. Make it, then ask for the link again:

```sh
curl -X PUT https://signing.example.com/v1/accounts/customer-7 \
  -H "Authorization: Bearer $SIGNING_API_KEY" -H "Content-Type: application/json" -d '{"name":"Customer Ltd"}'
```

The same call gives the account a new name when the customer changes theirs. Repeating it does no harm, but it is
not needed each time the screens open. The name is shown in the screens and printed on the certificate.

| Field | Meaning |
|---|---|
| `X-Signing-Account` | Your own id for the customer: 1 to 128 letters, numbers and `.` `_` `:` `-`. It must never change and never be given to another customer. |
| `person.id` | Your own number or name for this user, as text (`"42"`, not `42`). It must never change and never be given to somebody else. Documents belong to this id, not to the email address. |
| `person.name`, `person.email` | Recorded with each document this person makes and sends. The email address can be left out or `null`. |
| `role` | `sender` (the normal choice) sees only their own documents and can use the templates of the account. `manager` sees all documents in the account, and makes and changes the templates. |
| `confirmEveryMinutes` | Optional, 5 to 60. The session ends by itself unless your server confirms it within this time. We recommend 15. See [Sessions](#sessions). |
| `start` | Optional. Opens the screens with one document ready to check and send. See [A button on your own record](#a-button-on-your-own-record). |
| `metadata` | Optional. Copied to each document made in this session and returned by the API, so you can match it to your own record. |

Take the customer and the person from your own login, **never** from what the browser sends, and check that they may use the
signing screens. The service believes what your server says. Protect this address like any other action in your
software, so that another website cannot make your user's browser call it. The example refuses requests whose
`Sec-Fetch-Site` header is not `same-origin`; your framework's own protection against forged requests (CSRF) is fine too.

In PHP:

```php
function signing_call(string $method, string $path, array|string $body, array $headers = []): array {
    $pdf = is_string($body);
    $ch = curl_init('https://signing.example.com' . $path);
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 10,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('SIGNING_API_KEY'), 'Content-Type: application/' . ($pdf ? 'pdf' : 'json'), ...$headers],
        CURLOPT_POSTFIELDS => $pdf ? $body : json_encode($body),
    ]);
    $answer = curl_exec($ch);
    return [curl_getinfo($ch, CURLINFO_RESPONSE_CODE), json_decode((string) $answer)];
}

function signing_for($customer, string $path, array|string $body, array $headers = []): ?object {
    $ask = fn () => signing_call('POST', $path, $body, ['X-Signing-Account: ' . $customer->id, ...$headers]);
    [$status, $answer] = $ask();
    if (($answer->error->code ?? null) === 'account_unknown') { // the first time for this customer
        signing_call('PUT', '/v1/accounts/' . rawurlencode($customer->id), ['name' => $customer->name]);
        [$status, $answer] = $ask();
    }
    return $status < 300 ? $answer : null;
}

function signing_link($user, $customer, array $more = []): ?string {
    $answer = signing_for($customer, '/v1/office-sessions',
        ['person' => ['id' => (string) $user->id, 'name' => $user->name, 'email' => $user->email], 'role' => 'sender', ...$more]);
    return $answer?->url;
}
```

In Python:

```python
import json, os, urllib.error, urllib.parse, urllib.request

def signing_call(method, path, body, headers={}):
    pdf = isinstance(body, bytes)
    request = urllib.request.Request(
        "https://signing.example.com" + path, body if pdf else json.dumps(body).encode(), method=method,
        headers={"Authorization": "Bearer " + os.environ["SIGNING_API_KEY"], "Content-Type": "application/pdf" if pdf else "application/json", **headers})
    with urllib.request.urlopen(request, timeout=10) as answer:
        return json.load(answer)

def signing_for(customer, path, body, headers={}):
    headers = {"X-Signing-Account": str(customer.id), **headers}
    try:
        return signing_call("POST", path, body, headers)
    except urllib.error.HTTPError as error:
        if error.code != 404 or json.load(error)["error"]["code"] != "account_unknown":
            raise
    # The first time for this customer.
    signing_call("PUT", "/v1/accounts/" + urllib.parse.quote(str(customer.id), safe=""), {"name": customer.name})
    return signing_call("POST", path, body, headers)

def signing_link(user, customer, **more):
    person = {"id": str(user.id), "name": user.name, "email": user.email}
    return signing_for(customer, "/v1/office-sessions", {"person": person, "role": "sender", **more})["url"]
```

Send the link to your page as JSON with `Cache-Control: no-store`.

## 3. Show the screens, in your page

Copy [`osedocsign-frame.js`](../examples/connect/osedocsign-frame.js) into your software:

```js
import { showSigning } from './osedocsign-frame.js';

const screens = showSigning(document.querySelector('#signing'), async () => {
  const response = await fetch('/signing-link', { method: 'POST' }); // your own server
  if (!response.ok) throw new Error('No link');
  return response.json(); // { url }
});
// When the person leaves the page: screens.close();
```

If you write this part yourself:

- A link works **once** and for one minute. Get a new one each time the screens open. Do not store it, and do not put it in the page when the page is made.
- When a session ends, the frame sends your page the message `{ type: 'osedocsign:session-ended' }`. Check both `event.source` and `event.origin` before you act on it, then say so and offer a button that gets a new link.
- When a document was sent, the frame sends `{ type: 'osedocsign:sent', requestId: 'req_…' }`. Check it in the same way, and see [below](#a-button-on-your-own-record) what it is good for.
- If your page has a Content-Security-Policy, add the signing address **and `blob:`** to `frame-src`, for example
  `frame-src https://signing.example.com blob:`. Without `blob:` the screens open, but Firefox and Safari silently
  refuse to save the finished files. Chrome does not show the problem, so test a download in Firefox too.
- Your own page should not be frameable by others: send `Content-Security-Policy: frame-ancestors 'none'`.

You can also open the link in a new tab instead of a frame. `OFFICE_FRAME_ORIGINS` is not needed then.

## 4. Get the results

Register a [webhook](../README.md#webhooks) for `request.completed` to be told when everybody has signed, then
download the files with a key that has `requests:read`. Webhooks belong to one account: with a product key, register one
for each customer when you make their account, and name the customer in `X-Signing-Account` when you read the files. The request record holds your `metadata`. The evidence
list (`GET /v1/signature-requests/{requestId}/evidence`) names the `person` who made and sent it.

To send documents without anybody using the screens, call the [HTTP API](../README.md#http-api) directly.

## Templates

A document that is sent again and again can be set up once, with the places where people sign. Managers do this in the
screens under **Templates**, or with **Save as template** on a draft. Everybody else then chooses it under **New document**
and only says who signs. What changes from one document to the next, for example an address or a rent, can be a blank in the
template: the sender fills it in on the screen, and it is printed on the PDF. This works without a new key or any change in your software.

Your server can also make the templates, for example when a customer starts using your software. That needs the scopes
`templates:read` and `templates:write`, which no existing key has: make a new key and revoke the old one. Give each template a
`reference`, so that you can name it in the same way for every customer. See [Templates](../README.md#templates).

## A button on your own record

Your software already knows who the tenant is and what the rent is. With a button **Send for signing** on a record, the
screens open with that document finished. The person looks at it, confirms and sends. They type nothing that your software
already knows, and nothing is ever sent without them.

Add `start` when your server asks for the link. It names one document, in one of two ways.

**From a template.** Name the template by its `reference` and give what the record knows. This needs no more scopes than before.

```json
{ "person": { "id": "user-42", "name": "Ann Example" }, "metadata": { "record": "flat-4" },
  "start": { "template": { "reference": "lease" },
             "people": [{ "role": "tenant", "name": "Ben Example", "email": "ben@example.com" }],
             "values": { "address": "4 Main Street", "first_day": "2027-02-01", "rent": "950.00" } } }
```

**A PDF that your software made.** Upload it first with `POST /v1/documents`, and name it. The key also needs the scope
`documents:write`.

```json
{ "person": { "id": "user-42", "name": "Ann Example" }, "metadata": { "record": "order-17" },
  "start": { "documentId": "doc_…", "title": "Order 17",
             "signers": [{ "key": "buyer", "name": "Ben Example", "email": "ben@example.com", "order": 1 }],
             "placement": { "mode": "fields", "fields": [{ "signer": "buyer", "type": "signature", "page": 1, "x": 60, "y": 600, "width": 220, "height": 50 }] } } }
```

| Field of `start` | Meaning |
|---|---|
| `template` | `id` or `reference`. The newest version, unless you name a `version`. |
| `people` | One for each `role`, with `name` and `email`. Leave out what you do not know. Each can have up to 300 characters. |
| `values` | The texts for the blanks, by their key. A date is `2027-01-31`, an amount is `1250.50`. |
| `documentId` | A PDF that your server uploaded, or one that this same person uploaded in the screens. |
| `signers` | Everybody who signs, complete, or nobody at all: then the person says who signs. |
| `placement` | Where they sign, and what they fill in themselves. Without it, a page for the signatures is added at the end. |
| `title`, `message`, `expiresInDays`, `senderName` | Optional, but a PDF needs its `title`. `senderName` is the name of the account when you leave it out. |
| `remindEveryDays` | Reminds people who have not signed every so many days (1 to 30), at most 5 times. Without it, as the template says, and otherwise never. The person sees it before sending and can change it. |

**What happens when something is wrong.** A mistake in your software is refused at once, and `issues` in the answer has the path, for
example `start.values.rent`: a template or PDF that does not exist, a role or blank the template does not have, or a date or
amount in another format. What is missing or does not fit in `people` and `values` is not refused. The form opens with what you gave, and marks
the first place that needs attention.

**Pressing the button again** finds the document that was made before, for the same person, the same `start` and the same
`metadata`. A draft opens again, also after it was corrected. When it was sent, the screens show where it stands and offer to make another one. This
works for 30 days. If anything in `start` or `metadata` is different, or the template has a new version, it is another document.
So put the id of your record in `metadata`, and nothing that changes each time, such as the time of day.

**Your own PDF:** keep the `documentId` with your record and use it again. Most programs write the time into each PDF they make, so a
PDF that is made again is a new document, and pressing the button again would make a second draft.

In Node, the [example](../examples/connect/server.mjs) has both buttons. In PHP, with the functions from above:

```php
function lease_link($user, $customer, $flat): ?string {
    return signing_link($user, $customer, [
        'metadata' => ['record' => (string) $flat->id],
        'start' => [
            'template' => ['reference' => 'lease'],
            'people' => [['role' => 'tenant', 'name' => $flat->tenant_name, 'email' => $flat->tenant_email]],
            'values' => ['address' => $flat->address, 'first_day' => $flat->first_day, 'rent' => $flat->rent],
        ],
    ]);
}

function order_link($user, $customer, $order): ?string {
    if (!$order->signing_document_id) {
        $pdf = order_pdf($order); // your own PDF, as a string
        $document = signing_for($customer, '/v1/documents?filename=order.pdf', $pdf, ['Idempotency-Key: ' . hash('sha256', $pdf)]);
        if (!$document) return null;
        $order->signing_document_id = $document->id;
        $order->save(); // keep it with your record
    }
    return signing_link($user, $customer, [
        'metadata' => ['record' => (string) $order->id],
        'start' => [
            'documentId' => $order->signing_document_id,
            'title' => 'Order ' . $order->id,
            'signers' => [['key' => 'buyer', 'name' => $order->buyer_name, 'email' => $order->buyer_email, 'order' => 1]],
        ],
    ]);
}
```

In Python:

```python
import hashlib

def lease_link(user, customer, flat):
    return signing_link(user, customer, metadata={"record": str(flat.id)}, start={
        "template": {"reference": "lease"},
        "people": [{"role": "tenant", "name": flat.tenant_name, "email": flat.tenant_email}],
        "values": {"address": flat.address, "first_day": flat.first_day, "rent": flat.rent},
    })

def order_link(user, customer, order):
    if not order.signing_document_id:
        pdf = order_pdf(order)  # your own PDF, as bytes
        order.signing_document_id = signing_for(
            customer, "/v1/documents?filename=order.pdf", pdf, {"Idempotency-Key": hashlib.sha256(pdf).hexdigest()})["id"]
        order.save()  # keep it with your record
    return signing_link(user, customer, metadata={"record": str(order.id)}, start={
        "documentId": order.signing_document_id,
        "title": f"Order {order.id}",
        "signers": [{"key": "buyer", "name": order.buyer_name, "email": order.buyer_email, "order": 1}],
    })
```

Check on your server that this person may use this record, and give each button its own address there. In the page, the button
calls `showSigning` with that address. The fourth argument is called when a document was sent:

```js
showSigning(container, () => fetch('/records/17/signing-link', { method: 'POST' }).then(response => response.json()), {}, requestId => {
  note.textContent = 'Sent.';
});
```

That call is only a hint for the person in front of the screen. A browser can be closed too early, and whoever uses it can change what it
says. Your server learns what really happened from the [webhook](#4-get-the-results) or the API, where the request has
your `metadata`. Once your record knows that the document was sent or signed, show that instead of the button.

What you put into `start` waits in the signing service and is erased when the draft is made or the session is ended. From a link that
nobody opened, or a session that was only left open, it is gone after about a day.
It is never in the link and never in a log. The PDF and the draft itself stay, as with every other document.

## Sessions

- A session ends after 30 minutes without use and after 8 hours in any case.
- When somebody signs out of your software, leaves the company or loses access, end their sessions at once:
  `POST /v1/office-sessions/end` with `{"personId":"user-42"}` and the same `X-Signing-Account`. Opening a link in another role does this for the
  earlier role by itself, but until then the old one goes on, so call it as well when you take the manager role away.
- Revoking the key ends every session opened with it, for all customers.
- Does your software have no moment at which it notices that somebody lost access? Then let open screens end by themselves, as below.
- The frame uses no cookies, so it also works where browsers block third-party cookies. It keeps no names,
  documents or passwords in the browser, only the positions of boxes that are not saved yet, until the tab is
  closed. Loading the page again needs a new link, which the browser file above asks for.

### Screens that end by themselves

Ask for the link with `"confirmEveryMinutes": 15`. The open page then asks **your server** every five minutes, your server checks that this
person may still use the screens, and only then confirms it. Without a confirmation the session ends after at most 15 minutes,
and every further call is refused. Blocking the question in the browser therefore only makes it end sooner. What is on the screen at that moment stays readable until the
page is used again, unless your page removes it, as the browser file does.

```js
showSigning(container, getLink, {}, () => {}, { confirmEveryMinutes: 15, keepOpen: () => fetch('/signing-open', { method: 'POST' }) });
```

Behind `/signing-open`, answer 401 or 403 when the person is signed out or lost access: the browser file then removes the screens at once. Otherwise
confirm. Take the person and the role from your login **now**, not from when the link was made: a manager who became a sender is then not confirmed as a manager.
Protect the address like the one for the link.

```js
// Node, with the function `signing` from examples/connect/server.mjs
await signing({ signingUrl, apiKey, customer }, 'POST', '/v1/office-sessions/confirm', { personId: user.id, role: 'sender' });
```

```php
signing_for($customer, '/v1/office-sessions/confirm', ['personId' => (string) $user->id, 'role' => 'sender']);
```

```python
signing_for(customer, "/v1/office-sessions/confirm", {"personId": str(user.id), "role": "sender"})
```

- The answer is `{"confirmed":1}`, the number of open sessions that go on. It is `0` when there is none, and a session that ended never comes back: the person opens the screens again.
- Only sessions that were made with the same key are confirmed. After you change the key, people open the screens once more.
- A computer that was asleep for longer than that also has to open the screens again. Saved documents stay, and so do boxes that were placed but not saved, until the tab is closed.
- Confirmations have a limit of their own: 600 each minute for a customer and 1200 for a key.

## The logo and colour of your customer

Each customer can have a logo and one colour, which their signers see on the pages and in the emails. Give your key the
scope `look:manage` too, and send both from your server whenever they change:

```python
signing_call("PUT", "/v1/account/look", {"accentColor": "#174a80"}, {"X-Signing-Account": str(customer.id)})
```

The logo goes as it is, as a PNG of at most 200 kB and 600 by 200 pixels, with `Content-Type: image/png`, to
`PUT /v1/account/look/logo`. Only send a logo that your customer chose and may use. A picture that cannot be used is
refused with a sentence that you can show them. See [Logo and colour](../README.md#logo-and-colour).

## The language of the people who sign

When the operator has switched on other languages, `PUT /v1/account/language` with `{"language": "pl"}` and the scope `look:manage` sets the one
that all later requests of a customer use. If your software knows the language of each person, say it with `"language": "pl"` beside their name when it makes the request through
the API. The office screens and their `start` do not take a language for one person yet. See [Languages](../README.md#languages).

If your software signs on a page of its own, show the words of `consent` and both `notes` of the signing view, and send its `language` back in `consent` with the `version`. For English there are no notes and no `language`.

## Before you go live

- [ ] The key is only on your server, and each customer has their own `X-Signing-Account`.
- [ ] The customer, person and role come from your login, and a signed-out visitor gets no link.
- [ ] Both your software and the signing service use https.
- [ ] `OFFICE_FRAME_ORIGINS` lists only your own addresses.
- [ ] A finished file can be downloaded from inside your page in Chrome, Firefox and Safari.
- [ ] A "Send for signing" button checks that this person may use this record, and pressing it twice shows one document.
- [ ] Sessions are ended when somebody signs out or loses access, or they end by themselves with `confirmEveryMinutes`.
- [ ] You have read [what is not included](../README.md#not-included-and-not-tested) and tried the whole journey with disposable documents.
