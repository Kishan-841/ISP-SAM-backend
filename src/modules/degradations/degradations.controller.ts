import type { Response } from 'express';
import type { AuthedRequest } from '../auth/auth.middleware.js';
import { listDegradations, type DegradationFilter } from './degradations.service.js';

const FILTERS = new Set<DegradationFilter>(['active', 'down', 'restored', 'all']);

export const degradationsController = {
  async list(req: AuthedRequest, res: Response) {
    if (!req.user) { res.status(401).json({ error: 'Unauthenticated' }); return; }
    const raw = typeof req.query.state === 'string' ? req.query.state : '';
    // An unrecognised filter falls back to 'all' rather than 400ing — a
    // stale bookmark should show the list, not an error.
    const state = FILTERS.has(raw as DegradationFilter) ? (raw as DegradationFilter) : 'all';
    const accountId =
      typeof req.query.accountId === 'string' && req.query.accountId.trim()
        ? req.query.accountId.trim()
        : undefined;

    const { rows, counts } = await listDegradations({
      requester: req.user,
      state,
      accountId,
    });
    res.json({ degradations: rows, counts });
  },
};
