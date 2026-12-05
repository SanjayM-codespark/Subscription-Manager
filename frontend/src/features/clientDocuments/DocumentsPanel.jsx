import { useState } from 'react';
import { clientDocuments as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, EmptyState, Field, Modal } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob, formatDate, formatDateTime } from '../../utils/format.js';

export const DOC_TYPES = [['agreement', 'Agreement'], ['quotation', 'Quotation'], ['po', 'Purchase order'], ['certificate', 'Certificate'],
  ['id_copy', 'ID copy'], ['report', 'Report'], ['other', 'Other']];
const typeName = (t) => DOC_TYPES.find(([k]) => k === t)?.[1] ?? t;
const ACCEPT = '.pdf,.docx,.xlsx,.jpg,.jpeg,.png';
const MAX = 20 * 1024 * 1024;
const PREVIEWABLE = ['application/pdf', 'image/png', 'image/jpeg'];
const CHECK = { received: ['Received', 'success'], expired: ['Expired', 'warn'], missing: ['Missing', 'danger'] };
const sizeText = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export const fileProblem = (file) => {
  if (!file) return 'Choose a file';
  if (!/\.(pdf|docx|xlsx|jpe?g|png)$/i.test(file.name)) return 'Choose a PDF, DOCX, XLSX, JPG or PNG file';
  if (file.size > MAX) return 'The file must be 20 MB or smaller';
  return '';
};

/** Documents of a client, or of one subscription (then with the service's required-document checklist). */
export function DocumentsPanel({ clientId, subscriptionId }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const state = useAsync(() => Promise.all([
    api.list(wid, subscriptionId ? { subscriptionId } : { clientId }),
    subscriptionId ? api.checklist(wid, subscriptionId) : [],
  ]).then(([documents, checklist]) => ({ documents, checklist })), [wid, clientId, subscriptionId]);
  const [modal, setModal] = useState(null); // {kind, doc?, checklistName?}
  const [picked, setPicked] = useState([]);
  const write = can('clients.write');
  const admin = can('invoices.manage');
  const run = async (fn) => { try { await fn(); } catch (e) { toast.error(apiError(e).message); } };
  const done = () => { setModal(null); setPicked([]); state.reload(); };
  return (
    <Card icon="attach" title="Documents">
      <Async state={state}>
        {({ documents, checklist }) => (
          <div className="stack">
            {checklist.length > 0 && (
              <div>
                <strong>Required documents</strong>
                <ul className="list">
                  {checklist.map((c) => (
                    <li key={c.name}>
                      <span>{c.name} <Badge tone={CHECK[c.status][1]}>{CHECK[c.status][0]}</Badge></span>
                      {write && c.status !== 'received' && <Button size="sm" variant="secondary" aria-label={`Upload ${c.name}`} onClick={() => setModal({ kind: 'upload', checklistName: c.name })}>Upload</Button>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {write && (
              <div className="row">
                <Button icon="upload" onClick={() => setModal({ kind: 'upload' })}>Upload document</Button>
                {picked.length > 0 && <Button variant="secondary" icon="email" onClick={() => setModal({ kind: 'email' })}>Email {picked.length} to client</Button>}
              </div>
            )}
            <DataTable caption="Documents" rows={documents} showId={false}
              empty={<EmptyState icon="attach" title="No documents yet" text="Agreements, certificates and other files are kept here." />}
              columns={[
                ...(write ? [{ key: 'pick', header: 'Send', render: (d) => <input type="checkbox" aria-label={`Select ${d.title}`} checked={picked.includes(d.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} /> }] : []),
                { key: 't', header: 'Document', render: (d) => <><strong>{d.title}</strong><div className="muted">{typeName(d.type)} · {d.fileName} · {sizeText(d.size)}{d.version > 1 ? ` · version ${d.version}` : ''}</div>{!subscriptionId && d.subscriptionNumber && <div className="muted">{d.subscriptionNumber}</div>}</> },
                { key: 'd', header: 'Dates', render: (d) => <>{d.issueDate ? `Issued ${formatDate(d.issueDate)}` : '—'}{d.expiryDate && <div>Expires {formatDate(d.expiryDate)} {d.expired && <Badge tone="warn">Expired</Badge>}</div>}</> },
                { key: 'u', header: 'Uploaded', render: (d) => <>{formatDateTime(d.uploadedAt)}<div className="muted">{d.uploadedByName ?? ''}</div></> },
                { key: 'a', header: 'Actions', render: (d) => (
                  <div className="row">
                    {PREVIEWABLE.includes(d.fileType) && <Button size="sm" variant="secondary" aria-label={`Preview ${d.title}`} onClick={() => setModal({ kind: 'preview', doc: d })}>Preview</Button>}
                    <Button size="sm" variant="secondary" icon="download" aria-label={`Download ${d.title}`} onClick={() => run(async () => downloadBlob(await api.blob(wid, d.id), d.fileName))}>Download</Button>
                    {write && <Button size="sm" variant="secondary" icon="edit" aria-label={`Edit ${d.title}`} onClick={() => setModal({ kind: 'edit', doc: d })}>Edit</Button>}
                    {d.version > 1 && <Button size="sm" variant="secondary" icon="history" aria-label={`Versions of ${d.title}`} onClick={() => setModal({ kind: 'versions', doc: d })}>Versions</Button>}
                    {admin && <Button size="sm" variant="danger" icon="delete" aria-label={`Delete ${d.title}`} onClick={() => setModal({ kind: 'delete', doc: d })}>Delete</Button>}
                  </div>
                ) },
              ]} />
            {modal?.kind === 'upload' && <DocumentForm clientId={clientId} subscriptionId={subscriptionId} checklist={checklist} checklistName={modal.checklistName} onClose={() => setModal(null)} onDone={done} />}
            {modal?.kind === 'edit' && <DocumentForm doc={modal.doc} checklist={checklist} onClose={() => setModal(null)} onDone={done} />}
            {modal?.kind === 'email' && <EmailModal ids={picked} onClose={() => setModal(null)} onDone={done} />}
            {modal?.kind === 'versions' && <Versions doc={modal.doc} onClose={() => setModal(null)} />}
            {modal?.kind === 'preview' && (
              <Modal wide title={modal.doc.title} onClose={() => setModal(null)}>
                {modal.doc.fileType === 'application/pdf'
                  ? <iframe title={modal.doc.title} src={api.previewUrl(wid, modal.doc.id)} style={{ width: '100%', height: '70vh', border: 0 }} />
                  : <img alt={modal.doc.title} src={api.previewUrl(wid, modal.doc.id)} style={{ maxWidth: '100%' }} />}
              </Modal>
            )}
            {modal?.kind === 'delete' && (
              <Modal title={`Delete ${modal.doc.title}?`} onClose={() => setModal(null)} footer={(
                <><Button variant="secondary" onClick={() => setModal(null)}>Keep it</Button><Button variant="danger" icon="delete" onClick={() => run(async () => { await api.remove(wid, modal.doc.id); toast.success('Document deleted'); done(); })}>Delete document</Button></>
              )}>
                <p>It will no longer be listed or downloadable.</p>
              </Modal>
            )}
          </div>
        )}
      </Async>
    </Card>
  );
}

export function DocumentForm({ doc, clientId, subscriptionId, checklist = [], checklistName, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({
    title: doc?.title ?? checklistName ?? '', type: doc?.type ?? (/agreement/i.test(checklistName ?? '') ? 'agreement' : 'other'),
    checklistName: doc?.checklistName ?? checklistName ?? '', issueDate: doc?.issueDate ?? '', expiryDate: doc?.expiryDate ?? '', notes: doc?.notes ?? '',
  });
  const [file, setFile] = useState(null);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const bind = (name) => ({ value: v[name], error: errors[name], onChange: (e) => setV({ ...v, [name]: e.target.value }) });

  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    if (!doc || file) { const problem = fileProblem(file); if (problem) err.file = problem; }
    if (doc && !v.title.trim()) err.title = 'Enter a title';
    if (v.issueDate && v.expiryDate && v.expiryDate < v.issueDate) err.expiryDate = 'Must be on or after the issue date';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    const body = { title: v.title.trim(), type: v.type, checklistName: v.checklistName || null, issueDate: v.issueDate || null, expiryDate: v.expiryDate || null, notes: v.notes || null };
    try {
      if (doc) {
        await api.update(workspace.id, doc.id, body);
        if (file) await api.replace(workspace.id, doc.id, file);
      } else await api.upload(workspace.id, { clientId, subscriptionId, ...body }, file);
      toast.success(doc ? 'Document saved' : 'Document uploaded');
      onDone();
    } catch (x) { const er = apiError(x); setServerError(er.message); setErrors(er.fields || {}); setBusy(false); }
  };

  return (
    <Modal wide title={doc ? `Edit ${doc.title}` : 'Upload document'} onClose={onClose} footer={(
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="doc" icon="save" loading={busy}>{doc ? 'Save document' : 'Upload'}</Button></>
    )}>
      <form id="doc" className="stack" onSubmit={submit} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label={doc ? 'Replace the file (optional)' : 'File'} type="file" accept={ACCEPT} error={errors.file} hint="PDF, DOCX, XLSX, JPG or PNG, up to 20 MB. Older versions are kept." onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <div className="form-grid">
          <Field label="Title" maxLength={200} {...bind('title')} />
          <Field label="Document type" as="select" {...bind('type')}>{DOC_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          {checklist.length > 0 && (
            <Field label="Required document" as="select" {...bind('checklistName')}>
              <option value="">Not on the checklist</option>{checklist.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
            </Field>
          )}
          <Field label="Issue date" type="date" {...bind('issueDate')} />
          <Field label="Expiry date" type="date" {...bind('expiryDate')} />
          <Field className="span-2" label="Notes" as="textarea" {...bind('notes')} />
        </div>
      </form>
    </Modal>
  );
}

function EmailModal({ ids, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ subject: `Documents from ${workspace.name}`, message: `Dear Customer,\n\nPlease find the attached documents.\n\nRegards,\n${workspace.name}` });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true); setError('');
    try { const r = await api.email(workspace.id, { documentIds: ids, ...v }); toast.success(`Email queued for ${r.recipients.join(', ')}`); onDone(); } catch (x) { setError(apiError(x).message); setBusy(false); }
  };
  return (
    <Modal wide title={`Email ${ids.length} document${ids.length === 1 ? '' : 's'} to the client`} onClose={onClose} footer={(
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="send" loading={busy} onClick={send}>Send email</Button></>
    )}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <Field label="Subject" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} />
        <Field label="Message" as="textarea" rows={6} value={v.message} onChange={(e) => setV({ ...v, message: e.target.value })} />
        <p className="muted" style={{ margin: 0 }}>Sent to the client&apos;s primary email. Up to 10 MB in total.</p>
      </div>
    </Modal>
  );
}

function Versions({ doc, onClose }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.get(workspace.id, doc.id), [workspace.id, doc.id]);
  const download = async (v) => { try { downloadBlob(await api.blob(workspace.id, doc.id, v.version), v.fileName); } catch (e) { toast.error(apiError(e).message); } };
  return (
    <Modal title={`Versions of ${doc.title}`} onClose={onClose}>
      <Async state={state}>
        {(d) => (
          <ul className="list">
            {d.versions.map((v) => (
              <li key={v.version}>
                <span>Version {v.version}: {v.fileName}<div className="muted">{formatDateTime(v.uploadedAt)} {v.uploadedByName ?? ''}</div></span>
                <Button size="sm" variant="secondary" icon="download" aria-label={`Download version ${v.version}`} onClick={() => download(v)}>Download</Button>
              </li>
            ))}
          </ul>
        )}
      </Async>
    </Modal>
  );
}
