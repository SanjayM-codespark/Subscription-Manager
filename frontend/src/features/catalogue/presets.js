/** Starting points from the scope's industry presets. Prices are left empty on purpose; everything stays editable. */
const text = (label, required = false) => ({ label, type: 'text', options: [], required });
const of = (type, label, required = false) => ({ label, type, options: [], required });

export const PRESETS = [
  {
    key: 'rental', label: 'Property rental', name: 'Unit Rental', code: 'RENT', billingCycle: 'monthly', termMonths: '12',
    fields: [text('Property', true), text('Unit', true), of('number', 'Deposit', true), of('checkbox', 'Utilities included'), of('number', 'Rent due day', true)],
    documents: ['Tenancy agreement', 'Stamping', 'Deposit receipt', 'Inventory list'],
  },
  {
    key: 'tuition', label: 'Tuition centre', name: 'Tuition Class', code: 'TUITION', billingCycle: 'monthly', termMonths: '12',
    fields: [text('Student name', true), text('Level'), text('Class'), text('Subjects', true), text('Schedule'), of('number', 'Sibling discount')],
    documents: ['Enrolment form', 'Parent consent'],
  },
  {
    key: 'secretarial', label: 'Company secretarial', name: 'Secretarial Retainer', code: 'COSEC', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Company registration no.', true), of('date', 'Incorporation date'), text('Financial year end'), of('number', 'Directors count')],
    documents: ['Engagement letter', 'Company documents'],
  },
  {
    key: 'lift', label: 'AC and lift maintenance', name: 'Lift Maintenance', code: 'LIFT', billingCycle: 'yearly', termMonths: '12',
    fields: [text('Site', true), text('Equipment type', true), text('Serial numbers'), text('Visit frequency'), of('date', 'Certificate expiry')],
    documents: ['Service contract', 'Equipment list', 'Inspection certificates', 'Service reports'],
  },
];
