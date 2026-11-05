import type { Response } from 'express';
import { z } from 'zod';
import { mspLeadsService } from './msp-leads.service.js';
import type { AuthedRequest } from '../auth/auth.middleware.js';
import { prisma } from '../../prisma.js';

const phoneRegex = /^[0-9]{10}$/;

/**
 * MSP's required set is company / contact / phone / email. Email is the one
 * difference from the ILL form, where it's optional — MSP refuses a lead
 * without one, so there's no point letting the SAM submit and fail.
 */
const createMspLeadSchema = z.object({
  companyName: z.string().trim().min(2, 'Company name must be at least 2 chars'),
  contactPerson: z.string().trim().min(2, 'Contact person must be at least 2 chars'),
  // Operator may type spaces / dashes / a +91 prefix. Strip and validate, the
  // same way the ILL form does.
  phone: z
    .string()
    .transform((s) => s.replace(/[^0-9]/g, '').replace(/^91/, ''))
    .refine((s) => phoneRegex.test(s), 'Phone must be a 10-digit Indian mobile number'),
  email: z
    .string()
    .trim()
    .min(1, 'Email is required — the MSP CRM will not accept a lead without one')
    .email('Enter a valid email address'),
  requirement: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  notes: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .or(z.literal('').transform(() => undefined)),

  // Tax details — optional, and passed through without a format check on
  // purpose. MSP validates the GSTIN their end and keeps an unusable one in
  // the lead's notes; rejecting it here would lose a good lead over a typo.
  // The form warns about the format before it gets this far.
  customerGstin: z
    .string()
    .trim()
    .toUpperCase()
    .max(30)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  customerState: z
    .string()
    .trim()
    .max(60)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  billingAddress: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .or(z.literal('').transform(() => undefined)),

  // Classification + products. Both together mean the lead lands on MSP
  // already CATEGORIZED; either alone is harmless, just not categorized.
  classification: z
    .enum(['HARDWARE', 'SOFTWARE'])
    .optional()
    .or(z.literal('').transform(() => undefined)),
  // Their product names, free text: MSP adds to the list without telling us.
  subcategories: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
});

function requireUser(
  req: AuthedRequest,
  res: Response,
): { id: string; role: 'ADMIN' | 'SAM_HEAD' | 'SAM' } | null {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthenticated' });
    return null;
  }
  return req.user as { id: string; role: 'ADMIN' | 'SAM_HEAD' | 'SAM' };
}

export const mspLeadsController = {
  /**
   * POST /leads/msp — raise an MSP lead.
   *
   * Three outcomes the frontend distinguishes:
   *   201 SENT     — MSP has it.
   *   202 QUEUED   — couldn't reach MSP; the lead is saved and will go out.
   *   400 REJECTED — MSP refused the data; `detail` is their own wording.
   */
  async create(req: AuthedRequest, res: Response) {
    const user = requireUser(req, res);
    if (!user) return;

    const parse = createMspLeadSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({
        error: 'VALIDATION_FAILED',
        detail: parse.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
      return;
    }

    // MSP stamps the lead with who sent it, so pull the real name/email off
    // the User row rather than trusting the client.
    const operator = await prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, name: true, email: true },
    });
    if (!operator) {
      res.status(401).json({ error: 'Authenticated user not found' });
      return;
    }

    let outcome;
    try {
      outcome = await mspLeadsService.create({ ...parse.data, performedBy: operator });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'MSP lead failed';
      if (message.startsWith('MSP_LEADS_DISABLED:')) {
        res.status(422).json({ error: 'MSP_LEADS_DISABLED', detail: message });
        return;
      }
      if (message.startsWith('MSP_NOT_CONFIGURED:')) {
        res.status(502).json({ error: 'MSP_NOT_CONFIGURED', detail: message });
        return;
      }
      throw err;
    }

    const body = {
      status: outcome.status,
      dispatchId: outcome.dispatchId,
      externalRef: outcome.externalRef,
      mspLeadId: outcome.msp?.leadId ?? null,
      mspStatus: outcome.msp?.status ?? null,
      mspStatusLabel: outcome.msp?.statusLabel ?? null,
      detail: outcome.detail,
    };

    if (outcome.status === 'SENT') {
      res.status(201).json(body);
      return;
    }
    if (outcome.status === 'QUEUED') {
      res.status(202).json(body);
      return;
    }
    res.status(400).json({ error: 'MSP_REJECTED', ...body });
  },

  /** GET /leads/msp — the MSP leads list, with when the statuses were last
   *  refreshed so the UI can say how fresh they are. */
  async list(req: AuthedRequest, res: Response) {
    const user = requireUser(req, res);
    if (!user) return;
    const raw = req.query.limit ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 200) : 50;
    const result = await mspLeadsService.list({ requester: user, limit });
    res.json(result);
  },

  /** POST /leads/msp/sync — refresh now, rather than waiting for the
   *  five-minute sweep. Idempotent, so any signed-in user may trigger it. */
  async sync(req: AuthedRequest, res: Response) {
    if (!requireUser(req, res)) return;
    try {
      const result = await mspLeadsService.syncStatuses();
      res.json(result);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'MSP sync failed';
      res.status(502).json({ error: 'MSP_SYNC_FAILED', detail });
    }
  },
};
