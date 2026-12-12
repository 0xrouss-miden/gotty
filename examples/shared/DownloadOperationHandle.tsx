import type { ReactNode } from 'react';
import type { OperationHandle } from '@gotty/miden';
import { parseOperationHandle } from '@gotty/miden/operations';

export function DownloadOperationHandle({ handle, accountId, children }: { handle: OperationHandle; accountId: string; children: ReactNode }) {
  let original: OperationHandle;
  try { original = parseOperationHandle(handle, accountId); }
  catch { return null; }
  return <a href={`data:application/json,${encodeURIComponent(JSON.stringify(original))}`} download={`miden-operation-${original.proposalId}.json`}>{children}</a>;
}
