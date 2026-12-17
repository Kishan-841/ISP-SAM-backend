/**
 * The retention platform's SAM API — support tickets and circuit health.
 *
 *   GET /circuits?circuit_id=… | user_id=…   → one row per circuit, with
 *                                              ticket counts and risk
 *   GET /tickets?circuit_id=… | user_id=…    → the tickets themselves
 *   GET /tickets/{complaintNo}               → one ticket in full
 *
 * Two facts shape everything built on this:
 *
 *  1. Every /tickets call REQUIRES user_id or circuit_id. There is no
 *     "everything that changed since X" sweep, so a sync has to walk our
 *     customers one at a time — which is why tickets are mirrored into
 *     SAM's own tables rather than fetched while a page renders.
 *  2. Their timestamps carry no timezone (see RETENTION_TIMEZONE).
 */

/** Their JSON timestamps look like "2026-08-06 22:28:54" with no offset.
 *  They are an Indian operator's local clock, so we read them as IST. If
 *  that turns out to be wrong, this one constant is the whole fix. */
export const RETENTION_TIMEZONE = '+05:30';

export type TicketStatusFilter = 'open' | 'closed' | 'all';

export type RetentionTicket = {
  complaintNo: string;
  circuitId: string | null;
  userId: string | null;
  customerName: string | null;
  status: string;
  /** Their own flag. Trusted over parsing `status`, which is free text. */
  isOpen: boolean;
  priority: string | null;
  category: string | null;
  natureOf: string | null;
  typeOf: string | null;
  description: string | null;
  assignedTo: string | null;
  addedBy: string | null;
  raisedAt: Date;
  lastUpdatedAt: Date | null;
  closedAt: Date | null;
  ageHours: number | null;
  tatHours: number | null;
  grievance: boolean;
  /** Their `repeat` block, passed through — we only display it. */
  repeatInfo: unknown;
  riskLevel: string | null;
};

export type RetentionCircuit = {
  circuitId: string;
  userId: string | null;
  customerName: string | null;
  plan: string | null;
  bandwidthMbps: number | null;
  priority: string | null;
  zone: string | null;
  accountManager: string | null;
  riskLevel: string | null;
  riskUrgency: number | null;
  activationDate: Date | null;
  expiryDate: Date | null;
  openCount: number;
  last30dCount: number;
  lifetimeCount: number;
  lastRaisedAt: Date | null;
};

/** A remark on a ticket. Their fields arrive padded with placeholder text
 *  ("-- --", "--") where a value is missing, which the parser strips. */
export type TicketRemark = {
  type: string | null;
  remark: string;
  addedBy: string | null;
  addedOn: Date | null;
  assignedTo: string | null;
};

export type TicketStatusChange = {
  oldStatus: string | null;
  newStatus: string | null;
  observedAt: Date | null;
};

/** One ticket in full — the list fields plus its conversation. */
export type RetentionTicketDetail = RetentionTicket & {
  remarks: TicketRemark[];
  statusHistory: TicketStatusChange[];
  bandwidthMbps: number | null;
  subType: string | null;
  riskUrgencyTags: string | null;
};

export type TicketQuery = {
  circuitId?: string;
  userId?: string;
  status?: TicketStatusFilter;
  updatedSince?: Date;
  page?: number;
  perPage?: number;
};

export type TicketPage = {
  items: RetentionTicket[];
  page: number;
  pages: number;
  total: number;
};

export interface RetentionClient {
  /** One row per circuit. Empty when they know nothing about it. */
  getCircuits(by: { circuitId?: string; userId?: string }): Promise<RetentionCircuit[]>;
  listTickets(query: TicketQuery): Promise<TicketPage>;
  /** One ticket with its remarks and status history. Null when they have no
   *  such complaint number. */
  getTicket(complaintNo: string): Promise<RetentionTicketDetail | null>;
}

export class RetentionHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = 'RetentionHttpError';
  }

  /**
   * 400 means we asked wrongly (missing filter, bad date) — retrying sends
   * the identical request and fails identically. 401/403 means the key is
   * wrong, which a retry also cannot fix. Everything else — a timeout, a
   * 429, a 5xx — is worth another pass.
   */
  get retryable(): boolean {
    return this.statusCode !== 400 && this.statusCode !== 401 && this.statusCode !== 403;
  }
}
