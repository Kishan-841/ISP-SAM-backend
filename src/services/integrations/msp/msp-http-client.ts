import {
  type MspClient,
  type CreateMspLeadInput,
  type MspLeadPage,
  type MspLeadStatus,
  MspHttpError,
} from './msp-client.js';

/**
 * Real HTTP implementation against the MSP CRM integration API.
 *
 * Auth model — a static API key in `X-API-Key`, one key per consuming
 * software, issued in MSP CRM → Settings → Integrations. No login round-trip
 * and no token refresh, unlike `CrmHttpClient`. The key travels in a header,
 * so the base URL must be https in production.
 *
 * Every response is `{ success, data }` or `{ success: false, message }`.
 */
export class MspHttpClient implements MspClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  async createLead(input: CreateMspLeadInput): Promise<MspLeadStatus> {
    // Only send keys MSP knows; undefined optionals are dropped by
    // JSON.stringify anyway, which is what we want.
    const body = await this.request<{ data: MspLeadStatus }>('POST', '/leads', {
      externalRef: input.externalRef,
      companyName: input.companyName,
      contactPerson: input.contactPerson,
      phone: input.phone,
      email: input.email,
      requirement: input.requirement,
      notes: input.notes,
      customerGstin: input.customerGstin,
      customerState: input.customerState,
      billingAddress: input.billingAddress,
      classification: input.classification,
      // Omit an empty array rather than sending []: it reads as "no products
      // chosen", and their categorized check is `subcategories.length > 0`.
      subcategories: input.subcategories?.length ? input.subcategories : undefined,
      submittedBy: input.submittedBy,
    });
    return body.data;
  }

  async listLeads(opts: {
    updatedSince?: string;
    page: number;
    limit: number;
  }): Promise<MspLeadPage> {
    const qs = new URLSearchParams({
      page: String(opts.page),
      limit: String(opts.limit),
      ...(opts.updatedSince ? { updatedSince: opts.updatedSince } : {}),
    });
    const body = await this.request<{ data: MspLeadPage }>('GET', `/leads?${qs}`);
    const page = body.data;
    return {
      ...page,
      items: page.items ?? [],
      // `removed` only comes back on page 1; normalise so callers can loop
      // without checking.
      removed: page.removed ?? [],
    };
  }

  async getLead(externalRef: string): Promise<MspLeadStatus | null> {
    try {
      const body = await this.request<{ data: MspLeadStatus }>(
        'GET',
        `/leads/${encodeURIComponent(externalRef)}`,
      );
      return body.data;
    } catch (err) {
      // 404 is an answer, not a failure: MSP has never heard of this ref.
      if (err instanceof MspHttpError && err.statusCode === 404) return null;
      throw err;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      // Transport failure — no status to report, so use 0, which `retryable`
      // treats as worth another go.
      const detail = err instanceof Error ? err.message : 'network error';
      throw new MspHttpError(0, `Could not reach the MSP CRM: ${detail}`, path);
    }

    const text = await res.text();
    const parsed = parseJson(text);
    if (!res.ok) throw new MspHttpError(res.status, messageOf(parsed, res.status), path);
    return parsed as T;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

/** MSP errors are `{ success: false, message }`; fall back to the status
 *  code if we got something else (an HTML error page from a proxy, say). */
function messageOf(parsed: unknown, status: number): string {
  if (parsed && typeof parsed === 'object') {
    const message = (parsed as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  return `MSP CRM returned ${status}`;
}
