import type { MspClient } from './msp-client.js';
import { MspHttpClient } from './msp-http-client.js';
import { MspStub } from './msp-stub.js';

let cached: MspClient | null = null;

/**
 * Resolve an `MspClient`.
 *
 * With `MSP_CRM_API_URL` + `MSP_CRM_API_KEY` set, that's the live HTTP
 * client. Without them we fall back to the in-memory stub OUTSIDE
 * production only — in production a missing key has to fail loudly, because
 * a stub would cheerfully accept leads that no one at MSP ever sees.
 */
export function getMspClient(): MspClient {
  if (cached) return cached;
  const base = process.env.MSP_CRM_API_URL;
  const key = process.env.MSP_CRM_API_KEY;
  if (base && key) {
    cached = new MspHttpClient(base.replace(/\/$/, ''), key);
    return cached;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'MSP_NOT_CONFIGURED: MSP leads are enabled but MSP_CRM_API_URL / MSP_CRM_API_KEY are not set.',
    );
  }
  cached = new MspStub();
  return cached;
}

/** Test-only — drop the cached instance so env changes take effect. */
export function resetMspClientCacheForTests(): void {
  cached = null;
}

/** Test-only — install a specific client. */
export function setMspClientForTests(client: MspClient): void {
  cached = client;
}

export { MspHttpClient } from './msp-http-client.js';
export { MspStub } from './msp-stub.js';
export { MspHttpError } from './msp-client.js';
export type {
  MspClient,
  CreateMspLeadInput,
  MspLeadPage,
  MspLeadStatus,
} from './msp-client.js';
