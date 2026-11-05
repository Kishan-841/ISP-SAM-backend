/**
 * MSP leads — a managed-services opportunity (firewalls, managed networking)
 * that a SAM hands to the MSP CRM, which is a different product from the ISP
 * CRM behind /leads.
 *
 * The two things worth testing hard are the ones that lose work if they're
 * wrong: a send must never be lost to a temporary failure, and it must never
 * create two leads on MSP's side when it's retried.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { resetDb, seedUser } from './helpers/db.js';
import { tokenFor } from './helpers/auth.js';
import { SESSION_COOKIE } from '../src/lib/jwt.js';
import { prisma } from '../src/prisma.js';
import {
  MspStub,
  MspHttpError,
  setMspClientForTests,
  resetMspClientCacheForTests,
} from '../src/services/integrations/msp/index.js';
import { mspLeadsService } from '../src/modules/leads/msp-leads.service.js';
import { runMspSyncOnce } from '../src/services/integrations/msp/msp-sync.job.js';

let msp: MspStub;

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});

beforeEach(async () => {
  await resetDb();
  process.env.MSP_LEADS_ENABLED = 'true';
  msp = new MspStub();
  setMspClientForTests(msp);
});

afterEach(() => {
  resetMspClientCacheForTests();
  delete process.env.MSP_LEADS_ENABLED;
});

const FORM = {
  companyName: 'Accolade Electronics Pvt Ltd',
  contactPerson: 'R. Deshpande',
  phone: '9876543210',
  email: 'r.deshpande@accolade.example',
  requirement: '2 firewalls for the new Chakan plant',
  notes: 'Referred by an existing ILL customer',
};

async function asSam(opts: { email?: string; role?: 'SAM' | 'SAM_HEAD' | 'ADMIN' } = {}) {
  const user = await seedUser({
    email: opts.email ?? 'sam@x.com',
    name: 'Test SAM',
    role: opts.role ?? 'SAM',
  });
  const token = await tokenFor(user.id, opts.role ?? 'SAM');
  return { user, cookie: `${SESSION_COOKIE}=${token}` };
}

function post(cookie: string, body: Record<string, unknown> = FORM) {
  return request(app).post('/leads/msp').set('Cookie', cookie).send(body);
}

describe('POST /leads/msp', () => {
  it('sends the lead to MSP and caches the status it comes back with', async () => {
    const { user, cookie } = await asSam();
    const res = await post(cookie);

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('SENT');

    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.sendStatus).toBe('SENT');
    expect(row.companyName).toBe(FORM.companyName);
    expect(row.requirement).toBe(FORM.requirement);
    expect(row.createdById).toBe(user.id);
    // Cached from MSP's status object so the list renders without calling them.
    expect(row.mspStatus).toBe('RECEIVED');
    expect(row.mspStatusLabel).toBe('Received');
    expect(row.mspOrderNo).toBe(1);
    expect(row.mspLeadId).not.toBeNull();
    expect(row.mspSyncedAt).not.toBeNull();
  });

  it('identifies the lead to MSP by our own row id, and names the submitting SAM', async () => {
    const { user, cookie } = await asSam();
    await post(cookie);

    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.externalRef).toBe(row.id);
    expect(msp.createCalls).toHaveLength(1);
    expect(msp.createCalls[0].externalRef).toBe(row.id);
    expect(msp.createCalls[0].submittedBy).toEqual({ name: user.name, email: user.email });
  });

  it('refuses a lead with no email, because MSP will not accept one', async () => {
    const { cookie } = await asSam();
    const { email, ...withoutEmail } = FORM;
    const res = await post(cookie, withoutEmail);

    expect(res.status).toBe(400);
    expect(await prisma.mspLeadDispatch.count()).toBe(0);
  });

  it('keeps the lead queued when MSP is unreachable, instead of losing it', async () => {
    const { cookie } = await asSam();
    msp.failNextCreateWith = new MspHttpError(503, 'Service Unavailable');

    const res = await post(cookie);
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('QUEUED');

    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.sendStatus).toBe('PENDING');
    expect(row.sendError).toContain('503');
  });

  it('gives back MSP\'s own message when MSP rejects the data, and does not queue it', async () => {
    const { cookie } = await asSam();
    msp.failNextCreateWith = new MspHttpError(400, 'phone must be a valid number');

    const res = await post(cookie);
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain('phone must be a valid number');

    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.sendStatus).toBe('REJECTED');
  });

  it('refuses to send while the feature is switched off', async () => {
    const { cookie } = await asSam();
    delete process.env.MSP_LEADS_ENABLED;

    const res = await post(cookie);
    expect(res.status).toBe(422);
    expect(await prisma.mspLeadDispatch.count()).toBe(0);
  });
});

describe('POST /leads/msp — tax details and classification', () => {
  it('passes the optional tax details straight through to MSP', async () => {
    const { cookie } = await asSam();
    const res = await post(cookie, {
      ...FORM,
      customerGstin: '27AAACA4321P1Z3',
      customerState: '27',
      billingAddress: 'Plot 14, Chakan MIDC, Pune',
    });

    expect(res.status).toBe(201);
    expect(msp.createCalls[0]).toMatchObject({
      customerGstin: '27AAACA4321P1Z3',
      customerState: '27',
      billingAddress: 'Plot 14, Chakan MIDC, Pune',
    });
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.customerGstin).toBe('27AAACA4321P1Z3');
  });

  it('accepts a lead with no tax details at all', async () => {
    const { cookie } = await asSam();
    const res = await post(cookie);
    expect(res.status).toBe(201);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.customerGstin).toBeNull();
    expect(row.customerState).toBeNull();
    expect(row.billingAddress).toBeNull();
  });

  it("does not reject a malformed GSTIN — MSP keeps it in the lead's notes", async () => {
    const { cookie } = await asSam();
    const res = await post(cookie, { ...FORM, customerGstin: 'not-a-gstin' });
    expect(res.status).toBe(201);
    // Upper-cased on the way through, but otherwise untouched.
    expect(msp.createCalls[0].customerGstin).toBe('NOT-A-GSTIN');
  });

  it('sends the classification and products, so the lead arrives categorized', async () => {
    const { cookie } = await asSam();
    const res = await post(cookie, {
      ...FORM,
      classification: 'HARDWARE',
      subcategories: ['Firewall', 'Switches'],
    });

    expect(res.status).toBe(201);
    expect(msp.createCalls[0].classification).toBe('HARDWARE');
    expect(msp.createCalls[0].subcategories).toEqual(['Firewall', 'Switches']);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.subcategories).toEqual(['Firewall', 'Switches']);
  });

  it('leaves out an empty product list rather than sending one', async () => {
    const { cookie } = await asSam();
    await post(cookie, { ...FORM, classification: 'SOFTWARE', subcategories: [] });
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    expect(row.classification).toBe('SOFTWARE');
    expect(row.subcategories).toEqual([]);
  });

  it('refuses a classification MSP would not understand', async () => {
    const { cookie } = await asSam();
    const res = await post(cookie, { ...FORM, classification: 'FIREWALLS' });
    expect(res.status).toBe(400);
    expect(await prisma.mspLeadDispatch.count()).toBe(0);
  });

  it('keeps the classification on a queued lead so the retry still carries it', async () => {
    const { cookie } = await asSam();
    msp.failNextCreateWith = new MspHttpError(503, 'Service Unavailable');
    await post(cookie, { ...FORM, classification: 'SOFTWARE', subcategories: ['Cloud'] });

    await mspLeadsService.syncStatuses();
    expect(msp.createCalls).toHaveLength(2);
    expect(msp.createCalls[1]).toMatchObject({
      classification: 'SOFTWARE',
      subcategories: ['Cloud'],
    });
  });
});

describe('mspLeadsService.syncStatuses — retrying queued sends', () => {
  it('sends a queued lead on the next sweep and leaves MSP with one lead, not two', async () => {
    const { cookie } = await asSam();
    msp.failNextCreateWith = new MspHttpError(0, 'socket hang up');
    await post(cookie);

    const queued = await prisma.mspLeadDispatch.findFirstOrThrow();
    const result = await mspLeadsService.syncStatuses();

    expect(result.retried).toBe(1);
    const row = await prisma.mspLeadDispatch.findUniqueOrThrow({ where: { id: queued.id } });
    expect(row.sendStatus).toBe('SENT');
    expect(row.mspStatus).toBe('RECEIVED');
    // Two attempts, one lead: MSP dedupes on our externalRef.
    expect(msp.createCalls).toHaveLength(2);
    const page = await msp.listLeads({ page: 1, limit: 100 });
    expect(page.total).toBe(1);
  });

  it('never retries a lead MSP rejected on the data', async () => {
    const { cookie } = await asSam();
    msp.failNextCreateWith = new MspHttpError(400, 'email is invalid');
    await post(cookie);

    const result = await mspLeadsService.syncStatuses();
    expect(result.retried).toBe(0);
    expect(msp.createCalls).toHaveLength(1);
  });
});

describe('mspLeadsService.syncStatuses — pulling statuses', () => {
  it('updates our row by externalRef with the status, the Sales person and the drop reason', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();

    msp.advance(row.externalRef, {
      status: 'DROPPED',
      statusLabel: 'Dropped',
      assignedTo: 'Neha Gupta',
      dropReason: 'Budget not approved this quarter',
    });
    await mspLeadsService.syncStatuses();

    const updated = await prisma.mspLeadDispatch.findUniqueOrThrow({ where: { id: row.id } });
    expect(updated.mspStatus).toBe('DROPPED');
    expect(updated.mspStatusLabel).toBe('Dropped');
    expect(updated.mspAssignedTo).toBe('Neha Gupta');
    expect(updated.mspDropReason).toBe('Budget not approved this quarter');
  });

  it('treats a repeat order as normal: status back to Assigned with a higher order number', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();

    msp.advance(row.externalRef, { status: 'CLOSED_WON', statusLabel: 'Closed Won', orderNo: 1 });
    await mspLeadsService.syncStatuses();
    msp.advance(row.externalRef, {
      status: 'ASSIGNED',
      statusLabel: 'Assigned to Sales',
      orderNo: 2,
    });
    const result = await mspLeadsService.syncStatuses();

    const updated = await prisma.mspLeadDispatch.findUniqueOrThrow({ where: { id: row.id } });
    expect(updated.mspStatus).toBe('ASSIGNED');
    expect(updated.mspOrderNo).toBe(2);
    expect(result.updated).toBe(1);
  });

  it('marks a lead MSP deleted as removed', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();

    msp.markRemoved(row.externalRef);
    const result = await mspLeadsService.syncStatuses();

    expect(result.removed).toBe(1);
    const updated = await prisma.mspLeadDispatch.findUniqueOrThrow({ where: { id: row.id } });
    expect(updated.mspRemovedAt).not.toBeNull();
    expect(updated.mspStatus).toBe('REMOVED');
  });

  it('walks every page before saving the cursor', async () => {
    const { cookie } = await asSam();
    await post(cookie, { ...FORM, companyName: 'One' });
    await post(cookie, { ...FORM, companyName: 'Two' });
    await post(cookie, { ...FORM, companyName: 'Three' });

    const result = await mspLeadsService.syncStatuses({ pageSize: 1 });
    expect(result.updated).toBe(3);
  });

  it("saves MSP's clock as the cursor, not ours, and asks for changes since it", async () => {
    const { cookie } = await asSam();
    await post(cookie);
    // A clock deliberately ahead of ours — the cursor must be theirs, not ours.
    msp.serverTime = new Date(Date.now() + 60_000).toISOString();

    await mspLeadsService.syncStatuses();
    const cursor = await prisma.syncCursor.findUniqueOrThrow({
      where: { key: 'msp_last_synced_at' },
    });
    expect(cursor.value).toBe(msp.serverTime);

    // Nothing has changed on MSP's side since that moment, so the next run
    // finds nothing to do.
    const second = await mspLeadsService.syncStatuses();
    expect(second.updated).toBe(0);
  });

  it('records the deals that matter in the audit log, and not the routine moves', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();

    msp.advance(row.externalRef, { status: 'IN_DISCUSSION', statusLabel: 'Meeting booked' });
    await mspLeadsService.syncStatuses();
    expect(await prisma.auditLog.count({ where: { action: 'MSP_LEAD_STATUS_CHANGED' } })).toBe(0);

    msp.advance(row.externalRef, { status: 'CLOSED_WON', statusLabel: 'Closed Won' });
    await mspLeadsService.syncStatuses();
    const audits = await prisma.auditLog.findMany({ where: { action: 'MSP_LEAD_STATUS_CHANGED' } });
    expect(audits).toHaveLength(1);
    expect(audits[0].entityId).toBe(row.id);
  });
});

describe('mspLeadsService.syncStatuses — when MSP breaks mid-sweep', () => {
  /** A client that serves page 1 and then falls over. */
  function brokenOnPageTwo(stub: MspStub) {
    return {
      createLead: stub.createLead.bind(stub),
      getLead: stub.getLead.bind(stub),
      listLeads: async (opts: { updatedSince?: string; page: number; limit: number }) => {
        if (opts.page > 1) throw new MspHttpError(503, 'Service Unavailable');
        return stub.listLeads(opts);
      },
    };
  }

  it('leaves the cursor alone so the next sweep re-reads the same window', async () => {
    const { cookie } = await asSam();
    await post(cookie, { ...FORM, companyName: 'One' });
    await post(cookie, { ...FORM, companyName: 'Two' });
    setMspClientForTests(brokenOnPageTwo(msp));

    await expect(mspLeadsService.syncStatuses({ pageSize: 1 })).rejects.toThrow();
    expect(await prisma.syncCursor.count()).toBe(0);
  });

  it('is swallowed by the sweep, which must never take the process down', async () => {
    const { cookie } = await asSam();
    await post(cookie, { ...FORM, companyName: 'One' });
    setMspClientForTests({
      createLead: msp.createLead.bind(msp),
      getLead: msp.getLead.bind(msp),
      listLeads: async () => {
        throw new MspHttpError(0, 'socket hang up');
      },
    });

    await expect(runMspSyncOnce()).resolves.toBeUndefined();
    expect(await prisma.syncCursor.count()).toBe(0);
  });
});

describe('GET /leads/msp', () => {
  it('shows a SAM their own leads only, and a SAM_HEAD everyone\'s', async () => {
    const { cookie: mine } = await asSam({ email: 'mine@x.com' });
    const { cookie: theirs } = await asSam({ email: 'theirs@x.com' });
    await post(mine, { ...FORM, companyName: 'Mine Ltd' });
    await post(theirs, { ...FORM, companyName: 'Theirs Ltd' });

    const own = await request(app).get('/leads/msp').set('Cookie', mine);
    expect(own.status).toBe(200);
    expect(own.body.rows.map((r: { companyName: string }) => r.companyName)).toEqual(['Mine Ltd']);

    const { cookie: head } = await asSam({ email: 'head@x.com', role: 'SAM_HEAD' });
    const all = await request(app).get('/leads/msp').set('Cookie', head);
    expect(all.body.rows).toHaveLength(2);
  });

  it('reports when the statuses were last refreshed', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    msp.serverTime = '2026-10-30T07:05:00.000Z';
    await mspLeadsService.syncStatuses();

    const res = await request(app).get('/leads/msp').set('Cookie', cookie);
    expect(res.body.lastSyncedAt).toBe('2026-10-30T07:05:00.000Z');
  });
});

describe('POST /leads/msp/sync', () => {
  it('refreshes on demand so a SAM need not wait for the five-minute sweep', async () => {
    const { cookie } = await asSam();
    await post(cookie);
    const row = await prisma.mspLeadDispatch.findFirstOrThrow();
    msp.advance(row.externalRef, { status: 'ASSIGNED', statusLabel: 'Assigned to Sales' });

    const res = await request(app).post('/leads/msp/sync').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);

    const updated = await prisma.mspLeadDispatch.findUniqueOrThrow({ where: { id: row.id } });
    expect(updated.mspStatusLabel).toBe('Assigned to Sales');
  });
});
