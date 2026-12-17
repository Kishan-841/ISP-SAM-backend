import {
  RETENTION_TIMEZONE,
  RetentionHttpError,
  type RetentionTicketDetail,
  type TicketRemark,
  type TicketStatusChange,
  type RetentionCircuit,
  type RetentionClient,
  type RetentionTicket,
  type TicketPage,
  type TicketQuery,
} from './retention-client.js';

/** Their cap. Asking for more is silently clamped, so we ask for exactly it. */
const MAX_PER_PAGE = 200;

/**
 * Their system pads missing values with placeholder dashes — a remark with
 * no author comes back as `"added_by": "-- --"`, not null. Rendering that
 * verbatim would put "-- --" on screen as if it were a person's name.
 */
const PLACEHOLDERS = new Set(['--', '-- --', '---', '-', 'n/a', 'na', 'null']);

/**
 * Their remark rows reuse columns for different things depending on the
 * remark type. On a "Close" remark, `added_by` holds a timestamp and
 * `assigned_to` holds a duration ("0 days, 6 hours, 7 minutes") rather than
 * a person. Rendered as-is those read as an author called "2026-11-03 05:14"
 * and an assignee called "0 days, 6 hours…", so anything shaped like a date
 * or a duration is treated as absent.
 */
// Matches both orders they use: 2026-11-03 05:14 and 00-00-0000 00:00.
const LOOKS_LIKE_TIMESTAMP = /^\d{2,4}[-/]\d{2}[-/]\d{2,4}([ T]\d{2}:\d{2})?/;
const LOOKS_LIKE_DURATION = /\b\d+\s*(day|hour|minute|second|min|sec|hr)s?\b/i;
/** Their "no date" sentinel. Every digit is a zero, in either field order. */
const ZERO_DATE = /^[0:/\s-]+$/;

const personName = (v: unknown): string | null => {
  const t = str(v);
  if (t === null) return null;
  if (LOOKS_LIKE_TIMESTAMP.test(t) || LOOKS_LIKE_DURATION.test(t)) return null;
  return t;
};

/**
 * Parse one of their timestamps. "2026-08-06 22:28:54" → a real Date, read
 * as IST. Returns null for null/empty/unparseable rather than an Invalid
 * Date, which would reach Postgres and blow up a whole page of tickets.
 */
function parseStamp(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  // "00-00-0000 00:00" is how they say "never". Date would happily turn
  // parts of it into a real moment in the year 2000, so it is rejected here.
  if (ZERO_DATE.test(trimmed) || PLACEHOLDERS.has(trimmed.toLowerCase())) return null;
  const iso = trimmed.replace(' ', 'T');
  // Already carries an offset or a Z? Trust it. Otherwise it is their local
  // clock and we attach IST.
  const withZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}${RETENTION_TIMEZONE}`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A date-only field like "2023-08-12". */
function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const d = new Date(`${value.trim()}T00:00:00${RETENTION_TIMEZONE}`);
  return Number.isNaN(d.getTime()) ? null : d;
}


const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' || PLACEHOLDERS.has(t.toLowerCase()) ? null : t;
};
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);

type Raw = Record<string, unknown>;

function toTicket(raw: Raw): RetentionTicket | null {
  const complaintNo = str(raw.complaint_no);
  const raisedAt = parseStamp(raw.raised_at);
  // Both are the row's identity and its only mandatory ordering key. A row
  // missing either is unusable, so it is skipped rather than guessed at.
  if (!complaintNo || !raisedAt) return null;

  return {
    complaintNo,
    circuitId: str(raw.circuit_id),
    userId: str(raw.user_id),
    customerName: str(raw.customer_name),
    status: str(raw.status) ?? 'Unknown',
    isOpen: raw.is_open === true,
    priority: str(raw.priority),
    category: str(raw.category),
    natureOf: str(raw.nature),
    typeOf: str(raw.type),
    description: str(raw.description),
    assignedTo: str(raw.assigned_to),
    addedBy: str(raw.added_by),
    raisedAt,
    lastUpdatedAt: parseStamp(raw.last_updated_at),
    closedAt: parseStamp(raw.closed_at),
    ageHours: num(raw.age_hours),
    tatHours: num(raw.tat_hours),
    grievance: raw.grievance === true,
    repeatInfo: raw.repeat ?? null,
    riskLevel: str((raw.customer_risk as Raw | undefined)?.level),
  };
}

function toCircuit(raw: Raw): RetentionCircuit | null {
  const circuitId = str(raw.circuit_id);
  if (!circuitId) return null;
  const tickets = (raw.tickets as Raw | undefined) ?? {};
  const risk = (raw.risk as Raw | undefined) ?? {};
  return {
    circuitId,
    userId: str(raw.user_id),
    customerName: str(raw.customer_name),
    plan: str(raw.plan),
    bandwidthMbps: num(raw.bandwidth_mbps),
    priority: str(raw.priority),
    zone: str(raw.zone),
    accountManager: str(raw.account_manager),
    riskLevel: str(risk.level),
    riskUrgency: num(risk.urgency),
    activationDate: parseDate(raw.activation_date),
    expiryDate: parseDate(raw.expiry_date),
    openCount: int(tickets.open),
    last30dCount: int(tickets.last_30d),
    lifetimeCount: int(tickets.lifetime),
    lastRaisedAt: parseStamp(tickets.last_raised_at),
  };
}

export class RetentionHttpClient implements RetentionClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs = 20_000,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          // They accept Bearer or X-API-Key. Bearer, because that is what
          // their guide documents and what we can point them at in a ticket.
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Transport failure — DNS, TLS, timeout. statusCode 0 so it counts as
      // retryable, which it is.
      throw new RetentionHttpError(
        0,
        `Could not reach the retention API: ${err instanceof Error ? err.message : String(err)}`,
        path,
      );
    }

    const body = await res.text();
    if (!res.ok) {
      let detail = body.slice(0, 300);
      try {
        const parsed = JSON.parse(body) as Raw;
        detail = str(parsed.detail) ?? str(parsed.error) ?? detail;
      } catch {
        // Non-JSON error body — the raw text is the best we have.
      }
      throw new RetentionHttpError(res.status, detail, path);
    }

    try {
      return JSON.parse(body) as T;
    } catch {
      throw new RetentionHttpError(res.status, 'Retention API returned a non-JSON body', path);
    }
  }

  async getCircuits(by: { circuitId?: string; userId?: string }): Promise<RetentionCircuit[]> {
    const params: Record<string, string> = {};
    if (by.circuitId) params.circuit_id = by.circuitId;
    else if (by.userId) params.user_id = by.userId;
    else throw new RetentionHttpError(400, 'getCircuits needs a circuitId or a userId', '/circuits');

    const body = await this.get<{ items?: Raw[] }>('/circuits', params);
    return (body.items ?? []).map(toCircuit).filter((c): c is RetentionCircuit => c !== null);
  }

  async listTickets(query: TicketQuery): Promise<TicketPage> {
    const params: Record<string, string> = {
      status: query.status ?? 'all',
      per_page: String(Math.min(query.perPage ?? MAX_PER_PAGE, MAX_PER_PAGE)),
      page: String(query.page ?? 1),
    };
    if (query.circuitId) params.circuit_id = query.circuitId;
    else if (query.userId) params.user_id = query.userId;
    else throw new RetentionHttpError(400, 'listTickets needs a circuitId or a userId', '/tickets');
    if (query.updatedSince) {
      // Date-only: their filter is day-granular and a full ISO timestamp is
      // rejected. Erring a day early re-sends a few rows, which is harmless
      // because complaint_no makes the write idempotent.
      params.updated_since = query.updatedSince.toISOString().slice(0, 10);
    }

    const body = await this.get<{ items?: Raw[]; page?: number; pages?: number; total?: number }>(
      '/tickets',
      params,
    );
    return {
      items: (body.items ?? []).map(toTicket).filter((t): t is RetentionTicket => t !== null),
      page: int(body.page) || 1,
      pages: int(body.pages) || 1,
      total: int(body.total),
    };
  }

  async getTicket(complaintNo: string): Promise<RetentionTicketDetail | null> {
    let body: { ticket?: Raw };
    try {
      body = await this.get<{ ticket?: Raw }>(
        `/tickets/${encodeURIComponent(complaintNo)}`,
        {},
      );
    } catch (err) {
      // A complaint number they do not have is a 404, which is an answer —
      // "no such ticket" — not a failure worth surfacing as an error.
      if (err instanceof RetentionHttpError && err.statusCode === 404) return null;
      throw err;
    }

    const raw = body.ticket;
    if (!raw) return null;
    const base = toTicket(raw);
    if (!base) return null;

    const remarks: TicketRemark[] = Array.isArray(raw.remarks)
      ? (raw.remarks as Raw[])
          .map((r) => ({
            type: str(r.type),
            remark: str(r.remark) ?? '',
            addedBy: personName(r.added_by),
            // added_on is a real timestamp when present; when their system
            // put the time in added_by instead, fall back to that.
            addedOn: parseStamp(r.added_on) ?? parseStamp(r.added_by),
            assignedTo: personName(r.assigned_to),
          }))
          // A remark with no text is nothing to show.
          .filter((r) => r.remark !== '')
      : [];

    const statusHistory: TicketStatusChange[] = Array.isArray(raw.status_history)
      ? (raw.status_history as Raw[]).map((h) => ({
          oldStatus: str(h.old_status),
          newStatus: str(h.new_status),
          observedAt: parseStamp(h.observed_at),
        }))
      : [];

    return {
      ...base,
      remarks,
      statusHistory,
      bandwidthMbps: num(raw.bandwidth_mbps),
      subType: str(raw.sub_type),
      riskUrgencyTags: str((raw.customer_risk as Raw | undefined)?.urgency_tags),
    };
  }
}
