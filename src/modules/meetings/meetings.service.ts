import { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import { sendMomToCustomer, type MomRecipient } from '../../services/email/notifications.service.js';
import { buildMomToCustomerEmail } from '../../services/email/templates/mom-to-customer.js';

function parseParticipantsJson(
  s: string | null,
): { name: string; position?: string }[] {
  if (!s) return [];
  try {
    const arr = JSON.parse(s) as Array<{ name?: unknown; position?: unknown }>;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((p): p is { name: string; position?: string } =>
        !!p && typeof p.name === 'string' && p.name.trim().length > 0,
      )
      .map((p) => ({
        name: p.name,
        position: typeof p.position === 'string' ? p.position : undefined,
      }));
  } catch {
    return [];
  }
}

/** Typed-in details for a meeting with a company that is not a customer. */
export type ProspectDetails = {
  prospectCompany: string;
  prospectContactName: string;
  prospectPhone: string | null;
  prospectEmail: string | null;
};

/**
 * The customer-shaped object the MOM email layer expects, built from a
 * prospect's typed-in details. There is no Account row, so `id` is null and
 * the creating SAM stands in as the owner — that drives the From address and
 * the CC to their SAM Head.
 */
function prospectAsRecipient(
  prospect: ProspectDetails,
  createdByUserId: string,
): MomRecipient {
  return {
    id: null,
    clientName: prospect.prospectContactName,
    companyName: prospect.prospectCompany,
    customerCode: null,
    circuitId: null,
    email: prospect.prospectEmail,
    samOwnerId: createdByUserId,
  };
}

/**
 * Recipient for a meeting that is already in the database — its customer if
 * it has one, otherwise the prospect details stored on the row.
 */
function recipientForMeeting(meeting: {
  accountId: string | null;
  createdBy: string;
  prospectCompany: string | null;
  prospectContactName: string | null;
  prospectEmail: string | null;
  account: MomRecipient | null;
}): MomRecipient {
  if (meeting.account) return meeting.account;
  return prospectAsRecipient(
    {
      prospectCompany: meeting.prospectCompany ?? 'Prospect',
      prospectContactName: meeting.prospectContactName ?? '',
      prospectPhone: null,
      prospectEmail: meeting.prospectEmail,
    },
    meeting.createdBy,
  );
}

export type ActionItem = {
  srNo: number;
  discussionDescription: string;
  actionOwner: string;
  planOfAction: string;
  closureDate: string | null;
  currentStatus: 'Open' | 'In Progress' | 'Closed';
};

export type LogInput = {
  accountId: string;
  scheduledAt: Date;
  agenda: string | null;
  meetingType: 'ONLINE' | 'PHYSICAL';
  location: string | null;
  clientParticipants: string | null;
  gazonParticipants: string | null;
  actionItems: ActionItem[] | null;
  performedByUserId: string;
};

export type MarkHeldInput = {
  meetingId: string;
  heldAt: Date;
  performedByUserId: string;
};

export type SubmitMomInput = {
  meetingId: string;
  momContent: string;
  sentAt: Date;
  performedByUserId: string;
};

export type SendMomEmailInput = {
  /** Null for a prospect MOM — `prospect` carries the typed-in details instead. */
  accountId: string | null;
  prospect: ProspectDetails | null;
  scheduledAt: Date;
  meetingType: 'ONLINE' | 'PHYSICAL';
  location: string | null;
  agenda: string | null;
  clientParticipants: string | null;
  gazonParticipants: string | null;
  actionItems: ActionItem[] | null;
  momContent: string;
  toOverride: string | null;
  ccOverride: string[] | null;
  subjectOverride: string | null;
  samDesignation: string | null;
  samPhone: string | null;
  testMode: boolean;
  performedByUserId: string;
};

export type DeleteMeetingInput = {
  meetingId: string;
  performedByUserId: string;
};

export type CompleteMeetingInput = {
  meetingId: string;
  agenda: string | null;
  clientParticipants: string | null;
  gazonParticipants: string | null;
  actionItems: ActionItem[] | null;
  momContent: string;
  toOverride: string | null;
  ccOverride: string[] | null;
  subjectOverride: string | null;
  samDesignation: string | null;
  samPhone: string | null;
  testMode: boolean;
  performedByUserId: string;
};

export type PreviewMomEmailInput = {
  accountId: string | null;
  prospect: ProspectDetails | null;
  performedByUserId: string;
  scheduledAt: Date;
  heldAt: Date | null;
  meetingType: 'ONLINE' | 'PHYSICAL';
  location: string | null;
  clientParticipants: string | null;
  gazonParticipants: string | null;
  actionItems: ActionItem[] | null;
  momContent: string;
  subjectOverride: string | null;
  samDesignation: string | null;
  samPhone: string | null;
};

/**
 * How many meetings one request may return. Generous, because the UI
 * searches and filters client-side; when it is exceeded the response says
 * so rather than pretending the page is everything.
 */
const LIST_LIMIT = 1000;

/**
 * Prisma `where` for the meetings a user may see.
 *  - SAM: their own customers, plus prospect meetings they logged
 *    themselves (a prospect has no account, so the creator is the owner).
 *  - Everyone else: org-wide.
 */
function meetingScope(
  requester: { id: string; role: string },
  accountId?: string,
): Prisma.MeetingWhereInput {
  const base: Prisma.MeetingWhereInput = accountId ? { accountId } : {};
  if (requester.role !== 'SAM') return base;
  return {
    AND: [
      base,
      {
        OR: [
          { account: { is: { samOwnerId: requester.id } } },
          { accountId: null, createdBy: requester.id },
        ],
      },
    ],
  };
}

export const meetingsService = {
  async log(input: LogInput) {
    const account = await prisma.account.findUnique({ where: { id: input.accountId } });
    if (!account) throw new Error('Account not found');

    return prisma.$transaction(async (tx) => {
      const meeting = await tx.meeting.create({
        data: {
          accountId: input.accountId,
          scheduledAt: input.scheduledAt,
          agenda: input.agenda,
          meetingType: input.meetingType,
          location: input.location,
          clientParticipants: input.clientParticipants,
          gazonParticipants: input.gazonParticipants,
          actionItems: input.actionItems
            ? (input.actionItems as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          createdBy: input.performedByUserId,
        },
      });
      await tx.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: meeting.id,
          action: 'LOG',
          performedBy: input.performedByUserId,
          payload: {
            accountId: input.accountId,
            scheduledAt: input.scheduledAt.toISOString(),
            meetingType: input.meetingType,
            actionItemsCount: input.actionItems?.length ?? 0,
          },
        },
      });
      return meeting;
    });
  },

  /**
   * Meetings the requester may see.
   *
   * Scoping happens HERE, in the query, not after the rows come back. It
   * used to run in the controller: the database returned the newest 100
   * meetings org-wide and JS then threw away everyone else's, so a SAM
   * whose meetings were not in the global top 100 saw almost none of their
   * own. Filtering after a LIMIT discards the wrong rows.
   *
   * `total` is the count of everything in scope, not the length of the
   * page. The page used to report its own array length as the total, which
   * is why a book of 628 meetings displayed as "100 total" and nobody
   * noticed anything was missing.
   */
  async list(opts: {
    requester: { id: string; role: string };
    recentLimit?: number;
    accountId?: string;
  }) {
    const where = meetingScope(opts.requester, opts.accountId);
    const take = opts.recentLimit ?? LIST_LIMIT;
    const [meetings, total] = await Promise.all([
      prisma.meeting.findMany({
        where,
        orderBy: [{ scheduledAt: 'desc' }, { id: 'desc' }],
        take,
        include: {
          account: {
            select: {
              id: true,
              clientName: true,
              companyName: true,
              customerCode: true,
              circuitId: true,
              kittyType: true,
              samOwnerId: true,
              samOwner: { select: { id: true, name: true, email: true } },
            },
          },
        },
      }),
      prisma.meeting.count({ where }),
    ]);
    const userIds = Array.from(new Set(meetings.map((m) => m.createdBy)));
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));
    return {
      meetings: meetings.map((m) => ({
        ...m,
        createdByUser: userMap.get(m.createdBy) ?? null,
      })),
      total,
      /** True when `total` exceeds what was returned, so the UI can say so
       *  instead of quietly presenting a page as the whole book. */
      truncated: total > meetings.length,
    };
  },

  async getById(id: string) {
    const meeting = await prisma.meeting.findUnique({
      where: { id },
      include: {
        account: {
          select: {
            id: true,
            clientName: true,
            companyName: true,
            customerCode: true,
            circuitId: true,
            kittyType: true,
            samOwnerId: true,
            samOwner: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });
    if (!meeting) return null;
    const createdByUser = await prisma.user.findUnique({
      where: { id: meeting.createdBy },
      select: { id: true, name: true, email: true },
    });
    return { ...meeting, createdByUser };
  },

  async markHeld(input: MarkHeldInput) {
    return prisma.$transaction(async (tx) => {
      const meeting = await tx.meeting.update({
        where: { id: input.meetingId },
        data: { heldAt: input.heldAt },
      });
      // Maintain Account.lastMeetingDate denorm. Prospect meetings have no
      // customer row to denorm onto.
      if (meeting.accountId) {
        await tx.account.update({
          where: { id: meeting.accountId },
          data: { lastMeetingDate: input.heldAt },
        });
      }
      await tx.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: meeting.id,
          action: 'HELD',
          performedBy: input.performedByUserId,
          payload: { heldAt: input.heldAt.toISOString() },
        },
      });
      return meeting;
    });
  },

  /**
   * Render the MoM email exactly as it would be sent to the customer, but
   * skip the actual send + DB writes. Used by the "Copy for Outlook" button
   * so the SAM can paste it into their own Outlook compose window.
   */
  async previewMomEmail(input: PreviewMomEmailInput) {
    let account: Pick<
      MomRecipient,
      'clientName' | 'companyName' | 'customerCode' | 'circuitId' | 'samOwnerId'
    >;
    if (input.accountId) {
      const found = await prisma.account.findUnique({
        where: { id: input.accountId },
        select: {
          id: true,
          clientName: true,
          companyName: true,
          customerCode: true,
          circuitId: true,
          samOwnerId: true,
        },
      });
      if (!found) throw new Error('Account not found');
      account = found;
    } else if (input.prospect) {
      account = prospectAsRecipient(input.prospect, input.performedByUserId);
    } else {
      throw new Error('A customer or prospect is required');
    }

    const owningSam = account.samOwnerId
      ? await prisma.user.findUnique({
          where: { id: account.samOwnerId },
          select: { name: true },
        })
      : null;

    return buildMomToCustomerEmail({
      account,
      samName: owningSam?.name ?? 'Gazon SAM Team',
      meetingScheduledAt: input.scheduledAt,
      meetingHeldAt: input.heldAt,
      meetingType: input.meetingType,
      location: input.location,
      clientParticipants: parseParticipantsJson(input.clientParticipants),
      gazonParticipants: parseParticipantsJson(input.gazonParticipants),
      actionItems: input.actionItems ?? [],
      momContent: input.momContent,
      subjectOverride: input.subjectOverride,
      samDesignation: input.samDesignation,
      samPhone: input.samPhone,
    });
  },

  async sendMomEmail(input: SendMomEmailInput) {
    // A prospect MOM has no Account row — the recipient is built from the
    // details the SAM typed in, and no customer denorms get touched.
    let recipient: MomRecipient;
    if (input.accountId) {
      const account = await prisma.account.findUnique({
        where: { id: input.accountId },
        select: {
          id: true,
          clientName: true,
          companyName: true,
          customerCode: true,
          circuitId: true,
          email: true,
          samOwnerId: true,
        },
      });
      if (!account) throw new Error('Account not found');
      recipient = account;
    } else if (input.prospect) {
      recipient = prospectAsRecipient(input.prospect, input.performedByUserId);
    } else {
      throw new Error('A customer or prospect is required');
    }

    const now = new Date();
    const meeting = await prisma.$transaction(async (tx) => {
      const m = await tx.meeting.create({
        data: {
          accountId: input.accountId,
          prospectCompany: input.prospect?.prospectCompany ?? null,
          prospectContactName: input.prospect?.prospectContactName ?? null,
          prospectPhone: input.prospect?.prospectPhone ?? null,
          prospectEmail: input.prospect?.prospectEmail ?? null,
          scheduledAt: input.scheduledAt,
          heldAt: input.scheduledAt,
          momContent: input.momContent,
          momSentAt: now,
          agenda: input.agenda,
          meetingType: input.meetingType,
          location: input.location,
          clientParticipants: input.clientParticipants,
          gazonParticipants: input.gazonParticipants,
          actionItems: input.actionItems
            ? (input.actionItems as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          createdBy: input.performedByUserId,
        },
      });
      if (input.accountId) {
        await tx.account.update({
          where: { id: input.accountId },
          data: { lastMeetingDate: input.scheduledAt, lastMomDate: now },
        });
      }
      await tx.auditLog.createMany({
        data: [
          {
            entityType: 'Meeting',
            entityId: m.id,
            action: 'LOG',
            performedBy: input.performedByUserId,
            payload: {
              accountId: input.accountId,
              prospectCompany: input.prospect?.prospectCompany ?? null,
              scheduledAt: input.scheduledAt.toISOString(),
              meetingType: input.meetingType,
              actionItemsCount: input.actionItems?.length ?? 0,
              viaSendMomEmail: true,
            },
          },
          {
            entityType: 'Meeting',
            entityId: m.id,
            action: 'HELD',
            performedBy: input.performedByUserId,
            payload: { heldAt: input.scheduledAt.toISOString() },
          },
          {
            entityType: 'Meeting',
            entityId: m.id,
            action: 'MOM_SENT',
            performedBy: input.performedByUserId,
            payload: { momSentAt: now.toISOString() },
          },
        ],
      });
      return m;
    });

    if (input.testMode) {
      await prisma.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: meeting.id,
          action: 'NOTIFY_MOM_TO_CUSTOMER',
          performedBy: input.performedByUserId,
          payload: { outcome: 'SKIPPED', detail: 'testMode=true (no email dispatched)' },
        },
      });
      return {
        meeting,
        emailStatus: 'SKIPPED' as const,
        emailReason: 'testMode=true (no email dispatched)',
      };
    }

    const emailResult = await sendMomToCustomer({
      meetingId: meeting.id,
      account: recipient,
      meetingScheduledAt: meeting.scheduledAt,
      meetingHeldAt: meeting.heldAt,
      meetingType: meeting.meetingType,
      location: meeting.location,
      clientParticipants: parseParticipantsJson(input.clientParticipants),
      gazonParticipants: parseParticipantsJson(input.gazonParticipants),
      actionItems: input.actionItems ?? [],
      momContent: input.momContent,
      performedByUserId: input.performedByUserId,
      toOverride: input.toOverride,
      ccOverride: input.ccOverride,
      subjectOverride: input.subjectOverride,
      samDesignation: input.samDesignation,
      samPhone: input.samPhone,
    });

    return {
      meeting,
      emailStatus: emailResult.status,
      emailReason: emailResult.reason,
      emailMessageId: emailResult.messageId,
    };
  },

  async completeMeeting(input: CompleteMeetingInput) {
    const existing = await prisma.meeting.findUnique({
      where: { id: input.meetingId },
      include: {
        account: {
          select: {
            id: true,
            clientName: true,
            companyName: true,
            customerCode: true,
            circuitId: true,
            email: true,
            samOwnerId: true,
          },
        },
      },
    });
    if (!existing) throw new Error('Meeting not found');

    const now = new Date();
    const heldAt = existing.heldAt ?? existing.scheduledAt;

    const meeting = await prisma.$transaction(async (tx) => {
      const m = await tx.meeting.update({
        where: { id: input.meetingId },
        data: {
          agenda: input.agenda,
          clientParticipants: input.clientParticipants,
          gazonParticipants: input.gazonParticipants,
          actionItems: input.actionItems
            ? (input.actionItems as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          heldAt,
          momContent: input.momContent,
          momSentAt: now,
        },
      });
      if (m.accountId) {
        await tx.account.update({
          where: { id: m.accountId },
          data: { lastMeetingDate: heldAt, lastMomDate: now },
        });
      }
      const auditRows: Prisma.AuditLogCreateManyInput[] = [];
      if (!existing.heldAt) {
        auditRows.push({
          entityType: 'Meeting',
          entityId: m.id,
          action: 'HELD',
          performedBy: input.performedByUserId,
          payload: { heldAt: heldAt.toISOString() },
        });
      }
      auditRows.push({
        entityType: 'Meeting',
        entityId: m.id,
        action: 'MOM_SENT',
        performedBy: input.performedByUserId,
        payload: { momSentAt: now.toISOString() },
      });
      await tx.auditLog.createMany({ data: auditRows });
      return m;
    });

    if (input.testMode) {
      await prisma.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: meeting.id,
          action: 'NOTIFY_MOM_TO_CUSTOMER',
          performedBy: input.performedByUserId,
          payload: { outcome: 'SKIPPED', detail: 'testMode=true (no email dispatched)' },
        },
      });
      return {
        meeting,
        emailStatus: 'SKIPPED' as const,
        emailReason: 'testMode=true (no email dispatched)',
      };
    }

    const emailResult = await sendMomToCustomer({
      meetingId: meeting.id,
      account: recipientForMeeting(existing),
      meetingScheduledAt: meeting.scheduledAt,
      meetingHeldAt: meeting.heldAt,
      meetingType: meeting.meetingType,
      location: meeting.location,
      clientParticipants: parseParticipantsJson(input.clientParticipants),
      gazonParticipants: parseParticipantsJson(input.gazonParticipants),
      actionItems: input.actionItems ?? [],
      momContent: input.momContent,
      performedByUserId: input.performedByUserId,
      toOverride: input.toOverride,
      ccOverride: input.ccOverride,
      subjectOverride: input.subjectOverride,
      samDesignation: input.samDesignation,
      samPhone: input.samPhone,
    });

    return {
      meeting,
      emailStatus: emailResult.status,
      emailReason: emailResult.reason,
      emailMessageId: emailResult.messageId,
    };
  },

  async remove(input: DeleteMeetingInput) {
    const existing = await prisma.meeting.findUnique({
      where: { id: input.meetingId },
    });
    if (!existing) throw new Error('Meeting not found');

    return prisma.$transaction(async (tx) => {
      const snapshot = {
        accountId: existing.accountId,
        scheduledAt: existing.scheduledAt.toISOString(),
        heldAt: existing.heldAt?.toISOString() ?? null,
        momSentAt: existing.momSentAt?.toISOString() ?? null,
        momContent: existing.momContent,
        meetingType: existing.meetingType,
        location: existing.location,
        agenda: existing.agenda,
        clientParticipants: existing.clientParticipants,
        gazonParticipants: existing.gazonParticipants,
        actionItems: existing.actionItems,
        createdBy: existing.createdBy,
        createdAt: existing.createdAt.toISOString(),
      };
      // Write audit BEFORE deletion. AuditLog.entityId is just a uuid string
      // (no FK), so the row remains queryable after the meeting is gone.
      await tx.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: existing.id,
          action: 'DELETE',
          performedBy: input.performedByUserId,
          payload: { snapshot },
        },
      });
      await tx.meeting.delete({ where: { id: existing.id } });

      // Recompute the account denorms from the remaining meetings, since the
      // deleted row may have been the most recent meeting / MoM. A prospect
      // meeting never fed those denorms, so there is nothing to recompute.
      if (existing.accountId) {
        const accountId = existing.accountId;
        const recentMeeting = await tx.meeting.findFirst({
          where: { accountId, heldAt: { not: null } },
          orderBy: { heldAt: 'desc' },
          select: { heldAt: true },
        });
        const recentMom = await tx.meeting.findFirst({
          where: { accountId, momSentAt: { not: null } },
          orderBy: { momSentAt: 'desc' },
          select: { momSentAt: true },
        });
        await tx.account.update({
          where: { id: accountId },
          data: {
            lastMeetingDate: recentMeeting?.heldAt ?? null,
            lastMomDate: recentMom?.momSentAt ?? null,
          },
        });
      }
      return snapshot;
    });
  },

  async submitMom(input: SubmitMomInput) {
    const meeting = await prisma.$transaction(async (tx) => {
      const m = await tx.meeting.update({
        where: { id: input.meetingId },
        data: {
          momContent: input.momContent,
          momSentAt: input.sentAt,
        },
      });
      if (m.accountId) {
        await tx.account.update({
          where: { id: m.accountId },
          data: { lastMomDate: input.sentAt },
        });
      }
      await tx.auditLog.create({
        data: {
          entityType: 'Meeting',
          entityId: m.id,
          action: 'MOM_SENT',
          performedBy: input.performedByUserId,
          payload: { momSentAt: input.sentAt.toISOString() },
        },
      });
      return m;
    });

    // Fire the customer email best-effort, OUTSIDE the transaction. Failure
    // doesn't roll back — the MOM is still recorded. Outcome is audited
    // separately via NOTIFY_MOM_TO_CUSTOMER.
    const account = meeting.accountId === null ? null : await prisma.account.findUnique({
      where: { id: meeting.accountId },
      select: {
        id: true,
        clientName: true,
        companyName: true,
        customerCode: true,
        circuitId: true,
        email: true,
        samOwnerId: true,
      },
    });
    if (account) {
      await sendMomToCustomer({
        meetingId: meeting.id,
        account,
        meetingScheduledAt: meeting.scheduledAt,
        meetingHeldAt: meeting.heldAt,
        meetingType: meeting.meetingType,
        location: meeting.location,
        clientParticipants: parseParticipantsJson(meeting.clientParticipants),
        gazonParticipants: parseParticipantsJson(meeting.gazonParticipants),
        actionItems: (meeting.actionItems as ActionItem[] | null) ?? [],
        momContent: input.momContent,
        performedByUserId: input.performedByUserId,
      });
    }

    return meeting;
  },
};
