import { base32nopad } from '@scure/base';

// Use only the URI that Dynamic issues during this fixture's own enrollment.
// Keep the seed in a non-exportable Web Crypto key for this page's lifetime.
export async function testAuthenticator(uri, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const { protocol, hostname, searchParams } = new URL(uri);
  if (protocol !== 'otpauth:' || hostname !== 'totp' || (searchParams.get('algorithm') ?? 'SHA1').toUpperCase() !== 'SHA1' ||
      (searchParams.get('period') ?? '30') !== '30' || (searchParams.get('digits') ?? '6') !== '6') {
    throw new Error('Unsupported sandbox authenticator.');
  }
  const bytes = base32nopad.decode(searchParams.get('secret').toUpperCase().replace(/=+$/, ''));
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  bytes.fill(0);
  let previous = -1;
  return async () => {
    const time = now();
    if (Math.floor(time / 30000) === previous || time % 30000 > 24000) await wait(31000 - time % 30000);
    const counter = Math.floor(now() / 30000);
    if (counter <= previous) throw new Error('Wait for a new authenticator interval.');
    previous = counter;
    const message = new DataView(new ArrayBuffer(8));
    message.setBigUint64(0, BigInt(counter));
    const digest = new DataView(await crypto.subtle.sign('HMAC', key, message));
    const value = digest.getUint32(digest.getUint8(19) & 15) & 0x7fffffff;
    return String(value % 1000000).padStart(6, '0');
  };
}

export function assertSandbox(client, expectedUserId) {
  const settings = client.projectSettings;
  const mfa = settings?.security?.mfa;
  const unexpectedUser = expectedUserId ? client.user?.id !== expectedUserId : !!client.user;
  if (settings?.environmentName !== 'sandbox' || unexpectedUser || !mfa?.enabled ||
      !mfa.methods?.some(method => method.type === 'totp' && method.enabled) ||
      !mfa.actions?.some(item => item.action === 'wallet.waas.sign' && item.required)) {
    throw new Error('Expected the original sandbox session with TOTP and Wallet Sign protection.');
  }
}

// The only signature requested is Gotty's EIP-712 identity check.
export async function verifySigning(connect, nextCode) {
  const canceled = new Error('Cancel this test challenge.');
  let challenged = false;
  let signatures = 0;
  let verified = 0;
  const onSignature = () => { signatures++; };
  try {
    const unexpected = await connect(async () => { challenged = true; throw canceled; }, onSignature);
    unexpected.close();
    throw new Error('Signing completed without cancellation.');
  } catch (error) {
    if (error !== canceled || !challenged || signatures) throw error;
  }
  const session = await connect(async (challenge, signal) => {
    if (challenge.method !== 'totp' || verified) throw new Error('Expected one signing authenticator challenge.');
    const code = await nextCode();
    signal.throwIfAborted();
    await challenge.verify(code);
    verified++;
  }, onSignature);
  try {
    session.assertActive();
    if (verified !== 1 || signatures !== 1) throw new Error('Expected one verified signature.');
    return { canceled: 1, signingPromptsCompleted: verified, signatures };
  } finally { session.close(); }
}
