import crypto from 'node:crypto';
import {
  type MspClient,
  type CreateMspLeadInput,
  type MspLeadPage,
  type MspLeadStatus,
  MspHttpError,
} from './msp-client.js';

/**
 * In-memory stand-in for the MSP CRM — used by tests and by local dev where
 * there's no API key.
 *
 * It copies the behaviour the integration actually depends on: dedupe by
 * `externalRef`, `updatedSince` filtering with oldest change first, paging,
 * a `removed` list on page 1 only, and a `serverTime` that is the stub's
 * clock rather than ours. Tests drive the MSP side with `advance()` /
 * `markRemoved()` and force failures with `failNextCreateWith`.
 */
export class MspStub implements MspClient {
  private readonly leads = new Map<string, MspLeadStatus>();
  private readonly removedRefs: Array<{ externalRef: string; removedAt: string }> = [];

  /** Set to an `MspHttpError` to make the next createLead() throw it once. */
  failNextCreateWith: MspHttpError | null = null;
  /** What `listLeads` reports as the MSP server's clock. */
  serverTime = new Date().toISOString();
  /** Every createLead() call, for assertions about retries. */
  readonly createCalls: CreateMspLeadInput[] = [];

  async createLead(input: CreateMspLeadInput): Promise<MspLeadStatus> {
    this.createCalls.push(input);
    if (this.failNextCreateWith) {
      const err = this.failNextCreateWith;
      this.failNextCreateWith = null;
      throw err;
    }
    // The 200 "already received" path — same lead back, never a second one.
    const existing = this.leads.get(input.externalRef);
    if (existing) return existing;

    const now = new Date().toISOString();
    const lead: MspLeadStatus = {
      leadId: crypto.randomUUID(),
      externalRef: input.externalRef,
      companyName: input.companyName,
      status: 'RECEIVED',
      statusLabel: 'Received',
      orderNo: 1,
      assignedTo: null,
      dropReason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.leads.set(input.externalRef, lead);
    return lead;
  }

  async listLeads(opts: {
    updatedSince?: string;
    page: number;
    limit: number;
  }): Promise<MspLeadPage> {
    let items = [...this.leads.values()];
    if (opts.updatedSince) {
      const since = opts.updatedSince;
      items = items.filter((l) => l.updatedAt > since);
    }
    items.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / opts.limit));
    const start = (opts.page - 1) * opts.limit;
    return {
      items: items.slice(start, start + opts.limit),
      total,
      page: opts.page,
      limit: opts.limit,
      totalPages,
      removed: opts.page === 1 ? [...this.removedRefs] : [],
      serverTime: this.serverTime,
    };
  }

  async getLead(externalRef: string): Promise<MspLeadStatus | null> {
    return this.leads.get(externalRef) ?? null;
  }

  // ---- test controls: the MSP side of the world ----

  /** Move a lead on, the way an MSP TL or Sales person would. */
  advance(externalRef: string, patch: Partial<MspLeadStatus>): MspLeadStatus {
    const lead = this.leads.get(externalRef);
    if (!lead) throw new Error(`MspStub: no lead with externalRef ${externalRef}`);
    const updated = { ...lead, ...patch, updatedAt: new Date().toISOString() };
    this.leads.set(externalRef, updated);
    return updated;
  }

  /** Delete a lead on the MSP side — it leaves the items list and shows up
   *  under `removed`. */
  markRemoved(externalRef: string): void {
    this.leads.delete(externalRef);
    this.removedRefs.push({ externalRef, removedAt: new Date().toISOString() });
  }

  /** Pre-load a lead MSP already knows about (e.g. a send whose response we
   *  never saw). */
  seed(lead: MspLeadStatus): void {
    this.leads.set(lead.externalRef, lead);
  }
}
