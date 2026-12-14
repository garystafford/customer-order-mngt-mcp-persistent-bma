import { z } from 'zod';

// Project only fields needed by the UI. Keep reset and authorization details out of the bridge.
export const dashboard = z.object({
  role: z.enum(['Managers', 'Representatives']),
  webOrigin: z.string().refine(s => s.startsWith('https://') && URL.canParse(s) && new URL(s).origin === s),
  expiresAt: z.number().int(),
  orders: z.array(z.object({
    id: z.string().regex(/^ORD-[0-9]{4}$/), item: z.string(), customer: z.string(),
    date: z.iso.date(), amountCents: z.number().int().nonnegative(), currency: z.literal('USD'),
    status: z.enum(['Delivered', 'Cancelled', 'In transit']), eligible: z.boolean(),
    refundStatus: z.enum(['none', 'pending', 'approved']), refundReason: z.string().optional(),
    requestedAt: z.iso.datetime().optional(), approvedAt: z.iso.datetime().optional(),
  })),
});
