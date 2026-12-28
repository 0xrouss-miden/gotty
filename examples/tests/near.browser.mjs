import assert from 'node:assert/strict';
import test from 'node:test';
import { createNearHandler } from '@gotty/bridge/near/server';
import { browserFixture } from './browserFixture.mjs';

test('NEAR browser requests keep the same origin through the server and verify the returned quote', async t => {
  const { browser, origin } = await browserFixture(t, 'near.mjs');
  const page = await browser.newPage();
  const base = new URL(origin).origin;
  const requests = [];
  let handler;
  await page.route('**/*', async route => {
    const req = route.request();
    if (new URL(req.url()).origin !== base) return route.abort();
    if (req.url() !== base + '/api/near') return route.continue();
    requests.push(req.headers().origin);
    const result = await handler(new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() }));
    return route.fulfill({ status: result.status, json: await result.json() });
  });
  await page.goto(origin);
  const fixture = await page.evaluate(() => window.exampleQuote);
  const now = Date.parse(fixture.quoteRequest.deadline) - 3_600_000;
  await page.clock.setFixedTime(new Date(now));
  t.mock.timers.enable({ apis: ['Date'], now });
  handler = createNearHandler({ apiKey: 'fixture-only', fetch: async () => Response.json(fixture) });
  const [phase, output, id] = await page.evaluate(() => window.quote());
  assert.deepEqual(requests, [base]);
  assert.equal(phase, 'review');
  assert.equal(output, fixture.quote.amountOut);
  assert.match(id, /^mainnet:near-bitcoin/);
});
