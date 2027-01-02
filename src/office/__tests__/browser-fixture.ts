import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium, firefox, webkit, type Frame, type Page } from 'playwright-core';
import { freePort, integration, until } from '../../__tests__/integration-fixture.js';
import type { Languages } from '../../languages/languages.js';
import { exampleRecord, exampleSoftware, type SignedInUser } from '../../../examples/connect/server.mjs';
import { createClient } from '../../../examples/outside-client/client.mjs';

/** The example in examples/connect as it is, on another address than the service, in a real browser. */
export async function officeBrowser(languages?: Languages) {
  const shots = process.env.OFFICE_SCREENSHOTS;
  const [port, strangerPort] = [await freePort(), await freePort()];
  const f = await integration({ OFFICE_FRAME_ORIGINS: `http://localhost:${port}` }, languages);
  const service = await f.start();
  // One key for the whole product, as the guide says. The person's company gets its account when it is first needed.
  const product = await service.keys.createAccount('Example product');
  const { plaintext: apiKey } = await service.keys.createKey({ accountId: product.id, label: 'Office', expiresAt: null,
    scopes: ['accounts:manage', 'sessions:create', 'sessions:create_manager', 'requests:read', 'templates:read', 'requests:write', 'documents:write', 'templates:write', 'look:manage'] });
  const customer = { id: 'customer-1', name: 'Example Ltd' };
  const client = createClient({ baseUrl: f.config.baseUrl, apiKey, account: customer.id });
  const state = { user: { person: { id: 'ann', name: 'Ann Sender', email: 'ann@example.com' } } as SignedInUser | null, opened: 0, problems: [] as string[] };
  const record = exampleRecord();
  const options = { record, signingUrl: f.config.baseUrl, apiKey, signedInUser: () => state.user && { customer, ...state.user } };
  const servers = [exampleSoftware(options).listen(port, '127.0.0.1'), exampleSoftware(options).listen(strangerPort, '127.0.0.1')];
  // OFFICE_BROWSER=firefox or webkit needs Playwright's own copy of that browser.
  const other = { firefox, webkit }[process.env.OFFICE_BROWSER ?? ''];
  const browser = await (other ? other.launch() : chromium.launch({ ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : { channel: 'chrome' }), headless: true }));

  async function shot(page: Page, name: string) {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
  }
  async function software({ at = port, width = 1280, clock = false, script = '' } = {}) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    if (clock) await page.clock.install();
    if (script) await page.addInitScript(script);
    page.setDefaultTimeout(8_000);
    page.on('request', request => { if (request.url().endsWith('/office/session') && request.method() === 'POST') state.opened++; });
    page.on('pageerror', error => state.problems.push('error: ' + error.message));
    page.on('console', message => { if (message.type() === 'error') state.problems.push(message.text()); });
    await page.goto(`http://localhost:${at}/`);
    await page.getByRole('button', { name: 'Documents to sign' }).click();
    return page;
  }
  async function screens(page: Page): Promise<Frame> {
    const frame = await until(() => page.frames().find(each => each.url().startsWith(f.config.baseUrl + '/office')));
    await frame.getByRole('button', { name: 'New document' }).waitFor();
    return frame;
  }
  async function fill(frame: Frame, person: [string, string], number = 1) {
    const box = frame.getByRole('group', { name: 'Person ' + number, exact: true });
    await box.getByLabel('Full name').fill(person[0]);
    await box.getByLabel('Email address').fill(person[1]);
  }
  return {
    f, browser, client, apiKey, port, strangerPort, state, record, software, screens, fill, shot,
    pdf: { name: 'Supply_agreement 2027.pdf', mimeType: 'application/pdf', buffer: Buffer.from(f.bytes) },
    /** Fills the form and stops at the last screen. */
    async draft(frame: Frame, title: string, email = 'ada@example.com') {
      await frame.getByRole('button', { name: 'New document' }).click();
      await frame.getByLabel('PDF file, up to 20 MB').setInputFiles({ name: 'a.pdf', mimeType: 'application/pdf', buffer: Buffer.from(f.bytes) });
      await frame.getByLabel('Title').fill(title);
      await fill(frame, ['Ada Signer', email]);
      await frame.getByRole('button', { name: 'Next: where they sign' }).click();
      await frame.getByRole('button', { name: 'Add a signature page at the end' }).click();
      await frame.getByText('Nothing has been sent yet').waitFor();
      return (await client.listRequests()).data.find(request => request.title === title)!;
    },
    async failed(name: string) {
      if (!shots) return;
      for (const [index, page] of browser.contexts().flatMap(context => context.pages()).entries()) {
        await shot(page, `${name}-${index}`);
        writeFileSync(`${shots}/${name}-${index}.txt`, state.problems.join('\n'));
      }
    },
    async close() {
      await browser.close();
      for (const server of servers) { server.closeAllConnections(); server.close(); }
      await f.close();
    },
  };
}
