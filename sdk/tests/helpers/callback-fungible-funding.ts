import assert from 'node:assert/strict';
import {
  AccountComponent, AssetCallbackFlag, AuthSecretKey, Felt, FeltArray, FungibleAsset, MidenArrays, NoteRecipient,
  NoteScript, NoteStorage, NoteTag, NoteType, StorageSlot, TransactionRequestBuilder, Word, type AccountId, type MidenClient,
} from '@miden-sdk/miden-sdk';

/** Fund the local payer with an issuer whose transfers call into the faucet, as testnet USDCx does. */
export async function mintCallbackFungible(chain: MidenClient, payer: AccountId, amount: bigint) {
  const component = await chain.compile.component({ namespace: 'gotty::callback_faucet', code: `
    @account_procedure
    pub proc issue
      exec.::miden::protocol::output_note::create
      movdn.8 dupw.1 dupw.1
      exec.::miden::protocol::faucet::mint
      exec.::miden::protocol::output_note::add_asset
    end
    @account_procedure
    pub proc allow_transfer
      dropw dropw drop
    end
  ` });
  const policy = Word.fromHex(component.getProcedureHash('allow_transfer'));
  const slots = ['on_before_asset_added_to_account', 'on_before_asset_added_to_note'].map(name =>
    StorageSlot.fromValue(`miden::protocol::faucet::callback::${name}`, policy));
  const minter = AccountComponent.fromLibrary(component.componentCode().asLibrary(), slots).withSupportsAllTypes();
  const account = await chain.accounts.create({ components: [minter], seed: crypto.getRandomValues(new Uint8Array(32)),
    auth: AuthSecretKey.ecdsaWithRNG(), storage: 'public' });
  const faucet = account.id(), asset = new FungibleAsset(faucet, amount);
  assert.equal(asset.callbacks(), AssetCallbackFlag.Enabled);
  const recipient = NoteRecipient.fromScript(NoteScript.p2id(), new NoteStorage(new FeltArray([
    payer.suffix(), payer.prefix(), new Felt(0n), new Felt(0n),
  ])));
  const script = await chain.compile.txScript({ libraries: [{ component: minter }], code: `
    @transaction_script
    pub proc main
      push.${asset.intoWord().toHex()} push.${asset.vaultKey().toHex()} push.${recipient.digest().toHex()} push.${NoteType.Public}.${NoteTag.withAccountTarget(payer).asU32()}
      call.::gotty::callback_faucet::issue
      exec.::miden::core::sys::truncate_stack
    end
  ` });
  const recipients = new MidenArrays.NoteRecipientArray();
  recipients.push(recipient);
  await chain.transactions.submit(faucet, new TransactionRequestBuilder().withCustomScript(script).withExpectedOutputRecipients(recipients).build());
  return faucet;
}
