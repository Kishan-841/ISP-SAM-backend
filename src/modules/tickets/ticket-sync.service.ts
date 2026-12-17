import { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import {
  getRetentionClient,
  RetentionHttpError,
  type RetentionCircuit,
  type RetentionClient,
  type RetentionTicket,
} from '../../services/integrations/retention/index.js';

/**
 * Pull support tickets from the retention platform into SAM.
 *
 * Their API requires user_id or circuit_id on every call, so there is no
 * "what changed" sweep — we walk our own customers. At their documented 60
 * calls a minute, 742 customers is about 13 minutes of wall clock, which is
 * why this is a background pass and not something a page waits on.
 *
 * Two things keep the call count near one per customer:
 *
 *  - /circuits is asked first. It returns the counts, so it alone tells us
 *    whether anything happened.
 *  - Tickets are only fetched when the counts say so: something is open, the
 *    lifetime count moved, or we have never fetched for this customer.
 *    A quiet customer costs exactly one call per pass.
 */

/** Their published limit is 60/min; we pace below it and leave headroom for
 *  anything else of ours that talks to them. */
const CALLS_PER_MINUTE = 50;
const MIN_CALL_GAP_MS = Math.ceil(60_000 / CALLS_PER_MINUTE);

export type SyncOutcome = {
  accountsWalked: number;
  summariesUpdated: number;
  ticketsUpserted: number;
  accountsFailed: number;
  /** Customers the retention platform has never heard of. */
  notFound: number;
  apiCalls: number;
};

/** Simple pacer. Nothing clever: the limit is per minute and our calls are
 *  sequential, so an even gap is both sufficient and easy to reason about. */
class Pacer {
  private last = 0;
  count = 0;
  async wait(): Promise<void> {
    const gap = Date.now() - this.last;
    if (this.last !== 0 && gap < MIN_CALL_GAP_MS) {
      await new Promise((r) => setTimeout(r, MIN_CALL_GAP_MS - gap));
    }
    this.last = Date.now();
    this.count++;
  }
}

/** A circuit id we can send them. Their ids are numeric; ours occasionally
 *  hold something else entirely (an IP address got typed into one), so a
 *  value that cannot be a circuit id is not worth a call. */
function usableCircuitId(value: string | null): string | null {
  const v = (value ?? '').trim();
  if (!v || v.includes('/') || v.includes(',')) return null;
  return v;
}

/** Usernames occasionally hold two slugs ("aus_akurdi / asl_nigadi"). Take
 *  the first — it is the one their platform knows. */
function usableUserId(value: string | null): string | null {
  const first = (value ?? '').split(/[/,;]/)[0]?.trim();
  return first && first.length > 0 ? first : null;
}

type Target = {
  id: string;
  circuitId: string | null;
  userName: string | null;
  lifetimeSeen: number | null;
  /** What we last recorded as open. A ticket closing moves this to 0 while
   *  the lifetime count stays put, so it has to be a refetch trigger too. */
  openSeen: number;
  everFetched: boolean;
};

async function loadTargets(accountIds?: string[]): Promise<Target[]> {
  const rows = await prisma.account.findMany({
    where: {
      contractStatus: { not: 'TERMINATED' },
      ...(accountIds ? { id: { in: accountIds } } : {}),
    },
    select: {
      id: true,
      circuitId: true,
      userName: true,
      ticketSummary: { select: { lifetimeCount: true, openCount: true, syncedAt: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => ({
    id: r.id,
    circuitId: r.circuitId,
    userName: r.userName,
    lifetimeSeen: r.ticketSummary?.lifetimeCount ?? null,
    openSeen: r.ticketSummary?.openCount ?? 0,
    everFetched: Boolean(r.ticketSummary?.syncedAt),
  }));
}

async function writeSummary(accountId: string, c: RetentionCircuit): Promise<void> {
  const data = {
    openCount: c.openCount,
    last30dCount: c.last30dCount,
    lifetimeCount: c.lifetimeCount,
    lastRaisedAt: c.lastRaisedAt,
    theirPlan: c.plan,
    theirBandwidthMbps: c.bandwidthMbps,
    theirPriority: c.priority,
    theirZone: c.zone,
    accountManager: c.accountManager,
    riskLevel: c.riskLevel,
    riskUrgency: c.riskUrgency,
    activationDate: c.activationDate,
    expiryDate: c.expiryDate,
    syncedAt: new Date(),
    syncError: null,
  };
  await prisma.accountTicketSummary.upsert({
    where: { accountId },
    create: { accountId, ...data },
    update: data,
  });
}

async function writeFailure(accountId: string, message: string): Promise<void> {
  await prisma.accountTicketSummary.upsert({
    where: { accountId },
    // A failure must not invent counts, so a first-ever failure records the
    // reason against zeros and leaves syncedAt null — which is how the UI
    // knows these numbers were never real.
    create: { accountId, syncError: message.slice(0, 500) },
    update: { syncError: message.slice(0, 500) },
  });
}

async function upsertTickets(accountId: string, tickets: RetentionTicket[]): Promise<number> {
  let n = 0;
  for (const t of tickets) {
    const data = {
      accountId,
      circuitId: t.circuitId,
      userId: t.userId,
      customerName: t.customerName,
      status: t.status,
      isOpen: t.isOpen,
      priority: t.priority,
      category: t.category,
      natureOf: t.natureOf,
      typeOf: t.typeOf,
      description: t.description,
      assignedTo: t.assignedTo,
      addedBy: t.addedBy,
      raisedAt: t.raisedAt,
      lastUpdatedAt: t.lastUpdatedAt,
      closedAt: t.closedAt,
      ageHours: t.ageHours,
      tatHours: t.tatHours,
      grievance: t.grievance,
      repeatInfo: (t.repeatInfo ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      riskLevel: t.riskLevel,
      syncedAt: new Date(),
    };
    // complaint_no is unique, so a re-sent ticket updates in place. This is
    // what makes an overlapping updated_since window harmless.
    await prisma.supportTicket.upsert({
      where: { complaintNo: t.complaintNo },
      create: { complaintNo: t.complaintNo, ...data },
      update: data,
    });
    n++;
  }
  return n;
}

async function fetchAllPages(
  client: RetentionClient,
  circuitId: string | null,
  userId: string | null,
  pacer: Pacer,
): Promise<RetentionTicket[]> {
  const out: RetentionTicket[] = [];
  let page = 1;
  // Bounded so a server that always reports another page cannot spin here.
  for (let guard = 0; guard < 25; guard++) {
    await pacer.wait();
    const res = await client.listTickets({
      ...(circuitId ? { circuitId } : { userId: userId! }),
      status: 'all',
      perPage: 200,
      page,
    });
    out.push(...res.items);
    if (page >= res.pages) break;
    page++;
  }
  return out;
}

/**
 * One pass. Never throws: a customer that fails is recorded against that
 * customer and the walk continues, because one bad circuit id must not cost
 * the other 741 their refresh.
 */
export async function runRetentionSyncOnce(opts: { accountIds?: string[] } = {}): Promise<SyncOutcome> {
  const client = getRetentionClient();
  const pacer = new Pacer();
  const out: SyncOutcome = {
    accountsWalked: 0, summariesUpdated: 0, ticketsUpserted: 0,
    accountsFailed: 0, notFound: 0, apiCalls: 0,
  };

  for (const target of await loadTargets(opts.accountIds)) {
    out.accountsWalked++;
    const circuitId = usableCircuitId(target.circuitId);
    const userId = usableUserId(target.userName);
    if (!circuitId && !userId) {
      await writeFailure(target.id, 'No usable circuit id or username to ask the retention API with');
      out.accountsFailed++;
      continue;
    }

    try {
      await pacer.wait();
      let circuits = await client.getCircuits(circuitId ? { circuitId } : { userId: userId! });
      // Their platform may know the customer by username even when our
      // circuit id is wrong, so one fallback is worth the extra call.
      if (circuits.length === 0 && circuitId && userId) {
        await pacer.wait();
        circuits = await client.getCircuits({ userId });
      }
      if (circuits.length === 0) {
        await writeFailure(target.id, 'The retention platform has no circuit matching this customer');
        out.notFound++;
        continue;
      }

      // A customer can hold several circuits; the counts are the sum, and the
      // commercial fields come from the first, which is their primary.
      const primary = circuits[0]!;
      const merged: RetentionCircuit = {
        ...primary,
        openCount: circuits.reduce((s, c) => s + c.openCount, 0),
        last30dCount: circuits.reduce((s, c) => s + c.last30dCount, 0),
        lifetimeCount: circuits.reduce((s, c) => s + c.lifetimeCount, 0),
      };
      await writeSummary(target.id, merged);
      out.summariesUpdated++;

      const countMoved = target.lifetimeSeen === null || merged.lifetimeCount !== target.lifetimeSeen;
      // `openSeen > 0` is the one that catches a ticket CLOSING: their open
      // count drops to zero while the lifetime count never moves, so without
      // it our copy would stay "Open" for good.
      const worthFetching =
        merged.openCount > 0 || target.openSeen > 0 || countMoved || !target.everFetched;
      if (!worthFetching || merged.lifetimeCount === 0) continue;

      for (const c of circuits) {
        const tickets = await fetchAllPages(client, c.circuitId, c.userId, pacer);
        out.ticketsUpserted += await upsertTickets(target.id, tickets);
      }
    } catch (err) {
      const message =
        err instanceof RetentionHttpError
          ? `${err.statusCode || 'network'}: ${err.message}`
          : err instanceof Error
            ? err.message
            : 'Unknown error';
      await writeFailure(target.id, message);
      out.accountsFailed++;
    }
  }

  out.apiCalls = pacer.count;
  return out;
}
