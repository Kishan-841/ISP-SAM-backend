import { prisma } from '../../prisma.js';

/**
 * Matching an FMS circuit id to a SAM customer.
 *
 * ONE normaliser and ONE matching rule, used by the webhook that ingests a
 * degradation and by the reconciler that re-checks the unmatched ones.
 * Having two copies of "how a circuit id is compared" is what produced the
 * SQL-lower/btrim versus JS trim/toLowerCase bug in the ticket matcher, so
 * there is deliberately only one of each here.
 */

/** Trim and casefold. The only way a circuit id is ever compared. */
export const circuitKey = (v: string | null | undefined): string =>
  (v ?? '').trim().toLowerCase();

/**
 * Why a degradation has no customer. These are NOT interchangeable:
 *
 * - 'none'       — no SAM customer holds this circuit. Genuine triage work.
 * - 'ambiguous'  — several did, so we refused to coin-flip. Reachable even
 *                  though accounts.circuit_id is unique, because the index
 *                  is on the raw value while this compares normalised.
 * - 'no_circuit' — FMS sent no circuit id at all, so ownership is
 *                  undetermined rather than absent.
 *
 * Only 'none' is safe to show to a SAM_HEAD: the other two can describe a
 * customer on another team.
 */
export type MatchNote = 'none' | 'ambiguous' | 'no_circuit';

export type CircuitMatch = { accountId: string | null; note: MatchNote | null };

export type CircuitHolder = {
  id: string;
  circuitId: string | null;
  /** Needed to tell a harmless duplicate from a cross-team one. */
  samOwnerId?: string | null;
};

/** Normalised circuit key → the accounts holding it. */
export type CircuitIndex = Map<string, CircuitHolder[]>;

export function buildCircuitIndex(accounts: CircuitHolder[]): CircuitIndex {
  const index: CircuitIndex = new Map();
  for (const a of accounts) {
    const key = circuitKey(a.circuitId);
    if (!key) continue;
    const bucket = index.get(key);
    if (bucket) bucket.push(a);
    else index.set(key, [a]);
  }
  return index;
}

/** Pure: decide a match against a prebuilt index. */
export function matchInIndex(
  circuitId: string | null | undefined,
  index: CircuitIndex,
): CircuitMatch {
  const key = circuitKey(circuitId);
  if (!key) return { accountId: null, note: 'no_circuit' };
  const hits = index.get(key) ?? [];
  if (hits.length === 1) return { accountId: hits[0]!.id, note: null };
  return { accountId: null, note: hits.length === 0 ? 'none' : 'ambiguous' };
}

/** Pure: decide a match against an already-loaded set of accounts. */
export function matchAgainst(
  circuitId: string | null | undefined,
  accounts: CircuitHolder[],
): CircuitMatch {
  return matchInIndex(circuitId, buildCircuitIndex(accounts));
}

export function loadCircuitHolders(): Promise<CircuitHolder[]> {
  return prisma.account.findMany({
    where: { circuitId: { not: null } },
    select: { id: true, circuitId: true, samOwnerId: true },
  });
}

export async function matchCircuit(circuitId: string | null): Promise<CircuitMatch> {
  return matchAgainst(circuitId, await loadCircuitHolders());
}

/**
 * Re-check which customer every degradation belongs to.
 *
 * Both directions matter, and only one of them is obvious:
 *
 * - A degradation can arrive BEFORE SAM knows the circuit. Without this
 *   the row stays unmatched for ever: the SAM who owns the customer never
 *   sees it, and it keeps appearing to whoever is triaging.
 * - An account\'s circuit id can be CHANGED afterwards — it is editable on
 *   the customer form and rewritten by the Excel import. A degradation
 *   already attached then stays attached to a customer who no longer holds
 *   that circuit, which is a stale authorisation: the wrong SAM keeps
 *   seeing it, and the right one never does.
 *
 * So every row is re-derived from current accounts, not just the orphans.
 *
 * Done here rather than by hooking the write paths that can change a
 * circuit id, because a new one would be added some day and would silently
 * not reconcile. If this table ever grows past a few thousand rows it
 * should move to a periodic job like the ticket sync; at that size the
 * narrow projection below costs less than the round trip.
 *
 * Returns how many rows changed, for tests and logging.
 */
export async function reconcileMatches(): Promise<number> {
  const rows = await prisma.illDegradation.findMany({
    select: { id: true, circuitId: true, accountId: true, matchNote: true },
  });
  if (rows.length === 0) return 0;

  const index = buildCircuitIndex(await loadCircuitHolders());
  let changed = 0;

  for (const r of rows) {
    let m = matchInIndex(r.circuitId, index);

    // A collision appearing later should not strip a good attachment —
    // but only when keeping it cannot show one SAM another SAM's
    // customer.
    //
    // The common duplicate is one customer entered twice under the same
    // owner. There the degradation belongs to that owner either way, so
    // detaching would take it from the SAM whose customer it is and
    // protect nobody.
    //
    // When the holders span owners, which of them the degradation
    // describes is exactly what is unknown, so keeping it on one is a
    // guess that shows the other's customer to the wrong SAM. That
    // detaches and goes to the org-wide roles, who can see every customer
    // anyway and are the ones able to fix the duplicate.
    if (m.note === 'ambiguous' && r.accountId) {
      const holders = index.get(circuitKey(r.circuitId)) ?? [];
      const attached = holders.find((h) => h.id === r.accountId);
      const oneOwner =
        holders.length > 0 &&
        holders.every((h) => (h.samOwnerId ?? null) === (holders[0]!.samOwnerId ?? null));
      if (attached && oneOwner) m = { accountId: r.accountId, note: 'ambiguous' };
    }

    if (m.accountId === r.accountId && m.note === r.matchNote) continue;

    // Compare-and-swap on the values this decision was made from. A
    // concurrent request that already corrected the row wins and this one
    // is a no-op, rather than writing a conclusion drawn from a state that
    // has since moved. updateMany also matches zero rows instead of
    // throwing when a row was deleted mid-loop, which would otherwise
    // abandon every row after it.
    const res = await prisma.illDegradation.updateMany({
      // circuitId is in the guard because the decision was derived from
      // it: if the row's own circuit changed under us, this conclusion is
      // about a value that no longer applies.
      where: {
        id: r.id,
        circuitId: r.circuitId,
        accountId: r.accountId,
        matchNote: r.matchNote,
      },
      data: { accountId: m.accountId, matchNote: m.note },
    });
    changed += res.count;
  }
  return changed;
}
