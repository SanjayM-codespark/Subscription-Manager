// Separate long-running process: plans reminders and delivers queued notifications.
// Uses the backend's services directly so scheduling/dispatch logic exists in exactly one place.
import '../../backend/src/config/env.js';
import { pool } from '../../backend/src/config/db.js';
import { dispatchDue, planAllReminders } from '../../backend/src/services/dispatcher.js';
import { dispatchClientDue } from '../../backend/src/services/client-dispatcher.js';
import { runLifecycle } from '../../backend/src/modules/billing/subscriptions.js';
import { logger } from '../../backend/src/utils/logger.js';

const DISPATCH_EVERY_MS = 15_000;
const PLAN_EVERY_MS = 15 * 60_000;
let stopping = false;
let busy = Promise.resolve();

const guarded = (name, fn) => async () => {
  if (stopping) return;
  busy = busy.then(async () => {
    try {
      const out = await fn();
      if (out && (out.claimed || out > 0)) logger.info({ job: name, out }, 'job finished');
    } catch (e) {
      logger.error({ job: name, err: e.message }, 'job failed'); // next tick retries; rows are idempotent
    }
  });
  await busy;
};

const dispatch = guarded('dispatch', () => dispatchDue());
const dispatchClients = guarded('dispatch-clients', () => dispatchClientDue());
const plan = guarded('plan', () => planAllReminders());
// paid-term expiry, grace period, expiry reminders and clean-up of unpaid registrations
const billing = guarded('billing', async () => { const r = await runLifecycle(); return Object.values(r).reduce((a, b) => a + b, 0); });

logger.info('worker started');
await plan();
await billing();
const timers = [setInterval(dispatch, DISPATCH_EVERY_MS), setInterval(dispatchClients, DISPATCH_EVERY_MS), setInterval(plan, PLAN_EVERY_MS), setInterval(billing, PLAN_EVERY_MS)];

async function shutdown(signal) {
  logger.info({ signal }, 'worker stopping');
  stopping = true;
  timers.forEach(clearInterval);
  await busy;
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
