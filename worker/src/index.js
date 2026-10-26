// Separate long-running process: plans reminders and delivers queued notifications.
// Uses the backend's services directly so scheduling/dispatch logic exists in exactly one place.
import '../../backend/src/config/env.js';
import { pool } from '../../backend/src/config/db.js';
import { dispatchDue, planAllReminders } from '../../backend/src/services/dispatcher.js';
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
const plan = guarded('plan', () => planAllReminders());

logger.info('worker started');
await plan();
const timers = [setInterval(dispatch, DISPATCH_EVERY_MS), setInterval(plan, PLAN_EVERY_MS)];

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
