import { Prisma, type ContractStatus, type KittyType } from '@prisma/client';
import * as XLSX from 'xlsx';
import { prisma } from '../../../prisma.js';

/**
 * "Export customers" — the whole book as a spreadsheet, for ADMIN only.
 *
 * Every header below is a spelling `/accounts/import` already recognises
 * (see header-map.ts), so an exported sheet can be edited and sent straight
 * back in — through the importer, or through the zone/city/industry
 * bulk-update tab. A test asserts that contract, so adding a column with a
 * header the importer does not know will fail the build rather than
 * quietly breaking the round trip.
 *
 * Fields with no import synonym (startOfPeriodArc, lastMomDate, …) are
 * deliberately left out: they would land in `metadata` on re-import and
 * pollute every row.
 */

type ExportRow = {
  clientName: string;
  companyName: string | null;
  customerCode: string | null;
  circuitId: string | null;
  leadId: string | null;
  externalCrmId: string | null;
  email: string | null;
  mobileNumber: string | null;
  contactPersonName: string | null;
  address: string | null;
  city: string | null;
  circle: string | null;
  industryType: string | null;
  gstNumber: string | null;
  currentPlan: string | null;
  bandwidthMbps: number | null;
  currentArc: Prisma.Decimal;
  contractStatus: ContractStatus;
  kittyType: KittyType;
  onboardingDate: Date;
  accountManager: string | null;
  userName: string | null;
  ipDetails: string | null;
  samOwner: { name: string; email: string } | null;
};

export const EXPORT_COLUMNS: Array<{
  header: string;
  value: (a: ExportRow) => string | number | null;
}> = [
  { header: 'Customer Name', value: (a) => a.clientName },
  { header: 'Company', value: (a) => a.companyName },
  { header: 'Customer Code', value: (a) => a.customerCode },
  { header: 'Circuit ID', value: (a) => a.circuitId },
  { header: 'Lead ID', value: (a) => a.leadId },
  { header: 'CRM ID', value: (a) => a.externalCrmId },
  { header: 'Email', value: (a) => a.email },
  { header: 'Mobile', value: (a) => a.mobileNumber },
  { header: 'Contact Person', value: (a) => a.contactPersonName },
  { header: 'Address', value: (a) => a.address },
  { header: 'City', value: (a) => a.city },
  { header: 'Zone', value: (a) => a.circle },
  { header: 'Industry', value: (a) => a.industryType },
  { header: 'GST No', value: (a) => a.gstNumber },
  { header: 'Current Plan', value: (a) => a.currentPlan },
  { header: 'Bandwidth', value: (a) => a.bandwidthMbps },
  { header: 'ARC', value: (a) => Number(a.currentArc) },
  { header: 'Status', value: (a) => a.contractStatus },
  // BASE / NEW round-trips: normalizeKittyLabel in parse-workbook accepts
  // both spellings back.
  { header: 'Kitty', value: (a) => a.kittyType },
  { header: 'Onboarding Date', value: (a) => a.onboardingDate.toISOString().slice(0, 10) },
  // Email first — it is the unique key the importer prefers when resolving
  // a SAM; the name is for humans reading the sheet.
  { header: 'SAM Email', value: (a) => a.samOwner?.email ?? null },
  { header: 'SAM Name', value: (a) => a.samOwner?.name ?? null },
  { header: 'Account Manager', value: (a) => a.accountManager },
  { header: 'User Name', value: (a) => a.userName },
  { header: 'IP Details', value: (a) => a.ipDetails },
];

/** The /customers status chips. AT_RISK is a bucket, not a single status. */
const AT_RISK: ContractStatus[] = ['PROBABLE_CHURN', 'DISCONNECTING', 'PENDING_QUICK_APPROVAL'];
const STATUSES: ContractStatus[] = [
  'ACTIVE',
  'EXPIRED',
  'TERMINATED',
  'PENDING',
  'PROBABLE_CHURN',
  'DISCONNECTING',
  'PENDING_QUICK_APPROVAL',
  'PENDING_APPROVAL',
];

export type ExportFilters = {
  kittyType?: string;
  owner?: string;
  status?: string;
};

/**
 * Build the `where` from the /customers page filters. Anything unrecognised
 * is ignored rather than rejected — a stale bookmark or a hand-typed query
 * string should give the admin the full book, never a 400 on a download.
 */
function buildWhere(filters: ExportFilters, requesterId: string): Prisma.AccountWhereInput {
  const where: Prisma.AccountWhereInput = {};

  if (filters.kittyType === 'BASE' || filters.kittyType === 'NEW') {
    where.kittyType = filters.kittyType;
  }

  if (filters.owner === 'mine') where.samOwnerId = requesterId;
  else if (filters.owner === 'unassigned') where.samOwnerId = null;

  if (filters.status === 'AT_RISK') {
    where.contractStatus = { in: AT_RISK };
  } else if (filters.status && (STATUSES as string[]).includes(filters.status)) {
    where.contractStatus = filters.status as ContractStatus;
  }

  return where;
}

/**
 * Every account in scope — no `take`. The list endpoint caps at 1000 to keep
 * its JSON payload bounded, but an export that silently stopped at 1000 rows
 * would be worse than no export at all.
 */
export async function exportAccounts(opts: {
  requesterId: string;
  filters: ExportFilters;
}): Promise<Buffer> {
  const accounts = await prisma.account.findMany({
    where: buildWhere(opts.filters, opts.requesterId),
    orderBy: [{ clientName: 'asc' }],
    select: {
      clientName: true,
      companyName: true,
      customerCode: true,
      circuitId: true,
      leadId: true,
      externalCrmId: true,
      email: true,
      mobileNumber: true,
      contactPersonName: true,
      address: true,
      city: true,
      circle: true,
      industryType: true,
      gstNumber: true,
      currentPlan: true,
      bandwidthMbps: true,
      currentArc: true,
      contractStatus: true,
      kittyType: true,
      onboardingDate: true,
      accountManager: true,
      userName: true,
      ipDetails: true,
      samOwner: { select: { name: true, email: true } },
    },
  });

  return buildWorkbook(accounts);
}

export function buildWorkbook(accounts: ExportRow[]): Buffer {
  const header = EXPORT_COLUMNS.map((c) => c.header);
  const body = accounts.map((a) =>
    // null/undefined become '' so a cell reads as empty rather than "null".
    EXPORT_COLUMNS.map((c) => c.value(a) ?? ''),
  );

  const sheet = XLSX.utils.aoa_to_sheet([header, ...body]);
  // Rough but effective column widths — the default collapses every column
  // to ~8 characters, which makes addresses and IP lists unreadable.
  sheet['!cols'] = EXPORT_COLUMNS.map((c) => ({ wch: Math.max(12, Math.min(40, c.header.length + 8)) }));
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(accounts.length, 1), c: EXPORT_COLUMNS.length - 1 },
  }) };

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Customers');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/** sam-customers-2026-12-01.xlsx */
export function exportFilename(now: Date = new Date()): string {
  return `sam-customers-${now.toISOString().slice(0, 10)}.xlsx`;
}
