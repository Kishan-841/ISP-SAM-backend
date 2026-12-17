import type { Response } from 'express';
import type { AuthedRequest } from '../auth/auth.middleware.js';
import { getAccountTickets, getTicketDetail, listTickets, type TicketListFilter } from './tickets.service.js';
import { runRetentionSyncOnce } from './ticket-sync.service.js';

const FILTERS: TicketListFilter[] = ['open', 'closed', 'all'];

export const ticketsController = {
  async list(req: AuthedRequest, res: Response) {
    if (!req.user) { res.status(401).json({ error: 'Unauthenticated' }); return; }
    const raw = typeof req.query.status === 'string' ? req.query.status : '';
    // An unrecognised filter falls back to the default rather than 400 — a
    // stale bookmark should show something useful, not an error page.
    const status = (FILTERS as string[]).includes(raw) ? (raw as TicketListFilter) : 'all';
    res.json({ status, ...(await listTickets({ requester: req.user, status })) });
  },

  async forAccount(req: AuthedRequest, res: Response) {
    if (!req.user) { res.status(401).json({ error: 'Unauthenticated' }); return; }
    const accountId = typeof req.params.accountId === 'string' ? req.params.accountId : '';
    if (!accountId) { res.status(400).json({ error: 'accountId required' }); return; }
    const data = await getAccountTickets({ requester: req.user, accountId });
    // 404 for both "no such customer" and "not yours" — a SAM must not be
    // able to probe for customers outside their book by comparing responses.
    if (!data) { res.status(404).json({ error: 'Customer not found' }); return; }
    res.json(data);
  },

  async detail(req: AuthedRequest, res: Response) {
    if (!req.user) { res.status(401).json({ error: 'Unauthenticated' }); return; }
    const complaintNo = typeof req.params.complaintNo === 'string' ? req.params.complaintNo : '';
    if (!complaintNo) { res.status(400).json({ error: 'complaintNo required' }); return; }
    const data = await getTicketDetail({ requester: req.user, complaintNo });
    // 404 for "no such ticket" and "not yours" alike, so a complaint number
    // cannot be probed for existence.
    if (!data) { res.status(404).json({ error: 'Ticket not found' }); return; }
    res.json(data);
  },

  /** Manual pull. ADMIN only — it can run for minutes and hits a rate limit. */
  async sync(req: AuthedRequest, res: Response) {
    if (!req.user) { res.status(401).json({ error: 'Unauthenticated' }); return; }
    const one = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
    try {
      res.json(await runRetentionSyncOnce(one ? { accountIds: [one] } : {}));
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Retention sync failed',
      });
    }
  },
};
