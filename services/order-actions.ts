import { z } from 'zod';
import type { Order } from './fixtures';

export type Principal = { sub: string; group: 'Representatives' | 'Managers' };
export type OrderResult = {
  status: number;
  data: { traceId?: string; order?: Order; orders?: Order[]; error?: string; message?: string; replayed?: boolean };
  traceId: string;
  route?: string;
  isError: boolean;
};

export const orderId = z.string().regex(/^ORD-[0-9]{4}$/);
export const reason = z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/);
export const requestSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('list_orders'), arguments: z.strictObject({}) }),
  z.strictObject({ name: z.literal('get_order'), arguments: z.strictObject({ orderId }) }),
  z.strictObject({ name: z.literal('request_refund'), arguments: z.strictObject({
    orderId, reason,
  }) }),
  z.strictObject({ name: z.literal('approve_refund'), arguments: z.strictObject({
    orderId, confirmationId: z.string().uuid().optional(),
  }) }),
]);
export type OrderRequest = z.infer<typeof requestSchema>;
