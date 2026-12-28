import { PilotError } from '@gotty/miden';

// Journal writes queue. Wallet prompts and embedded transactions must fail
// immediately on contention so a later grant cannot reopen an old request.
export async function withFundingLock<T>(key: string, action: () => T | Promise<T>, busy?: () => Error): Promise<T> {
  if (!navigator.locks) throw new PilotError('Funding needs a secure browser with Web Locks.');

  // Firefox reports rejected lock callbacks even if the caller handles the
  // request. Return the outcome and rethrow the original error after release.
  async function hold(lock: Lock | null) {
    try {
      if (!lock && busy) throw busy();
      return { value: await action() };
    } catch (error) {
      return { error };
    }
  }
  const result = busy
    ? await navigator.locks.request(key, { ifAvailable: true }, hold)
    : await navigator.locks.request(key, hold);
  if ('error' in result) throw result.error;
  return result.value;
}

export function withFundingPrompt<T>(key: string, action: () => Promise<T>) {
  return withFundingLock(key + '/prompt', action,
    () => new PilotError('A funding request is open in another tab. Finish it there and check again.'));
}
