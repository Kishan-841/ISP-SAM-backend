/**
 * Who sees which ILL degradation.
 *
 * The scoping rule is the same as everywhere else, and the thing that must
 * not happen is a SAM seeing a customer who is not theirs — including via
 * an unmatched degradation that still carries a circuit id and FMS's own
 * name for the customer.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { prisma } from '../src/prisma.js';
import { resetDb, seedAccount, seedUser } from './helpers/db.js';
import { authedGet, tokenFor } from './helpers/auth.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
});

async function seedDegradation(over: Record<string, unknown> = {}) {
  return prisma.illDegradation.create({
    data: {
      fmsId: Math.floor(Math.random() * 1_000_000),
      state: 'open',
      nowState: 'degraded',
      degradedSince: new Date(Date.now() - 5 * 3_600_000),
      lastEventAt: new Date(),
      designedPaths: 'dual',
      livePaths: 'single',
      ...over,
    },
  });
}

async function get(user: { id: string; role: string }, qs = '') {
  const token = await tokenFor(user.id, user.role as Parameters<typeof tokenFor>[1]);
  return authedGet(app, `/degradations${qs}`, token);
}

describe('GET /degradations', () => {
  it('shows a SAM only their own customers', async () => {
    const mine = await seedUser({ email: 'mine@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    const a = await seedAccount({ clientName: 'Mine Ltd', samOwnerId: mine.id, circuitId: 'C1' });
    const b = await seedAccount({ clientName: 'Theirs Ltd', samOwnerId: other.id, circuitId: 'C2' });
    await seedDegradation({ accountId: a.id, circuitId: 'C1' });
    await seedDegradation({ accountId: b.id, circuitId: 'C2' });

    const res = await get(mine);
    expect(res.status).toBe(200);
    expect(res.body.degradations).toHaveLength(1);
    expect(res.body.degradations[0].customer.clientName).toBe('Mine Ltd');
    expect(res.body.counts.total).toBe(1);
  });

  it('hides unmatched degradations from a SAM but shows them to a SAM_HEAD', async () => {
    const head = await seedUser({ email: 'head@x.com', role: 'SAM_HEAD' });
    const sam = await seedUser({ email: 's@x.com', role: 'SAM', });
    await prisma.user.update({ where: { id: sam.id }, data: { samHeadId: head.id } });
    const acc = await seedAccount({ clientName: 'Known', samOwnerId: sam.id, circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id, circuitId: 'C1' });
    // FMS knows this circuit; SAM holds no customer for it.
    await seedDegradation({ accountId: null, circuitId: 'C-UNKNOWN', customerName: 'SOMEONE ELSE' });

    const asSam = await get(sam);
    expect(asSam.body.degradations).toHaveLength(1);
    expect(asSam.body.counts.unmatched).toBe(0);
    expect(JSON.stringify(asSam.body)).not.toContain('SOMEONE ELSE');

    const asHead = await get(head);
    expect(asHead.body.degradations).toHaveLength(2);
    expect(asHead.body.counts.unmatched).toBe(1);
  });

  it('hides an AMBIGUOUS match from a SAM_HEAD but shows it to an ADMIN', async () => {
    // accounts.circuit_id is unique on the RAW value, while matching is
    // trimmed and casefolded — so "C9" and "c9 " are two legal rows that
    // collide, the match is refused, and the row lands unmatched carrying
    // FMS's own name for a customer who may be on another team.
    const head = await seedUser({ email: 'h2@x.com', role: 'SAM_HEAD' });
    const admin = await seedUser({ email: 'ad@x.com', role: 'ADMIN' });
    await seedAccount({ clientName: 'Team A Co', circuitId: 'C9' });
    await seedAccount({ clientName: 'Team B Co', circuitId: 'c9 ' });

    await seedDegradation({
      accountId: null, circuitId: 'C9', customerName: 'CONFIDENTIAL OTHER TEAM LTD',
      matchNote: 'ambiguous',
    });
    await seedDegradation({
      accountId: null, circuitId: 'C-NOBODY', customerName: 'GENUINELY UNKNOWN LTD',
      matchNote: 'none',
    });

    const asHead = await get(head);
    // The genuinely-unknown one is triage work and stays visible.
    expect(asHead.body.degradations).toHaveLength(1);
    expect(JSON.stringify(asHead.body)).toContain('GENUINELY UNKNOWN LTD');
    expect(JSON.stringify(asHead.body)).not.toContain('CONFIDENTIAL OTHER TEAM LTD');

    const asAdmin = await get(admin);
    expect(asAdmin.body.degradations).toHaveLength(2);
  });

  it('classifies an unclassified row instead of leaving it to chance', async () => {
    // A null note means nothing has decided about this row. The reconciler
    // settles it on the facts; the allowlist is what keeps it hidden in
    // the meantime, so the two together never fail open.
    const admin = await seedUser({ email: 'ad2@x.com', role: 'ADMIN' });
    const d = await seedDegradation({
      accountId: null, circuitId: 'C-OLD', customerName: 'UNCLASSIFIED LTD', matchNote: null,
    });

    await get(admin);

    const after = await prisma.illDegradation.findUniqueOrThrow({ where: { id: d.id } });
    // Nobody holds C-OLD, so it is genuinely 'none' — triage work, and a
    // SAM_HEAD may see it once that has actually been established.
    expect(after.matchNote).toBe('none');
  });

  it('reclassifies a colliding circuit as ambiguous and then hides it from a SAM_HEAD', async () => {
    // End to end, with nothing pre-set: two accounts whose circuit ids
    // differ only by case and whitespace — legal under the unique index on
    // the raw value — must be detected by the reconciler itself.
    const head = await seedUser({ email: 'h5@x.com', role: 'SAM_HEAD' });
    const admin = await seedUser({ email: 'ad3@x.com', role: 'ADMIN' });
    await seedAccount({ clientName: 'Team A Co', circuitId: 'C9' });
    await seedAccount({ clientName: 'Team B Co', circuitId: 'c9 ' });
    const d = await seedDegradation({
      accountId: null, circuitId: 'C9', customerName: 'CONFIDENTIAL OTHER TEAM LTD',
      matchNote: null,
    });

    const asAdmin = await get(admin);
    expect(asAdmin.body.degradations).toHaveLength(1);
    expect(
      (await prisma.illDegradation.findUniqueOrThrow({ where: { id: d.id } })).matchNote,
    ).toBe('ambiguous');

    const asHead = await get(head);
    expect(JSON.stringify(asHead.body)).not.toContain('CONFIDENTIAL OTHER TEAM LTD');
  });

  it('hides a degradation with NO circuit id from a SAM_HEAD', async () => {
    // FMS sent no circuit, so ownership is undetermined rather than
    // absent — it could be anyone's customer, including another team's.
    const head = await seedUser({ email: 'h4@x.com', role: 'SAM_HEAD' });
    await seedDegradation({
      accountId: null, circuitId: null, customerName: 'NO CIRCUIT LTD',
      matchNote: 'no_circuit',
    });
    const res = await get(head);
    expect(JSON.stringify(res.body)).not.toContain('NO CIRCUIT LTD');
  });

  it('attaches an unmatched degradation once the customer gets that circuit', async () => {
    // The circuit is corrected on the Account later — by import, bulk edit,
    // manual edit or the CRM upsert. Without reconciling, the SAM who owns
    // the customer would never see the degradation at all.
    const sam = await seedUser({ email: 'late@x.com', role: 'SAM' });
    await seedDegradation({
      accountId: null, circuitId: 'C-LATER', customerName: 'ARRIVES LATE LTD',
      matchNote: 'none',
    });

    const before = await get(sam);
    expect(before.body.degradations).toHaveLength(0);

    // Someone fixes the mapping — note the untrimmed value, which is what
    // the shared normaliser exists to cope with.
    const acc = await seedAccount({ clientName: 'Arrives Late', samOwnerId: sam.id,
      circuitId: ' C-Later ' });

    const after = await get(sam);
    expect(after.body.degradations).toHaveLength(1);
    expect(after.body.degradations[0].customer.id).toBe(acc.id);
  });

  it('detaches a degradation when the account\'s circuit is edited away', async () => {
    // The mirror image of attaching late, and the one that is easy to
    // miss: circuitId is editable on the customer form and rewritten by
    // the Excel import. A degradation left attached to a customer who no
    // longer holds the circuit keeps showing to the wrong SAM for ever.
    const samA = await seedUser({ email: 'sa@x.com', role: 'SAM' });
    const accA = await seedAccount({ clientName: 'Was Ours', samOwnerId: samA.id,
      circuitId: 'C-MOVED' });
    await seedDegradation({ accountId: accA.id, circuitId: 'C-MOVED', matchNote: null });

    expect((await get(samA)).body.degradations).toHaveLength(1);

    // Someone corrects the customer's circuit — it was never theirs.
    await prisma.account.update({ where: { id: accA.id }, data: { circuitId: 'C-OTHER' } });

    const after = await get(samA);
    expect(after.body.degradations).toHaveLength(0);
  });

  it('moves a degradation to the customer who actually holds the circuit now', async () => {
    const samA = await seedUser({ email: 'sa2@x.com', role: 'SAM' });
    const samB = await seedUser({ email: 'sb2@x.com', role: 'SAM' });
    const accA = await seedAccount({ clientName: 'A Co', samOwnerId: samA.id, circuitId: 'C-X' });
    await seedDegradation({ accountId: accA.id, circuitId: 'C-X', matchNote: null });

    // The circuit is reassigned to B's customer.
    await prisma.account.update({ where: { id: accA.id }, data: { circuitId: 'C-A-REAL' } });
    const accB = await seedAccount({ clientName: 'B Co', samOwnerId: samB.id, circuitId: 'C-X' });

    expect((await get(samA)).body.degradations).toHaveLength(0);
    const forB = await get(samB);
    expect(forB.body.degradations).toHaveLength(1);
    expect(forB.body.degradations[0].customer.id).toBe(accB.id);
  });

  it('keeps a good attachment when the duplicate is the same SAM\'s', async () => {
    // The common duplicate: one customer entered twice under one owner.
    // The degradation is theirs either way, so detaching would take it
    // from the SAM whose customer it is and protect nobody.
    const sam = await seedUser({ email: 'keep@x.com', role: 'SAM' });
    const acc = await seedAccount({ clientName: 'Rightful', samOwnerId: sam.id,
      circuitId: 'C-DUP' });
    const d = await seedDegradation({ accountId: acc.id, circuitId: 'C-DUP',
      matchNote: null });

    expect((await get(sam)).body.degradations).toHaveLength(1);

    // Same owner, same circuit differing only in case — a duplicate row.
    await seedAccount({ clientName: 'Duplicate Of Rightful', samOwnerId: sam.id,
      circuitId: 'c-dup ' });

    const after = await get(sam);
    expect(after.body.degradations).toHaveLength(1);
    // The conflict is still recorded so an admin can fix the duplicate.
    expect(
      (await prisma.illDegradation.findUniqueOrThrow({ where: { id: d.id } })).matchNote,
    ).toBe('ambiguous');
  });

  it('detaches when the colliding holders belong to different SAMs', async () => {
    // Which customer the degradation describes is exactly what is unknown
    // here, so keeping it on one would show the other SAM's customer to
    // the wrong person.
    const samA = await seedUser({ email: 'amb-a@x.com', role: 'SAM' });
    const samB = await seedUser({ email: 'amb-b@x.com', role: 'SAM' });
    const accA = await seedAccount({ clientName: 'A Co', samOwnerId: samA.id,
      circuitId: 'C-SPLIT' });
    const d = await seedDegradation({ accountId: accA.id, circuitId: 'C-SPLIT',
      matchNote: null });

    expect((await get(samA)).body.degradations).toHaveLength(1);

    await seedAccount({ clientName: 'B Co', samOwnerId: samB.id, circuitId: 'c-split ' });

    expect((await get(samA)).body.degradations).toHaveLength(0);
    expect((await get(samB)).body.degradations).toHaveLength(0);

    const row = await prisma.illDegradation.findUniqueOrThrow({ where: { id: d.id } });
    expect(row.accountId).toBeNull();
    expect(row.matchNote).toBe('ambiguous');

    // Still visible to the people who can fix the duplicate.
    const admin = await seedUser({ email: 'amb-ad@x.com', role: 'ADMIN' });
    expect((await get(admin)).body.degradations).toHaveLength(1);
  });

  it('shows an ADMIN everything', async () => {
    const admin = await seedUser({ email: 'a@x.com', role: 'ADMIN' });
    const sam = await seedUser({ email: 's2@x.com', role: 'SAM' });
    const acc = await seedAccount({ samOwnerId: sam.id, circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id });
    await seedDegradation({ accountId: null, circuitId: 'C-UNKNOWN' });

    const res = await get(admin);
    expect(res.body.degradations).toHaveLength(2);
    expect(res.body.counts.total).toBe(2);
  });

  it('keeps the counts whole when a filter narrows the rows', async () => {
    // "2 active" must not read "0 active" because the Ended chip is on.
    const admin = await seedUser({ email: 'a2@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id, state: 'open' });
    await seedDegradation({ accountId: acc.id, state: 'open' });
    await seedDegradation({
      accountId: acc.id, state: 'ended', nowState: 'ok', endedAt: new Date(),
    });

    const ended = await get(admin, '?state=restored');
    expect(ended.body.degradations).toHaveLength(1);
    expect(ended.body.counts.active).toBe(2);
    expect(ended.body.counts.total).toBe(3);

    const active = await get(admin, '?state=active');
    expect(active.body.degradations).toHaveLength(2);
    expect(active.body.counts.total).toBe(3);
  });

  it('surfaces a customer left with no service under its own filter, not under restored', async () => {
    // `ended` + no_service means the surviving path failed too: that
    // customer is DOWN. It must not hide inside a "restored" view.
    const admin = await seedUser({ email: 'a7@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({
      accountId: acc.id, state: 'ended', nowState: 'no_service', endedAt: new Date(),
    });
    await seedDegradation({
      accountId: acc.id, state: 'ended', nowState: 'ok', endedAt: new Date(),
    });

    const down = await get(admin, '?state=down');
    expect(down.body.degradations).toHaveLength(1);
    expect(down.body.degradations[0].nowState).toBe('no_service');

    const restored = await get(admin, '?state=restored');
    expect(restored.body.degradations).toHaveLength(1);
    expect(restored.body.degradations[0].nowState).toBe('ok');
  });

  it('counts a customer left with no service at all', async () => {
    const admin = await seedUser({ email: 'a3@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({
      accountId: acc.id, state: 'ended', nowState: 'no_service', endedAt: new Date(),
    });
    await seedDegradation({ accountId: acc.id, state: 'open' });

    const res = await get(admin);
    expect(res.body.counts.down).toBe(1);
    expect(res.body.counts.active).toBe(1);
  });

  it('reports hours degraded, frozen at the end once it is over', async () => {
    const admin = await seedUser({ email: 'a4@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    const since = new Date(Date.now() - 10 * 3_600_000);
    await seedDegradation({
      accountId: acc.id, state: 'ended', nowState: 'ok',
      degradedSince: since, endedAt: new Date(since.getTime() + 2 * 3_600_000),
    });
    const res = await get(admin);
    // Two hours, not ten: it stopped counting when the path came back.
    expect(res.body.degradations[0].degradedHours).toBe(2);
  });

  it('puts the customer who is DOWN above everything, however it is sorted', async () => {
    // The trap: no_service is state 'ended', so any ordering that follows
    // `state` puts the only customer who is actually down below every
    // customer who is merely exposed — and below the ones already fixed.
    const admin = await seedUser({ email: 'a8@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id, fmsId: 11, state: 'open',
      degradedSince: new Date(Date.now() - 80 * 3_600_000) });
    await seedDegradation({ accountId: acc.id, fmsId: 12, state: 'ended', nowState: 'ok',
      endedAt: new Date(), degradedSince: new Date(Date.now() - 90 * 3_600_000) });
    await seedDegradation({ accountId: acc.id, fmsId: 13, state: 'ended',
      nowState: 'no_service', endedAt: new Date(),
      degradedSince: new Date(Date.now() - 2 * 3_600_000) });

    const res = await get(admin, '?state=all');
    expect(res.body.degradations[0].fmsId).toBe(13);
    expect(res.body.degradations[0].nowState).toBe('no_service');
  });

  it('puts open degradations first, most recent at the top', async () => {
    const admin = await seedUser({ email: 'a5@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id, fmsId: 1, degradedSince: new Date(Date.now() - 3_600_000) });
    await seedDegradation({ accountId: acc.id, fmsId: 2, degradedSince: new Date(Date.now() - 50 * 3_600_000) });
    await seedDegradation({
      accountId: acc.id, fmsId: 3, state: 'ended', nowState: 'ok', endedAt: new Date(),
      degradedSince: new Date(Date.now() - 99 * 3_600_000),
    });

    const res = await get(admin, '?state=all');
    // Live ones first, NEWEST leading; the resolved one last. Oldest-first
    // buried what had just happened under months-old rows.
    expect(res.body.degradations.map((d: { fmsId: number }) => d.fmsId)).toEqual([1, 2, 3]);
  });

  it('filters by SAM, priority and whether a customer was matched', async () => {
    const admin = await seedUser({ email: 'f1@x.com', role: 'ADMIN' });
    const samA = await seedUser({ email: 'fa@x.com', name: 'Alpha', role: 'SAM' });
    const samB = await seedUser({ email: 'fb@x.com', name: 'Beta', role: 'SAM' });
    const accA = await seedAccount({ samOwnerId: samA.id, circuitId: 'F1' });
    const accB = await seedAccount({ samOwnerId: samB.id, circuitId: 'F2' });
    await seedDegradation({ accountId: accA.id, circuitId: 'F1', priority: 'P1' });
    await seedDegradation({ accountId: accB.id, circuitId: 'F2', priority: 'P4' });
    await seedDegradation({ accountId: null, circuitId: 'F-NONE', priority: 'P1',
      matchNote: 'none' });

    expect((await get(admin, `?samId=${samA.id}`)).body.degradations).toHaveLength(1);
    expect((await get(admin, '?priority=P1')).body.degradations).toHaveLength(2);
    expect((await get(admin, '?matched=unmatched')).body.degradations).toHaveLength(1);
    expect((await get(admin, '?matched=matched')).body.degradations).toHaveLength(2);

    // Counts and facets describe the whole scope, so narrowing to one SAM
    // does not strand you with only that SAM left to choose from.
    const narrowed = await get(admin, `?samId=${samA.id}`);
    expect(narrowed.body.counts.total).toBe(3);
    expect(narrowed.body.facets.sams.map((x: { name: string }) => x.name))
      .toEqual(['Alpha', 'Beta']);
    expect(narrowed.body.facets.priorities.map((x: { value: string }) => x.value))
      .toEqual(['P1', 'P4']);
  });

  it('serves one degradation, and hides another SAM\'s behind a 404', async () => {
    const mine = await seedUser({ email: 'd1@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'd2@x.com', role: 'SAM' });
    const a = await seedAccount({ clientName: 'Mine', samOwnerId: mine.id, circuitId: 'D1' });
    const b = await seedAccount({ clientName: 'Theirs', samOwnerId: other.id, circuitId: 'D2' });
    await seedDegradation({ accountId: a.id, circuitId: 'D1', fmsId: 771 });
    await seedDegradation({ accountId: b.id, circuitId: 'D2', fmsId: 772 });

    const ok = await authedGet(app, '/degradations/771',
      await tokenFor(mine.id, 'SAM'));
    expect(ok.status).toBe(200);
    expect(ok.body.degradation.customer.clientName).toBe('Mine');

    // Someone else's customer, and one that does not exist, answer the
    // same way — so ids cannot be probed by comparing responses.
    const theirs = await authedGet(app, '/degradations/772',
      await tokenFor(mine.id, 'SAM'));
    const missing = await authedGet(app, '/degradations/99999',
      await tokenFor(mine.id, 'SAM'));
    expect(theirs.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(theirs.body).toEqual(missing.body);
  });

  it('applies the same unmatched rule to the detail route as to the list', async () => {
    // These were written minutes apart and had already drifted once. A
    // link must not reach further than the table it came from.
    const head = await seedUser({ email: 'par@x.com', role: 'SAM_HEAD' });
    const admin = await seedUser({ email: 'par-ad@x.com', role: 'ADMIN' });
    await seedAccount({ clientName: 'Team A Co', circuitId: 'C-PAR' });
    await seedAccount({ clientName: 'Team B Co', circuitId: 'c-par ' });
    await seedDegradation({
      accountId: null, circuitId: 'C-PAR', fmsId: 881,
      customerName: 'CONFIDENTIAL OTHER TEAM LTD', matchNote: null,
    });

    // Not in the SAM_HEAD's list...
    const list = await get(head);
    expect(JSON.stringify(list.body)).not.toContain('CONFIDENTIAL OTHER TEAM LTD');
    // ...and not reachable by its id either.
    const direct = await authedGet(app, '/degradations/881',
      await tokenFor(head.id, 'SAM_HEAD'));
    expect(direct.status).toBe(404);

    const forAdmin = await authedGet(app, '/degradations/881',
      await tokenFor(admin.id, 'ADMIN'));
    expect(forAdmin.status).toBe(200);
  });

  it('rejects a non-numeric degradation id', async () => {
    const admin = await seedUser({ email: 'd3@x.com', role: 'ADMIN' });
    const res = await authedGet(app, '/degradations/not-a-number',
      await tokenFor(admin.id, 'ADMIN'));
    expect(res.status).toBe(400);
  });

  it('refuses an unauthenticated caller', async () => {
    expect((await request(app).get('/degradations')).status).toBe(401);
  });

  it('falls back to showing everything for a nonsense filter', async () => {
    const admin = await seedUser({ email: 'a6@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id });
    const res = await get(admin, '?state=banana');
    expect(res.status).toBe(200);
    expect(res.body.degradations).toHaveLength(1);
  });
});
