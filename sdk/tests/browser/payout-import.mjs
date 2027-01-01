import assert from 'node:assert/strict';
import { subtest } from './consumer.mjs';
import { AuthSecretKey, FaucetType, MidenClient, NoteAndArgs, NoteAndArgsArray, NoteDetails, NoteFile } from '@miden-sdk/miden-sdk';
import { createMultisigAccount, EcdsaSigner } from '@openzeppelin/miden-multisig-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const b64 = value => Buffer.from(value).toString('base64');

// The NoteFileV1 committed variant already carries the canonical note and its proof.
// A private GetNotesById response omits the body and keeps metadata, attachments and proof.
function field(number, body) {
  const prefix = [number * 8 + 2];
  let length = body.length;
  while (length >= 128) { prefix.push(128 + length % 128); length = Math.floor(length / 128); }
  return Buffer.concat([Buffer.from([...prefix, length]), body]);
}
function messages(bytes) {
  const contents = {};
  for (let cursor = 0; cursor < bytes.length;) {
    const tag = bytes[cursor++];
    assert.equal(tag % 8, 2);
    let length = 0, scale = 1, part;
    do { part = bytes[cursor++]; length += (part & 127) * scale; scale *= 128; } while (part & 128);
    contents[tag >> 3] = bytes.subarray(cursor, cursor + length);
    cursor += length;
  }
  return contents;
}
function privateRpcNote(file) {
  const version = messages(Buffer.from(file))[1];
  const { 1: note, 2: proof } = messages(messages(version)[3]);
  const { 1: metadata, 3: attachments } = messages(note);
  return field(1, Buffer.concat([field(1, Buffer.concat([field(1, metadata), field(3, attachments)])), field(2, proof)]));
}
function grpc(message) {
  const frame = (type, body) => {
    const header = Buffer.alloc(5); header[0] = type; header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  };
  return { contentType: 'application/grpc-web+proto', body: Buffer.concat([
    frame(0, message), frame(0x80, Buffer.from('grpc-status: 0\r\n')),
  ]) };
}

async function mintFixture(owner) {
  const issuer = await MidenClient.createMock();
  try {
    await issuer.syncChain();
    const { commitment: guardian, publicKey: pubkey } = new EcdsaSigner(AuthSecretKey.ecdsaWithRNG());
    const identity = new TextEncoder().encode(`gotty:testnet:v1:${owner}:${guardian}`);
    const { account } = await createMultisigAccount(issuer, { threshold: 1, signerCommitments: [owner],
      guardianCommitment: guardian, signatureScheme: 'ecdsa', storageMode: 'private',
      seed: new Uint8Array(await crypto.subtle.digest('SHA-256', identity)) });
    const faucet = await issuer.accounts.create({ type: FaucetType.FungibleFaucet, symbol: 'TEST', decimals: 0, maxSupply: 999_999n });
    const amount = 100_001n;
    await issuer.transactions.mint({ account: faucet.id(), to: account.id(), amount, type: 'private' });
    await issuer.proveBlock();
    await issuer.syncChain();
    const [record] = await issuer.notes.listAvailable({ account: account.id() });
    const note = record.toNote();
    const request = (await issuer.feeAwareTransactionRequestBuilder(account.id()))
      .withInputNotes(new NoteAndArgsArray([new NoteAndArgs(note)])).build();
    const anchor = await issuer.transactions.captureAnchor(request);
    assert.equal(anchor.blockNum(), record.inclusionProof().location().blockNum());
    const file = NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), note.metadata().tag(), 0);
    return { guardian, pubkey, anchor: b64(anchor.serialize()), response: privateRpcNote(NoteFile.fromInputNote(record.toInputNote()).serialize()),
      recipient: account.id().toString(), noteId: note.id().toString(), amount: String(amount), faucet: faucet.id().toString(),
      file: b64(file.serialize()), feeFaucet: (await issuer.feeFaucetId()).toString(), chain: b64(await issuer.serializeMockChain()) };
  } finally { await issuer[Symbol.asyncDispose](); }
}

export async function testPayoutImport(t, page, origin) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  await page.exposeFunction('signForFixture', data => {
    assert.notEqual(data.primaryType, 'MidenTransaction', 'Importing and checking availability cannot request a spending signature.');
    return wallet.signTypedData(data);
  });
  await page.goto(origin + '/payout-import.html');
  await page.waitForFunction(() => window.importPayout);
  const signer = await page.evaluate(address => window.importPayout.signer(address), wallet.address);
  const { pubkey, response, anchor, ...fixture } = await mintFixture(signer);
  const services = { status: { status: 'ok', environment: 'testnet', version: '0.22.0', sessions: { request_auth_version: 2, max_ttl_seconds: 3600 } },
    'state/lookup': { accounts: [] }, pubkey: { commitment: fixture.guardian, pubkey }, configure: { success: true },
    session: { request_auth_version: 2 }, 'session/logout': { revoked: true } };
  await page.route(origin + '/guardian/**', route => {
    const service = new URL(route.request().url()).pathname.slice('/guardian/'.length);
    assert.ok(Object.hasOwn(services, service), service);
    return route.fulfill({ json: services[service] });
  });
  // Miden 0.19 validates the vault limit alongside the note and sync limits, even for GetNotesById.
  const limits = Buffer.concat([['GetAccount', 'vault_asset'], ['GetNotesById', 'note_id'], ['SyncNullifiers', 'nullifier_prefix'],
    ['SyncTransactions', 'account_id'], ['SyncNotes', 'note_tag']].map(([endpoint, parameter]) =>
    field(1, Buffer.concat([field(1, Buffer.from(endpoint)),
      field(2, field(1, Buffer.concat([field(1, Buffer.from(parameter)), Buffer.from([16, 1])])))]))));
  const requested = field(1, field(1, field(1, Buffer.from(fixture.noteId.slice(2), 'hex'))));
  let visible = false;
  await page.route(origin + '/miden.node.v1.NodeService/*', route => {
    if (route.request().url().endsWith('/GetLimits')) return route.fulfill(grpc(limits));
    assert.ok(route.request().url().endsWith('/GetNotesById'), route.request().url());
    assert.deepEqual(route.request().postDataBuffer().subarray(5), requested);
    return route.fulfill(grpc(visible ? response : Buffer.alloc(0)));
  });
  const id = await page.evaluate(([address, data]) => window.importPayout.open(address, data), [wallet.address, fixture]);
  assert.equal(id, fixture.recipient);
  assert.deepEqual(await page.evaluate(() => window.importPayout.available()), []);
  await subtest(t, 'an absent original stays awaiting inclusion', async () => {
    assert.deepEqual(await page.evaluate(data => window.importPayout.import(data), fixture), { status: 'awaiting-inclusion', noteId: fixture.noteId });
  });
  await subtest(t, 'a checkout claim reports the same absent input', async () => {
    const result = await page.evaluate(data => window.importPayout.claim(data), fixture);
    assert.equal(result.code, 'private_claim_unavailable', result.message);
    assert.equal(result.reason, 'awaiting-inclusion');
    assert.equal(result.noteId, fixture.noteId);
  });
  visible = true;
  await subtest(t, 'the original and its reimport yield one authenticated recipient note', async () => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await page.evaluate(data => window.importPayout.import(data), { ...fixture, anchor }),
        { status: 'imported', noteId: fixture.noteId });
    }
    assert.deepEqual(await page.evaluate(() => window.importPayout.available()), [fixture.noteId]);
  });
  await page.evaluate(() => window.importPayout.close());
}
