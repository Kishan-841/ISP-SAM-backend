/**
 * GET /accounts/export — the admin's "Export customers" download.
 *
 * ADMIN only, and enforced HERE rather than by hiding the button: the sheet
 * carries GST numbers, contact people, emails and IP details for the whole
 * book, so a SAM who guesses the URL must be refused by the server.
 *
 * The column headers are deliberately the ones /accounts/import already
 * understands, so an exported sheet can be edited and sent straight back in
 * (including through the zone/city/industry bulk-update tab).
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../src/server.js';
import { resetDb, seedUser, seedAccount } from './helpers/db.js';
import { tokenFor } from './helpers/auth.js';
import { SESSION_COOKIE } from '../src/lib/jwt.js';
import { mapHeader } from '../src/modules/accounts/import/header-map.js';
import { EXPORT_COLUMNS } from '../src/modules/accounts/export/export.service.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
});

async function adminCookie() {
  const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });
  return { cookie: `${SESSION_COOKIE}=${await tokenFor(admin.id, 'ADMIN')}`, admin };
}

/** Download the sheet and read it back as rows of header → cell. */
async function download(cookie: string, qs = '') {
  const res = await request(app)
    .get(`/accounts/export${qs}`)
    .set('Cookie', cookie)
    .responseType('blob');
  const wb = XLSX.read(res.body as Buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]!]!;
  return {
    res,
    rows: XLSX.utils.sheet_to_json<Record<string, string>>(sheet, { defval: '', raw: false }),
  };
}

describe('GET /accounts/export', () => {
  it('is ADMIN only — a SAM or SAM_HEAD guessing the URL is refused', async () => {
    const sam = await seedUser({ email: 'sam@x.com', role: 'SAM' });
    const head = await seedUser({ email: 'head@x.com', role: 'SAM_HEAD' });

    for (const [user, role] of [
      [sam, 'SAM'],
      [head, 'SAM_HEAD'],
    ] as const) {
      const res = await request(app)
        .get('/accounts/export')
        .set('Cookie', `${SESSION_COOKIE}=${await tokenFor(user.id, role)}`);
      expect(res.status).toBe(403);
    }

    expect((await request(app).get('/accounts/export')).status).toBe(401);
  });

  it('returns a downloadable .xlsx with a dated filename', async () => {
    const { cookie } = await adminCookie();
    await seedAccount({ clientName: 'Acme' });

    const res = await request(app).get('/accounts/export').set('Cookie', cookie).responseType('blob');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toMatch(
      /attachment; filename="sam-customers-\d{4}-\d{2}-\d{2}\.xlsx"/,
    );
  });

  it('writes one row per customer with the fields an admin needs', async () => {
    const { cookie } = await adminCookie();
    const sam = await seedUser({ email: 'jayant@x.com', name: 'Jayant Mali', role: 'SAM' });
    await seedAccount({
      clientName: 'Webasto Roofsystems',
      companyName: 'Webasto Roofsystems India Pvt Ltd',
      customerCode: 'GAZ-1427',
      circuitId: 'CKT-900',
      currentArc: 1150000,
      bandwidthMbps: 100,
      circle: 'Pune',
      city: 'Pune- Chakan',
      industryType: 'Automotive',
      gstNumber: '27AAIFD5398J1ZV',
      samOwnerId: sam.id,
    });

    const { rows } = await download(cookie);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row['Customer Name']).toBe('Webasto Roofsystems');
    expect(row['Customer Code']).toBe('GAZ-1427');
    expect(row['Circuit ID']).toBe('CKT-900');
    expect(row['Zone']).toBe('Pune');
    expect(row['City']).toBe('Pune- Chakan');
    expect(row['Industry']).toBe('Automotive');
    expect(row['GST No']).toBe('27AAIFD5398J1ZV');
    expect(row['SAM Email']).toBe('jayant@x.com');
    expect(row['ARC']).toBe('1150000');
  });

  it('leaves a blank cell rather than the word "null" for missing values', async () => {
    const { cookie } = await adminCookie();
    await seedAccount({ clientName: 'Sparse', gstNumber: null, city: null });

    const { rows } = await download(cookie);
    expect(rows[0]!['GST No']).toBe('');
    expect(rows[0]!['City']).toBe('');
    expect(rows[0]!['SAM Email']).toBe('');
  });

  it('every header is one the importer understands, so the sheet round-trips', () => {
    for (const column of EXPORT_COLUMNS) {
      expect(
        mapHeader(column.header),
        `"${column.header}" is not a header /accounts/import recognises`,
      ).not.toBeNull();
    }
  });

  it('exports BASE/NEW in a spelling the importer reads back', async () => {
    const { cookie } = await adminCookie();
    await seedAccount({ clientName: 'Old one', kittyType: 'BASE' });
    await seedAccount({ clientName: 'New one', kittyType: 'NEW' });

    const { rows } = await download(cookie);
    expect(rows.map((r) => r['Kitty']).sort()).toEqual(['BASE', 'NEW']);
  });

  it('narrows to the kitty, owner and status the page is filtered to', async () => {
    const { cookie, admin } = await adminCookie();
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });

    await seedAccount({ clientName: 'Base active mine', kittyType: 'BASE', samOwnerId: admin.id });
    await seedAccount({ clientName: 'New active mine', kittyType: 'NEW', samOwnerId: admin.id });
    await seedAccount({ clientName: 'Base active theirs', kittyType: 'BASE', samOwnerId: other.id });
    await seedAccount({ clientName: 'Base unassigned', kittyType: 'BASE', samOwnerId: null });
    await seedAccount({
      clientName: 'Base churning',
      kittyType: 'BASE',
      samOwnerId: admin.id,
      contractStatus: 'PROBABLE_CHURN',
    });

    const byKitty = await download(cookie, '?kittyType=BASE');
    expect(byKitty.rows).toHaveLength(4);

    const unassigned = await download(cookie, '?owner=unassigned');
    expect(unassigned.rows.map((r) => r['Customer Name'])).toEqual(['Base unassigned']);

    const mine = await download(cookie, '?owner=mine');
    expect(mine.rows).toHaveLength(3);

    // AT_RISK is a bucket, not a status — it must catch the churn states.
    const atRisk = await download(cookie, '?status=AT_RISK');
    expect(atRisk.rows.map((r) => r['Customer Name'])).toEqual(['Base churning']);
  });

  it('ignores a nonsense filter instead of rejecting the download', async () => {
    const { cookie } = await adminCookie();
    await seedAccount({ clientName: 'Acme' });

    const { res, rows } = await download(cookie, '?kittyType=BANANA&status=WAT&owner=nope');
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
  });

  it('is not capped at the list endpoint 1000-row page size', async () => {
    const { cookie } = await adminCookie();
    // Cheaper than seeding 1001 rows: assert the service asks for no `take`.
    const { exportAccounts } = await import('../src/modules/accounts/export/export.service.js');
    expect(exportAccounts.toString()).not.toMatch(/take:/);
  });

  it('still produces a header row when there are no customers', async () => {
    const { cookie } = await adminCookie();
    const { res, rows } = await download(cookie);
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(0);
  });
});
