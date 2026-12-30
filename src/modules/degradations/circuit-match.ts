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

export type CircuitHolder = { id: string; circuitId: string | null };

/** Pure: decide a match against an already-loaded set of accounts. */
export function matchAgainst(
  circuitId: string | null | undefined,
  accounts: CircuitHolder[],
): CircuitMatch {
  const key = circuitKey(circuitId);
  if (!key) return { accountId: null, note: 'no_circuit' };
  const hits = accounts.filter((a) => circuitKey(a.circuitId) === key);
  if (hits.length === 1) return { accountId: hits[0]!.id, note: null };
  return { accountId: null, note: hits.length === 0 ? 'none' : 'ambiguous' };
}

export function loadCircuitHolders(): Promise<CircuitHolder[]> {
  return prisma.account.findMany({
    where: { circuitId: { not: null } },
    select: { id: true, circuitId: true },
  });
}

export async function matchCircuit(circuitId: string | null): Promise<CircuitMatch> {
  return matchAgainst(circuitId, await loadCircuitHolders());
}

/**
 * Re-check every degradation that has no customer.
 *
 * A degradation can arrive before SAM knows the circuit — FMS tracks
 * circuits SAM has not imported yet, and circuit ids get corrected by
 * import, bulk edit, manual edit and the CRM upsert. Without this, such a
 * row stays unmatched for ever: the SAM who owns the customer never sees
 * it, and it keeps appearing in the triage view of people who should no
 * longer be looking at it.
 *
 * Done here rather than by hooking each of those four write paths, because
 * a fifth would be added one day and would silently not reconcile. Cheap:
 * it reads nothing when there is nothing unmatched.
 *
 * Returns how many rows changed, for tests and logging.
 */
export async function reconcileUnmatched(): Promise<number> {
  const orphans = await prisma.illDegradation.findMany({
    where: { accountId: null },
    select: { id: true, circuitId: true, matchNote: true },
  });
  if (orphans.length === 0) return 0;

  const accounts = await loadCircuitHolders();
  let changed = 0;

  for (const o of orphans) {
    const m = matchAgainst(o.circuitId, accounts);
    if (m.accountId === null && m.note === o.matchNote) continue;
    await prisma.illDegradation.update({
      where: { id: o.id },
      data: { accountId: m.accountId, matchNote: m.note },
    });
    changed += 1;
  }
  return changed;
}
