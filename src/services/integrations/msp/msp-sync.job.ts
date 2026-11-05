import { isMspLeadsEnabled, mspLeadsService } from '../../../modules/leads/msp-leads.service.js';

/** The contract asks for a status check every 5 minutes. */
const INTERVAL_MS = 5 * 60 * 1000;
/** Wait a little after boot so the first sweep doesn't race migrations. */
const FIRST_RUN_DELAY_MS = 15 * 1000;

let timer: NodeJS.Timeout | null = null;
let firstRun: NodeJS.Timeout | null = null;
let running = false;

/**
 * One sweep, with every failure swallowed.
 *
 * Nothing here may throw: an unhandled rejection from a timer takes the
 * process down, and MSP being briefly unreachable is a routine event, not a
 * reason to drop the API. A failed sweep leaves the cursor untouched, so the
 * next one re-reads the same window.
 */
export async function runMspSyncOnce(): Promise<void> {
  if (running) return; // A slow sweep must not stack up behind itself.
  running = true;
  try {
    const result = await mspLeadsService.syncStatuses();
    if (result.retried || result.updated || result.removed) {
      console.log(
        `[msp-sync] retried ${result.retried}, updated ${result.updated}, removed ${result.removed}`,
      );
    }
  } catch (err) {
    console.error(
      '[msp-sync] sweep failed:',
      err instanceof Error ? err.message : err,
    );
  } finally {
    running = false;
  }
}

/**
 * Start the 5-minute sweep. Called from the server bootstrap only, so
 * importing `app` in a test never starts a timer.
 *
 * Needs both switches: `MSP_LEAD_SYNC_ENABLED` for the poller itself and
 * `MSP_LEADS_ENABLED` for the feature, so MSP sending can be turned on before
 * the polling is, or either can be killed alone.
 */
export function startMspLeadSync(): void {
  if (timer) return;
  if (process.env.MSP_LEAD_SYNC_ENABLED !== 'true') {
    console.log('[msp-sync] not started (MSP_LEAD_SYNC_ENABLED is not true)');
    return;
  }
  if (!isMspLeadsEnabled()) {
    console.log('[msp-sync] not started (MSP_LEADS_ENABLED is not true)');
    return;
  }
  firstRun = setTimeout(() => void runMspSyncOnce(), FIRST_RUN_DELAY_MS);
  timer = setInterval(() => void runMspSyncOnce(), INTERVAL_MS);
  // Neither timer should hold the process open at shutdown.
  firstRun.unref();
  timer.unref();
  console.log('[msp-sync] started — every 5 minutes');
}

export function stopMspLeadSync(): void {
  if (firstRun) clearTimeout(firstRun);
  if (timer) clearInterval(timer);
  firstRun = null;
  timer = null;
}
