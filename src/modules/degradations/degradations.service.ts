import type { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import { buildAccountScope, type DashboardRequester } from '../dashboard/dashboard.service.js';
import { reconcileMatches } from './circuit-match.js';

/**
 * Reading ILL degradations out of SAM's mirror of FMS.
 *
 * A degradation is a customer running WITHOUT their designed redundancy —
 * a dual-path circuit down to one path. They are still up. The reason a SAM
 * needs to see it is that the customer usually does not know, and the next
 * fault takes them down with no fallback left.
 *
 * Scoping is the same rule as tickets and for the same reason: a SAM sees
 * their own customers, a SAM_HEAD their team's, ADMIN all of it. It is
 * applied by joining through Account, never by filtering on circuit id, so
 * an unmatched degradation cannot leak a customer a SAM may not see.
 */

export type DegradationRow = {
  id: string;
  fmsId: number;
  state: string;
  nowState: string;
  degradedSince: string;
  /** When FMS noticed, which is later than when it started. */
  detectedAt: string | null;
  endedAt: string | null;
  /** Hours degraded: to now while open, to ended_at once over. */
  degradedHours: number;
  circuitId: string | null;
  /** FMS's own label for the customer. Shown when we matched nobody. */
  fmsCustomerName: string | null;
  priority: string | null;
  designedPaths: string | null;
  livePaths: string | null;
  summary: string | null;
  site: string | null;
  switchName: string | null;
  port: string | null;
  faults: unknown;
  incident: unknown;
  customer: {
    id: string;
    clientName: string;
    companyName: string | null;
    circuitId: string | null;
    currentArc: number | null;
  } | null;
  samOwner: { id: string; name: string } | null;
};

/**
 * `down` is not a state FMS sends — it is `ended` + `now: no_service`,
 * meaning the degradation ended because the surviving path failed too.
 * It gets its own filter because it is the most serious thing in the feed
 * and would otherwise sit inside "ended", which reads as resolved.
 */
export type DegradationFilter = 'active' | 'down' | 'restored' | 'all';

const SELECT = {
  id: true, fmsId: true, state: true, nowState: true, degradedSince: true,
  detectedAt: true, endedAt: true, circuitId: true, customerName: true, priority: true,
  designedPaths: true, livePaths: true, summary: true, site: true,
  switchName: true, port: true, faults: true, incident: true,
  account: {
    select: {
      id: true, clientName: true, companyName: true, circuitId: true,
      currentArc: true,
      samOwner: { select: { id: true, name: true } },
    },
  },
} as const;

type Raw = Prisma.IllDegradationGetPayload<{ select: typeof SELECT }>;

function toRow(d: Raw, now: number): DegradationRow {
  const until = d.endedAt ? d.endedAt.getTime() : now;
  return {
    id: d.id,
    fmsId: d.fmsId,
    state: d.state,
    nowState: d.nowState,
    degradedSince: d.degradedSince.toISOString(),
    detectedAt: d.detectedAt?.toISOString() ?? null,
    endedAt: d.endedAt?.toISOString() ?? null,
    degradedHours: Math.max(0, Math.round((until - d.degradedSince.getTime()) / 3_600_000)),
    circuitId: d.circuitId,
    fmsCustomerName: d.customerName,
    priority: d.priority,
    designedPaths: d.designedPaths,
    livePaths: d.livePaths,
    summary: d.summary,
    site: d.site,
    switchName: d.switchName,
    port: d.port,
    faults: d.faults ?? null,
    incident: d.incident ?? null,
    customer: d.account
      ? {
          id: d.account.id,
          clientName: d.account.clientName,
          companyName: d.account.companyName,
          circuitId: d.account.circuitId,
          // Prisma Decimal — coerced here so the client gets a number to
          // format, not a string that sorts lexically.
          currentArc: d.account.currentArc === null ? null : Number(d.account.currentArc),
        }
      : null,
    samOwner: d.account?.samOwner
      ? { id: d.account.samOwner.id, name: d.account.samOwner.name }
      : null,
  };
}

/**
 * Who may see a degradation that matched no customer.
 *
 * FMS sends every ILL degradation it tracks, including circuits SAM does
 * not hold. Those belong in front of whoever can fix the mapping — the
 * people who work the triage queue and run the imports — and not in front
 * of a SAM, for whom it is someone else\'s circuit at best.
 *
 * A SAM_HEAD sees only the genuinely unknown ones. An AMBIGUOUS match
 * means several SAM customers hold that circuit, and those customers can
 * sit in different teams — so FMS\'s own label for the customer would be
 * a glimpse across a team boundary a SAM_HEAD is not meant to cross.
 * Those go to the org-wide roles, who can see every customer anyway and
 * are the ones able to fix the duplicate.
 */
const ORG_WIDE_ROLES = ['ADMIN', 'ACCOUNTS', 'SUPER_ADMIN_2'];

function unmatchedScope(role: string): Prisma.IllDegradationWhereInput | null {
  if (ORG_WIDE_ROLES.includes(role)) return { accountId: null };
  if (role === 'SAM_HEAD') {
    // A positive allowlist, not "anything but ambiguous". Only 'none' is
    // known to describe a circuit no SAM customer holds; 'ambiguous' and
    // 'no_circuit' can both describe a customer on another team, and a
    // NULL note means nothing has classified the row at all. Listing what
    // is permitted fails closed when a new note is added later.
    // circuitId is belt-and-braces: a blank circuit is classified
    // 'no_circuit' and already excluded, but ownership of a row without a
    // circuit is undetermined and must never reach here by another route.
    return { accountId: null, matchNote: 'none', circuitId: { not: null } };
  }
  return null;
}

export type DegradationFacets = {
  sams: { id: string; name: string; count: number }[];
  priorities: { value: string; count: number }[];
};

export async function listDegradations(opts: {
  requester: DashboardRequester;
  state?: DegradationFilter;
  accountId?: string;
  /** Narrow to one SAM's customers. Ignored for a SAM — they are already it. */
  samId?: string;
  priority?: string;
  /** 'unmatched' = no customer; 'matched' = has one. */
  matched?: 'matched' | 'unmatched';
  limit?: number;
}): Promise<{
  rows: DegradationRow[];
  counts: { active: number; down: number; unmatched: number; total: number };
  facets: DegradationFacets;
}> {
  // Re-derive who each degradation belongs to before deciding who may see
  // it. A degradation can arrive before SAM knows the circuit, and an
  // account's circuit id can change afterwards; either way the fix lands
  // on the Account, not here.
  let reconciled = true;
  try {
    await reconcileMatches();
  } catch (err) {
    // Must not take the list down — but the unmatched rows are now of
    // unknown provenance, so the request continues with less, not more.
    console.error('[degradations] could not reconcile matches:', err);
    reconciled = false;
  }

  const accountScope = await buildAccountScope(opts.requester);

  // The scope a SAM is allowed to see at all, before any filter chip. An
  // unmatched degradation has no account to join through, so it is admitted
  // by role rather than by scope.
  // When reconciliation failed, the unmatched rows may be stale — a row
  // marked 'none' could belong to a customer SAM has since learned about,
  // on another team. The org-wide roles see every customer anyway, so only
  // the SAM_HEAD view is narrowed, and it is narrowed rather than widened.
  const unmatchedWhere = reconciled
    ? unmatchedScope(opts.requester.role)
    : ORG_WIDE_ROLES.includes(opts.requester.role)
      ? unmatchedScope(opts.requester.role)
      : null;
  const visible: Prisma.IllDegradationWhereInput = unmatchedWhere
    ? { OR: [{ account: { is: accountScope } }, unmatchedWhere] }
    : { account: { is: accountScope } };

  const base: Prisma.IllDegradationWhereInput = opts.accountId
    ? { AND: [visible, { accountId: opts.accountId }] }
    : visible;

  // Counts come from `base`, never from the filtered query: "3 active" must
  // not become "1 active" because the Ended chip is selected.
  const filter: Prisma.IllDegradationWhereInput[] = [base];
  if (opts.samId) filter.push({ account: { is: { samOwnerId: opts.samId } } });
  if (opts.priority) filter.push({ priority: opts.priority });
  if (opts.matched === 'unmatched') filter.push({ accountId: null });
  else if (opts.matched === 'matched') filter.push({ accountId: { not: null } });
  if (opts.state === 'active') filter.push({ state: 'open' });
  else if (opts.state === 'down') filter.push({ nowState: 'no_service' });
  else if (opts.state === 'restored') {
    filter.push({ state: { not: 'open' }, nowState: { not: 'no_service' } });
  }

  const [raw, active, down, unmatched, total] = await Promise.all([
    prisma.illDegradation.findMany({
      where: { AND: filter },
      select: SELECT,
      // 'open' sorts after 'ended' alphabetically, so this is DESC to keep
      // live rows ahead of resolved ones if `take` ever truncates. Display
      // order is decided by severity below, not here.
      orderBy: [{ state: 'desc' }, { degradedSince: 'asc' }],
      take: opts.limit ?? 500,
    }),
    prisma.illDegradation.count({ where: { AND: [base, { state: 'open' }] } }),
    prisma.illDegradation.count({ where: { AND: [base, { nowState: 'no_service' }] } }),
    prisma.illDegradation.count({ where: { AND: [base, { accountId: null }] } }),
    prisma.illDegradation.count({ where: base }),
  ]);

  const now = Date.now();
  const rows = raw.map((d) => toRow(d, now)).sort(bySeverity);
  return { rows, counts: { active, down, unmatched, total }, facets: await facetsFor(base) };
}

/**
 * One degradation, by FMS's own id.
 *
 * Authorised through exactly the same scope as the list — including the
 * rule about unmatched rows — so a link cannot reach further than the
 * table it came from. Returns null for both "no such degradation" and
 * "not yours", so the two are indistinguishable to a caller probing ids.
 */
export async function getDegradation(opts: {
  requester: DashboardRequester;
  fmsId: number;
}): Promise<DegradationRow | null> {
  try {
    await reconcileMatches();
  } catch (err) {
    console.error('[degradations] could not reconcile before detail:', err);
    // Fall through: the scope below is built from whatever is stored, and
    // an unmatched row is only reachable by a role allowed to see it.
  }

  const accountScope = await buildAccountScope(opts.requester);
  const unmatchedWhere = unmatchedScope(opts.requester.role);
  const visible: Prisma.IllDegradationWhereInput = unmatchedWhere
    ? { OR: [{ account: { is: accountScope } }, unmatchedWhere] }
    : { account: { is: accountScope } };

  const row = await prisma.illDegradation.findFirst({
    where: { AND: [visible, { fmsId: opts.fmsId }] },
    select: SELECT,
  });
  return row ? toRow(row, Date.now()) : null;
}

/**
 * What the filter dropdowns may offer.
 *
 * Derived from the caller's whole scope, not from the rows on screen, so
 * choosing a SAM does not then remove every other SAM from the list and
 * strand you there.
 */
async function facetsFor(
  base: Prisma.IllDegradationWhereInput,
): Promise<DegradationFacets> {
  const [withOwner, byPriority] = await Promise.all([
    prisma.illDegradation.findMany({
      where: { AND: [base, { accountId: { not: null } }] },
      select: { account: { select: { samOwner: { select: { id: true, name: true } } } } },
    }),
    prisma.illDegradation.groupBy({
      by: ['priority'],
      where: base,
      _count: { _all: true },
    }),
  ]);

  const sams = new Map<string, { id: string; name: string; count: number }>();
  for (const r of withOwner) {
    const o = r.account?.samOwner;
    if (!o) continue;
    const seen = sams.get(o.id);
    if (seen) seen.count += 1;
    else sams.set(o.id, { id: o.id, name: o.name, count: 1 });
  }

  return {
    sams: [...sams.values()].sort((a, b) => a.name.localeCompare(b.name)),
    priorities: byPriority
      .filter((p): p is typeof p & { priority: string } => Boolean(p.priority))
      .map((p) => ({ value: p.priority, count: p._count._all }))
      .sort((a, b) => a.value.localeCompare(b.value)),
  };
}

/**
 * Display order, worst first.
 *
 * Severity does not follow `state`, and sorting on it gets this exactly
 * backwards: a customer with NO SERVICE is `state: 'ended'`, because the
 * degradation ended when their surviving path died. Ordering by state would
 * put the one customer who is actually down below every customer who is
 * merely exposed, and below the ones already fixed.
 *
 * So: down first, then live degradations longest-exposed first, then
 * everything resolved, most recent first.
 */
function severityRank(r: DegradationRow): number {
  if (r.nowState === 'no_service') return 0;
  if (r.state === 'open') return 1;
  return 2;
}

function bySeverity(a: DegradationRow, b: DegradationRow): number {
  const rank = severityRank(a) - severityRank(b);
  if (rank !== 0) return rank;
  // Newest first within a bucket. Longest-exposure-first buried what had
  // just happened under months-old rows — with real data the top of the
  // list was two degradations 159 days old, which is history, not news.
  // The long ones are still findable: the column sorts.
  return Date.parse(b.degradedSince) - Date.parse(a.degradedSince);
}
