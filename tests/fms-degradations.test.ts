/**
 * FMS → SAM ILL degradation webhook.
 *
 * A degradation is a customer running WITHOUT their designed redundancy —
 * still up, but one more fault away from down. FMS pushes a start and an
 * end, signs every request, and retries for up to 24 hours.
 */
import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { prisma } from '../src/prisma.js';
import { resetDb, seedAccount } from './helpers/db.js';

const SECRET = 'fms-test-secret-value';
const PATH = '/integrations/fms/degradations';

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-min-32-characters-long-aaa';
  process.env.FMS_SAM_SECRET = SECRET;
});
beforeEach(async () => {
  await resetDb();
});

function sign(body: string, opts: { secret?: string; ts?: number; nonce?: string } = {}) {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? crypto.randomUUID();
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const signature = crypto
    .createHmac('sha256', opts.secret ?? SECRET)
    .update(['POST', PATH, '', ts, nonce, hash].join('\n'))
    .digest('hex');
  return { ts, nonce, signature };
}

function post(body: unknown, opts: Parameters<typeof sign>[1] = {}) {
  const raw = JSON.stringify(body);
  const { ts, nonce, signature } = sign(raw, opts);
  return request(app)
    .post(PATH)
    .set('Content-Type', 'application/json')
    .set('x-sam-timestamp', ts)
    .set('x-sam-nonce', nonce)
    .set('x-sam-signature', signature)
    .send(raw);
}

function started(over: Record<string, unknown> = {}, id = 123) {
  return {
    event_id: `ill-degradation-${id}-started`,
    type: 'ill.degradation.started',
    sent_at: '2026-12-29T14:35:10+05:30',
    degradation: {
      id, state: 'open', now: 'degraded',
      degraded_since: '2026-12-29T14:31:52+05:30',
      detected_at: '2026-12-29T14:35:05+05:30',
      ended_at: null,
      circuit_id: '1100000', customer: 'EXAMPLE CUSTOMER', priority: 'P2',
      designed_paths: 'dual', live_paths: 'single',
      summary: 'Running on one path where dual paths are designed',
      site: 'Example', switch: 'R2-Example-Hu-1.1', port: 'GigabitEthernet0/0/1',
      faults: [{ kind: 'link_down', what: 'Link down', since: '2026-12-29T14:31:52+05:30' }],
      incident: { id: 456, what: 'Fibre between A and B is down', where: 'A – B' },
      ...over,
    },
  };
}

function ended(now: string, id = 123, sentAt = '2026-12-29T16:00:00+05:30') {
  return {
    event_id: `ill-degradation-${id}-ended`,
    type: 'ill.degradation.ended',
    sent_at: sentAt,
    degradation: {
      ...started({}, id).degradation,
      state: 'ended', now, ended_at: '2026-12-29T15:58:00+05:30',
    },
  };
}

describe('POST /integrations/fms/degradations — signature', () => {
  it('accepts a correctly signed event', async () => {
    const res = await post(started());
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('APPLIED');
  });

  it('rejects a wrong secret, a tampered body, and missing headers', async () => {
    expect((await post(started(), { secret: 'not-the-secret' })).status).toBe(401);

    // Signed correctly, then the body is swapped underneath the signature.
    const raw = JSON.stringify(started());
    const { ts, nonce, signature } = sign(raw);
    const tampered = await request(app)
      .post(PATH)
      .set('Content-Type', 'application/json')
      .set('x-sam-timestamp', ts)
      .set('x-sam-nonce', nonce)
      .set('x-sam-signature', signature)
      .send(JSON.stringify(started({ priority: 'P1' })));
    expect(tampered.status).toBe(401);

    const bare = await request(app).post(PATH).send(started());
    expect(bare.status).toBe(401);
  });

  it('rejects a stale timestamp even when the signature is good', async () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect((await post(started(), { ts: old })).status).toBe(401);
  });

  it('stores nothing when the signature fails', async () => {
    await post(started(), { secret: 'wrong' });
    expect(await prisma.illDegradation.count()).toBe(0);
    expect(await prisma.integrationEvent.count()).toBe(0);
  });
});

describe('POST /integrations/fms/degradations — events', () => {
  it('stores the degradation and matches it to the customer by circuit id', async () => {
    const acc = await seedAccount({ clientName: 'Example Customer', circuitId: '1100000' });
    await post(started());

    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.state).toBe('open');
    expect(d.nowState).toBe('degraded');
    expect(d.accountId).toBe(acc.id);
    expect(d.designedPaths).toBe('dual');
    expect(d.livePaths).toBe('single');
    expect(d.priority).toBe('P2');
    expect(d.degradedSince.toISOString()).toBe('2026-12-29T09:01:52.000Z');
  });

  it('closes the degradation when the end arrives', async () => {
    await seedAccount({ clientName: 'Example', circuitId: '1100000' });
    await post(started());
    const res = await post(ended('ok'));

    expect(res.body.outcome).toBe('APPLIED');
    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.state).toBe('ended');
    expect(d.nowState).toBe('ok');
    expect(d.endedAt).not.toBeNull();
    // One degradation, two events — not two degradations.
    expect(await prisma.illDegradation.count()).toBe(1);
  });

  it('records no_service, which means the customer is actually DOWN', async () => {
    await post(started());
    await post(ended('no_service'));
    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.nowState).toBe('no_service');
  });

  it('ignores a repeated delivery of the same event_id', async () => {
    await post(started());
    const again = await post(started());
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe('DUPLICATE');
    expect(await prisma.integrationEvent.count()).toBe(1);
  });

  it('will not let a retried start reopen an ended degradation', async () => {
    // FMS retries for up to 24 hours, so a delayed `started` landing after
    // the `ended` is reachable. Applying it would show a customer as
    // impaired when their redundancy is already back.
    await post(started());
    await post(ended('ok'));

    const late = { ...started(), event_id: 'ill-degradation-123-started-retry' };
    const res = await post(late);

    expect(res.body.outcome).toBe('STALE');
    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.state).toBe('ended');
    expect(d.nowState).toBe('ok');
  });

  it('keeps a degradation whose circuit matches no customer, and says why', async () => {
    await post(started({ circuit_id: '9999999' }));
    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.accountId).toBeNull();
    expect(d.circuitId).toBe('9999999');
    const ev = await prisma.integrationEvent.findFirstOrThrow({ where: { source: 'FMS' } });
    expect(ev.statusReason).toMatch(/No SAM customer holds circuit 9999999/);
  });

  it('accepts an event with no circuit id at all', async () => {
    const res = await post(started({ circuit_id: '' }));
    expect(res.status).toBe(200);
    const ev = await prisma.integrationEvent.findFirstOrThrow({ where: { source: 'FMS' } });
    expect(ev.statusReason).toMatch(/no circuit id/i);
  });

  it('handles a null incident and missing fault details', async () => {
    const res = await post(
      started({ incident: null, faults: [{ kind: 'unreachable', what: 'Switch not responding' }] }),
    );
    expect(res.status).toBe(200);
    const d = await prisma.illDegradation.findUniqueOrThrow({ where: { fmsId: 123 } });
    expect(d.incident).toBeNull();
    expect(Array.isArray(d.faults)).toBe(true);
  });

  it('answers 2xx for an unparseable payload rather than inviting a day of retries', async () => {
    const res = await post({ event_id: 'junk-1', type: 'ill.degradation.started' });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('INVALID');
  });

  it('takes the opening burst of already-open degradations', async () => {
    // FMS sends a started event for every degradation already open on
    // first connection — about 47 of them.
    await seedAccount({ clientName: 'Example', circuitId: '1100000' });
    for (let i = 1; i <= 47; i++) await post(started({}, i));
    expect(await prisma.illDegradation.count()).toBe(47);
    expect(await prisma.integrationEvent.count({ where: { source: 'FMS' } })).toBe(47);
  });

  it('503s when the secret is not configured, so the cause is obvious', async () => {
    const saved = process.env.FMS_SAM_SECRET;
    delete process.env.FMS_SAM_SECRET;
    try {
      const res = await request(app).post(PATH).send(started());
      expect(res.status).toBe(503);
    } finally {
      process.env.FMS_SAM_SECRET = saved;
    }
  });
});
