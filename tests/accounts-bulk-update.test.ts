/**
 * POST /accounts/bulk-update — enrich customers SAM already holds with the
 * zone / city / industry an operator has in a spreadsheet.
 *
 * Deliberately NOT the same thing as /accounts/import: that one matches on
 * leadId or externalCrmId and CREATES when neither matches. The live book
 * has neither on any row, so the same sheet through that endpoint would
 * duplicate every customer. This endpoint matches on circuit ID and can
 * only ever update.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { prisma } from '../src/prisma.js';
import { resetDb, seedUser, seedAccount } from './helpers/db.js';
import { tokenFor } from './helpers/auth.js';
import { SESSION_COOKIE } from '../src/lib/jwt.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
});

async function adminCookie() {
  const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });
  return `${SESSION_COOKIE}=${await tokenFor(admin.id, 'ADMIN')}`;
}

function upload(cookie: string, csv: string) {
  return request(app)
    .post('/accounts/bulk-update')
    .set('Cookie', cookie)
    .attach('file', Buffer.from(csv, 'utf8'), 'update.csv');
}

const HEADER = 'Customer Name,Circuit ID,Zone,City,Industry\n';

describe('POST /accounts/bulk-update', () => {
  it('updates zone, city and industry on the matching customer', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Accolade Electronics', circuitId: 'CKT-001' });

    const res = await upload(cookie, HEADER + 'Accolade Electronics,CKT-001,Pune,Pune- Chakan,Manufacturing\n');

    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.skipped).toBe(0);

    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.circle).toBe('Pune');
    expect(after.city).toBe('Pune- Chakan');
    expect(after.industryType).toBe('Manufacturing');
  });

  it('matches the circuit ID regardless of case and surrounding spaces', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'A', circuitId: 'ckt-002' });

    const res = await upload(cookie, HEADER + 'A,  CKT-002 ,Nagpur,Nagpur City,IT\n');

    expect(res.body.updated).toBe(1);
    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.circle).toBe('Nagpur');
  });

  it('NEVER creates an account when the circuit ID is unknown', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Known', circuitId: 'CKT-001' });

    const res = await upload(cookie, HEADER + 'Ghost Industries,CKT-999,Pune,Pune,IT\n');

    expect(res.body.updated).toBe(0);
    expect(res.body.skipped).toBe(1);
    expect(res.body.errors[0].kind).toBe('not_found');
    expect(res.body.errors[0].reason).toMatch(/CKT-999/);
    expect(await prisma.account.count()).toBe(1);
  });

  it('falls back to the customer name when the name is unique', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Unique Co', circuitId: 'CKT-010' });

    const res = await upload(cookie, 'Customer Name,Zone,City,Industry\nunique co,Mumbai,Mumbai City,Logistics\n');

    expect(res.body.updated).toBe(1);
    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.circle).toBe('Mumbai');
  });

  it('refuses to guess when two customers share a name and no circuit ID is given', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Shared Name', circuitId: 'CKT-A' });
    await seedAccount({ clientName: 'Shared Name', circuitId: 'CKT-B' });

    const res = await upload(cookie, 'Customer Name,Zone\nShared Name,Pune\n');

    expect(res.body.updated).toBe(0);
    expect(res.body.skipped).toBe(1);
    expect(res.body.errors[0].kind).toBe('ambiguous');
    expect(res.body.errors[0].reason).toMatch(/2 customers/i);
  });

  it('leaves a field alone when its cell is blank instead of clearing it', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({
      clientName: 'Partial',
      circuitId: 'CKT-020',
      circle: 'Pune',
      city: 'Pune',
      industryType: 'IT',
    });

    // Only the city column carries a value; zone and industry are empty.
    const res = await upload(cookie, HEADER + 'Partial,CKT-020,,Pune- Chakan,\n');

    expect(res.body.updated).toBe(1);
    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.city).toBe('Pune- Chakan');
    expect(after.circle).toBe('Pune'); // untouched, not nulled
    expect(after.industryType).toBe('IT'); // untouched, not nulled
  });

  it('treats NA / - placeholder cells as blank, not as a zone named "NA"', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Sentinel', circuitId: 'CKT-030', circle: 'Pune' });

    const res = await upload(cookie, HEADER + 'Sentinel,CKT-030,NA,-,IT\n');

    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.circle).toBe('Pune');
    expect(after.city).toBeNull();
    expect(after.industryType).toBe('IT');
    expect(res.body.updated).toBe(1);
  });

  it('counts a row that changes nothing as unchanged, not updated', async () => {
    const cookie = await adminCookie();
    await seedAccount({
      clientName: 'Same',
      circuitId: 'CKT-040',
      circle: 'Pune',
      city: 'Pune',
      industryType: 'IT',
    });

    const res = await upload(cookie, HEADER + 'Same,CKT-040,Pune,Pune,IT\n');

    expect(res.body.updated).toBe(0);
    expect(res.body.unchanged).toBe(1);
    expect(res.body.skipped).toBe(0);
  });

  it('rejects a row carrying no updatable value at all', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Empty', circuitId: 'CKT-050' });

    const res = await upload(cookie, HEADER + 'Empty,CKT-050,,,\n');

    expect(res.body.updated).toBe(0);
    expect(res.body.skipped).toBe(1);
    expect(res.body.errors[0].kind).toBe('missing_field');
  });

  it('reports what changed, old value and new, per row', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Diffed', circuitId: 'CKT-060', circle: 'Old Zone' });

    const res = await upload(cookie, HEADER + 'Diffed,CKT-060,Pune,Pune,IT\n');

    const row = res.body.updatedAccounts[0];
    expect(row.clientName).toBe('Diffed');
    expect(row.circuitId).toBe('CKT-060');
    expect(row.changes).toEqual(
      expect.arrayContaining([
        { field: 'circle', from: 'Old Zone', to: 'Pune' },
        { field: 'city', from: null, to: 'Pune' },
        { field: 'industryType', from: null, to: 'IT' },
      ]),
    );
  });

  it('writes one audit entry per changed field', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Audited', circuitId: 'CKT-070' });

    await upload(cookie, HEADER + 'Audited,CKT-070,Pune,Pune- Chakan,IT\n');

    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'Account', entityId: acc.id, action: 'UPDATE_FIELD' },
    });
    expect(logs).toHaveLength(3);
    const fields = logs.map((l) => (l.payload as { field: string }).field).sort();
    expect(fields).toEqual(['circle', 'city', 'industryType']);
    // Attributed to the uploader, not to "the system".
    expect(logs[0]!.performedBy).not.toBeNull();
  });

  it('processes a mixed sheet row by row instead of failing the whole upload', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Good', circuitId: 'CKT-080' });

    const res = await upload(
      cookie,
      HEADER +
        'Good,CKT-080,Pune,Pune,IT\n' +
        'Ghost,CKT-404,Pune,Pune,IT\n' +
        'Nothing,CKT-080,,,\n',
    );

    expect(res.body.updated).toBe(1);
    expect(res.body.skipped).toBe(2);
    expect(res.body.errors).toHaveLength(2);
  });

  it('accepts Circle as a header spelling for Zone', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Spelling', circuitId: 'CKT-090' });

    await upload(cookie, 'Customer Name,Circuit ID,Circle\nSpelling,CKT-090,Kolhapur\n');

    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.circle).toBe('Kolhapur');
  });

  it('is closed to plain SAMs and to anonymous callers', async () => {
    const sam = await seedUser({ email: 'sam@x.com', role: 'SAM' });
    const samCookie = `${SESSION_COOKIE}=${await tokenFor(sam.id, 'SAM')}`;

    expect((await upload(samCookie, HEADER)).status).toBe(403);
    const anon = await request(app)
      .post('/accounts/bulk-update')
      .attach('file', Buffer.from(HEADER, 'utf8'), 'u.csv');
    expect(anon.status).toBe(401);
  });
});
