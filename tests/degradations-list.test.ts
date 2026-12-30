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

  it('still shows a SAM_HEAD unmatched rows recorded before match_note existed', async () => {
    // Backfill-safety: matchNote is null on rows written before the column
    // existed, and `not: 'ambiguous'` alone would silently drop them.
    const head = await seedUser({ email: 'h3@x.com', role: 'SAM_HEAD' });
    await seedDegradation({ accountId: null, circuitId: 'C-OLD', matchNote: null });
    const res = await get(head);
    expect(res.body.degradations).toHaveLength(1);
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

  it('puts open degradations first, longest-running at the top', async () => {
    const admin = await seedUser({ email: 'a5@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ circuitId: 'C1' });
    await seedDegradation({ accountId: acc.id, fmsId: 1, degradedSince: new Date(Date.now() - 3_600_000) });
    await seedDegradation({ accountId: acc.id, fmsId: 2, degradedSince: new Date(Date.now() - 50 * 3_600_000) });
    await seedDegradation({
      accountId: acc.id, fmsId: 3, state: 'ended', nowState: 'ok', endedAt: new Date(),
      degradedSince: new Date(Date.now() - 99 * 3_600_000),
    });

    const res = await get(admin, '?state=all');
    // Live ones first, longest exposure leading; the resolved one last.
    expect(res.body.degradations.map((d: { fmsId: number }) => d.fmsId)).toEqual([2, 1, 3]);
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
