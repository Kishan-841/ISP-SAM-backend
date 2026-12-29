import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Verify an inbound FMS degradation webhook.
 *
 * FMS signs more than the CRM does, so this cannot reuse
 * verifyCrmWebhook. The string signed is, joined with newlines:
 *
 *     POST
 *     <pathname>
 *     <query string, exactly as sent, without the '?'>
 *     <unix timestamp>
 *     <nonce>
 *     <sha256 hex of the raw body>
 *
 * The PATH IS PART OF THE SIGNATURE, which is why FMS must post straight
 * at this service rather than through sam.gazonindia.com. The Next.js
 * rewrite turns /api/fms/degradations into /fms/degradations, so a proxied
 * request would arrive with a different path from the one FMS signed and
 * could never verify.
 */

const DEFAULT_REPLAY_WINDOW_SECONDS = 300;

export type FmsVerifiedRequest = Request & {
  rawBody?: Buffer;
  fmsNonce?: string;
  fmsSignature?: string;
  fmsTimestamp?: number;
};

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on a length mismatch, and the length of a hex
  // digest is not a secret, so comparing it first is safe.
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyFmsWebhook(secretEnvVar = 'FMS_SAM_SECRET') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const secret = process.env[secretEnvVar];
    if (!secret) {
      res.status(503).json({ detail: `${secretEnvVar} is not configured` });
      return;
    }

    const r = req as FmsVerifiedRequest;
    const signature = req.header('x-sam-signature');
    const timestampHeader = req.header('x-sam-timestamp');
    const nonce = req.header('x-sam-nonce');
    const rawBody = r.rawBody;

    if (!signature || !timestampHeader || !nonce) {
      res.status(401).json({ detail: 'Missing signature headers' });
      return;
    }
    if (!rawBody) {
      res.status(400).json({ detail: 'Empty request body' });
      return;
    }

    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) {
      res.status(401).json({ detail: 'Invalid timestamp header' });
      return;
    }
    const replayWindow = Number(
      process.env.FMS_WEBHOOK_REPLAY_SECONDS ?? DEFAULT_REPLAY_WINDOW_SECONDS,
    );
    if (Math.abs(Date.now() / 1000 - timestamp) > replayWindow) {
      res.status(401).json({ detail: 'Timestamp outside replay window' });
      return;
    }

    // originalUrl keeps the query string; req.path does not. Both are taken
    // from the URL as received, which is what FMS signed.
    const [pathname, query = ''] = req.originalUrl.split('?');
    const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const expected = crypto
      .createHmac('sha256', secret)
      .update(['POST', pathname ?? '', query, timestampHeader, nonce, bodyHash].join('\n'))
      .digest('hex');

    if (!constantTimeEquals(expected, signature)) {
      res.status(401).json({ detail: 'Bad signature' });
      return;
    }

    r.fmsTimestamp = timestamp;
    r.fmsNonce = nonce;
    r.fmsSignature = signature;
    next();
  };
}
