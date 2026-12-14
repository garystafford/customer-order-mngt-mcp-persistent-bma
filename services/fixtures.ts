export const tenantId = 'customer-operations';

export type Order = {
  id: string;
  resetId?: string;
  customer: string;
  item: string;
  date: string;
  amountCents: number;
  currency: 'USD';
  status: 'Delivered' | 'In transit' | 'Cancelled';
  eligible: boolean;
  refundStatus: 'none' | 'pending' | 'approved';
  refundReason?: string;
  requestedAt?: string;
  approvedAt?: string;
};

export type OrderRecord = Order & {
  tenantId: string;
  managerSub: string;
  repSub?: string;
  requestedBy?: string;
  approvedBy?: string;
  confirmationHash?: string;
};

export function fixtures(repSub: string, managerSub: string): OrderRecord[] {
  if (!repSub || !managerSub || repSub === managerSub) throw new Error('Two distinct demo identities required');
  const shared = {
    tenantId, managerSub, currency: 'USD', status: 'Delivered', eligible: true, refundStatus: 'none',
  } as const;
  return [
    { ...shared, repSub, id: 'ORD-1042', customer: 'Acme', item: 'UltraWide monitor', date: '2026-12-08', amountCents: 45000 },
    { ...shared, repSub, id: 'ORD-1047', customer: 'Acme', item: 'USB-C dock', date: '2026-12-09', amountCents: 16900,
      status: 'In transit', eligible: false },
    { ...shared, repSub, id: 'ORD-1031', customer: 'Acme', item: 'Monitor arm', date: '2026-11-04', amountCents: 8900,
      eligible: false },
    { ...shared, repSub, id: 'ORD-1067', customer: 'Northwind', item: 'Conference speaker', date: '2026-12-07', amountCents: 21450,
      refundStatus: 'pending', requestedBy: repSub, refundReason: 'Damaged on arrival', requestedAt: '2026-12-10T14:00:00.000Z' },
    { ...shared, repSub, id: 'ORD-1082', customer: 'Blue Yonder', item: 'Wireless keyboard', date: '2026-12-10',
      status: 'Cancelled', eligible: false, amountCents: 12500 },
    { ...shared, repSub, id: 'ORD-1088', customer: 'Alpine', item: 'Desk lamp', date: '2026-12-10', amountCents: 7450 },
    { ...shared, id: 'ORD-1099', customer: 'Alpine', item: 'Video conference system', date: '2026-12-11', amountCents: 143900 },
  ];
}
