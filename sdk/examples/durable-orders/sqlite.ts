import { DatabaseSync } from 'node:sqlite';
import { mergeOperationHandle, parseOperationHandle } from '@gotty/miden/operations';
import type { OrderStore, PaymentOrder } from '../../guides/durable-payment.ts';

// Configure each connection once, outside request handlers.
export function openOrderDatabase(filename: string): DatabaseSync {
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 250');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Run on the application server. Resolve the customer and the original invoice
// from the authenticated request before calling these methods.
export function sqliteOrders(db: DatabaseSync, customer: string): OrderStore {
  if (!customer.trim()) throw new Error('Select the signed-in customer.');
  db.exec(`CREATE TABLE IF NOT EXISTS gotty_orders (
    customer TEXT NOT NULL, order_id TEXT NOT NULL, payer TEXT NOT NULL,
    recipient TEXT NOT NULL, usdcx TEXT NOT NULL, proposal TEXT NOT NULL, operation TEXT NOT NULL,
    PRIMARY KEY (customer, order_id), UNIQUE (payer, proposal)
  ) STRICT`);
  const find = db.prepare('SELECT * FROM gotty_orders WHERE customer = ? AND order_id = ?');
  const insert = db.prepare(`INSERT INTO gotty_orders
    (customer, order_id, payer, recipient, usdcx, proposal, operation)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const replace = db.prepare(`UPDATE gotty_orders SET operation = ?
    WHERE customer = ? AND order_id = ? AND operation = ?`);

  function read(order: PaymentOrder) {
    if (!order.id.trim()) throw new Error('Select an order.');
    const row = find.get(customer, order.id);
    if (!row) return null;
    if (row.payer !== order.accountId || row.recipient !== order.recipient || row.usdcx !== order.usdcx) {
      throw new Error('The payer, recipient or amount differs from the original order.');
    }
    if (typeof row.operation !== 'string') throw new Error('Missing order checkpoint.');
    const stored: unknown = JSON.parse(row.operation);
    const declined = !!stored && typeof stored === 'object' && 'declined' in stored && stored.declined === true;
    const operation = parseOperationHandle(declined && 'original' in stored ? stored.original : stored, order.accountId);
    if (operation.proposalId !== row.proposal) throw new Error('The proposal differs from the original order.');
    if (declined && operation.txId) throw new Error('A submitted payment cannot be declined.');
    return { operation, raw: row.operation, declined };
  }

  return {
    async load(order, signal) {
      signal.throwIfAborted();
      const saved = read(order);
      return saved?.declined ? 'declined' : saved?.operation ?? null;
    },
    async reserve(order, handle, signal) {
      signal.throwIfAborted();
      const review = parseOperationHandle(handle, order.accountId);
      if (!order.id.trim() || review.txId) throw new Error('Reserve a new order with its original review.');
      const result = insert.run(customer, order.id, order.accountId, order.recipient, order.usdcx,
        review.proposalId, JSON.stringify(review));
      if (result.changes !== 1) throw new Error('Order or proposal already reserved. Check its status.');
    },
    async denyUnsigned(order, handle, signal) {
      signal.throwIfAborted();
      const saved = read(order);
      if (!saved || saved.declined || saved.operation.txId || handle.txId) return false;
      const original = mergeOperationHandle(saved.operation, handle);
      signal.throwIfAborted();
      return replace.run(JSON.stringify({ declined: true, original }), customer, order.id, saved.raw).changes === 1;
    },
    async update(order, handle, signal) {
      signal.throwIfAborted();
      const saved = read(order);
      if (!saved || saved.declined) throw new Error('Missing order reservation.');
      const operation = mergeOperationHandle(saved.operation, handle);
      // Compare and swap. A stale writer must never overwrite a newer transaction.
      if (replace.run(JSON.stringify(operation), customer, order.id, saved.raw).changes !== 1) {
        throw new Error('Another device updated this order. Check its status.');
      }
    },
  };
}
