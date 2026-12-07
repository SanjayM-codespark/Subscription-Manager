/** Starting points from the scope's industry presets. Prices are left empty on purpose; everything stays editable. */
const text = (label, required = false) => ({ label, type: 'text', options: [], required });
const of = (type, label, required = false) => ({ label, type, options: [], required });

// renewal / payment: days before (-) or after (+) the expiry or due date. No payment list = the company's usual one.
const RENT_DUE = [-3, 0, 3, 7];
const task = (name, kind, everyMonths, offsetDays, checklist = []) => ({ name, kind, everyMonths, offsetDays, checklist });

export const PRESETS = [
  {
    key: 'rental', label: 'Property rental', name: 'Unit Rental', code: 'RENT', billingCycle: 'monthly', termMonths: '12',
    fields: [text('Property', true), text('Unit', true), of('number', 'Deposit', true), of('checkbox', 'Utilities included'), of('number', 'Rent due day', true)],
    documents: ['Tenancy agreement', 'Stamping', 'Deposit receipt', 'Inventory list'],
    renewal: [-90, -60, -30, -7], payment: RENT_DUE, tasks: [],
  },
  {
    key: 'tuition', label: 'Tuition centre', name: 'Tuition Class', code: 'TUITION', billingCycle: 'monthly', termMonths: '12',
    fields: [text('Student name', true), text('Level'), text('Class'), text('Subjects', true), text('Schedule'), of('number', 'Sibling discount')],
    documents: ['Enrolment form', 'Parent consent'],
    renewal: [-14], payment: RENT_DUE, tasks: [],
  },
  {
    key: 'secretarial', label: 'Company secretarial', name: 'Secretarial Retainer', code: 'COSEC', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Company registration no.', true), of('date', 'Incorporation date'), text('Financial year end'), of('number', 'Directors count')],
    documents: ['Engagement letter', 'Company documents'],
    renewal: [-60, -30, -14, -7, 0, 7, 14], tasks: [],
  },
  {
    key: 'lift', label: 'AC and lift maintenance', name: 'Lift Maintenance', code: 'LIFT', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Site', true), text('Equipment type', true), text('Serial numbers'), text('Visit frequency'), of('date', 'Certificate expiry')],
    documents: ['Service contract', 'Equipment list', 'Inspection certificates', 'Service reports'],
    renewal: [-60, -30, -14, -7], tasks: [task('Maintenance visit', 'visit', 1, 7)],
  },
  {
    key: 'tax', label: 'Tax, audit and compliance', name: 'Tax and Audit Engagement', code: 'TAX', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Financial year end', true), text('Entity type'), text('Engagement type'), text('Filing deadlines')],
    documents: ['Engagement letter', 'Prior-year accounts', 'Document checklist'],
    renewal: [-60, -30], tasks: [task('Collect documents', 'compliance', null, 0, ['Prior-year accounts', 'Bank statements', 'Sales records'])],
  },
  {
    key: 'amc', label: 'Computer and hardware AMC', name: 'Computer AMC', code: 'AMC', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Asset list', true), text('Site', true), text('Coverage'), text('Response time'), of('number', 'Visits per year')],
    documents: ['AMC agreement', 'Asset list', 'Service reports'],
    renewal: [-60, -30, -15, -7, -1], tasks: [task('Maintenance visit', 'visit', 3, 14)],
  },
];
