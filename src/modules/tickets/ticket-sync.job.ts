import { runRetentionSyncOnce } from './ticket-sync.service.js';

/**
 * Background pull of support tickets.
 *
 * Every 30 minutes, matching the retention platform's own refresh — polling
 * faster would spend our 60 calls a minute re-reading data that has not
 * changed. A full pass is roughly one call per live customer (about 15
 * minutes at the pace the sync keeps), so passes never overlap in practice;
 * the `running` guard is there for the case where they would.
 */
const INTERVAL_MS = 30 * 60_000;
/** Let the API come up and migrations finish before the first pass. */
const FIRST_RUN_DELAY_MS = 60_000;

let running = false;

async function tick(): Promise<void> {
  if (running) {
    console.warn('[retention-sync] previous pass still running — skipping this one');
    return;
  }
  running = true;
  const started = Date.now();
  try {
    const out = await runRetentionSyncOnce();
    console.log(
      `[retention-sync] ${out.accountsWalked} customers, ${out.summariesUpdated} summaries, ` +
        `${out.ticketsUpserted} tickets, ${out.ticketsRejected} rejected, ` +
        `${out.notFound} unknown, ${out.accountsFailed} failed, ` +
        `${out.apiCalls} api calls in ${((Date.now() - started) / 1000).toFixed(0)}s`,
    );
  } catch (err) {
    // Swallowed on purpose: an unhandled rejection from a timer would take
    // the whole API process down, and a failed sync must never do that.
    console.error('[retention-sync] pass failed:', err);
  } finally {
    running = false;
  }
}

export function startRetentionSync(): void {
  if (process.env.RETENTION_SYNC_ENABLED !== 'true') {
    console.log('[retention-sync] disabled (RETENTION_SYNC_ENABLED is not "true")');
    return;
  }
  if (!process.env.RETENTION_API_KEY && !process.env.retention_api_key) {
    console.warn('[retention-sync] no RETENTION_API_KEY — not starting');
    return;
  }
  // unref so these timers never hold the process open on shutdown.
  setTimeout(() => void tick(), FIRST_RUN_DELAY_MS).unref();
  setInterval(() => void tick(), INTERVAL_MS).unref();
  console.log(`[retention-sync] enabled — first pass in ${FIRST_RUN_DELAY_MS / 1000}s, then every 30m`);
}
