/**
 * Contract for the MSP CRM's integration API
 * (`<msp-crm-backend>/api/v1/integrations`).
 *
 * Shaped from their published doc (see api-integration.md at the repo root).
 * Two things about it drive the design on our side:
 *
 *   1. `externalRef` is OUR lead id and they dedupe on it, so re-sending the
 *      same lead is always safe — a retry returns the existing lead with 200
 *      instead of creating a second one.
 *   2. Status is not pushed to us. We poll `listLeads({ updatedSince })` and
 *      the cursor we save must be THEIR `serverTime`, never our clock.
 */

/** MSP's status object — the same shape comes back from create, list and get. */
export type MspLeadStatus = {
  leadId: string;
  externalRef: string;
  companyName: string;
  /**
   * RECEIVED | ASSIGNED | IN_DISCUSSION | QUOTATION_IN_PROGRESS |
   * QUOTATION_SENT | ORDER_IN_PROGRESS | INVOICED | CLOSED_WON | DROPPED |
   * REMOVED — deliberately typed as a string: the contract says new statuses
   * may be added and unknown ones must still render via `statusLabel`.
   */
  status: string;
  statusLabel: string;
  /** Climbs on a repeat order from a closed customer, with status back to
   *  ASSIGNED. Expected, not an error. */
  orderNo: number;
  /** The MSP Sales person, once their TL has assigned it. */
  assignedTo: string | null;
  dropReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateMspLeadInput = {
  /** Our lead id. Unique in SAM; MSP dedupes on it. */
  externalRef: string;
  companyName: string;
  contactPerson: string;
  phone: string;
  email: string;
  requirement?: string;
  notes?: string;

  // Tax details — all optional. MSP validates the GSTIN itself, derives the
  // state from its first two digits, and keeps anything unusable in the lead's
  // notes instead of rejecting it.
  customerGstin?: string;
  customerState?: string;
  billingAddress?: string;

  /** 'HARDWARE' | 'SOFTWARE'. With at least one subcategory, the lead arrives
   *  on MSP already CATEGORIZED — their team lead only has to assign it. */
  classification?: string;
  /** MSP's own product names, e.g. ["Firewall", "Switches"]. */
  subcategories?: string[];

  submittedBy: { name: string; email: string };
};

export type MspLeadPage = {
  items: MspLeadStatus[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** Leads deleted on their side. Only present on page 1. */
  removed: Array<{ externalRef: string; removedAt: string }>;
  /** Their clock. Save as the next `updatedSince`, and only once every page
   *  of the run succeeded. */
  serverTime: string;
};

export interface MspClient {
  /** `201` created / `200` already had it — both resolve with the status
   *  object. A `400` throws a non-retryable `MspHttpError`. */
  createLead(input: CreateMspLeadInput): Promise<MspLeadStatus>;
  listLeads(opts: {
    updatedSince?: string;
    page: number;
    limit: number;
  }): Promise<MspLeadPage>;
  /** `null` when MSP has no lead with that ref. */
  getLead(externalRef: string): Promise<MspLeadStatus | null>;
}

/**
 * Any non-2xx from MSP (or a transport failure, as status 0).
 *
 * `retryable` is the one judgement in here: a `400` means the lead data is
 * wrong and re-sending it unchanged will fail forever, so that one is final.
 * Everything else — a bad or disabled key, a rate limit, a 5xx, a dropped
 * connection — leaves a perfectly good lead that should go out once the
 * problem is fixed, so we keep it queued rather than discarding it.
 */
export class MspHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = 'MspHttpError';
  }

  get retryable(): boolean {
    return this.statusCode !== 400;
  }
}
