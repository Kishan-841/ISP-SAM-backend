import type { Request, Response } from 'express';
import { applyFmsEvent } from './fms-degradations.service.js';
import type { FmsVerifiedRequest } from './fms-webhook.middleware.js';

export const fmsDegradationsController = {
  /**
   * Receive one ILL degradation event from FMS.
   *
   * FMS wants a 2xx inside 10 seconds or it retries, so this stays to
   * local writes — no outbound calls, no email on the request path.
   *
   * A malformed body still answers 2xx. Retrying a payload we cannot
   * parse would fail identically every 15 minutes for a day; the event is
   * recorded as rejected instead, where it can be looked at.
   */
  async receive(req: Request, res: Response) {
    const r = req as FmsVerifiedRequest;
    try {
      const result = await applyFmsEvent(req.body, {
        signature: r.fmsSignature,
        timestamp: r.fmsTimestamp === undefined ? undefined : String(r.fmsTimestamp),
        remoteAddr: req.ip ?? undefined,
      });
      res.status(200).json({ ok: true, outcome: result.outcome });
    } catch (err) {
      // A 5xx asks FMS to retry, which is right for a transient fault.
      console.error('[fms-degradations] failed to apply event:', err);
      res.status(500).json({ detail: 'Could not store the event' });
    }
  },
};
