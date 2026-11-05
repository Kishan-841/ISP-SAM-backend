import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import {
  getMspClient,
  MspHttpError,
  type MspLeadStatus,
} from '../../services/integrations/msp/index.js';

/** Key in `sync_cursors` holding MSP's own clock from the last good sweep. */
const CURSOR_KEY = 'msp_last_synced_at';
const DEFAULT_PAGE_SIZE = 100;
/** How many queued sends one sweep will attempt. Keeps a long backlog from
 *  stretching a single tick out indefinitely. */
const RETRY_BATCH = 25;
/**
 * Status changes that earn a line in the global audit log. Deliberately only
 * the two outcomes a SAM_HEAD acts on — auditing every routine stage move
 * would bury the rest of the log.
 */
const AUDITED_STATUSES = new Set(['CLOSED_WON', 'DROPPED']);

export type MspLeadFormInput = {
  companyName: string;
  contactPerson: string;
  phone: string;
  /** Required, unlike an ILL lead: MSP refuses a lead without one. */
  email: string;
  requirement?: string;
  notes?: string;
  customerGstin?: string;
  customerState?: string;
  billingAddress?: string;
  /** 'HARDWARE' | 'SOFTWARE' — with subcategories, MSP receives it already
   *  categorized. */
  classification?: string;
  subcategories?: string[];
  performedBy: { id: string; name: string; email: string };
};

export type MspSendOutcome = {
  /** SENT — MSP has it. QUEUED — temporary failure, the sweep will retry.
   *  REJECTED — MSP refused the data; needs a human, never retried. */
  status: 'SENT' | 'QUEUED' | 'REJECTED';
  dispatchId: string;
  externalRef: string;
  msp: MspLeadStatus | null;
  detail: string | null;
};

export type MspSyncResult = {
  /** Queued sends attempted this sweep. */
  retried: number;
  /** Rows whose cached status we refreshed. */
  updated: number;
  /** Rows newly marked as deleted on MSP's side. */
  removed: number;
  /** MSP's clock, saved as the next `updatedSince`. Null if nothing ran. */
  serverTime: string | null;
};

export function isMspLeadsEnabled(): boolean {
  return process.env.MSP_LEADS_ENABLED === 'true';
}

/** The row fields a send needs — narrow so both create() and the retry
 *  sweep (which includes the creator) can pass their rows straight in. */
type SendableRow = {
  id: string;
  externalRef: string;
  companyName: string;
  contactPerson: string;
  phone: string;
  email: string;
  requirement: string | null;
  notes: string | null;
  customerGstin: string | null;
  customerState: string | null;
  billingAddress: string | null;
  classification: string | null;
  subcategories: string[];
  sendAttempts: number;
};

export const mspLeadsService = {
  /**
   * Raise an MSP lead: write our row first, then send it.
   *
   * The row exists before the network call on purpose. A lead that fails to
   * reach MSP is still in SAM, visible to the SAM who raised it and queued
   * for the sweep — the one thing that must never happen is a SAM filling the
   * form and the lead evaporating.
   */
  async create(input: MspLeadFormInput): Promise<MspSendOutcome> {
    if (!isMspLeadsEnabled()) {
      throw new Error(
        'MSP_LEADS_DISABLED: MSP leads are not enabled on this environment. Set MSP_LEADS_ENABLED=true once the MSP CRM API key is in place.',
      );
    }

    // We own the id and MSP dedupes on it, so a retry of this exact lead can
    // never become two leads on their side.
    const id = crypto.randomUUID();
    const row = await prisma.mspLeadDispatch.create({
      data: {
        id,
        externalRef: id,
        companyName: input.companyName,
        contactPerson: input.contactPerson,
        phone: input.phone,
        email: input.email,
        requirement: input.requirement ?? null,
        notes: input.notes ?? null,
        customerGstin: input.customerGstin ?? null,
        customerState: input.customerState ?? null,
        billingAddress: input.billingAddress ?? null,
        classification: input.classification ?? null,
        subcategories: input.subcategories ?? [],
        sendStatus: 'PENDING',
        sendError: 'Not sent yet',
        createdById: input.performedBy.id,
      },
    });

    const outcome = await deliver(row, {
      name: input.performedBy.name,
      email: input.performedBy.email,
    });

    await writeAudit(row.id, input.performedBy.id, 'MSP_LEAD_DISPATCHED', {
      outcome: outcome.status,
      externalRef: row.externalRef,
      companyName: row.companyName,
      mspLeadId: outcome.msp?.leadId ?? null,
      detail: outcome.detail,
    });

    return outcome;
  },

  /**
   * The MSP leads list. A SAM sees the ones they raised; SAM_HEAD and ADMIN
   * see the whole team's — same scoping as the ILL dispatch list.
   */
  async list(opts: {
    requester: { id: string; role: 'ADMIN' | 'SAM_HEAD' | 'SAM' };
    limit?: number;
  }) {
    const where =
      opts.requester.role === 'SAM' ? { createdById: opts.requester.id } : undefined;
    const [rows, cursor] = await Promise.all([
      prisma.mspLeadDispatch.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: opts.limit ?? 50,
        include: { createdBy: { select: { id: true, name: true, email: true } } },
      }),
      prisma.syncCursor.findUnique({ where: { key: CURSOR_KEY } }),
    ]);
    return { rows, lastSyncedAt: cursor?.value ?? null };
  },

  /**
   * One sweep: retry what's queued, then pull every status that changed since
   * the cursor.
   *
   * Order matters — retrying first means a lead that goes out in this sweep
   * also picks up its initial status in the same pass.
   *
   * The cursor is written only after every page succeeded, and it is always
   * MSP's `serverTime`. If a page throws, the cursor stays where it was and
   * the next sweep re-reads the same window; re-applying a status we already
   * have is harmless.
   */
  async syncStatuses(opts: { pageSize?: number } = {}): Promise<MspSyncResult> {
    if (!isMspLeadsEnabled()) {
      return { retried: 0, updated: 0, removed: 0, serverTime: null };
    }

    const retried = await retryPendingSends();

    const client = getMspClient();
    const cursor = await prisma.syncCursor.findUnique({ where: { key: CURSOR_KEY } });
    const updatedSince = cursor?.value;
    const limit = opts.pageSize ?? DEFAULT_PAGE_SIZE;

    let page = 1;
    let totalPages = 1;
    let serverTime: string | null = null;
    let updated = 0;
    let removed = 0;

    do {
      const result = await client.listLeads({ updatedSince, page, limit });
      if (page === 1) {
        // Their clock as of the start of the sweep. Anything that changes
        // while we page through will be newer than this, so the next sweep
        // catches it.
        serverTime = result.serverTime;
        totalPages = Math.max(1, result.totalPages);
      }
      for (const item of result.items) {
        if (await applyStatus(item)) updated += 1;
      }
      // `removed` only comes back on page 1.
      if (page === 1) {
        for (const entry of result.removed) {
          if (await applyRemoval(entry)) removed += 1;
        }
      }
      page += 1;
    } while (page <= totalPages);

    if (serverTime) {
      await prisma.syncCursor.upsert({
        where: { key: CURSOR_KEY },
        create: { key: CURSOR_KEY, value: serverTime },
        update: { value: serverTime },
      });
    }

    return { retried, updated, removed, serverTime };
  },
};

/**
 * Send one row to MSP and record what came back.
 *
 * A `400` is final — the data is wrong and re-sending it unchanged will fail
 * forever, so the row is REJECTED with MSP's own wording for the SAM to read.
 * Everything else (bad key, rate limit, 5xx, dropped connection) leaves a
 * perfectly good lead, so it stays PENDING for the sweep.
 */
async function deliver(
  row: SendableRow,
  submittedBy: { name: string; email: string },
): Promise<MspSendOutcome> {
  const attempt = row.sendAttempts + 1;
  try {
    const lead = await getMspClient().createLead({
      externalRef: row.externalRef,
      companyName: row.companyName,
      contactPerson: row.contactPerson,
      phone: row.phone,
      email: row.email,
      requirement: row.requirement ?? undefined,
      notes: row.notes ?? undefined,
      customerGstin: row.customerGstin ?? undefined,
      customerState: row.customerState ?? undefined,
      billingAddress: row.billingAddress ?? undefined,
      classification: row.classification ?? undefined,
      subcategories: row.subcategories,
      submittedBy,
    });
    await prisma.mspLeadDispatch.update({
      where: { id: row.id },
      data: {
        sendStatus: 'SENT',
        sendError: null,
        sendAttempts: attempt,
        lastAttemptAt: new Date(),
        ...statusPatch(lead),
      },
    });
    return {
      status: 'SENT',
      dispatchId: row.id,
      externalRef: row.externalRef,
      msp: lead,
      detail: null,
    };
  } catch (err) {
    const { message, retryable } = describeFailure(err);
    await prisma.mspLeadDispatch.update({
      where: { id: row.id },
      data: {
        sendStatus: retryable ? 'PENDING' : 'REJECTED',
        sendError: message,
        sendAttempts: attempt,
        lastAttemptAt: new Date(),
      },
    });
    return {
      status: retryable ? 'QUEUED' : 'REJECTED',
      dispatchId: row.id,
      externalRef: row.externalRef,
      msp: null,
      detail: message,
    };
  }
}

async function retryPendingSends(): Promise<number> {
  const pending = await prisma.mspLeadDispatch.findMany({
    where: { sendStatus: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    take: RETRY_BATCH,
    include: { createdBy: { select: { name: true, email: true } } },
  });
  for (const row of pending) {
    // `submittedBy` is the SAM who raised it, not whoever triggered the sweep.
    await deliver(row, { name: row.createdBy.name, email: row.createdBy.email });
  }
  return pending.length;
}

/** Fold MSP's status object onto our cached columns. */
function statusPatch(lead: MspLeadStatus): Prisma.MspLeadDispatchUpdateInput {
  return {
    mspLeadId: lead.leadId,
    mspStatus: lead.status,
    mspStatusLabel: lead.statusLabel,
    mspAssignedTo: lead.assignedTo ?? null,
    mspOrderNo: typeof lead.orderNo === 'number' ? lead.orderNo : null,
    mspDropReason: lead.dropReason ?? null,
    mspSyncedAt: new Date(),
  };
}

/** @returns true when the status belonged to one of our rows. */
async function applyStatus(item: MspLeadStatus): Promise<boolean> {
  const row = await prisma.mspLeadDispatch.findUnique({
    where: { externalRef: item.externalRef },
  });
  if (!row) return false;

  // MSP listing the lead proves our send arrived, even if we never saw the
  // response to it — so a PENDING row can be settled from here.
  const settled = row.sendStatus === 'PENDING';
  await prisma.mspLeadDispatch.update({
    where: { id: row.id },
    data: {
      ...statusPatch(item),
      ...(settled ? { sendStatus: 'SENT', sendError: null } : {}),
    },
  });

  if (AUDITED_STATUSES.has(item.status) && row.mspStatus !== item.status) {
    await writeAudit(row.id, row.createdById, 'MSP_LEAD_STATUS_CHANGED', {
      externalRef: row.externalRef,
      companyName: row.companyName,
      from: row.mspStatus,
      to: item.status,
      statusLabel: item.statusLabel,
      assignedTo: item.assignedTo,
      dropReason: item.dropReason,
      orderNo: item.orderNo,
    });
  }
  return true;
}

/** @returns true when this row wasn't already known to be removed. */
async function applyRemoval(entry: {
  externalRef: string;
  removedAt: string;
}): Promise<boolean> {
  const row = await prisma.mspLeadDispatch.findUnique({
    where: { externalRef: entry.externalRef },
  });
  if (!row || row.mspRemovedAt) return false;
  await prisma.mspLeadDispatch.update({
    where: { id: row.id },
    data: {
      mspRemovedAt: new Date(entry.removedAt),
      mspStatus: 'REMOVED',
      mspStatusLabel: 'Removed in MSP CRM',
      mspSyncedAt: new Date(),
    },
  });
  return true;
}

function describeFailure(err: unknown): { message: string; retryable: boolean } {
  if (err instanceof MspHttpError) {
    return {
      // Status 0 is our marker for a transport failure, where the message
      // already says what happened.
      message: err.statusCode === 0 ? err.message : `MSP ${err.statusCode}: ${err.message}`,
      retryable: err.retryable,
    };
  }
  return {
    message: err instanceof Error ? err.message : 'MSP call failed',
    retryable: true,
  };
}

async function writeAudit(
  dispatchId: string,
  performedBy: string,
  action: 'MSP_LEAD_DISPATCHED' | 'MSP_LEAD_STATUS_CHANGED',
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        entityType: 'MspLeadDispatch',
        entityId: dispatchId,
        action,
        performedBy,
        payload: payload as Prisma.InputJsonValue,
      },
    });
  } catch {
    // An audit failure must not surface as a user-facing error.
  }
}
