import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountId, Endpoint, NoteId, RpcClient } from '@miden-sdk/miden-sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { launchConsumer } from './consumer.mjs';

const rpcUrl = 'https://rpc.testnet.miden.io';
const services = [rpcUrl, 'https://guardian-testnet.openzeppelin.com', 'https://tx-prover.testnet.miden.io', 'https://transport.testnet.miden.io'];
const discovery = ['GuardianKeyDiscovery', 'GuardianLookup'];
const amount = 10_000n; // 0.01 test USDCx, as in the first-payment trial.
const privateAmount = 1_000n;

// Each run creates its wallets and pays with 1 test USDCx from the public faucet. The EVM keys never leave this process.
test('disposable wallets pay, recover and claim on testnet', { timeout: 900_000 }, async t => {
  t.diagnostic('SDK from ' + (process.env.GOTTY_SDK_TARBALL ?? 'this checkout'));
  const { page: blank, origin } = await launchConsumer(t, 'payments.js');
  const browser = blank.context().browser();
  const unexpected = [], logins = [];
  const createWallet = () => ({ signer: privateKeyToAccount(generatePrivateKey()), prompts: [] });

  // Each call states what the wallet should be asked. By default nothing may open it.
  async function call(wallet, method, input, prompts = []) {
    const result = await wallet.page.evaluate(([name, value]) => window.gotty[name](value), [method, input]);
    assert.deepEqual(wallet.prompts.splice(0), prompts, 'Unexpected wallet prompts during ' + method + '. Result: ' + result);
    return result;
  }

  // Approve only a payment that was reviewed and saved.
  function approve(wallet, data) {
    wallet.prompts.push(data.primaryType);
    if (data.primaryType === 'MidenTransaction') {
      const { op } = wallet;
      assert.ok(op?.handle && !op.handle.txId, 'Save the review before opening the wallet.');
      assert.equal(data.message.txSummaryHash.toLowerCase(), op.id.toLowerCase());
      if (op.refuse) return undefined;
    }
    return wallet.signer.signTypedData(data);
  }

  // Let each payment through once, after its transaction ID was saved.
  async function send(wallet, route) {
    const url = new URL(route.request().url());
    const submission = route.request().method() === 'POST' && url.pathname.includes('/Submit');
    const { op } = wallet;
    if (![origin, ...services].includes(url.origin) || (submission && (!op?.handle?.txId || op.broadcasts))) {
      unexpected.push(url.origin + url.pathname);
      return route.abort();
    }
    if (!submission) return route.continue();
    op.broadcasts++;
    if (!op.loseReply) return route.continue();
    await route.fetch();
    return route.abort('failed');
  }

  // Load or reload the page and connect.
  async function connect(wallet, prompts, login = 'first login') {
    await wallet.page.goto(origin);
    await wallet.page.waitForFunction(() => Boolean(window.gotty));
    const started = Date.now();
    const { recovered, ...account } =
      await call(wallet, 'connect', { address: wallet.signer.address, provider: wallet.provider, login }, prompts);
    logins.push([prompts.length, Date.now() - started]);
    assert.equal(recovered, Boolean(wallet.account));
    wallet.account ??= account;
    assert.deepEqual(account, wallet.account);
  }

  // Start a browser profile with no saved data, as on another device.
  async function open(wallet, provider, prompts) {
    await wallet.page?.context().close();
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => send(wallet, route));
    await context.exposeFunction('signForTest', data => approve(wallet, data));
    await context.exposeFunction('saveForTest', handle => {
      assert.equal(handle.proposalId, wallet.op.id);
      wallet.op.handle = handle;
    });
    Object.assign(wallet, { provider, page: await context.newPage() });
    await connect(wallet, prompts);
  }

  async function pay(wallet, input, options) {
    const review = await call(wallet, 'prepare', input);
    const op = wallet.op = { ...review, ...options, broadcasts: 0 };
    op.result = await call(wallet, 'authorize', review.id, ['MidenTransaction']);
    wallet.op = undefined;
    return op;
  }

  async function confirm(wallet, op) {
    const { status, receipt } = await call(wallet, 'confirm', op.handle);
    assert.equal(status, 'included');
    assert.equal(receipt.proposalId, op.id);
    assert.equal(receipt.txId, op.handle.txId);
    assert.equal(op.broadcasts, 1);
    if (op.block !== undefined) assert.equal(receipt.block, op.block);
    op.block = receipt.block;
  }

  async function waitFor(read) {
    for (const deadline = Date.now() + 120_000;;) {
      const value = await read();
      if (value !== undefined) return value;
      assert.ok(Date.now() < deadline, 'The payment did not appear.');
      await delay(3_000, undefined, { signal: t.signal });
    }
  }
  const waitForNote = (wallet, id) => waitFor(async () => (await call(wallet, 'read')).notes.find(item => item.id === id));

  // The faucet's own page solves its proof of work.
  async function requestTokens(recipient) {
    const page = await browser.newPage();
    await page.goto('https://faucet.testnet.miden.io/');
    await page.locator('#token-amount:enabled').waitFor();
    await page.locator('#recipient-address').fill(recipient);
    await page.locator('#token-amount').selectOption('1000000');
    const [reply] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/get_tokens', { timeout: 95_000 }),
      page.locator('#send-button').click(),
    ]);
    assert.ok(reply.ok(), 'The faucet answered ' + reply.status());
    const { note_id: noteId } = await reply.json();
    await page.close();
    return noteId;
  }

  const sender = createWallet(), recipient = createWallet();
  for (const [wallet, provider] of [[sender, true], [recipient, false]]) {
    await open(wallet, provider, [...discovery, 'GuardianRequest', 'GuardianSession']);
    assert.deepEqual(await call(wallet, 'read'), { balance: 0n, notes: [], nonce: 0n, settled: true });
    await connect(wallet, []);
    await connect(wallet, ['GuardianSession'], 'second login');
    await call(wallet, 'close');
    await connect(wallet, ['GuardianSession'], 'second login');
  }

  const faucetNote = await requestTokens(sender.account.id);
  assert.equal((await waitForNote(sender, faucetNote)).amount, 1_000_000n);
  const funding = await pay(sender, { claim: faucetNote });
  assert.equal(funding.result, 'submitted');
  await confirm(sender, funding);

  const payment = { to: recipient.account.address, amount };
  const refused = await pay(sender, payment, { refuse: true });
  assert.deepEqual([refused.result, refused.broadcasts, refused.handle.txId], ['wallet_request_rejected', 0, undefined]);
  await call(sender, 'cancel', refused.id);

  // Pay a wallet without Gotty in private. Its note stays undelivered until the end.
  const nativePage = await (await browser.newContext()).newPage();
  await nativePage.goto(origin);
  await nativePage.waitForFunction(() => Boolean(window.native));
  const native = await nativePage.evaluate(() => window.native.create());
  const transfer = await pay(sender, { to: native.address, amount: privateAmount, visibility: 'private' });
  assert.equal(transfer.result, 'submitted');
  await confirm(sender, transfer);

  // The node accepts the payment but the app never hears about it.
  const started = Date.now();
  const sent = await pay(sender, payment, { loseReply: true });
  assert.notEqual(sent.result, 'submitted');
  await connect(sender, [], 'second login');
  await confirm(sender, sent);
  const terms = { operation: sent.handle, txId: sent.handle.txId,
    recipientId: recipient.account.id, faucetId: sender.account.tokenId, amount };
  const sentNote = await call(sender, 'output', terms);
  assert.ok(sentNote?.noteId);
  assert.equal(sentNote.txId, sent.handle.txId);
  assert.equal(sentNote.block, sent.block);
  t.diagnostic('Public 0.01 test USDCx payment to verified receipt after lost reply in ' + (Date.now() - started) + ' ms');

  // The recipient claims from another device.
  await open(recipient, false, [...discovery, 'GuardianSession']);
  assert.deepEqual(await waitForNote(recipient, sentNote.noteId), { id: sentNote.noteId, sender: sender.account.id, amount, visibility: 'public' });
  const claim = await pay(recipient, { claim: sentNote.noteId });
  assert.equal(claim.result, 'submitted');
  await confirm(recipient, claim);

  // The sender saves no file for this private payment.
  const hidden = await pay(sender, { ...payment, amount: privateAmount, visibility: 'private' });
  assert.equal(hidden.result, 'submitted');
  await confirm(sender, hidden);

  // Another device recovers both accounts through the other wallet input, with the balances the payments leave.
  for (const [wallet, balance, nonce] of [
    [sender, 1_000_000n - amount - 2n * privateAmount - funding.fee - sent.fee - transfer.fee - hidden.fee, 4n],
    [recipient, amount - claim.fee, 1n],
  ]) {
    await open(wallet, !wallet.provider, [...discovery, 'GuardianSession']);
    assert.deepEqual(await call(wallet, 'read'), { balance, notes: [], nonce, settled: true });
  }
  // Reconcile the original public order in a clean payer profile, even after the recipient claimed it.
  await confirm(sender, sent);
  assert.deepEqual(await call(sender, 'output', terms), sentNote);

  // The sender's new device gets the file from Guardian. The recipient claims with it.
  const file = await call(sender, 'noteFile');
  assert.deepEqual([file.proposalId, file.senderId, file.recipientId, file.assets],
    [hidden.id, sender.account.id, recipient.account.id, [{ faucetId: sender.account.tokenId, amount: privateAmount }]]);
  assert.equal(await call(recipient, 'receive', file), 'imported');
  const hiddenClaim = await pay(recipient, { claim: file.noteId });
  assert.equal(hiddenClaim.result, 'submitted');
  await confirm(recipient, hiddenClaim);
  assert.deepEqual(await call(recipient, 'read'),
    { balance: amount + privateAmount - claim.fee - hiddenClaim.fee, notes: [], nonce: 2n, settled: true });

  // The sender's new device delivers the first private payment. The recipient has synced past the 20 blocks
  // that the Miden client looks back by default. It still finds the note in its normal sync, with no file.
  const late = await waitFor(async () => {
    const height = await nativePage.evaluate(() => window.native.sync());
    return height > transfer.block + 20 ? height - transfer.block : undefined;
  });
  assert.equal(await call(sender, 'deliver', transfer.noteId), true);
  assert.equal(await call(sender, 'claimed', transfer.noteId), false);
  const nativeClaim = await nativePage.evaluate(([id, note]) => window.native.claim(id, note), [native.id, transfer.noteId]);
  assert.ok(nativeClaim.balance > 0n && nativeClaim.balance < privateAmount);
  assert.equal(await call(sender, 'claimed', transfer.noteId), true);
  assert.deepEqual(unexpected, []);

  // Ask the node without Gotty. These seven transactions must be the only ones.
  const rpc = new RpcClient(new Endpoint(rpcUrl));
  const first = funding.handle.scanFrom, tip = (await rpc.getBlockHeaderByNumber()).blockNum();
  const accounts = [sender.account.id, recipient.account.id, native.id];
  const blocks = Object.fromEntries((await rpc.syncTransactions(first, tip, accounts.map(id => AccountId.fromHex(id))))
    .map(tx => [tx.id().toHex(), tx.blockNum()]));
  const operations = [funding, sent, claim, transfer, hidden, hiddenClaim];
  assert.deepEqual(blocks, {
    ...Object.fromEntries(operations.map(op => [op.handle.txId, op.block])),
    [nativeClaim.txId]: blocks[nativeClaim.txId],
  });
  const [{ note }] = await rpc.getNotesById([NoteId.fromHex(sentNote.noteId)]);
  const [suffix, prefix] = note.recipient().storage().items();
  assert.equal(AccountId.fromPrefixSuffix(prefix, suffix).toString(), recipient.account.id);
  assert.deepEqual(note.assets().fungibleAssets().map(asset => [asset.faucetId().toString(), asset.amount()]), [[sender.account.tokenId, amount]]);
  assert.equal(await rpc.getNullifierCommitHeight(note.nullifier(), first), claim.block);
  for (const noteId of [transfer.noteId, file.noteId]) {
    const [{ note: published }] = await rpc.getNotesById([NoteId.fromHex(noteId)]);
    assert.equal(published, undefined, 'The node must not hold the details of a private payment.');
  }
  const fees = operations.map(op => op.fee).concat(privateAmount - nativeClaim.balance);
  t.diagnostic('Blocks ' + operations.map(op => op.block).concat(blocks[nativeClaim.txId]).join(', ') + ', checked through ' + tip);
  t.diagnostic('Fees ' + fees.join(', ') + ' of 1000000 units');
  t.diagnostic('Private note delivered ' + late + ' blocks after its payment');
  t.diagnostic('Logins as signatures and milliseconds ' + logins.map(login => login.join('/')).join(', '));
});
