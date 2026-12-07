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

    // Name blank too: Customer Name is itself an editable column now, so a
    // row that carries one is a rename instruction, not an empty row.
    const res = await upload(cookie, HEADER + ',CKT-050,,,\n');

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
        ',CKT-080,,,\n',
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


/**
 * The generalised edit: any descriptive column, keyed on circuit ID.
 * Today it is Sector; tomorrow it is something else, so the field list is a
 * registry rather than three hard-coded columns.
 */
describe('POST /accounts/bulk-update — any descriptive column', () => {
  it('updates Sector, which is just another spelling of Industry', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Valmet', circuitId: '1101133' });

    const res = await upload(
      cookie,
      'Company,Circuit ID,Sector\nValmet Technologies,1101133,Manufacturing\n',
    );

    expect(res.body.updated).toBe(1);
    const after = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(after.industryType).toBe('Manufacturing');
  });

  it('edits any of the descriptive fields, not just the original three', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Before Co', circuitId: 'CKT-500' });

    const res = await upload(
      cookie,
      'Circuit ID,Customer Name,Company,Email,Mobile,Contact Person,Address,GST No,Current Plan,Account Manager,User Name,IP Details,Customer Code\n' +
        'CKT-500,After Co,After Pvt Ltd,a@b.com,9000000000,Mr Ravi,Plot 19 Chakan,27AAIFD5398J1ZV,ILL 100M,Jayant Mali,acme_chakan,10.1.1.1,GAZ-999\n',
    );

    expect(res.body.updated).toBe(1);
    const a = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(a.clientName).toBe('After Co');
    expect(a.companyName).toBe('After Pvt Ltd');
    expect(a.email).toBe('a@b.com');
    expect(a.mobileNumber).toBe('9000000000');
    expect(a.contactPersonName).toBe('Mr Ravi');
    expect(a.address).toBe('Plot 19 Chakan');
    expect(a.gstNumber).toBe('27AAIFD5398J1ZV');
    expect(a.currentPlan).toBe('ILL 100M');
    expect(a.accountManager).toBe('Jayant Mali');
    expect(a.userName).toBe('acme_chakan');
    expect(a.ipDetails).toBe('10.1.1.1');
    expect(a.customerCode).toBe('GAZ-999');
  });

  it('REFUSES to touch the money and lifecycle columns, and says which it skipped', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({
      clientName: 'Governed',
      circuitId: 'CKT-600',
      currentArc: 120000,
      bandwidthMbps: 50,
      contractStatus: 'ACTIVE',
      kittyType: 'BASE',
    });

    const res = await upload(
      cookie,
      'Circuit ID,Sector,ARC,Bandwidth,Status,Kitty,Onboarding Date\n' +
        'CKT-600,Pharma,999999,500,TERMINATED,NEW,2020-01-01\n',
    );

    // The one editable column lands…
    expect(res.body.updated).toBe(1);
    const a = await prisma.account.findUniqueOrThrow({ where: { id: acc.id } });
    expect(a.industryType).toBe('Pharma');
    // …and nothing that drives revenue or the churn workflow moves.
    expect(Number(a.currentArc)).toBe(120000);
    expect(a.bandwidthMbps).toBe(50);
    expect(a.contractStatus).toBe('ACTIVE');
    expect(a.kittyType).toBe('BASE');

    // And the operator is told, rather than left assuming it worked.
    expect(res.body.ignoredColumns).toEqual(
      expect.arrayContaining(['ARC', 'Bandwidth', 'Status', 'Kitty', 'Onboarding Date']),
    );
  });

  it('reports columns it does not recognise at all', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Unknown cols', circuitId: 'CKT-610' });

    const res = await upload(
      cookie,
      'Circuit ID,Sector,Renewal Owner,Random Notes\nCKT-610,IT,Someone,blah\n',
    );

    expect(res.body.updated).toBe(1);
    expect(res.body.ignoredColumns).toEqual(
      expect.arrayContaining(['Renewal Owner', 'Random Notes']),
    );
  });

  it('does not list the matching key or the edited columns as ignored', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Clean', circuitId: 'CKT-620' });

    const res = await upload(cookie, 'Circuit ID,Customer Name,Sector\nCKT-620,Clean,IT\n');
    expect(res.body.ignoredColumns).toEqual([]);
  });

  it('swallows a whole re-uploaded export: only the cells that differ count as updates', async () => {
    const cookie = await adminCookie();
    await seedAccount({
      clientName: 'Steady',
      circuitId: 'CKT-700',
      companyName: 'Steady Pvt Ltd',
      city: 'Pune',
      currentArc: 300000,
    });

    // Same sheet the export produces — everything identical except Sector.
    const res = await upload(
      cookie,
      'Customer Name,Company,Circuit ID,City,ARC,Industry\n' +
        'Steady,Steady Pvt Ltd,CKT-700,Pune,300000,Logistics\n',
    );

    expect(res.body.updated).toBe(1);
    expect(res.body.updatedAccounts[0].changes).toEqual([
      { field: 'industryType', from: null, to: 'Logistics' },
    ]);
  });

  it('still refuses a row with a circuit ID but no editable column', async () => {
    const cookie = await adminCookie();
    await seedAccount({ clientName: 'Nothing', circuitId: 'CKT-800' });

    const res = await upload(cookie, 'Circuit ID,ARC,Status\nCKT-800,500,ACTIVE\n');
    expect(res.body.updated).toBe(0);
    expect(res.body.skipped).toBe(1);
    expect(res.body.errors[0].kind).toBe('missing_field');
  });

  it('audits each changed field with its own entry, whatever the field is', async () => {
    const cookie = await adminCookie();
    const acc = await seedAccount({ clientName: 'Audited2', circuitId: 'CKT-810' });

    await upload(
      cookie,
      'Circuit ID,Sector,Account Manager,GST No\nCKT-810,IT,Jayant,27AAIFD5398J1ZV\n',
    );

    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'Account', entityId: acc.id, action: 'UPDATE_FIELD' },
    });
    const fields = logs.map((l) => (l.payload as { field: string }).field).sort();
    expect(fields).toEqual(['accountManager', 'gstNumber', 'industryType']);
  });
});
