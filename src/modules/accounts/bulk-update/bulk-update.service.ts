import { Prisma } from '@prisma/client';
import { prisma } from '../../../prisma.js';
import { parseWorkbook } from '../import/parse-workbook.js';

/**
 * Enrich customers SAM ALREADY HOLDS from a spreadsheet: zone (`circle`),
 * city and industry, matched on circuit ID.
 *
 * Why this is not just a flag on /accounts/import: that endpoint matches on
 * leadId, then externalCrmId, and CREATES an account when neither hits. The
 * live book carries neither on virtually any row — so running an enrichment
 * sheet through it would silently duplicate the entire customer base. This
 * endpoint has no create path at all: a row that matches nothing is an
 * error the operator sees, never a new customer.
 *
 * It also never clears. A blank cell means "I have nothing to say about this
 * field", not "delete what's there" — the same rule the CRM webhook follows,
 * so a partially-filled sheet can be uploaded safely.
 */

/** The only fields this endpoint is allowed to touch. */
const UPDATABLE = ['circle', 'city', 'industryType'] as const;
type UpdatableField = (typeof UPDATABLE)[number];

export type FieldChange = {
  field: UpdatableField;
  from: string | null;
  to: string;
};

export type BulkUpdatePreview = {
  /** 1-indexed row in the workbook (header is row 1). */
  rowNumber: number;
  accountId: string;
  clientName: string;
  circuitId: string | null;
  changes: FieldChange[];
};

export type BulkUpdateErrorKind =
  | 'missing_field'
  | 'not_found'
  | 'ambiguous'
  | 'invalid_value'
  | 'other';

export type BulkUpdateError = {
  rowNumber: number;
  reason: string;
  kind: BulkUpdateErrorKind;
  clientName?: string | null;
  circuitId?: string | null;
};

export type BulkUpdateSummary = {
  /** Rows that changed at least one field. */
  updated: number;
  /** Rows that matched a customer but whose values were already correct. */
  unchanged: number;
  /** Rows that could not be applied — one entry in `errors` each. */
  skipped: number;
  updatedAccounts: BulkUpdatePreview[];
  errors: BulkUpdateError[];
};

type Requester = { id: string; ipAddress?: string | null; userAgent?: string | null };

/** Trim + casefold so "  ckt-001 " and "CKT-001" are the same customer. */
function key(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

type Candidate = { id: string; clientName: string; circuitId: string | null };

/**
 * Index of the whole book, loaded once. Two lookup paths: circuit ID (unique
 * in practice, and the operator's own identifier) and client name, which is
 * NOT unique — roughly one customer in seven shares a name with another — so
 * a name that resolves to more than one account is reported as ambiguous
 * rather than silently applied to whichever row came back first.
 */
type Index = {
  byCircuit: Map<string, Candidate[]>;
  byName: Map<string, Candidate[]>;
};

async function loadIndex(): Promise<Index> {
  const accounts = await prisma.account.findMany({
    select: { id: true, clientName: true, circuitId: true },
  });
  const byCircuit = new Map<string, Candidate[]>();
  const byName = new Map<string, Candidate[]>();
  for (const a of accounts) {
    const circuitKey = key(a.circuitId);
    if (circuitKey) {
      const bucket = byCircuit.get(circuitKey);
      if (bucket) bucket.push(a);
      else byCircuit.set(circuitKey, [a]);
    }
    const nameKey = key(a.clientName);
    if (nameKey) {
      const bucket = byName.get(nameKey);
      if (bucket) bucket.push(a);
      else byName.set(nameKey, [a]);
    }
  }
  return { byCircuit, byName };
}

type Resolution =
  | { account: Candidate }
  | { error: string; kind: BulkUpdateErrorKind };

function resolve(
  index: Index,
  circuitId: string | undefined,
  clientName: string | undefined,
): Resolution {
  const circuitKey = key(circuitId);
  if (circuitKey) {
    const matches = index.byCircuit.get(circuitKey) ?? [];
    if (matches.length === 1) return { account: matches[0]! };
    if (matches.length > 1) {
      return {
        error: `Circuit ID "${circuitId!.trim()}" matches ${matches.length} customers — fix the duplicates in SAM first.`,
        kind: 'ambiguous',
      };
    }
    // A circuit ID that matches nothing is a mistake worth surfacing, not a
    // reason to quietly fall through to the much weaker name match.
    return {
      error: `No customer with circuit ID "${circuitId!.trim()}".`,
      kind: 'not_found',
    };
  }

  const nameKey = key(clientName);
  if (!nameKey) {
    return { error: 'Row has neither a circuit ID nor a customer name.', kind: 'missing_field' };
  }
  const matches = index.byName.get(nameKey) ?? [];
  if (matches.length === 1) return { account: matches[0]! };
  if (matches.length > 1) {
    return {
      error: `"${clientName!.trim()}" matches ${matches.length} customers — add a Circuit ID column to say which one.`,
      kind: 'ambiguous',
    };
  }
  return { error: `No customer named "${clientName!.trim()}".`, kind: 'not_found' };
}

export const bulkUpdateService = {
  async applyWorkbook(buffer: Buffer, requester: Requester): Promise<BulkUpdateSummary> {
    const { rows, errors: parseErrors } = parseWorkbook(buffer);

    const summary: BulkUpdateSummary = {
      updated: 0,
      unchanged: 0,
      skipped: 0,
      updatedAccounts: [],
      errors: parseErrors.map((e) => ({
        rowNumber: e.rowNumber,
        reason: e.reason,
        kind: 'invalid_value' as const,
      })),
    };
    summary.skipped += parseErrors.length;

    const index = await loadIndex();

    for (const row of rows) {
      const { circuitId, clientName } = row.canonical;
      const resolution = resolve(index, circuitId, clientName);
      if ('error' in resolution) {
        summary.errors.push({
          rowNumber: row.rowNumber,
          reason: resolution.error,
          kind: resolution.kind,
          clientName: clientName ?? null,
          circuitId: circuitId ?? null,
        });
        summary.skipped++;
        continue;
      }

      // Only the three enrichment fields, and only where the sheet actually
      // said something. parseWorkbook has already dropped "NA"/"-" cells.
      const incoming: Partial<Record<UpdatableField, string>> = {};
      for (const field of UPDATABLE) {
        const value = row.canonical[field]?.trim();
        if (value) incoming[field] = value;
      }

      if (Object.keys(incoming).length === 0) {
        summary.errors.push({
          rowNumber: row.rowNumber,
          reason: 'No zone, city or industry value on this row — nothing to update.',
          kind: 'missing_field',
          clientName: clientName ?? null,
          circuitId: circuitId ?? null,
        });
        summary.skipped++;
        continue;
      }

      try {
        const result = await applyToAccount(resolution.account.id, incoming, requester);
        if (result.changes.length === 0) {
          summary.unchanged++;
          continue;
        }
        summary.updated++;
        summary.updatedAccounts.push({
          rowNumber: row.rowNumber,
          accountId: resolution.account.id,
          clientName: result.clientName,
          circuitId: result.circuitId,
          changes: result.changes,
        });
      } catch (err) {
        summary.errors.push({
          rowNumber: row.rowNumber,
          reason: err instanceof Error ? err.message : 'Could not save this row.',
          kind: 'other',
          clientName: clientName ?? null,
          circuitId: circuitId ?? null,
        });
        summary.skipped++;
      }
    }

    return summary;
  },
};

/**
 * Diff, write and audit one account. The read and the write share a
 * transaction so the `from` recorded in the audit log is the value the
 * update actually replaced.
 */
async function applyToAccount(
  accountId: string,
  incoming: Partial<Record<UpdatableField, string>>,
  requester: Requester,
): Promise<{ clientName: string; circuitId: string | null; changes: FieldChange[] }> {
  return prisma.$transaction(async (tx) => {
    const before = await tx.account.findUniqueOrThrow({
      where: { id: accountId },
      select: { clientName: true, circuitId: true, circle: true, city: true, industryType: true },
    });

    const data: Record<string, string> = {};
    const changes: FieldChange[] = [];
    for (const field of UPDATABLE) {
      const next = incoming[field];
      if (next === undefined) continue;
      const prev = before[field];
      if (prev === next) continue;
      data[field] = next;
      changes.push({ field, from: prev ?? null, to: next });
    }

    if (changes.length === 0) {
      return { clientName: before.clientName, circuitId: before.circuitId, changes };
    }

    await tx.account.update({ where: { id: accountId }, data });
    await tx.auditLog.createMany({
      data: changes.map((c) => ({
        entityType: 'Account',
        entityId: accountId,
        action: 'UPDATE_FIELD',
        performedBy: requester.id,
        ipAddress: requester.ipAddress ?? null,
        userAgent: requester.userAgent ?? null,
        payload: {
          field: c.field,
          from: c.from,
          to: c.to,
          source: 'bulk-update',
        } as Prisma.InputJsonValue,
      })),
    });

    return { clientName: before.clientName, circuitId: before.circuitId, changes };
  });
}
