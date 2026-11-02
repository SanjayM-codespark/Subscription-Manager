// One pass of the worker's jobs (plan reminders, deliver due notifications, billing lifecycle), then exit.
// For hosts without a persistent process: run it from cron every few minutes, e.g.
//   */5 * * * * cd /home/USER/renewalmanage/node_backend && node scripts/run-jobs.js
import '../src/config/env.js';
import { pool } from '../src/config/db.js';
import { dispatchDue, planAllReminders } from '../src/services/dispatcher.js';
import { dispatchClientDue } from '../src/services/client-dispatcher.js';
import { runLifecycle } from '../src/modules/billing/subscriptions.js';
import { logger } from '../src/utils/logger.js';

let failed = false;
for (const [job, fn] of [['plan', planAllReminders], ['billing', runLifecycle], ['dispatch', dispatchDue], ['dispatch-clients', dispatchClientDue]]) {
  try { logger.info({ job, out: await fn() }, 'job finished'); }
  catch (e) { failed = true; logger.error({ job, err: e.message }, 'job failed'); }
}
await pool.end();
process.exit(failed ? 1 : 0);
