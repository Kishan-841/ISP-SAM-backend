/**
 * Support tickets pulled from the retention platform.
 *
 * The two things worth defending here are the ones that would be silent if
 * wrong: a SAM must never see another SAM's tickets, and the sync must not
 * stampede an API that allows 60 calls a minute.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { app } from '../src/server.js';
import { prisma } from '../src/prisma.js';
import { resetDb, seedUser, seedAccount } from './helpers/db.js';
import { tokenFor, authedGet } from './helpers/auth.js';
import {
  RetentionStub,
  RetentionHttpError,
  setRetentionClientForTests,
} from '../src/services/integrations/retention/index.js';
import { runRetentionSyncOnce } from '../src/modules/tickets/ticket-sync.service.js';

let stub: RetentionStub;

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});
beforeEach(async () => {
  await resetDb();
  stub = new RetentionStub();
  setRetentionClientForTests(stub);
});
afterEach(() => setRetentionClientForTests(null));

describe('retention sync', () => {
  it('stores the counts a customer has, and the tickets behind them', async () => {
    const acc = await seedAccount({ clientName: 'Pooja', circuitId: '1100801' });
    stub.seedCircuit({
      circuitId: '1100801', userId: 'pooja_chakan', plan: 'ILL 100M',
      priority: 'P3', riskLevel: 'Low', riskUrgency: 100,
      openCount: 1, last30dCount: 2, lifetimeCount: 74,
    });
    stub.seedTicket({ complaintNo: 'COMP-1', circuitId: '1100801', isOpen: true, priority: 'P2' });
    stub.seedTicket({ complaintNo: 'COMP-2', circuitId: '1100801', isOpen: false });

    const out = await runRetentionSyncOnce();
    expect(out.summariesUpdated).toBe(1);
    expect(out.ticketsUpserted).toBe(2);

    const summary = await prisma.accountTicketSummary.findUniqueOrThrow({ where: { accountId: acc.id } });
    expect(summary.openCount).toBe(1);
    expect(summary.lifetimeCount).toBe(74);
    expect(summary.theirPriority).toBe('P3');
    expect(summary.syncError).toBeNull();
    expect(await prisma.supportTicket.count({ where: { accountId: acc.id } })).toBe(2);
  });

  it('costs ONE api call for a customer whose counts have not moved', async () => {
    await seedAccount({ clientName: 'Quiet', circuitId: '111' });
    stub.seedCircuit({ circuitId: '111', lifetimeCount: 5 });
    stub.seedTicket({ complaintNo: 'C-1', circuitId: '111' });

    await runRetentionSyncOnce();              // first pass: fetches tickets
    const after = stub.circuitCalls + stub.ticketCalls;

    await runRetentionSyncOnce();              // second pass: nothing changed
    expect(stub.circuitCalls + stub.ticketCalls - after).toBe(1);
  });

  it('refetches as soon as the lifetime count moves', async () => {
    await seedAccount({ clientName: 'Busy', circuitId: '222' });
    const circuit = stub.seedCircuit({ circuitId: '222', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'D-1', circuitId: '222' });
    await runRetentionSyncOnce();

    circuit.lifetimeCount = 2;
    stub.seedTicket({ complaintNo: 'D-2', circuitId: '222', isOpen: true });
    const out = await runRetentionSyncOnce();

    expect(out.ticketsUpserted).toBe(2);
    expect(await prisma.supportTicket.count()).toBe(2);
  });

  it('re-syncing the same ticket updates it instead of duplicating', async () => {
    await seedAccount({ clientName: 'Dedupe', circuitId: '333' });
    const c = stub.seedCircuit({ circuitId: '333', openCount: 1, lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'E-1', circuitId: '333', isOpen: true, status: 'Open' });
    await runRetentionSyncOnce();

    // Their side closes it.
    c.openCount = 0;
    (stub as unknown as { tickets: { complaintNo: string; isOpen: boolean; status: string }[] })
      .tickets[0]!.isOpen = false;
    await runRetentionSyncOnce();

    const all = await prisma.supportTicket.findMany();
    expect(all).toHaveLength(1);
    expect(all[0]!.isOpen).toBe(false);
  });

  it('records the reason against the customer the retention platform does not know', async () => {
    const acc = await seedAccount({ clientName: 'Ghost', circuitId: '999' });
    const out = await runRetentionSyncOnce();

    expect(out.notFound).toBe(1);
    const s = await prisma.accountTicketSummary.findUniqueOrThrow({ where: { accountId: acc.id } });
    expect(s.syncError).toMatch(/no circuit/i);
    // Never invent counts for a customer we failed to read.
    expect(s.syncedAt).toBeNull();
    expect(s.lifetimeCount).toBe(0);
  });

  it('keeps walking when one customer errors', async () => {
    await seedAccount({ clientName: 'Boom', circuitId: 'A1' });
    await seedAccount({ clientName: 'Fine', circuitId: 'B1' });
    stub.seedCircuit({ circuitId: 'B1', lifetimeCount: 0 });
    // Non-retryable: a 400 is the same request failing the same way, so it
    // fails once and the walk moves on. (The retryable case is covered in
    // the rate-limiting block below.)
    stub.failNextWith = new RetentionHttpError(400, 'user_id or circuit_id is required');

    const out = await runRetentionSyncOnce();
    expect(out.accountsWalked).toBe(2);
    expect(out.accountsFailed).toBe(1);
    expect(out.summariesUpdated).toBe(1);
  });

  it('falls back to the username when our circuit id is wrong', async () => {
    const acc = await seedAccount({
      clientName: 'Bad circuit', circuitId: '103.243.112.114', userName: 'ksipl_jalna',
    });
    stub.seedCircuit({ circuitId: 'REAL-1', userId: 'ksipl_jalna', lifetimeCount: 3 });

    const out = await runRetentionSyncOnce();
    expect(out.notFound).toBe(0);
    expect(await prisma.accountTicketSummary.findUnique({ where: { accountId: acc.id } }))
      .toMatchObject({ lifetimeCount: 3 });
  });

  it('uses only the first slug when a username holds two', async () => {
    await seedAccount({ clientName: 'Two slugs', circuitId: null, userName: 'aus_akurdi / asl_nigadi' });
    stub.seedCircuit({ circuitId: 'X', userId: 'aus_akurdi', lifetimeCount: 1 });
    const out = await runRetentionSyncOnce();
    expect(out.summariesUpdated).toBe(1);
  });

  it('never asks about a terminated customer', async () => {
    await seedAccount({ clientName: 'Gone', circuitId: '444', contractStatus: 'TERMINATED' });
    const out = await runRetentionSyncOnce();
    expect(out.accountsWalked).toBe(0);
    expect(stub.circuitCalls).toBe(0);
  });
});

describe('GET /tickets', () => {
  async function seedTwoTeams() {
    const head = await seedUser({ email: 'head@x.com', role: 'SAM_HEAD' });
    const mine = await seedUser({ email: 'mine@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    await prisma.user.update({ where: { id: mine.id }, data: { samHeadId: head.id } });

    const a = await seedAccount({ clientName: 'Mine Co', circuitId: 'M1', samOwnerId: mine.id });
    const b = await seedAccount({ clientName: 'Theirs Co', circuitId: 'T1', samOwnerId: other.id });
    stub.seedCircuit({ circuitId: 'M1', openCount: 1, lifetimeCount: 1 });
    stub.seedCircuit({ circuitId: 'T1', openCount: 1, lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'MINE-1', circuitId: 'M1', isOpen: true });
    stub.seedTicket({ complaintNo: 'THEIRS-1', circuitId: 'T1', isOpen: true });
    await runRetentionSyncOnce();
    return { head, mine, other, a, b };
  }

  it('shows a SAM only their own customers tickets', async () => {
    const { mine } = await seedTwoTeams();
    const res = await authedGet(app, '/tickets?status=all', await tokenFor(mine.id, 'SAM'));
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: { complaintNo: string }) => r.complaintNo)).toEqual(['MINE-1']);
  });

  it('shows a SAM_HEAD their team, and ADMIN everything', async () => {
    const { head } = await seedTwoTeams();
    const admin = await seedUser({ email: 'admin@x.com', role: 'ADMIN' });

    const headRes = await authedGet(app, '/tickets?status=all', await tokenFor(head.id, 'SAM_HEAD'));
    expect(headRes.body.rows.map((r: { complaintNo: string }) => r.complaintNo)).toEqual(['MINE-1']);

    const adminRes = await authedGet(app, '/tickets?status=all', await tokenFor(admin.id, 'ADMIN'));
    expect(adminRes.body.rows).toHaveLength(2);
  });

  it('defaults to showing everything, and counts open separately', async () => {
    const { mine, a } = await seedTwoTeams();
    await prisma.supportTicket.create({
      data: { complaintNo: 'OLD-1', accountId: a.id, status: 'Closed', isOpen: false,
              raisedAt: new Date('2026-01-01T00:00:00Z') },
    });
    const res = await authedGet(app, '/tickets', await tokenFor(mine.id, 'SAM'));
    expect(res.body.status).toBe('all');
    expect(res.body.rows).toHaveLength(2);
    // Counts are of everything in scope either way, so the Open chip keeps
    // its meaning whichever filter is showing.
    expect(res.body.counts).toEqual({ open: 1, total: 2 });
  });

  it('ignores a nonsense status instead of erroring', async () => {
    const { mine } = await seedTwoTeams();
    const res = await authedGet(app, '/tickets?status=banana', await tokenFor(mine.id, 'SAM'));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('all');
  });

  it('404s a customer outside the requester scope, same as one that does not exist', async () => {
    const { mine, b } = await seedTwoTeams();
    const token = await tokenFor(mine.id, 'SAM');
    const theirs = await authedGet(app, `/tickets/account/${b.id}`, token);
    const missing = await authedGet(app, '/tickets/account/0b5f3a2e-0000-4000-8000-000000000000', token);
    expect(theirs.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(theirs.body).toEqual(missing.body);
  });

  it('returns the customer tab payload: summary plus its tickets', async () => {
    const { mine, a } = await seedTwoTeams();
    const res = await authedGet(app, `/tickets/account/${a.id}`, await tokenFor(mine.id, 'SAM'));
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ openCount: 1, lifetimeCount: 1 });
    expect(res.body.tickets).toHaveLength(1);
  });

  it('401s anonymous, and only ADMIN may trigger a sync', async () => {
    const { mine } = await seedTwoTeams();
    const anon = await authedGet(app, '/tickets', '');
    expect(anon.status).toBe(401);

    const request = (await import('supertest')).default;
    const { SESSION_COOKIE } = await import('../src/lib/jwt.js');
    const res = await request(app)
      .post('/tickets/sync')
      .set('Cookie', `${SESSION_COOKIE}=${await tokenFor(mine.id, 'SAM')}`);
    expect(res.status).toBe(403);
  });
});

describe('GET /tickets/:complaintNo', () => {
  async function seedOne() {
    const sam = await seedUser({ email: 'sam@x.com', role: 'SAM' });
    const other = await seedUser({ email: 'other@x.com', role: 'SAM' });
    const mine = await seedAccount({ clientName: 'Mine', circuitId: 'D1', samOwnerId: sam.id });
    const theirs = await seedAccount({ clientName: 'Theirs', circuitId: 'D2', samOwnerId: other.id });
    stub.seedCircuit({ circuitId: 'D1', openCount: 1, lifetimeCount: 1 });
    stub.seedCircuit({ circuitId: 'D2', openCount: 1, lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'COMP-MINE', circuitId: 'D1', isOpen: true });
    stub.seedTicket({ complaintNo: 'COMP-THEIRS', circuitId: 'D2', isOpen: true });
    stub.seedDetail('COMP-MINE', {
      remarks: [{ type: 'Complain Register', remark: 'Link down at site', addedBy: 'Pranav', addedOn: new Date('2026-12-01T10:00:00Z'), assignedTo: 'Rawindra' }],
      statusHistory: [{ oldStatus: 'Pending', newStatus: 'Closed', observedAt: new Date('2026-12-02T10:00:00Z') }],
    });
    await runRetentionSyncOnce();
    return { sam, other, mine, theirs };
  }

  it('returns the mirrored ticket plus its live remarks and history', async () => {
    const { sam } = await seedOne();
    const res = await authedGet(app, '/tickets/COMP-MINE', await tokenFor(sam.id, 'SAM'));
    expect(res.status).toBe(200);
    expect(res.body.ticket.complaintNo).toBe('COMP-MINE');
    expect(res.body.detail.remarks).toHaveLength(1);
    expect(res.body.detail.remarks[0].remark).toBe('Link down at site');
    expect(res.body.detail.statusHistory[0]).toMatchObject({ oldStatus: 'Pending', newStatus: 'Closed' });
    expect(res.body.detailError).toBeNull();
  });

  it('will not hand a SAM another SAM customer ticket, even with the exact number', async () => {
    const { sam } = await seedOne();
    const res = await authedGet(app, '/tickets/COMP-THEIRS', await tokenFor(sam.id, 'SAM'));
    expect(res.status).toBe(404);
  });

  it('answers 404 identically for a complaint number that does not exist', async () => {
    const { sam } = await seedOne();
    const token = await tokenFor(sam.id, 'SAM');
    const theirs = await authedGet(app, '/tickets/COMP-THEIRS', token);
    const nonsense = await authedGet(app, '/tickets/COMP-NOPE', token);
    expect(nonsense.status).toBe(404);
    expect(nonsense.body).toEqual(theirs.body);
  });

  it('still renders the ticket when their API is down, and says why', async () => {
    const { sam } = await seedOne();
    stub.failNextWith = new RetentionHttpError(503, 'upstream unavailable');
    const res = await authedGet(app, '/tickets/COMP-MINE', await tokenFor(sam.id, 'SAM'));
    expect(res.status).toBe(200);
    expect(res.body.ticket.complaintNo).toBe('COMP-MINE');
    expect(res.body.detail).toBeNull();
    expect(res.body.detailError).toMatch(/could not load/i);
  });

  it('does not let "sync" be read as a complaint number', async () => {
    const { sam } = await seedOne();
    const res = await authedGet(app, '/tickets/sync', await tokenFor(sam.id, 'SAM'));
    // Falls through to the detail route as a lookup, which finds nothing.
    expect(res.status).toBe(404);
  });
});

describe('remark parsing against their real field reuse', () => {
  it('does not present a timestamp as the author or a duration as the assignee', async () => {
    const { RetentionHttpClient } = await import(
      '../src/services/integrations/retention/retention-http-client.js'
    );
    // Exactly the payload their API returns for a "Close" remark: added_by
    // holds a time and assigned_to holds how long the ticket was open.
    const body = {
      ticket: {
        complaint_no: 'COMP-X', raised_at: '2026-11-03 08:00:00', status: 'Closed',
        is_open: false,
        remarks: [
          { type: 'Complain Register', remark: 'Link down', added_by: '-- --',
            added_on: '-- --', assigned_to: '--' },
          { type: 'Close', remark: 'Closing the docket', added_by: '2026-11-03 05:14',
            added_on: '2026-11-03 11:21', assigned_to: '0 days, 6 hours, 7 minutes' },
          // Their "never" sentinel, in the other field order.
          { type: 'Close', remark: 'Nothing found', added_by: '00-00-0000 00:00',
            added_on: '00-00-0000 00:00', assigned_to: '0 days, 0 hours, 0 minutes' },
        ],
        status_history: [],
      },
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    try {
      const client = new RetentionHttpClient('https://example.test/api', 'k');
      const detail = await client.getTicket('COMP-X');
      expect(detail).not.toBeNull();
      const [register, close, zeroDate] = detail!.remarks;

      // Placeholder dashes never reach the screen as a name.
      expect(register!.addedBy).toBeNull();
      expect(register!.assignedTo).toBeNull();

      // Nor does a timestamp, nor a duration.
      expect(close!.addedBy).toBeNull();
      expect(close!.assignedTo).toBeNull();
      // The time is still kept, just in the field that means "when".
      expect(close!.addedOn?.toISOString()).toBe('2026-11-03T05:51:00.000Z');

      // "00-00-0000 00:00" is never a date and never a name. Parsed naively
      // it becomes a real moment in the year 2000.
      expect(zeroDate!.addedBy).toBeNull();
      expect(zeroDate!.addedOn).toBeNull();
      expect(zeroDate!.assignedTo).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/**
 * Attribution. These are the cases where a ticket could end up on the wrong
 * customer — and because the read side scopes by account, a ticket on the
 * wrong customer is a ticket shown to the wrong SAM.
 */
describe('retention sync attribution', () => {
  it('does not claim other customers tickets from a username lookup', async () => {
    // Two SAM customers, two circuits, one shared username on their side.
    const mine = await seedAccount({ clientName: 'Mine', circuitId: 'bad/id', userName: 'shared_user' });
    const theirs = await seedAccount({ clientName: 'Theirs', circuitId: 'C-OTHER' });

    // The username lookup returns BOTH circuits.
    stub.seedCircuit({ circuitId: 'C-MINE', userId: 'shared_user', lifetimeCount: 1 });
    stub.seedCircuit({ circuitId: 'C-OTHER', userId: 'shared_user', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'T-MINE', circuitId: 'C-MINE', userId: 'shared_user' });
    stub.seedTicket({ complaintNo: 'T-OTHER', circuitId: 'C-OTHER', userId: 'shared_user' });

    await runRetentionSyncOnce();

    // The other customer's ticket must belong to the other customer.
    const other = await prisma.supportTicket.findUnique({ where: { complaintNo: 'T-OTHER' } });
    expect(other?.accountId).toBe(theirs.id);
    expect(other?.accountId).not.toBe(mine.id);
  });

  it('never re-parents a ticket that already belongs to another customer', async () => {
    const first = await seedAccount({ clientName: 'First', circuitId: 'C-1' });
    stub.seedCircuit({ circuitId: 'C-1', userId: 'u1', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'T-1', circuitId: 'C-1', userId: 'u1' });
    await runRetentionSyncOnce();
    expect((await prisma.supportTicket.findUnique({ where: { complaintNo: 'T-1' } }))?.accountId)
      .toBe(first.id);

    // A second customer now also reaches that same ticket.
    const second = await seedAccount({ clientName: 'Second', circuitId: 'bad/id', userName: 'u1' });
    const out = await runRetentionSyncOnce({ accountIds: [second.id] });

    const after = await prisma.supportTicket.findUnique({ where: { complaintNo: 'T-1' } });
    expect(after?.accountId).toBe(first.id);     // unchanged
    expect(out.ticketsRejected).toBeGreaterThan(0);
  });

  it('ignores a ticket carrying a different username than the one we matched on', async () => {
    // No usable circuit id, so the match is by username only.
    const acc = await seedAccount({ clientName: 'By name', circuitId: 'bad/id', userName: 'u-me' });
    stub.seedCircuit({ circuitId: 'C-5', userId: 'u-me', lifetimeCount: 2 });
    stub.seedTicket({ complaintNo: 'MINE-5', circuitId: 'C-5', userId: 'u-me' });
    // Their data puts a row for someone else on the same circuit.
    stub.seedTicket({ complaintNo: 'NOT-MINE', circuitId: 'C-5', userId: 'u-someone-else' });

    const out = await runRetentionSyncOnce();
    expect(out.ticketsRejected).toBe(1);
    expect(await prisma.supportTicket.findUnique({ where: { complaintNo: 'NOT-MINE' } })).toBeNull();
    expect((await prisma.supportTicket.findUnique({ where: { complaintNo: 'MINE-5' } }))?.accountId)
      .toBe(acc.id);
  });

  it('still fills in the owner on a ticket that has none', async () => {
    const acc = await seedAccount({ clientName: 'Orphan fix', circuitId: 'C-9' });
    await prisma.supportTicket.create({
      data: { complaintNo: 'ORPHAN', status: 'Open', isOpen: true,
              circuitId: 'C-9', raisedAt: new Date('2026-01-01T00:00:00Z') },
    });
    stub.seedCircuit({ circuitId: 'C-9', openCount: 1, lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'ORPHAN', circuitId: 'C-9', isOpen: true });

    await runRetentionSyncOnce();
    expect((await prisma.supportTicket.findUnique({ where: { complaintNo: 'ORPHAN' } }))?.accountId)
      .toBe(acc.id);
  });
});

describe('retention sync rate limiting', () => {
  it('waits out a 429 instead of writing the customer off', async () => {
    const acc = await seedAccount({ clientName: 'Throttled', circuitId: 'R-1' });
    stub.seedCircuit({ circuitId: 'R-1', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'R-T1', circuitId: 'R-1' });
    // Their limit is per minute, so the first call is refused and the retry
    // succeeds. Marking the customer failed would cost it a whole cycle.
    stub.failNextWith = new RetentionHttpError(429, 'more than 60 requests in a minute');

    const out = await runRetentionSyncOnce();
    expect(out.accountsFailed).toBe(0);
    expect(out.summariesUpdated).toBe(1);
    expect((await prisma.accountTicketSummary.findUniqueOrThrow({ where: { accountId: acc.id } })).syncError)
      .toBeNull();
  });

  it('does not retry a 400 — the same request fails the same way', async () => {
    await seedAccount({ clientName: 'Bad request', circuitId: 'R-2' });
    stub.seedCircuit({ circuitId: 'R-2', lifetimeCount: 1 });
    stub.failNextWith = new RetentionHttpError(400, 'user_id or circuit_id is required');

    const out = await runRetentionSyncOnce();
    expect(out.accountsFailed).toBe(1);
    expect(stub.circuitCalls).toBe(1);
  });
});

describe('retention sync ownership is race- and case-proof', () => {
  it('matches an owner whose circuit id differs only by case', async () => {
    // One circuit id in the live book carries uppercase. If the owner
    // lookup is case-sensitive it finds nobody, and the circuit gets
    // claimed by whoever asked — the leak this check exists to stop.
    const owner = await seedAccount({ clientName: 'Owner', circuitId: 'CKT-0009' });
    const asker = await seedAccount({ clientName: 'Asker', circuitId: 'bad/id', userName: 'u-shared' });

    // Their platform answers the username lookup with the owner's circuit,
    // spelled lowercase.
    stub.seedCircuit({ circuitId: 'ckt-0009', userId: 'u-shared', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'OWNED', circuitId: 'ckt-0009', userId: 'u-shared' });

    const out = await runRetentionSyncOnce({ accountIds: [asker.id] });
    expect(out.ticketsRejected).toBeGreaterThan(0);
    const t = await prisma.supportTicket.findUnique({ where: { complaintNo: 'OWNED' } });
    expect(t?.accountId ?? null).not.toBe(asker.id);
    expect(owner.id).toBeTruthy();
  });

  it('leaves a circuit claimed by nobody when two accounts hold it', async () => {
    // Ambiguous ownership fails closed rather than guessing.
    await seedAccount({ clientName: 'A', circuitId: 'DUP-1' });
    await seedAccount({ clientName: 'B', circuitId: 'dup-1' });
    const asker = await seedAccount({ clientName: 'Asker', circuitId: 'bad/id', userName: 'u-dup' });
    stub.seedCircuit({ circuitId: 'DUP-1', userId: 'u-dup', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'AMBIG', circuitId: 'DUP-1', userId: 'u-dup' });

    const out = await runRetentionSyncOnce({ accountIds: [asker.id] });
    expect(out.ticketsRejected).toBeGreaterThan(0);
    expect(await prisma.supportTicket.findUnique({ where: { complaintNo: 'AMBIG' } })).toBeNull();
  });

  it('two concurrent passes cannot hand one ticket back and forth', async () => {
    // The manual ADMIN sync and the 30-minute job can overlap. Running both
    // at once must leave exactly one owner, not whichever wrote last.
    const first = await seedAccount({ clientName: 'First', circuitId: 'RACE-1' });
    const second = await seedAccount({ clientName: 'Second', circuitId: 'bad/id', userName: 'u-race' });
    stub.seedCircuit({ circuitId: 'RACE-1', userId: 'u-race', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'RACED', circuitId: 'RACE-1', userId: 'u-race' });

    await Promise.all([
      runRetentionSyncOnce({ accountIds: [first.id] }),
      runRetentionSyncOnce({ accountIds: [second.id] }),
    ]);

    const rows = await prisma.supportTicket.findMany({ where: { complaintNo: 'RACED' } });
    expect(rows).toHaveLength(1);
    // Whoever won, it must be the account that actually owns the circuit.
    expect(rows[0]!.accountId).toBe(first.id);
  });
});

describe('ownership is re-checked at claim time', () => {
  it('respects an owner that appeared after the pass began', async () => {
    const asker = await seedAccount({ clientName: 'Asker', circuitId: 'bad/id', userName: 'u-late' });
    stub.seedCircuit({ circuitId: 'LATE-1', userId: 'u-late', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'LATE-T', circuitId: 'LATE-1', userId: 'u-late' });

    // Someone edits a customer to hold that circuit while the pass is in
    // flight — a 15-minute walk gives plenty of room for it. A snapshot
    // taken at the start would still say the circuit is unowned.
    const owner = await seedAccount({ clientName: 'Late owner', circuitId: 'LATE-1' });

    const out = await runRetentionSyncOnce({ accountIds: [asker.id] });
    expect(out.ticketsRejected).toBeGreaterThan(0);
    const t = await prisma.supportTicket.findUnique({ where: { complaintNo: 'LATE-T' } });
    expect(t?.accountId ?? null).not.toBe(asker.id);
    expect(owner.id).toBeTruthy();
  });
});

describe('circuit ownership survives whitespace Postgres btrim would keep', () => {
  it('matches an owner whose circuit id carries a trailing tab', async () => {
    // btrim() strips spaces; JS trim() also strips tabs and newlines. When
    // the owner lookup normalised in SQL and the comparison in JS, a tab
    // made the owner invisible and its circuit claimable.
    const owner = await seedAccount({ clientName: 'Tabbed owner', circuitId: 'TAB-1\t' });
    const asker = await seedAccount({ clientName: 'Asker', circuitId: 'bad/id', userName: 'u-tab' });
    stub.seedCircuit({ circuitId: 'TAB-1', userId: 'u-tab', lifetimeCount: 1 });
    stub.seedTicket({ complaintNo: 'TAB-T', circuitId: 'TAB-1', userId: 'u-tab' });

    const out = await runRetentionSyncOnce({ accountIds: [asker.id] });
    expect(out.ticketsRejected).toBeGreaterThan(0);
    const t = await prisma.supportTicket.findUnique({ where: { complaintNo: 'TAB-T' } });
    expect(t?.accountId ?? null).not.toBe(asker.id);
    expect(owner.id).toBeTruthy();
  });
});
