import { fixtures, type Order } from '../services/fixtures';
import type { Principal } from '../services/order-actions';

// Test host only. The production resource contains no order records or identity selector.
export function previewOrders(role: Principal['group']): Order[] {
  return fixtures('rep', 'manager')
    .filter(row => role === 'Managers' || row.repSub === 'rep')
    .map(({ managerSub, repSub, tenantId, requestedBy, approvedBy, confirmationHash, ...order }) => order)
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}
