/**
 * The meetings list, after the production bug where a MoM written on
 * 25 Dec against a meeting scheduled 1 Dec was invisible.
 *
 * Three faults compounded: a hard 100-row cap, role scoping applied in JS
 * AFTER that cap, and a "total" computed from the returned array. 628
 * meetings displayed as "100 total" and search — which runs client-side
 * over the fetched rows — could not reach the rest.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { app } from '../src/server.js';
import { prisma } from '../src/prisma.js';
import { resetDb, seedUser, seedAccount } from './helpers/db.js';
import { tokenFor, authedGet } from './helpers/auth.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
});

async function meeting(accountId: string | null, createdBy: string, scheduledAt: Date) {
  return prisma.meeting.create({
    data: {
      accountId,
      scheduledAt,
      meetingType: 'ONLINE',
      createdBy,
      // A prospect meeting has no account; company + contact stand in.
      ...(accountId
        ? {}
        : { prospectCompany: 'A prospect Ltd', prospectContactName: 'Someone' }),
    },
  });
}

describe('GET /meetings', () => {
  it("shows a SAM their own old meeting even when newer ones fill the window", async () => {
    const mine = await seedUser({ email: 'mine@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    const myAccount = await seedAccount({ clientName: 'Indovance', samOwnerId: mine.id });
    const theirAccount = await seedAccount({ clientName: 'Someone else', samOwnerId: other.id });

    // One meeting of mine, scheduled before a crowd of other people's.
    const old = await meeting(myAccount.id, mine.id, new Date('2026-12-01T08:29:00Z'));
    for (let i = 0; i < 120; i++) {
      await meeting(theirAccount.id, other.id, new Date(Date.UTC(2026, 11, 2 + (i % 20), 9, i % 60)));
    }

    const res = await authedGet(app, '/meetings', await tokenFor(mine.id, 'SAM'));
    expect(res.status).toBe(200);
    // Scoping in the query means the crowd never consumes my window.
    const ids = res.body.meetings.map((m: { id: string }) => m.id);
    expect(ids).toContain(old.id);
    expect(res.body.meetings).toHaveLength(1);
    expect(res.body.total).toBe(1);
  });

  it('reports the total in scope, not the size of the page', async () => {
    const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ clientName: 'Busy', samOwnerId: admin.id });
    for (let i = 0; i < 12; i++) {
      await meeting(acc.id, admin.id, new Date(Date.UTC(2026, 11, 1 + i, 9, 0)));
    }

    const res = await authedGet(app, '/meetings?recent=true', await tokenFor(admin.id, 'ADMIN'));
    // `recent` caps the page at 4 — the total must still be the real one.
    expect(res.body.meetings).toHaveLength(4);
    expect(res.body.total).toBe(12);
    expect(res.body.truncated).toBe(true);
  });

  it('says so when a page is not the whole book', async () => {
    const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });
    const acc = await seedAccount({ clientName: 'Small', samOwnerId: admin.id });
    await meeting(acc.id, admin.id, new Date('2026-12-01T09:00:00Z'));

    const res = await authedGet(app, '/meetings', await tokenFor(admin.id, 'ADMIN'));
    expect(res.body.total).toBe(1);
    expect(res.body.truncated).toBe(false);
  });

  it('still gives a SAM the prospect meetings they logged themselves', async () => {
    const mine = await seedUser({ email: 'mine@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    const m = await meeting(null, mine.id, new Date('2026-12-05T09:00:00Z'));
    await meeting(null, other.id, new Date('2026-12-06T09:00:00Z'));

    const res = await authedGet(app, '/meetings', await tokenFor(mine.id, 'SAM'));
    expect(res.body.meetings.map((x: { id: string }) => x.id)).toEqual([m.id]);
  });

  it('does not leak another SAM customer meetings', async () => {
    const mine = await seedUser({ email: 'mine@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    const theirs = await seedAccount({ clientName: 'Not mine', samOwnerId: other.id });
    await meeting(theirs.id, other.id, new Date('2026-12-10T09:00:00Z'));

    const res = await authedGet(app, '/meetings', await tokenFor(mine.id, 'SAM'));
    expect(res.body.meetings).toHaveLength(0);
    expect(res.body.total).toBe(0);
  });

  it('gives an ADMIN the whole book', async () => {
    const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });
    const sam = await seedUser({ email: 'sam@x.com', role: 'SAM' });
    const acc = await seedAccount({ clientName: 'Theirs', samOwnerId: sam.id });
    await meeting(acc.id, sam.id, new Date('2026-12-10T09:00:00Z'));
    await meeting(null, sam.id, new Date('2026-12-11T09:00:00Z'));

    const res = await authedGet(app, '/meetings', await tokenFor(admin.id, 'ADMIN'));
    expect(res.body.total).toBe(2);
  });
});
