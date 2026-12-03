import { useState } from 'react';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { formatDateTime } from '../../utils/format.js';

const SOURCE = {
  admin: ['success', 'Using the keys saved here'],
  environment: ['info', 'Using the keys from the server environment'],
  none: ['danger', 'Not configured: customers cannot pay yet'],
};

/** Razorpay keys for checkout. The secrets are write-only: the server never sends them back, so the boxes start empty. */
export function RazorpaySettings() {
  const state = useAsync(() => api.razorpay(), []);
  return (
    <Card icon="card" title="Razorpay payments">
      <Async state={state}>{(s) => <Form key={s.updatedAt ?? 'none'} status={s} reload={state.reload} />}</Async>
    </Card>
  );
}

function Form({ status, reload }) {
  const toast = useToast();
  const [keyId, setKeyId] = useState(status.keyId ?? '');
  const [secret, setSecret] = useState('');
  const [hook, setHook] = useState('');
  const [clearHook, setClearHook] = useState(false);
  const [busy, setBusy] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [tone, label] = SOURCE[status.source] ?? SOURCE.none;
  const live = keyId.startsWith('rzp_live_');
  const keyOk = /^rzp_(test|live)_[A-Za-z0-9]{6,}$/.test(keyId.trim());
  const keyChanged = status.adminKeysSaved ? keyId.trim() !== status.keyId : true;
  const needsSecret = keyChanged || !status.keySecretSet;
  const canSave = status.encryptionConfigured && keyOk && (!needsSecret || secret.trim().length >= 10);

  const run = async (name, fn, ok) => {
    setBusy(name);
    try { const r = await fn(); toast.success(typeof ok === 'function' ? ok(r) : ok); return true; } catch (e) { toast.error(apiError(e).message); return false; } finally { setBusy(''); }
  };
  const save = async (e) => {
    e.preventDefault();
    if (!canSave) return;
    const done = await run('save', () => api.saveRazorpay({ keyId: keyId.trim(), keySecret: secret.trim() || undefined, webhookSecret: hook.trim() || undefined, clearWebhookSecret: clearHook || undefined }), 'Razorpay keys saved');
    if (done) reload();
  };

  return (
    <div className="stack">
      <div className="row">
        <Badge tone={tone} icon={tone === 'success' ? 'success' : tone === 'danger' ? 'error' : 'info'}>{label}</Badge>
        {status.keyId && <Badge tone={status.mode === 'live' ? 'danger' : 'neutral'}>{status.mode === 'live' ? 'Live mode: real money' : status.mode === 'test' ? 'Test mode: no real money' : 'Unknown mode'}</Badge>}
        {status.updatedAt && status.adminKeysSaved && <small className="muted">Saved {formatDateTime(status.updatedAt)}</small>}
      </div>
      {!status.encryptionConfigured && (
        <p className="form-error" role="alert">Payment secrets cannot be saved yet. Add <code>SETTINGS_ENCRYPTION_KEY</code> (any long random text) to the backend environment and restart the API. It encrypts the secret in the database.</p>
      )}
      <form className="stack" onSubmit={save} noValidate>
        <Field label="Key ID" autoComplete="off" placeholder="rzp_test_xxxxxxxxxxxxxx" value={keyId} onChange={(e) => setKeyId(e.target.value)}
          hint="From Razorpay Dashboard > Account & Settings > API keys. Test keys start with rzp_test_. This ID is not secret: customers' browsers use it to open checkout."
          error={keyId && !keyOk ? 'A Key ID looks like rzp_test_xxxxxxxx or rzp_live_xxxxxxxx' : ''} />
        <Field label="Key Secret" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)}
          placeholder={status.keySecretSet && !keyChanged ? 'Saved. Leave empty to keep it' : 'Paste the secret'}
          hint={status.keySecretSet && !keyChanged ? 'The saved secret is hidden and cannot be shown again. Enter a new one only to replace it.' : 'Stored encrypted. It is never shown again after you save.'} />
        <Field label="Webhook secret (optional for now)" type="password" autoComplete="new-password" value={hook} onChange={(e) => setHook(e.target.value)}
          placeholder={status.webhookSecretSet ? `Saved (${status.webhookSource}). Leave empty to keep it` : 'Needed once you add the webhook in Razorpay'}
          hint="The secret you type when creating the webhook in the Razorpay dashboard. Payments confirmed in the browser work without it; it lets Razorpay confirm payments the customer's browser never reported." />
        {status.webhookSecretSet && status.webhookSource === 'admin' && <label className="checkbox"><input type="checkbox" checked={clearHook} onChange={(e) => setClearHook(e.target.checked)} /> Remove the saved webhook secret</label>}
        {live && <p className="form-notice" role="status"><Icon name="warning" />These are live keys. Payments made with them charge real money.</p>}
        <div className="row">
          <Button type="submit" icon="save" loading={busy === 'save'} disabled={!canSave}>Save keys</Button>
          <Button type="button" variant="secondary" icon="send" loading={busy === 'test'} disabled={!status.keySecretSet}
            onClick={() => run('test', () => api.testRazorpay(), (r) => `Razorpay accepted the keys (${r.mode} mode)`)}>Test connection</Button>
          {status.adminKeysSaved && <Button type="button" variant="secondary" icon="delete" onClick={() => setConfirmRemove(true)}>Remove saved keys</Button>}
        </div>
      </form>
      <dl className="kv">
        <dt>Webhook address</dt>
        <dd><code>https://&lt;your-public-api-host&gt;/api/v1/payments/webhook</code><br /><small className="muted">Razorpay must be able to reach it, so on a development machine use a tunnel. Events to tick: payment.authorized, payment.captured, payment.failed, order.paid, refund.created, refund.processed, refund.failed.</small></dd>
      </dl>
      {confirmRemove && (
        <ConfirmDialog title="Remove the saved Razorpay keys?" danger confirmLabel="Remove" loading={busy === 'remove'} onClose={() => setConfirmRemove(false)}
          message="Payments will use the keys from the server environment, if there are any. Without them customers cannot pay."
          onConfirm={async () => { if (await run('remove', () => api.removeRazorpay(), 'Saved keys removed')) { setConfirmRemove(false); reload(); } }} />
      )}
    </div>
  );
}
