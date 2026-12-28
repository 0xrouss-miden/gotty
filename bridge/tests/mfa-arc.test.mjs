import assert from 'node:assert/strict';
import test from 'node:test';
import { directArc } from '@gotty/bridge';
import { arcAudit } from '../../demo/scripts/mfa-arc.mjs';
import { assertSandbox } from '../../demo/scripts/mfa-fixture.mjs';

const approval = { route: directArc, step: 'approve', amount: 500_000n, fee: 0n };
const deposit = { ...approval, step: 'deposit', output: 500_000n };
const claim = { route: directArc, step: 'claim', output: 500_000n };
const hash = '0x' + '1'.repeat(64);

test('restoring Dynamic requires the original user and the protected sandbox', () => {
  const mfa = { enabled: true, methods: [{ type: 'totp', enabled: true }],
    actions: [{ action: 'wallet.waas.sign', required: true }] };
  const client = { user: { id: 'test' }, projectSettings: { environmentName: 'sandbox', security: { mfa } } };
  assertSandbox(client, 'test');
  assert.throws(() => assertSandbox(client, 'other'));
  assert.throws(() => assertSandbox({ ...client, user: null }, 'test'));
  mfa.actions[0].required = false;
  assert.throws(() => assertSandbox(client, 'test'));
});

test('one Arc approval, deposit and MFA claim are allowed across all reloads', () => {
  const audit = arcAudit();
  assert.throws(() => audit.begin({ ...approval, route: { ...directArc } }));
  assert.throws(() => audit.begin({ ...approval, amount: 500_001n }));
  assert.throws(() => audit.begin(deposit));
  for (const action of [approval, deposit]) {
    audit.begin(action);
    assert.throws(() => audit.checkGas(1n));
    audit.checkTerms(action);
    assert.throws(() => audit.checkHash(action.step, hash));
    audit.checkGas(10n);
    assert.throws(() => audit.checkGas(10n));
    audit.checkHash(action.step, hash);
    assert.throws(() => audit.checkHash(action.step, hash));
    audit.end();
    assert.throws(() => audit.begin(action));
  }
  assert.throws(() => audit.begin({ ...claim, output: 10n }));
  audit.begin(claim);
  assert.throws(() => audit.signed(true, false));
  audit.signed(true, true);
  assert.throws(() => audit.signed(true, true));
  audit.end();
  audit.signed(false, true);
  assert.throws(() => audit.begin(claim));
  assert.throws(() => audit.signed(true, true));
  assert.deepEqual(audit.counts, { identitySignatures: 1, identityMfa: 1, sourceMfa: 2, claimMfa: 1 });
});

test('gas budget is cumulative across both Arc calls', () => {
  const audit = arcAudit();
  audit.begin(approval);
  audit.checkTerms(approval);
  audit.checkGas(30_000n * 10n ** 12n);
  audit.checkHash('approve', hash);
  audit.end();
  audit.begin(deposit);
  audit.checkTerms(deposit);
  assert.throws(() => audit.checkGas(20_001n * 10n ** 12n));
  audit.checkGas(20_000n * 10n ** 12n);
  assert.equal(audit.claimFeeLimit, 1_000n);
});
