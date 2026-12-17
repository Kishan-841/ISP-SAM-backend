import type { RetentionClient } from './retention-client.js';
import { RetentionHttpClient } from './retention-http-client.js';
import { RetentionStub } from './retention-stub.js';

export * from './retention-client.js';
export { RetentionHttpClient } from './retention-http-client.js';
export { RetentionStub } from './retention-stub.js';

const DEFAULT_URL = 'https://retention.gazonindia.com/corporate/api/v1/sam';

let stub: RetentionStub | null = null;

/** Test seam: makes getRetentionClient() hand back this stub. */
export function setRetentionClientForTests(next: RetentionStub | null): void {
  stub = next;
}

/**
 * The real client when a key is configured, the stub otherwise.
 *
 * In production a missing key is an error rather than a silent fall back to
 * fake data: an empty Tickets page that looks fine is worse than one that
 * says the integration is down. Outside production the stub keeps local dev
 * working without handing every developer a live key.
 */
export function getRetentionClient(): RetentionClient {
  if (stub) return stub;

  const key = process.env.RETENTION_API_KEY ?? process.env.retention_api_key;
  const url = process.env.RETENTION_API_URL ?? DEFAULT_URL;

  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RETENTION_NOT_CONFIGURED: RETENTION_API_KEY is required in production');
    }
    stub = new RetentionStub();
    return stub;
  }
  return new RetentionHttpClient(url, key);
}
