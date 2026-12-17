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
 *  anything else of ours that talks to them — the ticket detail page makes a
 *  live call per view and shares the same budget. */
const CALLS_PER_MINUTE = 50;
const MIN_CALL_GAP_MS = Math.ceil(60_000 / CALLS_PER_MINUTE);

/**
 * A 429 means we shared the minute with something else, not that this
 * customer is broken — their limit is per minute, so waiting past the
 * boundary is the whole fix. Without this the customer is recorded as
 * failed and waits a full 30 minutes for the next pass.
 */
// Long enough to cross their per-minute boundary in production; near-zero
// under test, where the point being asserted is the retry happening at all
// and a real wait would just make the suite take a minute.
const RETRY_WAITS_MS =
  process.env.NODE_ENV === 'test' ? [5, 10] : [20_000, 40_000];

async function withRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      const retryable = err instanceof RetentionHttpError && err.retryable;
      const wait = RETRY_WAITS_MS[attempt];
      if (!retryable || wait === undefined) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

export type SyncOutcome = {
  accountsWalked: number;
  summariesUpdated: number;
  ticketsUpserted: number;
  accountsFailed: number;
  /** Customers the retention platform has never heard of. */
  notFound: number;
  /** Tickets the platform returned that do not belong to the customer we
   *  asked about, or that are already owned by a different customer. Never
   *  written; counted so a mis-match is visible rather than silent. */
  ticketsRejected: number;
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

/** Normalised form used for every circuit-id comparison, on both sides of
 *  every check. Doing it in one place is what stops the DB query and the
 *  JS comparison from disagreeing about who owns a circuit. */
function circuitKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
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

/**
 * Which of these circuits already belong to an account other than `self`.
 *
 * Two rules, learned the hard way, and they pull against each other:
 *
 *  - Ask FRESH, at the moment of claiming. A pass takes about fifteen
 *    minutes and a circuit id can be edited inside that window, through
 *    the customer edit screen or the bulk-update upload. A snapshot taken
 *    at the start saying "nobody owns this" is how the wrong customer
 *    ends up claiming it.
 *
 *  - Normalise in exactly ONE place. Comparing in SQL and again in JS
 *    means two normalisers that must agree forever, and they do not:
 *    Postgres btrim() strips spaces, while JS trim() also strips tabs,
 *    newlines and non-breaking spaces, and lower() is locale-dependent
 *    where toLowerCase() is not. An owner the query fails to match looks
 *    unowned — the same leak, reached by a different route.
 *
 * So the query is deliberately dumb: every account that holds a circuit
 * id, which is a few hundred narrow rows. circuitKey() then decides, once,
 * in one language.
 */
async function foreignCircuits(circuitIds: string[], self: string): Promise<Set<string>> {
  const wanted = new Set(circuitIds.map(circuitKey).filter((k) => k.length > 0));
  if (wanted.size === 0) return new Set();

  const rows = await prisma.account.findMany({
    where: { circuitId: { not: null } },
    select: { id: true, circuitId: true },
  });

  const foreign = new Set<string>();
  for (const row of rows) {
    const key = circuitKey(row.circuitId);
    if (!wanted.has(key)) continue;
    // Ambiguous ownership (two accounts, one circuit) is foreign to
    // everyone, so nobody claims its tickets.
    if (row.id !== self) foreign.add(key);
  }
  return foreign;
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

/**
 * Does this ticket actually belong to the customer we are syncing?
 *
 * The platform can hand back more than we asked for: a username lookup
 * returns EVERY circuit that user holds, and several of those may be
 * separate customers in SAM. Attributing all of them to whichever account
 * happened to trigger the lookup would show one SAM another SAM's tickets,
 * because the read side scopes by account. So each ticket has to carry the
 * identifier we matched on.
 */
function belongsToAccount(
  t: RetentionTicket,
  expect: { circuitId: string | null; userId: string | null },
): boolean {
  // Matched by circuit: the ticket must carry that circuit.
  if (expect.circuitId) return circuitKey(t.circuitId) === circuitKey(expect.circuitId);
  // Matched by username only (we had no usable circuit id): the ticket must
  // carry that username.
  if (expect.userId) return circuitKey(t.userId) === circuitKey(expect.userId);
  return false;
}

async function upsertTickets(
  accountId: string,
  tickets: RetentionTicket[],
  expect: { circuitId: string | null; userId: string | null },
): Promise<{ written: number; rejected: number }> {
  let written = 0;
  let rejected = 0;

  for (const t of tickets) {
    if (!belongsToAccount(t, expect)) {
      rejected++;
      continue;
    }

    const data = {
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

    // Claim atomically. A read-then-write leaves a window where the manual
    // ADMIN sync and the 30-minute job can interleave and re-parent a
    // ticket between them — the very thing the ownership check exists to
    // stop. updateMany evaluates its WHERE and writes in one statement, so
    // "unowned, or already ours" is checked at the moment of writing.
    const claimed = await prisma.supportTicket.updateMany({
      where: { complaintNo: t.complaintNo, OR: [{ accountId: null }, { accountId }] },
      data: { ...data, accountId },
    });
    if (claimed.count > 0) {
      written++;
      continue;
    }

    // Nothing matched: either the ticket is new, or it belongs to someone
    // else. Creating decides which — the unique index on complaintNo is the
    // referee, and it cannot race.
    try {
      await prisma.supportTicket.create({
        data: { complaintNo: t.complaintNo, accountId, ...data },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // It exists and is owned by another customer.
        rejected++;
        continue;
      }
      throw err;
    }
    written++;
  }
  return { written, rejected };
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
    const res = await withRetry(() =>
      client.listTickets({
        ...(circuitId ? { circuitId } : { userId: userId! }),
        status: 'all',
        perPage: 200,
        page,
      }),
    );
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
    accountsFailed: 0, notFound: 0, ticketsRejected: 0, apiCalls: 0,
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
      let circuits = await withRetry(() =>
        client.getCircuits(circuitId ? { circuitId } : { userId: userId! }),
      );
      // How we matched decides what we may claim, so it is tracked rather
      // than inferred later.
      let matchedByCircuit = Boolean(circuitId);
      // Their platform may know the customer by username even when our
      // circuit id is wrong, so one fallback is worth the extra call.
      if (circuits.length === 0 && userId) {
        await pacer.wait();
        circuits = await withRetry(() => client.getCircuits({ userId }));
        matchedByCircuit = false;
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

      // Which of these circuits may we claim?
      //
      // Matched by circuit id: just that one — their API already filtered to
      // it, and the ticket must carry it.
      //
      // Matched by username: the lookup returns EVERY circuit that user
      // holds, and some of those are separate customers in SAM. Claiming
      // them all would put one customer's tickets on another's page, and
      // the read side scopes by account, so the wrong SAM would see them.
      // Any circuit another account already owns is therefore dropped.
      let ours = circuits;
      let expect: { circuitId: string | null; userId: string | null };
      if (matchedByCircuit && circuitId) {
        expect = { circuitId, userId: null };
        ours = circuits.filter((c) => circuitKey(c.circuitId) === circuitKey(circuitId));
      } else {
        expect = { circuitId: null, userId };
        const foreign = await foreignCircuits(
          circuits.map((c) => c.circuitId),
          target.id,
        );
        const before = ours.length;
        ours = circuits.filter((c) => !foreign.has(circuitKey(c.circuitId)));
        out.ticketsRejected += before - ours.length;
      }
      for (const c of ours) {
        const tickets = await fetchAllPages(client, c.circuitId, c.userId, pacer);
        const { written, rejected } = await upsertTickets(target.id, tickets, expect);
        out.ticketsUpserted += written;
        out.ticketsRejected += rejected;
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
