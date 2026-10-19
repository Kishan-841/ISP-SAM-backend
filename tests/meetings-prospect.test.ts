/**
 * Prospect MOMs — minutes for a meeting with a company that is not (yet) a
 * customer in SAM. The SAM types the company and contact instead of picking
 * a customer; the MOM still counts towards that SAM's MOM numbers so their
 * SAM_HEAD can see the visit happened.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { resetDb, seedAccount, seedUser } from './helpers/db.js';
import { tokenFor, authedGet } from './helpers/auth.js';
import { SESSION_COOKIE } from '../src/lib/jwt.js';
import { prisma } from '../src/prisma.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
});

beforeEach(async () => {
  await resetDb();
});

const PROSPECT = {
  prospectCompany: 'Accolade Electronics Pvt Ltd',
  prospectContactName: 'R. Deshpande',
  prospectEmail: 'r.deshpande@accolade.example',
};

function momPayload(extra: Record<string, unknown> = {}) {
  return {
    scheduledAt: '2026-05-03T11:00:00Z',
    meetingType: 'ONLINE',
    momContent: 'Discussed bandwidth requirements for their new plant.',
    testMode: true,
    ...extra,
  };
}

async function samCookie(opts: { email: string; name?: string; samHeadId?: string } = {
  email: 'sam@x.com',
}) {
  const sam = await seedUser({ email: opts.email, name: opts.name ?? 'Test SAM', role: 'SAM' });
  if (opts.samHeadId) {
    await prisma.user.update({ where: { id: sam.id }, data: { samHeadId: opts.samHeadId } });
  }
  return { sam, cookie: `${SESSION_COOKIE}=${await tokenFor(sam.id, 'SAM')}` };
}

describe('POST /meetings/send-mom-email — prospect MOM', () => {
  it('creates a MOM with no customer when prospect details are given', async () => {
    const { sam, cookie } = await samCookie();
    const res = await request(app)
      .post('/meetings/send-mom-email')
      .set('Cookie', cookie)
      .send(momPayload(PROSPECT));

    expect(res.status).toBe(201);
    const meeting = await prisma.meeting.findFirstOrThrow();
    expect(meeting.accountId).toBeNull();
    expect(meeting.prospectCompany).toBe(PROSPECT.prospectCompany);
    expect(meeting.prospectContactName).toBe(PROSPECT.prospectContactName);
    expect(meeting.momSentAt).not.toBeNull();
    expect(meeting.createdBy).toBe(sam.id);
  });

  it('rejects a MOM with neither a customer nor a prospect', async () => {
    const { cookie } = await samCookie();
    const res = await request(app)
      .post('/meetings/send-mom-email')
      .set('Cookie', cookie)
      .send(momPayload());
    expect(res.status).toBe(400);
  });

  it('rejects a prospect MOM missing the contact person', async () => {
    const { cookie } = await samCookie();
    const res = await request(app)
      .post('/meetings/send-mom-email')
      .set('Cookie', cookie)
      .send(momPayload({ prospectCompany: 'Accolade Electronics Pvt Ltd' }));
    expect(res.status).toBe(400);
  });

  it('rejects a MOM that names both a customer and a prospect', async () => {
    const { cookie } = await samCookie();
    const account = await seedAccount({ clientName: 'Acme' });
    const res = await request(app)
      .post('/meetings/send-mom-email')
      .set('Cookie', cookie)
      .send(momPayload({ ...PROSPECT, accountId: account.id }));
    expect(res.status).toBe(400);
  });
});

describe('GET /meetings — prospect visibility', () => {
  it('shows a SAM their own prospect MOM', async () => {
    const { cookie } = await samCookie();
    await request(app).post('/meetings/send-mom-email').set('Cookie', cookie).send(momPayload(PROSPECT));

    const res = await request(app).get('/meetings').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.meetings).toHaveLength(1);
    expect(res.body.meetings[0].account).toBeNull();
    expect(res.body.meetings[0].prospectCompany).toBe(PROSPECT.prospectCompany);
  });

  it("hides another SAM's prospect MOM", async () => {
    const { cookie: mine } = await samCookie({ email: 'mine@x.com' });
    const { cookie: theirs } = await samCookie({ email: 'theirs@x.com' });
    await request(app).post('/meetings/send-mom-email').set('Cookie', theirs).send(momPayload(PROSPECT));

    const res = await request(app).get('/meetings').set('Cookie', mine);
    expect(res.status).toBe(200);
    expect(res.body.meetings).toEqual([]);
  });
});

describe('prospect MOMs in the SAM numbers', () => {
  it("counts towards the creating SAM's MOMs sent in team performance", async () => {
    const head = await seedUser({ email: 'head@x.com', role: 'SAM_HEAD' });
    const { sam, cookie } = await samCookie({ email: 'sam@x.com', samHeadId: head.id });
    await request(app).post('/meetings/send-mom-email').set('Cookie', cookie).send(momPayload(PROSPECT));

    const token = await tokenFor(head.id, 'SAM_HEAD');
    const res = await authedGet(app, '/dashboard/team-performance', token);
    expect(res.status).toBe(200);
    const row = res.body.sams.find((s: { userId: string }) => s.userId === sam.id);
    expect(row.momsSent).toBe(1);
  });

  it('counts as a held meeting in the meeting summary without counting as a customer met', async () => {
    const head = await seedUser({ email: 'head@x.com', role: 'SAM_HEAD' });
    const { cookie } = await samCookie({ email: 'sam@x.com', samHeadId: head.id });
    await request(app).post('/meetings/send-mom-email').set('Cookie', cookie).send(momPayload(PROSPECT));

    const token = await tokenFor(head.id, 'SAM_HEAD');
    const res = await authedGet(app, '/dashboard/meeting-summary', token);
    expect(res.status).toBe(200);
    expect(res.body.team.held).toBe(1);
    // A prospect is not a customer — customer-coverage figures must ignore it.
    expect(res.body.team.customersMet).toBe(0);
  });
});
