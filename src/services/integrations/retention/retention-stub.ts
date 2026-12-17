import {
  RetentionHttpError,
  type RetentionCircuit,
  type RetentionClient,
  type RetentionTicket,
  type RetentionTicketDetail,
  type TicketPage,
  type TicketQuery,
} from './retention-client.js';

/**
 * In-memory retention API for tests and for local dev without a key.
 *
 * Mirrors the two behaviours that actually shape our code: a filter is
 * mandatory on every call, and results are paged.
 */
export class RetentionStub implements RetentionClient {
  private circuits = new Map<string, RetentionCircuit>();
  private tickets: RetentionTicket[] = [];
  private remarks = new Map<string, RetentionTicketDetail['remarks']>();
  private history = new Map<string, RetentionTicketDetail['statusHistory']>();

  /** Calls made, so a test can assert the sync did not stampede the API. */
  circuitCalls = 0;
  ticketCalls = 0;

  /** Set to make the next call of either kind throw. */
  failNextWith: RetentionHttpError | null = null;

  seedCircuit(c: Partial<RetentionCircuit> & { circuitId: string }): RetentionCircuit {
    const full: RetentionCircuit = {
      userId: null, customerName: null, plan: null, bandwidthMbps: null, priority: null,
      zone: null, accountManager: null, riskLevel: null, riskUrgency: null,
      activationDate: null, expiryDate: null,
      openCount: 0, last30dCount: 0, lifetimeCount: 0, lastRaisedAt: null,
      ...c,
    };
    this.circuits.set(full.circuitId, full);
    return full;
  }

  seedTicket(t: Partial<RetentionTicket> & { complaintNo: string; circuitId: string }): void {
    this.tickets.push({
      userId: null, customerName: null, status: t.isOpen ? 'Open' : 'Closed', isOpen: false,
      priority: null, category: null, natureOf: null, typeOf: null, description: null,
      assignedTo: null, addedBy: null, raisedAt: new Date('2026-01-01T00:00:00Z'),
      lastUpdatedAt: null, closedAt: null, ageHours: null, tatHours: null,
      grievance: false, repeatInfo: null, riskLevel: null,
      ...t,
    });
  }

  private takeFailure(): void {
    if (!this.failNextWith) return;
    const err = this.failNextWith;
    this.failNextWith = null;
    throw err;
  }

  async getCircuits(by: { circuitId?: string; userId?: string }): Promise<RetentionCircuit[]> {
    this.circuitCalls++;
    this.takeFailure();
    if (!by.circuitId && !by.userId) {
      throw new RetentionHttpError(400, 'user_id or circuit_id is required', '/circuits');
    }
    const all = [...this.circuits.values()];
    return by.circuitId
      ? all.filter((c) => c.circuitId === by.circuitId)
      : all.filter((c) => c.userId === by.userId);
  }

  async listTickets(query: TicketQuery): Promise<TicketPage> {
    this.ticketCalls++;
    this.takeFailure();
    if (!query.circuitId && !query.userId) {
      throw new RetentionHttpError(400, 'user_id or circuit_id is required', '/tickets');
    }
    let items = this.tickets.filter((t) =>
      query.circuitId ? t.circuitId === query.circuitId : t.userId === query.userId,
    );
    if (query.status === 'open') items = items.filter((t) => t.isOpen);
    if (query.status === 'closed') items = items.filter((t) => !t.isOpen);
    if (query.updatedSince) {
      const since = query.updatedSince;
      items = items.filter((t) => (t.lastUpdatedAt ?? t.raisedAt) >= since);
    }
    const perPage = Math.min(query.perPage ?? 200, 200);
    const page = query.page ?? 1;
    const pages = Math.max(1, Math.ceil(items.length / perPage));
    return {
      items: items.slice((page - 1) * perPage, page * perPage),
      page,
      pages,
      total: items.length,
    };
  }

  async getTicket(complaintNo: string): Promise<RetentionTicketDetail | null> {
    this.ticketCalls++;
    this.takeFailure();
    const t = this.tickets.find((x) => x.complaintNo === complaintNo);
    if (!t) return null;
    return {
      ...t,
      remarks: this.remarks.get(complaintNo) ?? [],
      statusHistory: this.history.get(complaintNo) ?? [],
      bandwidthMbps: null,
      subType: null,
      riskUrgencyTags: null,
    };
  }

  /** Seed the conversation a detail page shows. */
  seedDetail(
    complaintNo: string,
    detail: { remarks?: RetentionTicketDetail['remarks']; statusHistory?: RetentionTicketDetail['statusHistory'] },
  ): void {
    if (detail.remarks) this.remarks.set(complaintNo, detail.remarks);
    if (detail.statusHistory) this.history.set(complaintNo, detail.statusHistory);
  }
}
