import type { Prisma, UserRole } from '@prisma/client';
import { prisma } from '../../prisma.js';
import { buildAccountScope, type DashboardRequester } from '../dashboard/dashboard.service.js';
import {
  getRetentionClient,
  RetentionHttpError,
  type RetentionTicketDetail,
} from '../../services/integrations/retention/index.js';

/**
 * Reading support tickets out of SAM's mirror.
 *
 * Scoping is the same rule as everywhere else and for the same reason: a SAM
 * sees their own customers' tickets, a SAM_HEAD their team's, ADMIN all of
 * it. It is applied by joining through Account rather than by filtering
 * tickets, so a ticket whose account is out of scope cannot leak through a
 * circuit id.
 */

export type TicketRow = {
  id: string;
  complaintNo: string;
  status: string;
  isOpen: boolean;
  priority: string | null;
  category: string | null;
  description: string | null;
  assignedTo: string | null;
  raisedAt: string;
  lastUpdatedAt: string | null;
  closedAt: string | null;
  ageHours: number | null;
  riskLevel: string | null;
  /** True when their `repeat` block flags this as a repeat or reopen. */
  isRepeat: boolean;
  customer: {
    id: string;
    clientName: string;
    companyName: string | null;
    circuitId: string | null;
  } | null;
  samOwner: { id: string; name: string } | null;
};

export type TicketListFilter = 'open' | 'closed' | 'all';

function repeatFlag(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return r.repeat_7d === true || r.repeat_15d === true || r.reopened === true ||
         r.reopen_after_close === true;
}

const TICKET_SELECT = {
  id: true, complaintNo: true, status: true, isOpen: true, priority: true,
  category: true, description: true, assignedTo: true, raisedAt: true,
  lastUpdatedAt: true, closedAt: true, ageHours: true, riskLevel: true,
  repeatInfo: true,
  account: {
    select: {
      id: true, clientName: true, companyName: true, circuitId: true,
      samOwner: { select: { id: true, name: true } },
    },
  },
} as const;

type Raw = Prisma.SupportTicketGetPayload<{ select: typeof TICKET_SELECT }>;

function toRow(t: Raw): TicketRow {
  return {
    id: t.id,
    complaintNo: t.complaintNo,
    status: t.status,
    isOpen: t.isOpen,
    priority: t.priority,
    category: t.category,
    description: t.description,
    assignedTo: t.assignedTo,
    raisedAt: t.raisedAt.toISOString(),
    lastUpdatedAt: t.lastUpdatedAt?.toISOString() ?? null,
    closedAt: t.closedAt?.toISOString() ?? null,
    ageHours: t.ageHours,
    riskLevel: t.riskLevel,
    isRepeat: repeatFlag(t.repeatInfo),
    customer: t.account
      ? {
          id: t.account.id,
          clientName: t.account.clientName,
          companyName: t.account.companyName,
          circuitId: t.account.circuitId,
        }
      : null,
    samOwner: t.account?.samOwner ?? null,
  };
}

export async function listTickets(opts: {
  requester: DashboardRequester;
  status?: TicketListFilter;
  accountId?: string;
  limit?: number;
}): Promise<{ rows: TicketRow[]; counts: { open: number; total: number } }> {
  const scope = await buildAccountScope(opts.requester);
  // Scope only. The status filter narrows the ROWS, never the counts —
  // "1 open of 12" has to keep saying 12 when the open filter is applied,
  // or the tab labels change meaning as you click them.
  const base: Prisma.SupportTicketWhereInput = {
    // Only tickets attached to an account the requester may see. An
    // unmatched ticket (accountId null) belongs to nobody and is therefore
    // shown to nobody here — ADMIN sees those on the integration page.
    account: { is: { ...scope, ...(opts.accountId ? { id: opts.accountId } : {}) } },
  };
  const where: Prisma.SupportTicketWhereInput = { ...base };
  if (opts.status === 'open') where.isOpen = true;
  if (opts.status === 'closed') where.isOpen = false;

  const [rows, open, total] = await Promise.all([
    prisma.supportTicket.findMany({
      where,
      select: TICKET_SELECT,
      // Open first, then oldest-raised: the thing that has been waiting
      // longest is the thing a SAM should look at next.
      orderBy: [{ isOpen: 'desc' }, { raisedAt: 'asc' }],
      take: Math.min(opts.limit ?? 500, 1000),
    }),
    prisma.supportTicket.count({ where: { ...base, isOpen: true } }),
    prisma.supportTicket.count({ where: base }),
  ]);
  return { rows: rows.map(toRow), counts: { open, total } };
}

export type AccountTicketView = {
  summary: {
    openCount: number;
    last30dCount: number;
    lifetimeCount: number;
    lastRaisedAt: string | null;
    riskLevel: string | null;
    theirPriority: string | null;
    theirPlan: string | null;
    accountManager: string | null;
    expiryDate: string | null;
    syncedAt: string | null;
    syncError: string | null;
  } | null;
  tickets: TicketRow[];
};

/** Everything the customer page's Tickets tab needs, in one round trip. */
export async function getAccountTickets(opts: {
  requester: DashboardRequester;
  accountId: string;
}): Promise<AccountTicketView | null> {
  const scope = await buildAccountScope(opts.requester);
  const account = await prisma.account.findFirst({
    where: { ...scope, id: opts.accountId },
    select: { id: true },
  });
  if (!account) return null; // out of scope, or no such customer

  const [summary, list] = await Promise.all([
    prisma.accountTicketSummary.findUnique({ where: { accountId: opts.accountId } }),
    listTickets({ requester: opts.requester, accountId: opts.accountId, limit: 200 }),
  ]);

  return {
    summary: summary
      ? {
          openCount: summary.openCount,
          last30dCount: summary.last30dCount,
          lifetimeCount: summary.lifetimeCount,
          lastRaisedAt: summary.lastRaisedAt?.toISOString() ?? null,
          riskLevel: summary.riskLevel,
          theirPriority: summary.theirPriority,
          theirPlan: summary.theirPlan,
          accountManager: summary.accountManager,
          expiryDate: summary.expiryDate?.toISOString().slice(0, 10) ?? null,
          syncedAt: summary.syncedAt?.toISOString() ?? null,
          syncError: summary.syncError,
        }
      : null,
    tickets: list.rows,
  };
}

/** Open-ticket count for the sidebar badge. Same scope as the list. */
export async function countOpenTickets(requester: {
  id: string;
  role: UserRole;
}): Promise<number> {
  const scope = await buildAccountScope(requester);
  return prisma.supportTicket.count({ where: { isOpen: true, account: { is: scope } } });
}

export type TicketDetail = {
  /** Our mirrored row — always present, so the page renders even if their
   *  API is unreachable. */
  ticket: TicketRow;
  /** Fetched live, because remarks and status history are not mirrored.
   *  Null when their API could not be reached or has no such ticket. */
  detail: {
    remarks: { type: string | null; remark: string; addedBy: string | null;
               addedOn: string | null; assignedTo: string | null }[];
    statusHistory: { oldStatus: string | null; newStatus: string | null;
                     observedAt: string | null }[];
    bandwidthMbps: number | null;
    subType: string | null;
    riskUrgencyTags: string | null;
  } | null;
  /** Why `detail` is null, for the page to show instead of an empty panel. */
  detailError: string | null;
};

/**
 * One ticket, for the detail page.
 *
 * Authorisation comes from OUR mirror, never from their API: we look the
 * complaint number up among the tickets this requester may see, and only
 * then ask the retention platform for the conversation. Asking them first
 * would let anyone with a complaint number read any customer's ticket.
 *
 * The live call is affordable here in a way it is not on a list — one page
 * view, one call — and it is the only way to get remarks and history, which
 * are the reason to open a ticket at all.
 */
export async function getTicketDetail(opts: {
  requester: DashboardRequester;
  complaintNo: string;
}): Promise<TicketDetail | null> {
  const scope = await buildAccountScope(opts.requester);
  const mirrored = await prisma.supportTicket.findFirst({
    where: { complaintNo: opts.complaintNo, account: { is: scope } },
    select: TICKET_SELECT,
  });
  if (!mirrored) return null;

  let detail: RetentionTicketDetail | null = null;
  let detailError: string | null = null;
  try {
    detail = await getRetentionClient().getTicket(opts.complaintNo);
    if (!detail) detailError = 'The retention platform no longer has this complaint.';
  } catch (err) {
    // Their API being down must not blank the page — we still hold enough
    // to show what the ticket is.
    detailError =
      err instanceof RetentionHttpError
        ? `Could not load the latest remarks (${err.statusCode || 'network'}).`
        : 'Could not load the latest remarks.';
  }

  return {
    ticket: toRow(mirrored),
    detail: detail
      ? {
          remarks: detail.remarks.map((r) => ({
            type: r.type, remark: r.remark, addedBy: r.addedBy,
            addedOn: r.addedOn?.toISOString() ?? null, assignedTo: r.assignedTo,
          })),
          statusHistory: detail.statusHistory.map((h) => ({
            oldStatus: h.oldStatus, newStatus: h.newStatus,
            observedAt: h.observedAt?.toISOString() ?? null,
          })),
          bandwidthMbps: detail.bandwidthMbps,
          subType: detail.subType,
          riskUrgencyTags: detail.riskUrgencyTags,
        }
      : null,
    detailError,
  };
}
