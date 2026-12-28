import assert from 'node:assert/strict';
import { AccountId, Endpoint, NoteId, RpcClient } from '@miden-sdk/miden-sdk';
import { createPublicClient, http, isAddressEqual } from 'viem';
import { canonicalHash, isTransactionHash } from '../../dist/core/validation.js';

// Query the chains outside the app. A provider "settled" flag or a balance
// change alone does not establish which transaction consumed this note.
export async function verifySource(route, sender, hash) {
  assert.ok(isTransactionHash(hash));
  const expected = canonicalHash(hash);
  const client = createPublicClient({ chain: route.chain, transport: http() });
  assert.equal(await client.getChainId(), route.chain.id);
  const receipt = await client.getTransactionReceipt({ hash: expected });
  assert.ok(isAddressEqual(receipt.from, sender) && receipt.status === 'success');
  assert.equal(canonicalHash(receipt.transactionHash), expected);
  return receipt.blockNumber;
}

function readMiden() {
  return new RpcClient(new Endpoint('https://rpc.testnet.miden.io'));
}

async function payment(rpc, recipient, route, id, amount) {
  const [record, extra] = await rpc.getNotesById([NoteId.fromHex(id)]);
  assert.ok(record?.note && !extra);
  const { note } = record;
  assert.ok(note.id().toString() === id);
  const [suffix, prefix] = note.recipient().storage().items();
  assert.ok(AccountId.fromPrefixSuffix(prefix, suffix).toString() === recipient);
  const [asset] = note.assets().fungibleAssets();
  assert.ok(note.assets().assets().length === 1 && asset?.faucetId().toString() === route.faucetId);
  assert.equal(asset.amount(), amount);
  return { note, block: record.inclusionProof.location().blockNum() };
}

async function onlyTransaction(rpc, account, block, txId) {
  const rows = await rpc.syncTransactions(block - 1, block, [account]);
  const matches = rows.filter(row => row.blockNum() === block);
  assert.ok(matches.length === 1 && matches[0].id().toHex() === txId);
}

export async function verifySettlement(recipient, route, target, txId) {
  const rpc = readMiden();
  try {
    const { note, block } = await payment(rpc, recipient, route, target.id, target.amount);
    const sender = note.metadata().sender();
    assert.ok(sender.toString() === target.sender);
    // Reject ambiguity if this sender made another payment transaction in the same block.
    await onlyTransaction(rpc, sender, block, txId);
    return block;
  } finally { rpc.free?.(); }
}

export async function verifyClaim(recipient, route, delivery, claim) {
  const rpc = readMiden();
  try {
    const { note, block } = await payment(rpc, recipient, route, delivery.note, delivery.output);
    assert.equal(block, delivery.block);
    assert.ok(claim.included >= block);
    await onlyTransaction(rpc, AccountId.fromHex(recipient), claim.included, claim.txId);
    assert.equal(await rpc.getNullifierCommitHeight(note.nullifier(), block - 1), claim.included);
  } finally { rpc.free?.(); }
}
