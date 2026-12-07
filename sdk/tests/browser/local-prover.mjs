import assert from 'node:assert/strict';
import { FaucetType, MidenClient, NoteAndArgs, NoteAndArgsArray } from '@miden-sdk/miden-sdk';

async function syntheticExecution() {
  const ledger = await MidenClient.createMock();
  try {
    await ledger.syncChain();
    const account = (await ledger.accounts.create()).id();
    const faucet = (await ledger.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 100n })).id();
    await ledger.transactions.mint({ account: faucet, to: account, amount: 17n, type: 'private' });
    await ledger.proveBlock();
    await ledger.syncChain();
    const [deposit] = await ledger.notes.listAvailable({ account });
    const request = (await ledger.feeAwareTransactionRequestBuilder(account))
      .withInputNotes(new NoteAndArgsArray([new NoteAndArgs(deposit.toNote())])).build();
    const execution = await ledger.transactions.executeRequest(account, request);
    return { bytes: Buffer.from(execution.result.serialize()).toString('base64'), txId: execution.id.toHex() };
  } finally { await ledger[Symbol.asyncDispose](); }
}

export async function testLocalProver(page, origin) {
  const unexpectedRequests = [];
  await page.context().route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === origin && req.method() === 'GET' && /\.(?:html|js|wasm|ico)$/.test(url.pathname)) {
      return route.continue();
    }
    unexpectedRequests.push([req.method(), url.origin, url.pathname]);
    return route.abort();
  });
  await page.goto(origin + '/local-prover.html');
  await page.waitForFunction(() => window.localProof);
  const { bytes, txId } = await syntheticExecution();
  await page.evaluate(bytes => window.localProof.prepare(bytes), bytes);
  const started = page.waitForEvent('worker');
  await page.evaluate(() => window.localProof.start());
  const worker = await started, stopped = worker.waitForEvent('close');
  await page.getByRole('button', { name: 'Cancel local proof' }).click();
  assert.deepEqual(await page.evaluate(() => window.localProof.outcome()), { canceled: true });
  await stopped;
  await page.evaluate(() => window.localProof.start());
  const receipt = await page.evaluate(() => window.localProof.outcome());
  assert.equal(receipt.txId, txId);
  assert.deepEqual(unexpectedRequests, []);
  assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
  await page.evaluate(() => window.localProof.close());
}
