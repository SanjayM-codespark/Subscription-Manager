import { http, opHttp, unwrap, unwrapPage } from './client.js';

const clean = (params = {}) => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v != null));
const ws = (id) => `/workspaces/${id}`;

export const auth = {
  register: (b) => http.post('/auth/register', b).then(unwrap),
  login: (b) => http.post('/auth/login', b).then(unwrap),
  verifyOtp: (b) => http.post('/auth/login/verify-otp', b).then(unwrap),
  resendOtp: (b) => http.post('/auth/login/resend-otp', b).then(unwrap),
  logout: () => http.post('/auth/logout').then(unwrap),
  me: () => http.get('/auth/me').then(unwrap),
  verifyEmail: (token) => http.post('/auth/verify-email', { token }).then(unwrap),
  invitationPreview: (token) => http.get('/auth/invitation-preview', { params: { token } }).then(unwrap),
  resendVerification: () => http.post('/auth/resend-verification').then(unwrap),
  resendVerificationByEmail: (email) => http.post('/auth/resend-verification-email', { email }).then(unwrap),
  forgot: (email) => http.post('/auth/forgot-password', { email }).then(unwrap),
  reset: (token, password) => http.post('/auth/reset-password', { token, password }).then(unwrap),
  changePassword: (b) => http.post('/auth/change-password', b).then(unwrap),
  updateProfile: (b) => http.patch('/auth/profile', b).then(unwrap),
  sessions: () => http.get('/auth/sessions').then(unwrap),
  revokeSession: (id) => http.delete(`/auth/sessions/${id}`).then(unwrap),
  deactivate: (password) => http.post('/auth/deactivate', { password }).then(unwrap),
};

export const workspaces = {
  list: () => http.get('/workspaces').then(unwrap),
  create: (b) => http.post('/workspaces', b).then(unwrap),
  update: (id, b) => http.patch(ws(id), b).then(unwrap),
  archive: (id) => http.delete(ws(id)).then(unwrap),
  transfer: (id, userId) => http.post(`${ws(id)}/transfer-ownership`, { userId }).then(unwrap),
  members: (id, p) => http.get(`${ws(id)}/members`, { params: clean(p) }).then(p ? unwrapPage : unwrap),
  setRole: (id, userId, role) => http.patch(`${ws(id)}/members/${userId}`, { role }).then(unwrap),
  removeMember: (id, userId, reassignTo) => http.delete(`${ws(id)}/members/${userId}`, { params: clean({ reassignTo }) }).then(unwrap),
  leave: (id) => http.post(`${ws(id)}/leave`).then(unwrap),
  invitations: (id, p) => http.get(`${ws(id)}/invitations`, { params: clean(p) }).then(p ? unwrapPage : unwrap),
  invite: (id, b) => http.post(`${ws(id)}/invitations`, b).then(unwrap),
  revokeInvite: (id, inv) => http.delete(`${ws(id)}/invitations/${inv}`).then(unwrap),
  acceptInvite: (token) => http.post('/workspaces/invitations/accept', { token }).then(unwrap),
  myInvitations: () => http.get('/workspaces/invitations/mine').then(unwrap),
  acceptMyInvite: (id) => http.post(`/workspaces/invitations/${id}/accept`).then(unwrap),
  entitlements: (id) => http.get(`${ws(id)}/entitlements`).then(unwrap),
  auditLogs: (id, p) => http.get(`${ws(id)}/audit-logs`, { params: clean(p) }).then(unwrapPage),
};

export const categories = {
  list: (id, p) => http.get(`${ws(id)}/categories`, { params: clean(p) }).then(p ? unwrapPage : unwrap),
  create: (id, b) => http.post(`${ws(id)}/categories`, b).then(unwrap),
  update: (id, cid, b) => http.patch(`${ws(id)}/categories/${cid}`, b).then(unwrap),
  remove: (id, cid) => http.delete(`${ws(id)}/categories/${cid}`).then(unwrap),
};

export const renewals = {
  list: (id, p) => http.get(`${ws(id)}/renewals`, { params: clean(p) }).then(unwrapPage),
  get: (id, rid) => http.get(`${ws(id)}/renewals/${rid}`).then(unwrap),
  create: (id, b) => http.post(`${ws(id)}/renewals`, b).then(unwrap),
  update: (id, rid, b) => http.patch(`${ws(id)}/renewals/${rid}`, b).then(unwrap),
  cancel: (id, rid) => http.post(`${ws(id)}/renewals/${rid}/cancel`).then(unwrap),
  archive: (id, rid) => http.post(`${ws(id)}/renewals/${rid}/archive`).then(unwrap),
  complete: (id, rid, b) => http.post(`${ws(id)}/renewals/${rid}/complete`, b).then(unwrap),
  periods: (id, rid) => http.get(`${ws(id)}/renewals/${rid}/periods`).then(unwrap),
  payments: (id, rid) => http.get(`${ws(id)}/renewals/${rid}/payments`).then(unwrap),
  recordPayment: (id, rid, b) => http.post(`${ws(id)}/renewals/${rid}/payments`, b).then(unwrap),
  bulk: (id, b) => http.post(`${ws(id)}/renewals/bulk`, b).then(unwrap),
};

export const payments = {
  list: (id, p) => http.get(`${ws(id)}/payments`, { params: clean(p) }).then((r) => ({ ...r.data.data, meta: r.data.meta })),
  correct: (id, pid, b) => http.post(`${ws(id)}/payments/${pid}/correct`, b).then(unwrap),
  uploadReceipt: (id, pid, file) => http.put(`${ws(id)}/payments/${pid}/receipt`, file, { headers: { 'Content-Type': file.type } }).then(unwrap),
  receiptBlob: (id, pid) => http.get(`${ws(id)}/payments/${pid}/receipt`, { responseType: 'blob' }).then((r) => r.data),
};

export const reminders = {
  rules: (id) => http.get(`${ws(id)}/reminder-rules`).then(unwrap),
  saveRules: (id, b) => http.put(`${ws(id)}/reminder-rules`, b).then(unwrap),
  prefs: (id) => http.get(`${ws(id)}/notification-preferences`).then(unwrap),
  savePrefs: (id, b) => http.put(`${ws(id)}/notification-preferences`, b).then(unwrap),
  test: (id, renewalId) => http.post(`${ws(id)}/notifications/test`, renewalId ? { renewalId } : {}).then(unwrap),
  deliveries: (id, p) => http.get(`${ws(id)}/notifications/deliveries`, { params: clean(p) }).then(unwrapPage),
};

export const notifications = {
  list: (p) => http.get('/notifications', { params: clean(p) }).then((r) => ({ ...r.data.data, meta: r.data.meta })),
  read: (id) => http.post(`/notifications/${id}/read`).then(unwrap),
  readAll: () => http.post('/notifications/read-all').then(unwrap),
  alerts: (after) => http.get('/notifications/alerts', { params: clean({ after }) }).then(unwrap),
};

export const devices = {
  list: (p) => http.get('/devices', { params: clean(p) }).then(p ? unwrapPage : unwrap),
  register: (platform, token) => http.post('/devices', { platform, token }).then(unwrap),
  remove: (id) => http.delete(`/devices/${id}`).then(unwrap),
};

export const reports = {
  dashboard: (id) => http.get(`${ws(id)}/dashboard`).then(unwrap),
  catalog: (id) => http.get(`${ws(id)}/reports`).then(unwrap),
  run: (id, type, p) => http.get(`${ws(id)}/reports/${type}`, { params: clean(p) }).then(unwrap),
  csv: (id, type, p) => http.get(`${ws(id)}/reports/${type}`, { params: clean({ ...p, format: 'csv' }), responseType: 'blob' }).then((r) => r.data),
};

/** Client-based renewal management (company workspaces): our clients, the services we sold them, and their renewals. */
const page = (r) => ({ ...r.data.data, meta: r.data.meta });
export const business = {
  dashboard: (id, p) => http.get(`${ws(id)}/client-dashboard`, { params: clean(p) }).then(unwrap),
  clients: {
    list: (id, p) => http.get(`${ws(id)}/clients`, { params: clean(p) }).then(unwrapPage),
    options: (id) => http.get(`${ws(id)}/clients/options`).then(unwrap),
    get: (id, cid) => http.get(`${ws(id)}/clients/${cid}`).then(unwrap),
    create: (id, b) => http.post(`${ws(id)}/clients`, b).then(unwrap),
    update: (id, cid, b) => http.patch(`${ws(id)}/clients/${cid}`, b).then(unwrap),
    contacts: (id, cid) => http.get(`${ws(id)}/clients/${cid}/contacts`).then(unwrap),
    addContact: (id, cid, b) => http.post(`${ws(id)}/clients/${cid}/contacts`, b).then(unwrap),
    updateContact: (id, cid, kid, b) => http.patch(`${ws(id)}/clients/${cid}/contacts/${kid}`, b).then(unwrap),
    removeContact: (id, cid, kid) => http.delete(`${ws(id)}/clients/${cid}/contacts/${kid}`).then(unwrap),
    savePrefs: (id, cid, b) => http.put(`${ws(id)}/clients/${cid}/notification-preferences`, b).then(unwrap),
    activity: (id, cid, p) => http.get(`${ws(id)}/clients/${cid}/activity`, { params: clean(p) }).then(unwrapPage),
  },
  services: {
    list: (id, p) => http.get(`${ws(id)}/client-services`, { params: clean(p) }).then(unwrapPage),
    calendar: (id, month) => http.get(`${ws(id)}/client-services/calendar`, { params: { month } }).then(unwrap),
    get: (id, sid) => http.get(`${ws(id)}/client-services/${sid}`).then(unwrap),
    create: (id, b) => http.post(`${ws(id)}/client-services`, b).then(unwrap),
    update: (id, sid, b) => http.patch(`${ws(id)}/client-services/${sid}`, b).then(unwrap),
    cancel: (id, sid) => http.post(`${ws(id)}/client-services/${sid}/cancel`).then(unwrap),
    reactivate: (id, sid) => http.post(`${ws(id)}/client-services/${sid}/reactivate`).then(unwrap),
    setPending: (id, sid, pending) => http.post(`${ws(id)}/client-services/${sid}/renewal-pending`, { pending }).then(unwrap),
    renew: (id, sid, b) => http.post(`${ws(id)}/client-services/${sid}/renew`, b).then(unwrap),
    history: (id, sid) => http.get(`${ws(id)}/client-services/${sid}/history`).then(unwrap),
    reference: (id, sid) => http.get(`${ws(id)}/client-services/${sid}/reference`).then(unwrap),
    sendReminder: (id, sid, audience) => http.post(`${ws(id)}/client-services/${sid}/send-reminder`, { audience }).then(unwrap),
  },
  terms: {
    list: (id, p) => http.get(`${ws(id)}/service-renewals`, { params: clean(p) }).then(unwrapPage),
    pay: (id, tid, b) => http.post(`${ws(id)}/service-renewals/${tid}/payments`, b).then(unwrap),
  },
  payments: {
    list: (id, p) => http.get(`${ws(id)}/renewal-payments`, { params: clean(p) }).then(page),
    update: (id, pid, b) => http.patch(`${ws(id)}/renewal-payments/${pid}`, b).then(unwrap),
  },
  subscriptions: {
    bulk: (id, b) => http.post(`${ws(id)}/client-subscriptions/bulk`, b).then(unwrap),
    bulkExport: (id, ids) => http.post(`${ws(id)}/client-subscriptions/bulk/export`, { ids }, { responseType: 'blob' }).then((r) => r.data),
    renew: (id, sid, b) => http.post(`${ws(id)}/client-subscriptions/${sid}/renew`, b).then(unwrap),
    suspend: (id, sid, b) => http.post(`${ws(id)}/client-subscriptions/${sid}/suspend`, b).then(unwrap),
    resume: (id, sid, b) => http.post(`${ws(id)}/client-subscriptions/${sid}/resume`, b).then(unwrap),
    list: (id, p) => http.get(`${ws(id)}/client-subscriptions`, { params: clean(p) }).then(unwrapPage),
    get: (id, sid) => http.get(`${ws(id)}/client-subscriptions/${sid}`).then(unwrap),
    create: (id, b) => http.post(`${ws(id)}/client-subscriptions`, b).then(unwrap),
    update: (id, sid, b) => http.put(`${ws(id)}/client-subscriptions/${sid}`, b).then(unwrap),
    schedule: (id, sid) => http.get(`${ws(id)}/client-subscriptions/${sid}/schedule`).then(unwrap),
    activate: (id, sid) => http.post(`${ws(id)}/client-subscriptions/${sid}/activate`).then(unwrap),
    cancel: (id, sid, b) => http.post(`${ws(id)}/client-subscriptions/${sid}/cancel`, b).then(unwrap),
  },
  catalogue: {
    options: (id) => http.get(`${ws(id)}/catalogue-services/options`).then(unwrap),
    list: (id, p) => http.get(`${ws(id)}/catalogue-services`, { params: clean(p) }).then(unwrapPage),
    get: (id, sid) => http.get(`${ws(id)}/catalogue-services/${sid}`).then(unwrap),
    create: (id, b) => http.post(`${ws(id)}/catalogue-services`, b).then(unwrap),
    update: (id, sid, b) => http.put(`${ws(id)}/catalogue-services/${sid}`, b).then(unwrap),
    setActive: (id, sid, isActive) => http.patch(`${ws(id)}/catalogue-services/${sid}/status`, { isActive }).then(unwrap),
  },
  categories: {
    list: (id, includeInactive) => http.get(`${ws(id)}/service-categories`, { params: includeInactive ? { includeInactive: 'true' } : {} }).then(unwrap),
    create: (id, name) => http.post(`${ws(id)}/service-categories`, { name }).then(unwrap),
    update: (id, cid, b) => http.patch(`${ws(id)}/service-categories/${cid}`, b).then(unwrap),
    remove: (id, cid) => http.delete(`${ws(id)}/service-categories/${cid}`).then(unwrap),
  },
  notifications: {
    list: (id, p) => http.get(`${ws(id)}/client-notifications`, { params: clean(p) }).then(unwrapPage),
    retry: (id, nid) => http.post(`${ws(id)}/client-notifications/${nid}/retry`).then(unwrap),
  },
  settings: {
    get: (id) => http.get(`${ws(id)}/client-settings`).then(unwrap),
    save: (id, b) => http.put(`${ws(id)}/client-settings`, b).then(unwrap),
  },
  reports: {
    catalog: (id) => http.get(`${ws(id)}/client-reports`).then(unwrap),
    run: (id, type, p) => http.get(`${ws(id)}/client-reports/${type}`, { params: clean(p) }).then(unwrap),
    csv: (id, type, p) => http.get(`${ws(id)}/client-reports/${type}`, { params: clean({ ...p, format: 'csv' }), responseType: 'blob' }).then((r) => r.data),
  },
};

/** Invoice Management (company workspaces): invoices for client renewals, their PDFs, emails and payments. */
export const dailyDigest = {
  get: (id) => http.get(`${ws(id)}/daily-digest`).then(unwrap),
  save: (id, b) => http.put(`${ws(id)}/daily-digest`, b).then(unwrap),
  sendToMe: (id) => http.post(`${ws(id)}/daily-digest/send-to-me`).then(unwrap),
};

export const clientMessages = {
  get: (id) => http.get(`${ws(id)}/client-messages`).then(unwrap),
  save: (id, b) => http.put(`${ws(id)}/client-messages`, b).then(unwrap),
};

export const workCalendar = {
  get: (id) => http.get(`${ws(id)}/work-calendar`).then(unwrap),
  saveWeek: (id, workingDays) => http.put(`${ws(id)}/work-calendar`, { workingDays }).then(unwrap),
  addHoliday: (id, b) => http.post(`${ws(id)}/work-calendar/holidays`, b).then(unwrap),
  removeHoliday: (id, hid) => http.delete(`${ws(id)}/work-calendar/holidays/${hid}`).then(unwrap),
};

const subRem = (id) => `${ws(id)}/subscription-reminders`;
export const subscriptionReminders = {
  overview: (id) => http.get(subRem(id)).then(unwrap),
  saveSettings: (id, b) => http.put(`${subRem(id)}/settings`, b).then(unwrap),
  createRule: (id, b) => http.post(`${subRem(id)}/rules`, b).then(unwrap),
  updateRule: (id, rid, b) => http.put(`${subRem(id)}/rules/${rid}`, b).then(unwrap),
  deleteRule: (id, rid) => http.delete(`${subRem(id)}/rules/${rid}`).then(unwrap),
  assignService: (id, sid, b) => http.put(`${subRem(id)}/services/${sid}`, b).then(unwrap),
  templates: (id) => http.get(`${subRem(id)}/templates`).then(unwrap),
  saveTemplate: (id, code, b) => http.put(`${subRem(id)}/templates/${code}`, b).then(unwrap),
  resetTemplate: (id, code) => http.delete(`${subRem(id)}/templates/${code}`).then(unwrap),
  preview: (id, code, b) => http.post(`${subRem(id)}/templates/${code}/preview`, b).then(unwrap),
  sendTest: (id, code, b) => http.post(`${subRem(id)}/templates/${code}/test`, b).then(unwrap),
  sendNow: (id, b) => http.post(`${subRem(id)}/send`, b).then(unwrap),
  log: (id, p) => http.get(`${subRem(id)}/log`, { params: clean(p) }).then(unwrapPage),
  forSubscription: (id, sid) => http.get(`${subRem(id)}/subscriptions/${sid}`).then(unwrap),
  assign: (id, sid, b) => http.put(`${subRem(id)}/subscriptions/${sid}`, b).then(unwrap),
  skip: (id, sid, b) => http.put(`${subRem(id)}/subscriptions/${sid}/skip`, b).then(unwrap),
};

const docs = (id) => `${ws(id)}/client-documents`;
const asFile = { headers: { 'Content-Type': 'application/octet-stream' } };
export const clientDocuments = {
  list: (id, p) => http.get(docs(id), { params: clean(p) }).then(unwrap),
  get: (id, did) => http.get(`${docs(id)}/${did}`).then(unwrap),
  upload: (id, p, file) => http.post(docs(id), file, { params: clean({ ...p, fileName: file.name }), ...asFile }).then(unwrap),
  replace: (id, did, file) => http.put(`${docs(id)}/${did}/file`, file, { params: { fileName: file.name }, ...asFile }).then(unwrap),
  update: (id, did, b) => http.put(`${docs(id)}/${did}`, b).then(unwrap),
  remove: (id, did) => http.delete(`${docs(id)}/${did}`).then(unwrap),
  blob: (id, did, version) => http.get(`${docs(id)}/${did}/file`, { params: clean({ version }), responseType: 'blob' }).then((r) => r.data),
  /** Same-origin address for the preview frame (the session cookie authenticates it). */
  previewUrl: (id, did) => `${http.defaults.baseURL}${docs(id)}/${did}/file?disposition=inline`,
  checklist: (id, subscriptionId) => http.get(`${docs(id)}/checklist/${subscriptionId}`).then(unwrap),
  email: (id, b) => http.post(`${docs(id)}/email`, b).then(unwrap),
};

export const subscriptionDashboard = {
  get: (id) => http.get(`${ws(id)}/subscription-dashboard`).then(unwrap),
};

const flowReports = (id) => `${ws(id)}/subscription-reports`;
export const subscriptionReports = {
  catalog: (id) => http.get(flowReports(id)).then(unwrap),
  run: (id, key, p) => http.get(`${flowReports(id)}/${key}`, { params: clean(p) }).then(unwrap),
  file: (id, key, p) => http.get(`${flowReports(id)}/${key}`, { params: clean(p), responseType: 'blob' }).then((r) => r.data),
};

const imports = (id) => `${ws(id)}/client-import`;
export const clientImport = {
  send: (id, file, p) => http.post(imports(id), file, { params: clean({ ...p, fileName: file.name }), headers: { 'Content-Type': 'application/octet-stream' } }).then(unwrap),
  template: (id) => http.get(`${imports(id)}/template`, { responseType: 'blob' }).then((r) => r.data),
  export: (id) => http.get(`${imports(id)}/export`, { responseType: 'blob' }).then((r) => r.data),
  sendSubscriptions: (id, file, p) => http.post(`${imports(id)}/subscriptions`, file, { params: clean({ ...p, fileName: file.name }), headers: { 'Content-Type': 'application/octet-stream' } }).then(unwrap),
  subscriptionTemplate: (id) => http.get(`${imports(id)}/subscriptions/template`, { responseType: 'blob' }).then((r) => r.data),
};

const tasksBase = (id) => `${ws(id)}/service-tasks`;
export const serviceTasks = {
  list: (id, p) => http.get(tasksBase(id), { params: clean(p) }).then(unwrap),
  create: (id, b) => http.post(tasksBase(id), b).then(unwrap),
  update: (id, tid, b) => http.patch(`${tasksBase(id)}/${tid}`, b).then(unwrap),
  generate: (id, subscriptionId) => http.post(`${tasksBase(id)}/generate`, { subscriptionId }).then(unwrap),
  schedule: (id, sid) => http.get(`${ws(id)}/catalogue-services/${sid}/task-schedule`).then(unwrap),
  saveSchedule: (id, sid, items) => http.put(`${ws(id)}/catalogue-services/${sid}/task-schedule`, { items }).then(unwrap),
};

const deps = (id, cid) => `${ws(id)}/clients/${cid}/dependents`;
export const clientDependents = {
  list: (id, cid) => http.get(deps(id, cid)).then(unwrap),
  add: (id, cid, b) => http.post(deps(id, cid), b).then(unwrap),
  update: (id, cid, did, b) => http.put(`${deps(id, cid)}/${did}`, b).then(unwrap),
  remove: (id, cid, did) => http.delete(`${deps(id, cid)}/${did}`).then(unwrap),
};

export const clientFields = {
  get: (id) => http.get(`${ws(id)}/client-fields`).then(unwrap),
  save: (id, fields) => http.put(`${ws(id)}/client-fields`, { fields }).then(unwrap),
};

const quotes = (id, sid) => `${ws(id)}/client-subscriptions/${sid}/quotations`;
export const quotations = {
  list: (id, sid) => http.get(quotes(id, sid)).then(unwrap),
  create: (id, sid, b) => http.post(quotes(id, sid), b).then(unwrap),
  pdf: (id, sid, qid) => http.get(`${quotes(id, sid)}/${qid}/pdf`, { responseType: 'blob' }).then((r) => r.data),
  send: (id, sid, qid) => http.post(`${quotes(id, sid)}/${qid}/send`, {}).then(unwrap),
  decide: (id, sid, qid, status) => http.post(`${quotes(id, sid)}/${qid}/decision`, { status }).then(unwrap),
};

const asClient = (token) => ({ headers: { 'X-Portal-Token': token } });
export const portal = {
  overview: (token) => http.get('/portal', asClient(token)).then(unwrap),
  file: (token, kind, id) => http.get(`/portal/${kind}/${id}/${kind === 'documents' ? 'file' : 'pdf'}`, { ...asClient(token), responseType: 'blob' }).then((r) => r.data),
  pay: (token, id) => http.post(`/portal/invoices/${id}/pay`, {}, asClient(token)).then(unwrap),
  verify: (token, proof) => http.post('/portal/payments/verify', proof, asClient(token)).then(unwrap),
  answer: (token, id, status) => http.post(`/portal/quotations/${id}/decision`, { status }, asClient(token)).then(unwrap),
};
export const onlinePayments = {
  settings: (id) => http.get(`${ws(id)}/online-payments`).then(unwrap),
  save: (id, b) => http.put(`${ws(id)}/online-payments`, b).then(unwrap),
  test: (id) => http.post(`${ws(id)}/online-payments/test`, {}).then(unwrap),
};
const portalOf = (id, cid) => `${ws(id)}/clients/${cid}/portal`;
export const portalAccess = {
  status: (id, cid) => http.get(portalOf(id, cid)).then(unwrap),
  send: (id, cid) => http.post(`${portalOf(id, cid)}/send`, {}).then(unwrap),
  revoke: (id, cid) => http.delete(portalOf(id, cid)).then(unwrap),
  share: (id, cid, docId, visible) => http.put(`${portalOf(id, cid)}/documents/${docId}`, { visible }).then(unwrap),
};

export const clientMoney = {
  statementPdf: (id, cid, p) => http.get(`${ws(id)}/client-statements/${cid}`, { params: clean({ ...p, format: 'pdf' }), responseType: 'blob' }).then((r) => r.data),
  sendStatement: (id, cid, b) => http.post(`${ws(id)}/client-statements/${cid}/send`, clean(b)).then(unwrap),
  deposits: (id, clientId) => http.get(`${ws(id)}/client-deposits`, { params: { clientId } }).then(unwrap),
  addDeposit: (id, b) => http.post(`${ws(id)}/client-deposits`, b).then(unwrap),
  removeDeposit: (id, did) => http.delete(`${ws(id)}/client-deposits/${did}`).then(unwrap),
  moveDeposit: (id, did, b) => http.post(`${ws(id)}/client-deposits/${did}/movements`, b).then(unwrap),
};

export const clientPayments = {
  list: (id, p) => http.get(`${ws(id)}/client-payments`, { params: clean(p) }).then(unwrapPage),
  open: (id, clientId) => http.get(`${ws(id)}/client-payments/open`, { params: { clientId } }).then(unwrap),
  receive: (id, b) => http.post(`${ws(id)}/client-payments`, b).then(unwrap),
  receiptBlob: (id, pid) => http.get(`${ws(id)}/client-payments/${pid}/receipt`, { params: { disposition: 'attachment' }, responseType: 'blob' }).then((r) => r.data),
  sendReceipt: (id, pid) => http.post(`${ws(id)}/client-payments/${pid}/send`).then(unwrap),
  uploadSlip: (id, pid, file) => http.put(`${ws(id)}/client-payments/${pid}/attachment`, file, { headers: { 'Content-Type': file.type } }).then(unwrap),
  slipBlob: (id, pid) => http.get(`${ws(id)}/client-payments/${pid}/attachment`, { responseType: 'blob' }).then((r) => r.data),
  applyCredit: (id, invoiceId) => http.post(`${ws(id)}/invoices/${invoiceId}/apply-credit`).then(unwrap),
};

export const invoices = {
  list: (id, p) => http.get(`${ws(id)}/invoices`, { params: clean(p) }).then(page),
  get: (id, iid) => http.get(`${ws(id)}/invoices/${iid}`).then(unwrap),
  billableTerms: (id, clientId) => http.get(`${ws(id)}/invoices/billable-terms`, { params: { clientId } }).then(unwrap),
  create: (id, b) => http.post(`${ws(id)}/invoices`, b).then(unwrap),
  fromBillingRow: (id, rowId, issue = false) => http.post(`${ws(id)}/billing-schedules/${rowId}/invoice`, { issue }).then(unwrap),
  fromTerm: (id, termId, issue = false) => http.post(`${ws(id)}/service-renewals/${termId}/invoice`, { issue }).then(unwrap),
  update: (id, iid, b) => http.patch(`${ws(id)}/invoices/${iid}`, b).then(unwrap),
  issue: (id, iid) => http.post(`${ws(id)}/invoices/${iid}/issue`).then(unwrap),
  cancel: (id, iid, reason) => http.post(`${ws(id)}/invoices/${iid}/cancel`, { reason }).then(unwrap),
  send: (id, iid, recipients) => http.post(`${ws(id)}/invoices/${iid}/send`, recipients?.length ? { recipients } : {}).then(unwrap),
  pay: (id, iid, b) => http.post(`${ws(id)}/invoices/${iid}/payments`, b).then(unwrap),
  uploadProof: (id, iid, pid, file) => http.put(`${ws(id)}/invoices/${iid}/payments/${pid}/attachment`, file, { headers: { 'Content-Type': file.type } }).then(unwrap),
  proofBlob: (id, iid, pid) => http.get(`${ws(id)}/invoices/${iid}/payments/${pid}/attachment`, { responseType: 'blob' }).then((r) => r.data),
  pdfBlob: (id, iid) => http.get(`${ws(id)}/invoices/${iid}/pdf`, { params: { disposition: 'attachment' }, responseType: 'blob' }).then((r) => r.data),
  /** Same-origin address of the PDF, for the preview frame (the session cookie authenticates it). */
  pdfUrl: (id, iid) => `${http.defaults.baseURL}${ws(id)}/invoices/${iid}/pdf?disposition=inline`,
  settings: (id) => http.get(`${ws(id)}/invoice-settings`).then(unwrap),
  saveSettings: (id, b) => http.put(`${ws(id)}/invoice-settings`, b).then(unwrap),
  uploadImage: (id, kind, file) => http.put(`${ws(id)}/invoice-settings/${kind}`, file, { headers: { 'Content-Type': file.type } }).then(unwrap),
  removeImage: (id, kind) => http.delete(`${ws(id)}/invoice-settings/${kind}`).then(unwrap),
  imageUrl: (id, kind, v) => `${http.defaults.baseURL}${ws(id)}/invoice-settings/${kind}?v=${encodeURIComponent(v ?? '')}`,
};

/** Pricing, sign-up checkout and the signed-in customer's subscription. Prices always come from the server. */
export const billing = {
  pricing: (country) => http.get('/public/pricing', { params: clean({ country }) }).then(unwrap),
  markets: () => http.get('/public/markets').then(unwrap),
  registerPending: (b) => http.post('/auth/register-pending', b).then(unwrap),
  registerTrial: (b) => http.post('/auth/register-trial', b).then(unwrap),
  requote: (b) => http.post('/payments/requote', b).then(unwrap),
  createOrder: (b) => http.post('/payments/create-order', b).then(unwrap),
  verify: (b) => http.post('/payments/verify', b).then(unwrap),
  status: (b) => http.post('/payments/status', b).then(unwrap),
};

export const subscription = {
  me: () => http.get('/subscriptions/me').then(unwrap),
  history: (p) => http.get('/subscriptions/me/history', { params: clean(p) }).then(unwrapPage),
  payments: (p) => http.get('/payments/me', { params: clean(p) }).then(unwrapPage),
  checkout: (b) => http.post('/subscriptions/me/checkout', b).then(unwrap),
  verify: (b) => http.post('/subscriptions/me/verify', b).then(unwrap),
  cancel: () => http.post('/subscriptions/me/cancel').then(unwrap),
  resume: () => http.post('/subscriptions/me/resume').then(unwrap),
  readNotices: () => http.post('/subscriptions/me/notices/read').then(unwrap),
};

export const operatorAuth = {
  login: (creds) => opHttp.post('/auth/login', creds).then(unwrap),
  me: () => opHttp.get('/auth/me').then(unwrap),
  logout: () => opHttp.post('/auth/logout').then(unwrap),
  changePassword: (body) => opHttp.post('/auth/change-password', body).then(unwrap),
};

export const onboarding = {
  steps: () => http.get('/onboarding').then(unwrap),
};

export const publicContent = {
  legal: (slug) => http.get(`/public/legal/${slug}`).then(unwrap),
};

export const platform = {
  reminderEmails: () => opHttp.get('/reminder-emails').then(unwrap),
  saveReminderEmails: (b) => opHttp.put('/reminder-emails', b).then(unwrap),
  resetReminderEmails: () => opHttp.delete('/reminder-emails').then(unwrap),
  previewReminderEmail: (b) => opHttp.post('/reminder-emails/preview', b).then(unwrap),
  onboarding: () => opHttp.get('/onboarding').then(unwrap),
  saveOnboarding: (b) => opHttp.put('/onboarding', b).then(unwrap),
  resetOnboarding: () => opHttp.delete('/onboarding').then(unwrap),
  legalPages: () => opHttp.get('/legal').then(unwrap),
  saveLegal: (slug, b) => opHttp.put(`/legal/${slug}`, b).then(unwrap),
  stats: () => opHttp.get('/stats').then(unwrap),
  users: (p) => opHttp.get('/users', { params: clean(p) }).then(unwrapPage),
  setUserStatus: (id, status) => opHttp.patch(`/users/${id}/status`, { status }).then(unwrap),
  workspaces: (p) => opHttp.get('/workspaces', { params: clean(p) }).then(unwrapPage),
  setWorkspaceStatus: (id, status, reason) => opHttp.patch(`/workspaces/${id}/status`, { status, reason }).then(unwrap),
  notifications: (p) => opHttp.get('/notifications', { params: clean(p) }).then(unwrapPage),
  audit: (p) => opHttp.get('/audit', { params: clean(p) }).then(unwrapPage),
  config: () => opHttp.get('/config').then(unwrap),
  addCategory: (name) => opHttp.post('/config/categories', { name }).then(unwrap),
  setCategoryActive: (id, isActive) => opHttp.patch(`/config/categories/${id}`, { isActive }).then(unwrap),
  saveReminderDays: (days) => opHttp.put('/config/reminder-days', { days }).then(unwrap),
  razorpay: () => opHttp.get('/config/razorpay').then(unwrap),
  saveRazorpay: (b) => opHttp.put('/config/razorpay', b).then(unwrap),
  removeRazorpay: () => opHttp.delete('/config/razorpay').then(unwrap),
  testRazorpay: () => opHttp.post('/config/razorpay/test').then(unwrap),
  appConfig: () => opHttp.get('/config/app').then(unwrap),
  saveAppConfig: (values) => opHttp.put('/config/app', { values }).then(unwrap),
  testSmtp: () => opHttp.post('/config/app/test-smtp').then(unwrap),
  saveEmailLogo: (b) => opHttp.put('/config/app/logo', b).then(unwrap),
  removeEmailLogo: () => opHttp.delete('/config/app/logo').then(unwrap),
};

/** Platform admin: plans, country pricing, subscriptions, transactions, webhooks, settings. */
export const platformBilling = {
  overview: () => opHttp.get('/billing/overview').then(unwrap),
  catalog: () => opHttp.get('/billing/catalog').then(unwrap),
  plans: (p) => opHttp.get('/billing/plans', { params: clean(p) }).then(unwrapPage),
  plan: (id) => opHttp.get(`/billing/plans/${id}`).then(unwrap),
  countries: () => opHttp.get('/billing/countries').then(unwrap),
  createPlan: (b) => opHttp.post('/billing/plans', b).then(unwrap),
  updatePlan: (id, b) => opHttp.patch(`/billing/plans/${id}`, b).then(unwrap),
  deletePlan: (id) => opHttp.delete(`/billing/plans/${id}`).then(unwrap),
  subscriptions: (p) => opHttp.get('/billing/subscriptions', { params: clean(p) }).then(unwrapPage),
  subscription: (id) => opHttp.get(`/billing/subscriptions/${id}`).then(unwrap),
  trialSummary: () => opHttp.get('/billing/trials/summary').then(unwrap),
  trials: (p) => opHttp.get('/billing/trials', { params: clean(p) }).then(unwrapPage),
  extendTrial: (id, b) => opHttp.post(`/billing/subscriptions/${id}/trial/extend`, b).then(unwrap),
  holdTrial: (id, b) => opHttp.post(`/billing/subscriptions/${id}/trial/hold`, b).then(unwrap),
  retryTrialNotifications: (id) => opHttp.post(`/billing/subscriptions/${id}/trial/retry-notifications`).then(unwrap),
  transactions: (p) => opHttp.get('/billing/transactions', { params: clean(p) }).then(unwrapPage),
  transaction: (id) => opHttp.get(`/billing/transactions/${id}`).then(unwrap),
  exportTransactions: (p) => opHttp.get('/billing/transactions/export.csv', { params: clean(p), responseType: 'blob' }).then((r) => r.data),
  webhooks: (p) => opHttp.get('/billing/webhooks', { params: clean(p) }).then(unwrapPage),
  webhook: (id) => opHttp.get(`/billing/webhooks/${id}`).then(unwrap),
  settings: () => opHttp.get('/billing/settings').then(unwrap),
  saveSettings: (b) => opHttp.put('/billing/settings', b).then(unwrap),
};
