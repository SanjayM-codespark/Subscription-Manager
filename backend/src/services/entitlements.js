import { query } from '../config/db.js';
import { AppError } from '../utils/errors.js';

/**
 * One place that says what a plan can do. Plan rows hold the numbers; this file holds what the keys mean.
 * The API, the pricing cards and the admin plan form all read this catalogue, so a limit is described once.
 */
export const LIMITS = {
  maxActiveRenewals: { label: 'Active renewals per workspace', text: (n) => `Up to ${n} active renewals per workspace`, unlimited: 'Unlimited active renewals' },
  maxCompanies: { label: 'Company workspaces you can own', text: (n) => `${n} company workspace${n === 1 ? '' : 's'}`, unlimited: 'Unlimited company workspaces', hideWhenZero: true },
  maxMembers: { label: 'Members per company workspace', text: (n) => `Up to ${n} team members per company`, unlimited: 'Unlimited team members', hideWhenOne: true },
  maxCustomCategories: { label: 'Custom categories per workspace', text: (n) => `Up to ${n} custom categories`, unlimited: 'Unlimited custom categories' },
};

export const FEATURES = {
  companyWorkspaces: { label: 'Company workspaces with roles and invitations' },
  advancedReports: { label: 'Cost, payment, completion and assignment reports' },
  csvExport: { label: 'CSV export of reports' },
  customReminders: { label: 'Custom reminder schedule' },
  pushAlerts: { label: 'Browser alerts for reminders' },
  auditHistory: { label: 'Workspace audit history' },
};

/** Reports every plan can run; the rest need the advancedReports feature. */
export const BASIC_REPORTS = new Set(['upcoming', 'expired', 'history']);

export const normalizeLimits = (raw = {}) => Object.fromEntries(Object.keys(LIMITS).filter((k) => raw[k] !== undefined && raw[k] !== null).map((k) => [k, Number(raw[k])]));
export const normalizeFeatures = (raw = {}) => Object.fromEntries(Object.keys(FEATURES).map((k) => [k, raw[k] === true]));

/** What a customer reads on the pricing card: derived from the plan's real values, so it can never promise more. */
export function planHighlights(plan) {
  const limits = normalizeLimits(plan.limits);
  const features = normalizeFeatures(plan.features);
  const out = [];
  for (const [key, def] of Object.entries(LIMITS)) {
    const n = limits[key];
    if (n === 0 && def.hideWhenZero) continue;
    if (n === undefined) { if (key === 'maxCompanies' && !features.companyWorkspaces) continue; if (key === 'maxMembers' && !features.companyWorkspaces) continue; out.push(def.unlimited); continue; }
    if (key === 'maxMembers' && (!features.companyWorkspaces || (n <= 1 && def.hideWhenOne))) continue;
    out.push(def.text(n));
  }
  for (const [key, def] of Object.entries(FEATURES)) if (features[key]) out.push(def.label);
  return out;
}

// ---------------------------------------------------------------- subscription state

export const DEFAULT_BILLING_SETTINGS = {
  graceDays: 3,                    // full access continues this long after a paid term ends
  expiryReminderDays: [7, 1],      // emails before a paid term ends
  pendingRegistrationHours: 24,    // how long an unpaid registration is kept
  unsupportedCountryBehavior: 'fallback', // 'fallback' = price in the default market, clearly labelled; 'unavailable' = say so
};

export async function billingSettings(db = { query }) {
  const { rows } = await db.query(`SELECT value FROM system_settings WHERE key = 'billing'`);
  return { ...DEFAULT_BILLING_SETTINGS, ...(rows[0]?.value ?? {}) };
}

/**
 * What a subscription allows right now, computed from dates (not from a stored flag), so a missed worker run never
 * leaves an expired account with full access.
 *   full       paid term running (a cancelled subscription keeps this until its term ends)
 *   grace      term ended, inside the grace window: still full access, with a warning
 *   restricted read-only: data is kept and visible, nothing can be added or changed, paid features are off
 *   none       no subscription at all (e.g. an invited member's own personal workspace)
 */
export function accessFor(sub, settings, now = new Date()) {
  if (!sub) return { mode: 'none', status: 'none', periodEnd: null, graceEndsAt: null };
  const end = sub.current_period_end ? new Date(sub.current_period_end) : null;
  if (['pending', 'payment_failed'].includes(sub.status)) return { mode: 'restricted', status: sub.status, periodEnd: end, graceEndsAt: null };
  if (!end) return { mode: 'full', status: sub.status, periodEnd: null, graceEndsAt: null };
  if (now <= end) return { mode: 'full', status: sub.cancel_at_period_end || sub.status === 'cancelled' ? 'cancelled' : 'active', periodEnd: end, graceEndsAt: null };
  const graceEndsAt = new Date(end.getTime() + settings.graceDays * 86400000);
  if (now <= graceEndsAt && !sub.cancel_at_period_end && sub.status !== 'cancelled') return { mode: 'grace', status: 'past_due', periodEnd: end, graceEndsAt };
  return { mode: 'restricted', status: 'expired', periodEnd: end, graceEndsAt };
}

export const SUBSCRIPTION_SQL = `SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.audience, p.limits, p.features
  FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id`;

/** Entitlements of one user as the payer. Paid features are off whenever access is restricted. */
export async function userEntitlements(db, userId, now = new Date()) {
  const settings = await billingSettings(db);
  const sub = (await db.query(`${SUBSCRIPTION_SQL} WHERE s.user_id = $1`, [userId])).rows[0] ?? null;
  const access = accessFor(sub, settings, now);
  const live = access.mode === 'full' || access.mode === 'grace';
  return {
    payerUserId: userId,
    subscription: sub,
    plan: sub ? { id: sub.plan_id, code: sub.plan_code, name: sub.plan_name } : null,
    access,
    limits: live ? normalizeLimits(sub.limits) : {},
    features: live ? normalizeFeatures(sub.features) : normalizeFeatures({}),
    writable: live,
  };
}

/** A workspace is paid for by its owner: the personal workspace by its user, a company by whoever owns it now. */
export async function workspaceEntitlements(db, workspaceId, now = new Date()) {
  const { rows } = await db.query(
    `SELECT COALESCE((SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = w.id AND m.role = 'owner' AND m.status = 'active'), w.created_by) AS payer
       FROM workspaces w WHERE w.id = $1`,
    [workspaceId],
  );
  return userEntitlements(db, rows[0]?.payer, now);
}

// ---------------------------------------------------------------- guards (402 = payment / plan required)

const planError = (code, message, ent) => new AppError(402, code, message, { upgrade: true, plan: ent.plan?.name ?? null, status: ent.access.status });

export function assertWritable(ent) {
  if (ent.writable) return;
  const ended = ent.access.mode === 'restricted' && ent.subscription;
  throw planError('SUBSCRIPTION_REQUIRED', ended ? 'The subscription for this workspace has ended, so it is read-only. Renew the subscription to make changes.' : 'This workspace has no active subscription, so it is read-only.', ent);
}

export function assertFeature(ent, key) {
  assertWritable({ ...ent, writable: ent.writable });
  if (ent.features[key]) return;
  throw planError('FEATURE_NOT_AVAILABLE', `${FEATURES[key].label} is not included in the ${ent.plan?.name ?? 'current'} plan. Upgrade your plan to use it.`, ent);
}

/** Read-only features (reports, exports) must still say why they are closed on an ended subscription. */
export function assertFeatureForRead(ent, key) {
  if (ent.features[key]) return;
  if (!ent.writable) throw planError('SUBSCRIPTION_REQUIRED', 'The subscription for this workspace has ended. Renew it to use this feature.', ent);
  throw planError('FEATURE_NOT_AVAILABLE', `${FEATURES[key].label} is not included in the ${ent.plan?.name ?? 'current'} plan. Upgrade your plan to use it.`, ent);
}

export function assertWithinLimit(ent, key, used) {
  assertWritable(ent);
  const cap = ent.limits[key];
  if (cap === undefined || used < cap) return;
  throw planError('PLAN_LIMIT_REACHED', `The ${ent.plan?.name ?? 'current'} plan allows ${cap === 0 ? 'none' : `up to ${cap}`}: ${LIMITS[key].label.toLowerCase()}. Upgrade your plan to add more.`, ent);
}

// ---------------------------------------------------------------- usage (what the limits are compared with)
export const usage = {
  /** Own renewals plus the client services being tracked (company workspaces), so one plan limit covers both. */
  async activeRenewals(db, workspaceId) {
    return Number((await db.query(
      `SELECT (SELECT count(*) FROM renewals WHERE workspace_id = $1 AND status = 'active')
            + (SELECT count(*) FROM client_services WHERE workspace_id = $1 AND status <> 'cancelled') AS c`, [workspaceId])).rows[0].c);
  },
  async ownedCompanies(db, userId) {
    return Number((await db.query(
      `SELECT count(*) AS c FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = $1 AND m.role = 'owner' AND m.status = 'active' AND w.type = 'company' AND w.status <> 'archived'`, [userId])).rows[0].c);
  },
  /** active members plus invitations that are still open */
  async members(db, workspaceId) {
    const m = await db.query(`SELECT count(*) AS c FROM workspace_members WHERE workspace_id = $1 AND status = 'active'`, [workspaceId]);
    const i = await db.query(`SELECT count(*) AS c FROM workspace_invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [workspaceId]);
    return Number(m.rows[0].c) + Number(i.rows[0].c);
  },
  async activeMembers(db, workspaceId) { return Number((await db.query(`SELECT count(*) AS c FROM workspace_members WHERE workspace_id = $1 AND status = 'active'`, [workspaceId])).rows[0].c); },
  async customCategories(db, workspaceId) { return Number((await db.query(`SELECT count(*) AS c FROM categories WHERE workspace_id = $1`, [workspaceId])).rows[0].c); },
};
