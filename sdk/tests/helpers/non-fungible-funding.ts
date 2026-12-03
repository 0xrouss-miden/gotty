import {
  AuthSecretKey, Felt, FeltArray, MidenArrays, Note, NoteAssets, NoteMetadata, NoteRecipient, NoteScript, NoteStorage,
  NoteTag, NoteType, TransactionRequestBuilder, VaultAsset, Word, type AccountId, type MidenClient,
} from '@miden-sdk/miden-sdk';

/** Mint one standard NFA into a public P2ID on the local mock chain. The caller mines and consumes it. */
export async function mintNonFungibleFixture(chain: MidenClient, target: AccountId) {
  const minter = await chain.compile.component({ namespace: 'gotty::test_faucet', code: `
    @account_procedure
    pub proc issue
      exec.::miden::protocol::output_note::create
      movdn.8 dupw.1 dupw.1
      exec.::miden::protocol::faucet::mint
      exec.::miden::protocol::output_note::add_asset
    end
  ` });
  const faucet = (await chain.accounts.create({ components: [minter], seed: crypto.getRandomValues(new Uint8Array(32)),
    auth: AuthSecretKey.ecdsaWithRNG(), storage: 'private' })).id();
  const key = new Word(BigUint64Array.from([17n, 22n, faucet.suffix().asInt() | 1n, faucet.prefix().asInt()]));
  const value = new Word(BigUint64Array.from([17n, 22n, 9_007_199_254_740_993n, 44n]));
  const asset = VaultAsset.nonFungible({ key, value });
  const tag = NoteTag.withAccountTarget(target);
  const recipient = NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([
    target.suffix(), target.prefix(), new Felt(0n), new Felt(0n),
  ])));
  const note = new Note(new NoteAssets([asset]), new NoteMetadata(faucet, NoteType.Public, tag), recipient);
  const script = await chain.compile.txScript({ libraries: [{ component: minter }], code: `
    @transaction_script
    pub proc main
      push.${value.toHex()} push.${key.toHex()} push.${recipient.digest().toHex()} push.${NoteType.Public}.${tag.asU32()}
      call.::gotty::test_faucet::issue
      exec.::miden::core::sys::truncate_stack
    end
  ` });
  const recipients = new MidenArrays.NoteRecipientArray();
  recipients.push(recipient);
  await chain.transactions.submit(faucet, new TransactionRequestBuilder().withCustomScript(script).withExpectedOutputRecipients(recipients).build());
  return { note, asset };
}
