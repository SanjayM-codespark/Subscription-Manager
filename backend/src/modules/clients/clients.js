import { query, withTx } from '../../config/db.js';
import { conflict, notFound } from '../../utils/errors.js';
import { todayIn, addDays } from '../../utils/dates.js';
import { likePattern, pageRows } from '../../utils/pagination.js';
import { clientSettings, replanScope } from '../../services/client-schedule.js';
import { clientCode, logActivity } from './common.js';

export const clientDto = (r) => ({
  id: r.id, number: r.seq_no, code: clientCode(r.seq_no), companyName: r.company_name, logoUrl: r.logo_url,
  contactPerson: r.contact_person, primaryEmail: r.primary_email, secondaryEmail: r.secondary_email,
  phone: r.phone, altPhone: r.alt_phone, address: r.address, city: r.city, state: r.state, country: r.country,
  gstNumber: r.gst_number, websiteUrl: r.website_url, status: r.status, notes: r.notes,
  createdAt: r.created_at, updatedAt: r.updated_at,
  ...(r.services !== undefined ? {
    services: Number(r.services), activeServices: Number(r.active_services), overdue: Number(r.overdue), nextExpiry: r.next_expiry ?? null,
  } : {}),
});

const COLS = {
  companyName: 'company_name', logoUrl: 'logo_url', contactPerson: 'contact_person', primaryEmail: 'primary_email',
  secondaryEmail: 'secondary_email', phone: 'phone', altPhone: 'alt_phone', address: 'address', city: 'city', state: 'state',
  country: 'country', gstNumber: 'gst_number', websiteUrl: 'website_url', status: 'status', notes: 'notes',
};

const dupName = (e) => (e.code === '23505' ? conflict('A client with this company name already exists in this workspace') : e);

export async function create(ws, user, d, ip) {
  try {
    return await withTx(async (db) => {
      const cols = Object.keys(COLS).filter((k) => d[k] !== undefined);
      const r = (await db.query(
        `INSERT INTO clients(workspace_id, created_by, ${cols.map((k) => COLS[k]).join(',')})
         VALUES ($1,$2,${cols.map((_, i) => `$${i + 3}`).join(',')}) RETURNING *`,
        [ws.id, user.id, ...cols.map((k) => d[k])],
      )).rows[0];
      await logActivity(db, { workspaceId: ws.id, clientId: r.id, actorId: user.id, action: 'client.created', details: { companyName: r.company_name } });
      return clientDto(r);
    });
  } catch (e) { throw dupName(e); }
}

export async function update(ws, user, id, patch) {
  try {
    return await withTx(async (db) => {
      const cur = (await db.query('SELECT * FROM clients WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, ws.id])).rows[0];
      if (!cur) throw notFound('Client not found');
      const cols = Object.keys(COLS).filter((k) => patch[k] !== undefined);
      const r = (await db.query(
        `UPDATE clients SET ${cols.map((k, i) => `${COLS[k]} = $${i + 3}`).join(', ')} WHERE id = $1 AND workspace_id = $2 RETURNING *`,
        [id, ws.id, ...cols.map((k) => patch[k])],
      )).rows[0];
      const changed = cols.filter((k) => String(patch[k] ?? '') !== String(cur[COLS[k]] ?? '') && k !== 'notes');
      if (changed.length) await logActivity(db, { workspaceId: ws.id, clientId: id, actorId: user.id, action: patch.status && patch.status !== cur.status ? `client.${patch.status === 'active' ? 'activated' : 'deactivated'}` : 'client.updated', details: { fields: changed } });
      // contact addresses or status changed: reminders for this client may need other recipients (or none)
      if (cols.some((k) => ['primaryEmail', 'status', 'companyName'].includes(k))) await replanScope(db, { workspaceId: ws.id, clientId: id });
      return clientDto(r);
    });
  } catch (e) { throw dupName(e); }
}

const SORTS = { name: 'lower(company_name)', created: 'created_at', number: 'seq_no', services: 'services', expiry: 'next_expiry' };

export async function list(ws, f) {
  const today = todayIn(ws.timezone);
  const params = [ws.id, today];
  const where = [];
  if (f.q) { params.push(likePattern(f.q)); const n = params.length; where.push(`(company_name ILIKE $${n} OR contact_person ILIKE $${n} OR primary_email ILIKE $${n} OR phone ILIKE $${n})`); }
  if (f.status) { params.push(f.status); where.push(`status = $${params.length}`); }
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (
      SELECT c.*, COALESCE(st.services, 0) AS services, COALESCE(st.active, 0) AS active_services, COALESCE(st.overdue, 0) AS overdue, st.next_expiry
        FROM clients c
        LEFT JOIN (SELECT client_id, count(*) AS services, count(*) FILTER (WHERE status <> 'cancelled') AS active,
                          count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue,
                          min(current_expiry_date) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date) AS next_expiry
                     FROM client_services WHERE workspace_id = $1 GROUP BY client_id) st ON st.client_id = c.id
       WHERE c.workspace_id = $1) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY ${SORTS[f.sort]} ${f.order === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, seq_no`;
  const { rows, meta } = await pageRows(sql, params, f);
  return { items: rows.map(clientDto), meta };
}

/** Compact list for dropdowns (no paging). */
export async function options(ws) {
  const { rows } = await query(`SELECT id, seq_no, company_name, status FROM clients WHERE workspace_id = $1 ORDER BY lower(company_name)`, [ws.id]);
  return rows.map((r) => ({ id: r.id, number: r.seq_no, name: r.company_name, status: r.status }));
}

const byCurrency = (rows, key) => rows.map((r) => ({ currency: r.currency, amount: r[key] }));

/** The client profile: details plus the figures shown on the Overview tab. */
export async function getOne(ws, id) {
  const r = (await query('SELECT * FROM clients WHERE id = $1 AND workspace_id = $2', [id, ws.id])).rows[0];
  if (!r) throw notFound('Client not found');
  const today = todayIn(ws.timezone);
  const soon = (await clientSettings({ query }, ws.id)).expiringSoonDays;
  const counts = (await query(
    `SELECT count(*) AS total, count(*) FILTER (WHERE status <> 'cancelled') AS active,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $3::date AND current_expiry_date <= $4::date) AS upcoming,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $3::date) AS overdue
       FROM client_services WHERE client_id = $1 AND workspace_id = $2`,
    [id, ws.id, today, addDays(today, soon)],
  )).rows[0];
  const completed = Number((await query(`SELECT count(*) AS c FROM service_renewals WHERE client_id = $1 AND workspace_id = $2 AND status = 'renewed'`, [id, ws.id])).rows[0].c);
  const value = await query(
    `SELECT currency, SUM(total_amount) AS amount FROM client_services WHERE client_id = $1 AND workspace_id = $2 AND status <> 'cancelled' GROUP BY currency ORDER BY currency`,
    [id, ws.id]);
  const paid = await query(
    `SELECT currency, SUM(amount) AS amount FROM renewal_payments WHERE client_id = $1 AND workspace_id = $2 AND status IN ('paid','partially_paid') GROUP BY currency ORDER BY currency`,
    [id, ws.id]);
  const prefs = await preferences(ws, id);
  return {
    ...clientDto(r),
    summary: {
      totalServices: Number(counts.total), activeServices: Number(counts.active), upcomingRenewals: Number(counts.upcoming),
      overdueRenewals: Number(counts.overdue), completedRenewals: completed,
      renewalAmount: byCurrency(value.rows, 'amount'), totalPaid: byCurrency(paid.rows, 'amount'),
    },
    notificationPreferences: prefs,
  };
}

// ------------------------------------------------------------ contacts
export const contactDto = (r) => ({
  id: r.id, clientId: r.client_id, name: r.name, email: r.email, phone: r.phone, jobTitle: r.job_title,
  receivesRenewalEmails: r.receives_renewal_emails, isActive: r.is_active, createdAt: r.created_at,
});

async function assertClient(db, ws, clientId) {
  const c = (await db.query('SELECT id FROM clients WHERE id = $1 AND workspace_id = $2', [clientId, ws.id])).rows[0];
  if (!c) throw notFound('Client not found');
}

export async function listContacts(ws, clientId) {
  await assertClient({ query }, ws, clientId);
  const { rows } = await query('SELECT * FROM client_contacts WHERE client_id = $1 AND workspace_id = $2 ORDER BY lower(name)', [clientId, ws.id]);
  return rows.map(contactDto);
}

export async function addContact(ws, user, clientId, d) {
  return withTx(async (db) => {
    await assertClient(db, ws, clientId);
    let r;
    try {
      r = (await db.query(
        `INSERT INTO client_contacts(workspace_id, client_id, name, email, phone, job_title, receives_renewal_emails) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [ws.id, clientId, d.name, d.email, d.phone ?? null, d.jobTitle ?? null, d.receivesRenewalEmails ?? true],
      )).rows[0];
    } catch (e) { throw e.code === '23505' ? conflict('This client already has a contact with that email') : e; }
    await logActivity(db, { workspaceId: ws.id, clientId, actorId: user.id, action: 'contact.added', details: { email: d.email } });
    await replanScope(db, { workspaceId: ws.id, clientId });
    return contactDto(r);
  });
}

export async function updateContact(ws, user, clientId, contactId, d) {
  return withTx(async (db) => {
    const map = { name: 'name', email: 'email', phone: 'phone', jobTitle: 'job_title', receivesRenewalEmails: 'receives_renewal_emails', isActive: 'is_active' };
    const cols = Object.keys(map).filter((k) => d[k] !== undefined);
    let r;
    try {
      r = (await db.query(
        `UPDATE client_contacts SET ${cols.map((k, i) => `${map[k]} = $${i + 4}`).join(', ')} WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING *`,
        [contactId, clientId, ws.id, ...cols.map((k) => d[k])],
      )).rows[0];
    } catch (e) { throw e.code === '23505' ? conflict('This client already has a contact with that email') : e; }
    if (!r) throw notFound('Contact not found');
    await logActivity(db, { workspaceId: ws.id, clientId, actorId: user.id, action: 'contact.updated', details: { fields: cols } });
    await replanScope(db, { workspaceId: ws.id, clientId });
    return contactDto(r);
  });
}

/** A contact chosen on a service is only switched off; an unused one is deleted. */
export async function removeContact(ws, user, clientId, contactId) {
  return withTx(async (db) => {
    const used = (await db.query('SELECT 1 FROM client_services WHERE client_contact_id = $1 AND workspace_id = $2 LIMIT 1', [contactId, ws.id])).rowCount;
    const sql = used
      ? 'UPDATE client_contacts SET is_active = false WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING id'
      : 'DELETE FROM client_contacts WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING id';
    const { rowCount } = await db.query(sql, [contactId, clientId, ws.id]);
    if (!rowCount) throw notFound('Contact not found');
    await logActivity(db, { workspaceId: ws.id, clientId, actorId: user.id, action: 'contact.removed' });
    await replanScope(db, { workspaceId: ws.id, clientId });
    return { removed: true, deactivated: !!used };
  });
}

// --------------------------------------------------- notification consent
export async function preferences(ws, clientId) {
  const r = (await query('SELECT * FROM client_notification_preferences WHERE client_id = $1 AND workspace_id = $2', [clientId, ws.id])).rows[0];
  return { emailEnabled: r?.email_enabled ?? true, pushEnabled: r?.push_enabled ?? false, consentNote: r?.consent_note ?? null, updatedAt: r?.updated_at ?? null };
}

export async function savePreferences(ws, user, clientId, d) {
  await withTx(async (db) => {
    await assertClient(db, ws, clientId);
    await db.query(
      `INSERT INTO client_notification_preferences(client_id, workspace_id, email_enabled, push_enabled, consent_note, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (client_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled, push_enabled = EXCLUDED.push_enabled,
         consent_note = EXCLUDED.consent_note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [clientId, ws.id, d.emailEnabled, d.pushEnabled ?? false, d.consentNote ?? null, user.id],
    );
    await logActivity(db, { workspaceId: ws.id, clientId, actorId: user.id, action: 'client.notification_consent_changed', details: { emailEnabled: d.emailEnabled } });
    await replanScope(db, { workspaceId: ws.id, clientId });
  });
  return preferences(ws, clientId);
}

export async function activity(ws, clientId, p) {
  await assertClient({ query }, ws, clientId);
  const { rows, meta } = await pageRows(
    `SELECT a.*, u.full_name AS actor, s.name AS service_name, COUNT(*) OVER() AS total
       FROM renewal_activity_logs a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN client_services s ON s.id = a.service_id
      WHERE a.client_id = $1 AND a.workspace_id = $2 ORDER BY a.id DESC`,
    [clientId, ws.id], p);
  return { items: rows.map((a) => ({ id: a.id, action: a.action, details: a.details, actor: a.actor, serviceName: a.service_name, createdAt: a.created_at })), meta };
}
