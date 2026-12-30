import { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';

/**
 * Apply one FMS degradation event.
 *
 * Two different idempotency keys are at work and they are not the same
 * thing: `event_id` dedupes DELIVERIES (FMS retries, and says the same
 * event can arrive twice), while `degradation.id` identifies the thing
 * being described across its start and its end.
 */

export type FmsEvent = {
  event_id?: unknown;
  type?: unknown;
  sent_at?: unknown;
  degradation?: Record<string, unknown>;
};

export type ApplyResult =
  | { outcome: 'APPLIED'; degradationId: string; accountId: string | null }
  | { outcome: 'DUPLICATE' }
  | { outcome: 'STALE' }
  | { outcome: 'INVALID'; reason: string };

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/** FMS sends RFC 3339 with an offset, so Date parses it correctly. */
function parseStamp(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Trim + casefold, the single normaliser for circuit comparison. */
const circuitKey = (v: string | null | undefined): string => (v ?? '').trim().toLowerCase();

/**
 * The SAM customer holding this circuit.
 *
 * Case-insensitive on both sides via one function, because comparing in
 * SQL and again in JS is how an owner gets missed.
 *
 * Reports WHY it failed, not just that it did. Those two reasons are not
 * equivalent: 'none' means no SAM customer holds the circuit, while
 * 'ambiguous' means several did and we refused to coin-flip. Ambiguity is
 * reachable even though accounts.circuit_id is unique, because the index
 * is on the raw value while this compares trimmed and casefolded — so
 * "1100183" and "1100183 " are two legal rows that collide here. The
 * colliding customers can belong to different teams, which is why the
 * distinction is kept rather than flattened to "unmatched".
 */
async function matchAccount(
  circuitId: string | null,
): Promise<{ accountId: string | null; note: string | null }> {
  const key = circuitKey(circuitId);
  if (!key) return { accountId: null, note: 'none' };
  const rows = await prisma.account.findMany({
    where: { circuitId: { not: null } },
    select: { id: true, circuitId: true },
  });
  const hits = rows.filter((r) => circuitKey(r.circuitId) === key);
  if (hits.length === 1) return { accountId: hits[0]!.id, note: null };
  return { accountId: null, note: hits.length === 0 ? 'none' : 'ambiguous' };
}

export async function applyFmsEvent(
  event: FmsEvent,
  meta: { signature?: string; timestamp?: string; remoteAddr?: string },
): Promise<ApplyResult> {
  const eventId = str(event.event_id);
  const type = str(event.type);
  const d = event.degradation;
  if (!eventId) return { outcome: 'INVALID', reason: 'event_id missing' };
  if (!type) return { outcome: 'INVALID', reason: 'type missing' };
  if (!d || typeof d !== 'object') return { outcome: 'INVALID', reason: 'degradation missing' };

  const fmsId = typeof d.id === 'number' && Number.isFinite(d.id) ? Math.trunc(d.id) : null;
  if (fmsId === null) return { outcome: 'INVALID', reason: 'degradation.id missing' };

  const degradedSince = parseStamp(d.degraded_since);
  if (!degradedSince) return { outcome: 'INVALID', reason: 'degraded_since missing' };

  // sent_at orders events; fall back to now so a missing one does not make
  // every later event look stale.
  const sentAt = parseStamp(event.sent_at) ?? new Date();
  const circuitId = str(d.circuit_id);

  // Have we already handled this delivery? FMS retries, and says the same
  // event can arrive twice.
  const seen = await prisma.integrationEvent.findUnique({
    where: { externalEventId: eventId },
    select: { id: true },
  });
  if (seen) return { outcome: 'DUPLICATE' };

  const { accountId, note: matchNote } = await matchAccount(circuitId);

  const data = {
    state: str(d.state) ?? (type.endsWith('.ended') ? 'ended' : 'open'),
    nowState: str(d.now) ?? 'degraded',
    degradedSince,
    detectedAt: parseStamp(d.detected_at),
    endedAt: parseStamp(d.ended_at),
    circuitId,
    customerName: str(d.customer),
    priority: str(d.priority),
    designedPaths: str(d.designed_paths),
    livePaths: str(d.live_paths),
    summary: str(d.summary),
    site: str(d.site),
    switchName: str(d.switch),
    port: str(d.port),
    faults: (d.faults ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    incident: (d.incident ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    accountId,
    matchNote,
    lastEventAt: sentAt,
  };

  // Only move the record forward. FMS retries for up to 24 hours, so a
  // delayed `started` can land after the `ended` — applying it would
  // reopen a degradation that is over and show a customer as impaired
  // when they are fine.
  const existing = await prisma.illDegradation.findUnique({
    where: { fmsId },
    select: { id: true, lastEventAt: true },
  });
  const stale = Boolean(existing && existing.lastEventAt > sentAt);

  if (!stale) {
    if (existing) await prisma.illDegradation.update({ where: { fmsId }, data });
    else await prisma.illDegradation.create({ data: { fmsId, ...data } });
  }

  // The delivery record is written LAST, with its final status. Writing it
  // first would need a "received" state the enum does not have; writing it
  // last is safe because applying is idempotent — the degradation upserts
  // on fmsId and the guard above refuses to go backwards, so a retry that
  // slipped through reaches the same end state.
  try {
    await prisma.integrationEvent.create({
      data: {
        source: 'FMS',
        eventType: type,
        externalEventId: eventId,
        occurredAt: sentAt,
        status: stale ? 'REJECTED' : 'PROCESSED',
        statusReason: stale
          ? 'Older than the event already applied — ignored so a retried start cannot reopen an ended degradation'
          : accountId
            ? null
            : circuitId
              ? `No SAM customer holds circuit ${circuitId}`
              : 'FMS sent no circuit id',
        accountId,
        payload: event as unknown as Prisma.InputJsonValue,
        signatureHeader: meta.signature ?? null,
        timestampHeader: meta.timestamp ?? null,
        remoteAddr: meta.remoteAddr ?? null,
      },
    });
  } catch (err) {
    // Two copies of one delivery raced. Both reached the same state, so
    // the loser just reports the duplicate.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { outcome: 'DUPLICATE' };
    }
    throw err;
  }

  if (stale) return { outcome: 'STALE' };
  const saved = await prisma.illDegradation.findUniqueOrThrow({
    where: { fmsId },
    select: { id: true },
  });
  return { outcome: 'APPLIED', degradationId: saved.id, accountId };
}
