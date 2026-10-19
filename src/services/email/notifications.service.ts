import type { Account, CommercialChangeType, MeetingType, Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import { getEmailClient, type EmailMessage, type SendResult } from './email-client.js';
import { buildCommercialChangeAlertEmail } from './templates/commercial-change-alert.js';
import { buildCustomerAssignedEmail } from './templates/customer-assigned.js';
import { buildCustomerActivatedEmail } from './templates/customer-activated.js';
import {
  buildCrmStatusChangeEmail,
  type CrmStatusChangeKind,
} from './templates/crm-status-change.js';
import {
  buildMomToCustomerEmail,
  type ActionItem as MomActionItem,
  type Participant as MomParticipant,
} from './templates/mom-to-customer.js';

/**
 * One central place for every outbound notification the platform fires.
 *
 * Design contract:
 *  - Every function is best-effort. They never throw — caller's database
 *    write must NOT roll back because email failed.
 *  - Every call writes a `NOTIFY_*` audit_log row with one of four outcomes:
 *      SENT          — transport returned ok
 *      SKIPPED       — kill switch off (NOTIFICATIONS_ENABLED env)
 *      MISCONFIGURED — kill switch on but recipient resolution failed
 *      FAILED        — transport returned ok=false (rate-limited, 5xx, etc.)
 *  - The actual transport is the LoggingEmailClient stub today; flipping
 *    it to a real Resend client is a one-line swap in email-client.ts.
 */

type AuditOutcome = 'SENT' | 'SKIPPED' | 'MISCONFIGURED' | 'FAILED';

const ENABLED_KEY = 'ACCOUNTS_NOTIFICATIONS_ENABLED';

function isEnabled(): boolean {
  return process.env[ENABLED_KEY] === 'true';
}

/**
 * Per-event opt-in. Lets one event type (e.g. MOM-to-customer) fire while
 * the global flag stays off, so we can stage rollouts safely.
 *
 *   isEventEnabled('NOTIFY_MOM_TO_CUSTOMER')
 *
 * Resolution order:
 *   1. NOTIFY_<EVENT>_ENABLED='true'  → enabled (overrides global off)
 *   2. NOTIFY_<EVENT>_ENABLED='false' → disabled (overrides global on)
 *   3. unset                          → falls back to the global ENABLED_KEY
 */
function isEventEnabled(eventKey: string): boolean {
  const flag = process.env[`${eventKey}_ENABLED`];
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return isEnabled();
}

function parseEmailList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

async function dispatch(opts: {
  message: EmailMessage;
  audit: {
    entityType: string;
    entityId: string;
    action: string; // e.g. 'NOTIFY_ACCOUNTS_TEAM', 'NOTIFY_CUSTOMER_ASSIGNED'
    performedBy: string;
    extraPayload?: Record<string, unknown>;
  };
}): Promise<{ status: 'sent' | 'failed'; messageId?: string; error?: string }> {
  let result: SendResult;
  try {
    result = await getEmailClient().send(opts.message);
  } catch (err) {
    // Defensive — clients are contracted to never throw, but if one does
    // we treat it as a failure rather than letting it bubble.
    result = { ok: false, error: err instanceof Error ? err.message : 'send threw' };
  }

  const outcome: AuditOutcome = result.ok ? 'SENT' : 'FAILED';
  const detail = result.ok ? `messageId=${result.messageId}` : result.error;
  await writeAudit(opts.audit, outcome, detail);
  return result.ok
    ? { status: 'sent', messageId: result.messageId }
    : { status: 'failed', error: result.error };
}

async function writeAudit(
  audit: {
    entityType: string;
    entityId: string;
    action: string;
    performedBy: string;
    extraPayload?: Record<string, unknown>;
  },
  outcome: AuditOutcome,
  detail: string,
) {
  try {
    await prisma.auditLog.create({
      data: {
        entityType: audit.entityType,
        entityId: audit.entityId,
        action: audit.action,
        performedBy: audit.performedBy,
        payload: { outcome, detail, ...(audit.extraPayload ?? {}) } as Prisma.InputJsonValue,
      },
    });
  } catch {
    // Audit-log write itself shouldn't crash the request flow.
  }
}

// ─── Event 1: commercial change committed ─────────────────────────────

export async function sendCommercialChangeAlert(input: {
  commercialChangeId: string;
  account: Pick<Account, 'clientName' | 'companyName' | 'customerCode' | 'circuitId' | 'samOwnerId'>;
  changeType: CommercialChangeType;
  oldArc: number;
  newArc: number;
  oldBandwidthMbps: number | null;
  newBandwidthMbps: number | null;
  effectiveDate: Date;
  mailReceivedDate: Date | null;
  samOwnerName: string;
  reason: string | null;
  performedByUserId: string;
  testMode?: boolean;
}): Promise<{ status: AuditOutcome }> {
  const audit = {
    entityType: 'CommercialChange',
    entityId: input.commercialChangeId,
    action: 'NOTIFY_ACCOUNTS_TEAM',
    performedBy: input.performedByUserId,
  };

  if (!isEnabled()) {
    await writeAudit(audit, 'SKIPPED', `${ENABLED_KEY} is not true`);
    return { status: 'SKIPPED' };
  }

  // Primary recipient is the Sales Director (the approver). The previously-
  // used ACCOUNTS_TEAM_EMAIL stays as a fallback for envs that haven't been
  // migrated yet. At least one of the two must be set.
  const salesDirector = process.env.SALES_DIRECTOR_EMAIL;
  const accountsTeam = process.env.ACCOUNTS_TEAM_EMAIL;
  const to = salesDirector ?? accountsTeam;
  if (!to) {
    await writeAudit(
      audit,
      'MISCONFIGURED',
      'Neither SALES_DIRECTOR_EMAIL nor ACCOUNTS_TEAM_EMAIL env var is set',
    );
    return { status: 'MISCONFIGURED' };
  }

  // CC the admin reviewers + the SAM_HEAD that owns this account, plus any
  // additional ACCOUNTS_TEAM_CC_EMAILS list. dedupe so the same address
  // never appears in both To and CC (or twice in CC).
  const samHeadEmail = await resolveSamHeadEmail(input.account.samOwnerId);
  const adminCc = process.env.ADMIN_NOTIFY_EMAIL;
  const envCc = parseEmailList(process.env.ACCOUNTS_TEAM_CC_EMAILS) ?? [];
  // If SALES_DIRECTOR is the To, fold the legacy ACCOUNTS_TEAM_EMAIL into CC
  // so it keeps receiving the alert.
  const accountsCc =
    salesDirector && accountsTeam && accountsTeam !== salesDirector ? [accountsTeam] : [];
  const cc = Array.from(
    new Set(
      [
        ...envCc,
        ...accountsCc,
        ...(adminCc ? [adminCc] : []),
        ...(samHeadEmail ? [samHeadEmail] : []),
      ].filter((addr) => addr !== to),
    ),
  );

  const samRef = `SAM-${input.commercialChangeId.slice(0, 8).toUpperCase()}`;
  const { subject, html, text } = buildCommercialChangeAlertEmail({ ...input, samRef });
  const result = await dispatch({
    message: {
      to,
      cc: cc.length > 0 ? cc : undefined,
      subject,
      html,
      text,
      meta: {
        commercialChangeId: input.commercialChangeId,
        changeType: input.changeType,
      },
    },
    audit,
  });

  if (result.status === 'sent') {
    await prisma.commercialChange.update({
      where: { id: input.commercialChangeId },
      data: { accountsNotifiedDate: new Date() },
    });
    return { status: 'SENT' };
  }
  return { status: 'FAILED' };
}

// ─── Event 2: customer assigned to a SAM ──────────────────────────────

export async function sendCustomerAssignedAlert(input: {
  accountId: string;
  account: Pick<
    Account,
    'clientName' | 'companyName' | 'customerCode' | 'circuitId' | 'currentArc' | 'bandwidthMbps'
  >;
  newOwner: { id: string; name: string; email: string };
  assignedBy: { id: string; name: string };
}): Promise<{ status: AuditOutcome }> {
  const audit = {
    entityType: 'Account',
    entityId: input.accountId,
    action: 'NOTIFY_CUSTOMER_ASSIGNED',
    performedBy: input.assignedBy.id,
    extraPayload: { newOwnerId: input.newOwner.id },
  };

  if (!isEnabled()) {
    await writeAudit(audit, 'SKIPPED', `${ENABLED_KEY} is not true`);
    return { status: 'SKIPPED' };
  }
  if (!input.newOwner.email) {
    await writeAudit(audit, 'MISCONFIGURED', 'New owner has no email address on record');
    return { status: 'MISCONFIGURED' };
  }

  const { subject, html, text } = buildCustomerAssignedEmail({
    account: input.account,
    newOwnerName: input.newOwner.name,
    assignedByName: input.assignedBy.name,
  });

  const result = await dispatch({
    message: {
      to: input.newOwner.email,
      subject,
      html,
      text,
      meta: { accountId: input.accountId, newOwnerId: input.newOwner.id },
    },
    audit,
  });
  return result.status === 'sent' ? { status: 'SENT' } : { status: 'FAILED' };
}

// ─── Event 3: customer activated from CRM ─────────────────────────────

export async function sendCustomerActivatedAlert(input: {
  accountId: string;
  account: Pick<
    Account,
    'clientName' | 'companyName' | 'customerCode' | 'circuitId' | 'currentArc' | 'bandwidthMbps'
  >;
  /** UUID stamped on the audit row. CRM webhooks have no SAM user, so we use
   *  the system uuid placeholder. */
  systemUserId: string;
}): Promise<{ status: AuditOutcome }> {
  const audit = {
    entityType: 'Account',
    entityId: input.accountId,
    action: 'NOTIFY_CUSTOMER_ACTIVATED',
    performedBy: input.systemUserId,
  };

  if (!isEnabled()) {
    await writeAudit(audit, 'SKIPPED', `${ENABLED_KEY} is not true`);
    return { status: 'SKIPPED' };
  }

  const heads = await prisma.user.findMany({
    where: { role: 'SAM_HEAD' },
    select: { email: true },
  });
  const headEmails = heads.map((h) => h.email).filter(Boolean);
  if (headEmails.length === 0) {
    await writeAudit(audit, 'MISCONFIGURED', 'No SAM_HEAD users to notify');
    return { status: 'MISCONFIGURED' };
  }

  const { subject, html, text } = buildCustomerActivatedEmail({ account: input.account });
  // First head is `to`, the rest are CC.
  const [to, ...cc] = headEmails;

  const result = await dispatch({
    message: {
      to: to!,
      cc: cc.length > 0 ? cc : undefined,
      subject,
      html,
      text,
      meta: { accountId: input.accountId, totalHeads: headEmails.length },
    },
    audit,
  });
  return result.status === 'sent' ? { status: 'SENT' } : { status: 'FAILED' };
}

// ─── Event 4: CRM status changes (activation pending / completed) ────

export async function sendCrmStatusChangeAlert(input: {
  commercialChangeId: string;
  kind: CrmStatusChangeKind;
  account: Pick<Account, 'clientName' | 'companyName' | 'customerCode' | 'circuitId' | 'samOwnerId'>;
  changeType: CommercialChangeType;
  oldArc: number;
  newArc: number;
  crmOrderNumber: string | null;
  performedByUserId: string;
}): Promise<{ status: AuditOutcome }> {
  const audit = {
    entityType: 'CommercialChange',
    entityId: input.commercialChangeId,
    action: `NOTIFY_CRM_${input.kind}`,
    performedBy: input.performedByUserId,
  };

  if (!isEnabled()) {
    await writeAudit(audit, 'SKIPPED', `${ENABLED_KEY} is not true`);
    return { status: 'SKIPPED' };
  }

  const samOwner = input.account.samOwnerId
    ? await prisma.user.findUnique({
        where: { id: input.account.samOwnerId },
        select: { name: true, email: true },
      })
    : null;

  if (!samOwner?.email) {
    await writeAudit(
      audit,
      'MISCONFIGURED',
      input.account.samOwnerId
        ? 'SAM owner has no email address on record'
        : 'Account is unassigned — no SAM to notify',
    );
    return { status: 'MISCONFIGURED' };
  }

  // For COMPLETED, also CC accounts team if configured (billing finalised).
  const cc: string[] = [];
  if (input.kind === 'COMPLETED' && process.env.ACCOUNTS_TEAM_EMAIL) {
    cc.push(process.env.ACCOUNTS_TEAM_EMAIL);
  }

  const { subject, html, text } = buildCrmStatusChangeEmail({
    kind: input.kind,
    account: input.account,
    changeType: input.changeType,
    oldArc: input.oldArc,
    newArc: input.newArc,
    crmOrderNumber: input.crmOrderNumber,
    samOwnerName: samOwner.name,
  });

  const result = await dispatch({
    message: {
      to: samOwner.email,
      cc: cc.length > 0 ? cc : undefined,
      subject,
      html,
      text,
      meta: { commercialChangeId: input.commercialChangeId, kind: input.kind },
    },
    audit,
  });
  return result.status === 'sent' ? { status: 'SENT' } : { status: 'FAILED' };
}

// ─── Event 6: MOM sent to the customer ────────────────────────────────

/**
 * Who the MOM goes to. An Account satisfies this shape; a prospect meeting
 * synthesizes one from its typed-in details, where `id` is null (no customer
 * row exists) and `samOwnerId` is the SAM who logged it.
 */
export type MomRecipient = {
  id: string | null;
  clientName: string;
  companyName: string | null;
  customerCode: string | null;
  circuitId: string | null;
  email: string | null;
  samOwnerId: string | null;
};

export async function sendMomToCustomer(input: {
  meetingId: string;
  account: MomRecipient;
  meetingScheduledAt: Date;
  meetingHeldAt: Date | null;
  meetingType: MeetingType;
  location: string | null;
  clientParticipants: MomParticipant[];
  gazonParticipants: MomParticipant[];
  actionItems: MomActionItem[];
  momContent: string;
  performedByUserId: string;
  /** Override the To address (default: account.email). */
  toOverride?: string | null;
  /** Override the CC list (default: SAM Head + ACCOUNTS_TEAM_EMAIL). */
  ccOverride?: string[] | null;
  /** Override the subject (default: "Minutes of Meeting — <name> — <date>"). */
  subjectOverride?: string | null;
  /** SAM's role/title for signature, e.g. "AGM Service Assurance". */
  samDesignation?: string | null;
  /** SAM's phone for signature. */
  samPhone?: string | null;
}): Promise<{ status: AuditOutcome; reason?: string; messageId?: string }> {
  const audit = {
    entityType: 'Meeting',
    entityId: input.meetingId,
    action: 'NOTIFY_MOM_TO_CUSTOMER',
    performedBy: input.performedByUserId,
  };

  // Per-event flag: NOTIFY_MOM_TO_CUSTOMER_ENABLED can independently enable
  // MOM emails while the global ACCOUNTS_NOTIFICATIONS_ENABLED stays off
  // (so the commercial-change alert path stays disabled during the MOM
  // rollout test).
  if (!isEventEnabled('NOTIFY_MOM_TO_CUSTOMER')) {
    const reason = 'NOTIFY_MOM_TO_CUSTOMER_ENABLED is not true';
    await writeAudit(audit, 'SKIPPED', reason);
    return { status: 'SKIPPED', reason };
  }

  const customerEmail = input.toOverride?.trim() || input.account.email?.trim();
  if (!customerEmail) {
    const reason = 'Account has no customer email on record';
    await writeAudit(audit, 'MISCONFIGURED', reason);
    return { status: 'MISCONFIGURED', reason };
  }

  // Owning SAM is the From: address (Reply-To-equivalent — customer replies
  // go to them naturally). If the account is unassigned, we fall back to the
  // system default sender, but still record who clicked submit.
  const owningSam = input.account.samOwnerId
    ? await prisma.user.findUnique({
        where: { id: input.account.samOwnerId },
        select: { id: true, name: true, email: true, samHead: { select: { email: true } } },
      })
    : null;

  // Compose recipients. If caller supplies an explicit CC list, use it verbatim
  // (empty array = no CC). Otherwise fall back to SAM Head + accounts team.
  let cc: string[] = [];
  if (input.ccOverride) {
    cc = input.ccOverride.map((s) => s.trim()).filter(Boolean);
  } else {
    if (owningSam?.samHead?.email) cc.push(owningSam.samHead.email);
    const accountsEmail = process.env.ACCOUNTS_TEAM_EMAIL?.trim();
    if (accountsEmail) cc.push(accountsEmail);
  }

  const bcc: string[] = [];
  if (owningSam?.email) bcc.push(owningSam.email);

  const samName = owningSam?.name ?? 'Gazon SAM Team';
  const { subject, html, text } = buildMomToCustomerEmail({
    account: input.account,
    samName,
    meetingScheduledAt: input.meetingScheduledAt,
    meetingHeldAt: input.meetingHeldAt,
    meetingType: input.meetingType,
    location: input.location,
    clientParticipants: input.clientParticipants,
    gazonParticipants: input.gazonParticipants,
    actionItems: input.actionItems,
    momContent: input.momContent,
    subjectOverride: input.subjectOverride,
    samDesignation: input.samDesignation,
    samPhone: input.samPhone,
  });

  const message: EmailMessage = {
    to: customerEmail,
    cc: cc.length > 0 ? Array.from(new Set(cc)) : undefined,
    bcc: bcc.length > 0 ? bcc : undefined,
    subject,
    html,
    text,
    meta: {
      meetingId: input.meetingId,
      accountId: input.account.id,
      samOwnerId: owningSam?.id ?? null,
    },
  };
  // Send "as" the owning SAM when available — customer replies thread back
  // to them. Domain must be Verified in the email provider.
  if (owningSam?.email) {
    message.from = { email: owningSam.email, name: samName };
  }

  const result = await dispatch({ message, audit });
  if (result.status === 'sent') {
    return { status: 'SENT', messageId: result.messageId };
  }
  return { status: 'FAILED', reason: result.error ?? 'Email transport returned a failure' };
}

// ─── Helpers ──────────────────────────────────────────────────────────

async function resolveSamHeadEmail(samOwnerId: string | null): Promise<string | null> {
  if (!samOwnerId) return null;
  const sam = await prisma.user.findUnique({
    where: { id: samOwnerId },
    select: {
      samHead: { select: { email: true } },
    },
  });
  return sam?.samHead?.email ?? null;
}
