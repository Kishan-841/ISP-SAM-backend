/**
 * GET /dashboard/geography — zone (circle) and city rollup of the live book.
 *
 * The data behind this arrives from the CRM on customer.activated:
 * `circle` is the CRM's admin-managed Zone name, `city` the City under it.
 * Both are plain strings on Account, so the zone→city hierarchy is
 * reconstructed here from whatever pairs actually appear in the data.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { app } from '../src/server.js';
import { resetDb, seedUser, seedAccount } from './helpers/db.js';
import { tokenFor, authedGet } from './helpers/auth.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
});

describe('GET /dashboard/geography', () => {
  it('rolls customers and ARC up by zone, with cities nested under each', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    await seedAccount({ clientName: 'A', circle: 'Pune', city: 'Pune- Chakan', currentArc: 100000 });
    await seedAccount({ clientName: 'B', circle: 'Pune', city: 'Pune- Chakan', currentArc: 200000 });
    await seedAccount({ clientName: 'C', circle: 'Pune', city: 'Pune', currentArc: 300000 });
    await seedAccount({ clientName: 'D', circle: 'Nagpur', city: 'Nagpur City', currentArc: 50000 });

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.status).toBe(200);

    const pune = res.body.zones.find((z: { name: string }) => z.name === 'Pune');
    expect(pune.customerCount).toBe(3);
    expect(pune.totalArc).toBe(600000);
    // Cities are sorted by ARC desc, so Chakan (300k) leads Pune (300k)… tie broken by name.
    expect(pune.cities.map((c: { name: string }) => c.name).sort()).toEqual(['Pune', 'Pune- Chakan']);
    const chakan = pune.cities.find((c: { name: string }) => c.name === 'Pune- Chakan');
    expect(chakan.customerCount).toBe(2);
    expect(chakan.totalArc).toBe(300000);

    // Zones are ordered by ARC descending — the biggest book first.
    expect(res.body.zones[0].name).toBe('Pune');
    expect(res.body.totals.customerCount).toBe(4);
    expect(res.body.totals.totalArc).toBe(650000);
    expect(res.body.totals.zoneCount).toBe(2);
    expect(res.body.totals.cityCount).toBe(3);
  });

  it('reports unmapped customers separately instead of hiding them', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    await seedAccount({ clientName: 'Mapped', circle: 'Pune', city: 'Pune', currentArc: 100000 });
    await seedAccount({ clientName: 'No zone', circle: null, city: null, currentArc: 400000 });
    // Blank strings from an Excel import are unmapped too, not a zone named "".
    await seedAccount({ clientName: 'Blank zone', circle: '  ', city: '', currentArc: 10000 });

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.status).toBe(200);

    // Unmapped never appears as a zone row.
    expect(res.body.zones.map((z: { name: string }) => z.name)).toEqual(['Pune']);
    expect(res.body.unmapped.customerCount).toBe(2);
    expect(res.body.unmapped.totalArc).toBe(410000);
    // Coverage is what tells leadership how far the CRM backfill has got.
    expect(res.body.totals.mappedCustomerCount).toBe(1);
    expect(res.body.totals.customerCount).toBe(3);
    expect(res.body.totals.coveragePercent).toBe(33.33);
  });

  it('splits each zone into BASE and NEW kitties', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    await seedAccount({ clientName: 'Old', circle: 'Pune', city: 'Pune', kittyType: 'BASE', currentArc: 100000 });
    await seedAccount({ clientName: 'New', circle: 'Pune', city: 'Pune', kittyType: 'NEW', currentArc: 25000 });

    const res = await authedGet(app, '/dashboard/geography', token);
    const pune = res.body.zones[0];
    expect(pune.baseCount).toBe(1);
    expect(pune.newCount).toBe(1);
    expect(pune.baseArc).toBe(100000);
    expect(pune.newArc).toBe(25000);
  });

  it('excludes TERMINATED accounts from the live book', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    await seedAccount({ clientName: 'Live', circle: 'Pune', city: 'Pune', currentArc: 100000 });
    await seedAccount({
      clientName: 'Gone',
      circle: 'Pune',
      city: 'Pune',
      currentArc: 900000,
      contractStatus: 'TERMINATED',
    });

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.body.zones[0].customerCount).toBe(1);
    expect(res.body.zones[0].totalArc).toBe(100000);
  });

  it('scopes a SAM_HEAD to their own team', async () => {
    const head = await seedUser({ email: 'head@g.com', role: 'SAM_HEAD' });
    const mine = await seedUser({ email: 'mine@g.com', role: 'SAM' });
    const theirs = await seedUser({ email: 'theirs@g.com', role: 'SAM' });
    await (await import('../src/prisma.js')).prisma.user.update({
      where: { id: mine.id },
      data: { samHeadId: head.id },
    });
    const token = await tokenFor(head.id, 'SAM_HEAD');

    await seedAccount({ clientName: 'Mine', circle: 'Pune', city: 'Pune', samOwnerId: mine.id, currentArc: 100000 });
    await seedAccount({ clientName: 'Theirs', circle: 'Nagpur', city: 'Nagpur City', samOwnerId: theirs.id, currentArc: 700000 });

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.status).toBe(200);
    expect(res.body.zones.map((z: { name: string }) => z.name)).toEqual(['Pune']);
    expect(res.body.totals.totalArc).toBe(100000);
  });

  it('is closed to plain SAMs', async () => {
    const sam = await seedUser({ email: 'sam@g.com', role: 'SAM' });
    const token = await tokenFor(sam.id, 'SAM');
    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.status).toBe(403);
  });

  it('returns empty structures rather than failing when nothing is mapped', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.status).toBe(200);
    expect(res.body.zones).toEqual([]);
    expect(res.body.cities).toEqual([]);
    expect(res.body.totals.coveragePercent).toBe(0);
  });

  it('also returns a flat city list, each tagged with its zone', async () => {
    const admin = await seedUser({ email: 'admin@g.com', role: 'ADMIN' });
    const token = await tokenFor(admin.id, 'ADMIN');

    await seedAccount({ clientName: 'A', circle: 'Pune', city: 'Pune- Chakan', currentArc: 500000 });
    await seedAccount({ clientName: 'B', circle: 'Kolhapur', city: 'Satara', currentArc: 90000 });

    const res = await authedGet(app, '/dashboard/geography', token);
    expect(res.body.cities[0]).toMatchObject({ name: 'Pune- Chakan', zone: 'Pune', totalArc: 500000, customerCount: 1 });
    expect(res.body.cities[1]).toMatchObject({ name: 'Satara', zone: 'Kolhapur' });
  });
});
