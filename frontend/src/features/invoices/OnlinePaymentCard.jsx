import { useEffect, useState } from 'react';
import { onlinePayments as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

function Form({ initial, onSaved }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ enabled: initial.enabled, keyId: initial.keyId, keySecret: '', webhookSecret: '' });
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setV({ enabled: initial.enabled, keyId: initial.keyId, keySecret: '', webhookSecret: '' }); }, [initial]);
  const set = (patch) => setV((old) => ({ ...old, ...patch }));

  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setErrors({});
    try {
      await api.save(workspace.id, { enabled: v.enabled, keyId: v.keyId.trim() || null, keySecret: v.keySecret.trim() || null, webhookSecret: v.webhookSecret.trim() || null });
      toast.success('Online payment settings saved');
      onSaved();
    } catch (x) { const er = apiError(x); setError(er.message); setErrors(er.fields || {}); }
    setBusy(false);
  };
  const test = async () => {
    try { const r = await api.test(workspace.id); toast.success(`Razorpay accepted the saved keys (${r.mode} mode)`); } catch (x) { toast.error(apiError(x).message); }
  };

  return (
    <form onSubmit={save} noValidate className="stack">
      <p style={{ margin: 0 }}>Clients can pay their invoices from the client portal. The money goes to <strong>your own</strong> Razorpay account.</p>
      {!initial.encryptionReady && <div className="form-error" role="alert">The server has no encryption key, so secrets cannot be saved. Ask your administrator to set SETTINGS_ENCRYPTION_KEY.</div>}
      {error && <div className="form-error" role="alert">{error}</div>}
      {initial.mode === 'test' && <p className="form-notice" role="status">Test mode: no real money moves.</p>}
      <div className="form-grid">
        <Field label="Key ID" placeholder="rzp_test_…" autoComplete="off" error={errors.keyId} value={v.keyId} onChange={(e) => set({ keyId: e.target.value })} />
        <Field label="Key Secret" type="password" autoComplete="new-password" placeholder={initial.hasSecret ? 'Saved. Type to replace' : ''} error={errors.keySecret} value={v.keySecret} onChange={(e) => set({ keySecret: e.target.value })} />
        <Field label="Webhook Secret (recommended)" type="password" autoComplete="new-password" placeholder={initial.hasWebhookSecret ? 'Saved. Type to replace' : ''} value={v.webhookSecret} onChange={(e) => set({ webhookSecret: e.target.value })} />
      </div>
      <p className="muted" style={{ margin: 0 }}>Webhook address for the Razorpay dashboard (event <strong>payment.captured</strong>): <code style={{ wordBreak: 'break-all' }}>{initial.webhookUrl}</code></p>
      <label className="checkbox"><input type="checkbox" checked={v.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Let clients pay online</label>
      <div className="row">
        <Button type="submit" icon="save" loading={busy}>Save online payment</Button>
        {initial.hasSecret && <Button type="button" variant="secondary" onClick={test}>Test saved keys</Button>}
      </div>
    </form>
  );
}

export function OnlinePaymentCard() {
  const { workspace } = useAuth();
  const state = useAsync(() => api.settings(workspace.id), [workspace.id]);
  return (
    <Card title="Online payment (Razorpay)">
      <Async state={state}>{(s) => <Form initial={s} onSaved={state.reload} />}</Async>
    </Card>
  );
}
