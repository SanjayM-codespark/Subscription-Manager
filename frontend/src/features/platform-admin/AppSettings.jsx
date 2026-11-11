import { useState } from 'react';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

const GROUPS = [
  { icon: 'send', title: 'Email (SMTP)', names: ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'], test: true },
  { icon: 'config', title: 'Website & sessions', names: ['APP_URL', 'CORS_ORIGINS', 'SESSION_TTL_DAYS', 'COOKIE_SECURE', 'MAX_UPLOAD_MB'] },
];
const SOURCE = { admin: 'Saved here', environment: 'From the server file', none: 'Not set' };

/**
 * Server settings kept in the database instead of the .env file. A value saved here wins over the file; clearing a box and
 * saving goes back to the file's value. The password is write-only: the server never sends it back.
 */
export function AppSettings() {
  const state = useAsync(() => api.appConfig(), []);
  return (
    <Async state={state}>{(s) => <Groups key={s.updatedAt ?? 'none'} status={s} reload={state.reload} />}</Async>
  );
}

function Groups({ status, reload }) {
  const byName = Object.fromEntries(status.fields.map((f) => [f.name, f]));
  return (
    <div className="stack">
      {!status.encryptionConfigured && (
        <p className="form-error" role="alert">The SMTP password cannot be saved here yet. Add <code>SETTINGS_ENCRYPTION_KEY</code> (long random text) to the server <code>.env</code> and restart the API. It encrypts secrets in the database.</p>
      )}
      <p className="muted">Anything saved here replaces the same setting in the server <code>.env</code> file within about 10 seconds, with no restart. <code>DATABASE_URL</code> and <code>SETTINGS_ENCRYPTION_KEY</code> must stay in the file because the server needs them to reach and unlock the database.{status.updatedAt && <> Last saved {formatDateTime(status.updatedAt)}.</>}</p>
      {GROUPS.map((g) => <Group key={g.title} group={g} fields={g.names.map((n) => byName[n])} reload={reload} encryption={status.encryptionConfigured} />)}
    </div>
  );
}

function Group({ group, fields, reload, encryption }) {
  const toast = useToast();
  const [vals, setVals] = useState(() => Object.fromEntries(fields.map((f) => [f.name, f.secret ? '' : (f.source === 'admin' ? f.value ?? '' : '')])));
  const [clearPass, setClearPass] = useState(false);
  const [busy, setBusy] = useState('');
  const [errors, setErrors] = useState({});

  const save = async (e) => {
    e.preventDefault();
    const body = {};
    for (const f of fields) {
      if (f.secret) {
        if (clearPass) body[f.name] = '';
        else if (vals[f.name].trim()) body[f.name] = vals[f.name];
      } else if (f.source === 'admin' || vals[f.name].trim()) body[f.name] = vals[f.name];
    }
    setBusy('save'); setErrors({});
    try { await api.saveAppConfig(body); toast.success(`${group.title} saved`); reload(); } catch (err) {
      const e2 = apiError(err); setErrors(e2.fields ?? {}); toast.error(e2.message);
    } finally { setBusy(''); }
  };
  const test = async () => {
    setBusy('test');
    try { const r = await api.testSmtp(); toast.success(`Connected to ${r.host}:${r.port}`); } catch (err) { toast.error(apiError(err).message); } finally { setBusy(''); }
  };

  return (
    <Card icon={group.icon} title={group.title}>
      <form className="stack" onSubmit={save} noValidate>
        {fields.map((f) => (
          <Field key={f.name} label={f.label} autoComplete="off" type={f.secret ? 'password' : 'text'} name={f.name}
            value={vals[f.name]} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })} error={errors[f.name]}
            placeholder={f.secret ? (f.isSet ? 'Saved. Leave empty to keep it' : 'Enter the password') : (f.value ? `${f.value}` : '')}
            hint={<>{f.hint && <>{f.hint}. </>}<Badge tone={f.source === 'admin' ? 'success' : f.source === 'environment' ? 'info' : 'neutral'}>{SOURCE[f.source]}</Badge>{!f.secret && f.source === 'environment' && ' Type a value to override it.'}{!f.secret && f.source === 'admin' && ' Clear the box and save to use the file value again.'}</>} />
        ))}
        {fields.some((f) => f.secret && f.source === 'admin') && <label className="checkbox"><input type="checkbox" checked={clearPass} onChange={(e) => setClearPass(e.target.checked)} /> Remove the saved password</label>}
        <div className="row">
          <Button type="submit" icon="save" loading={busy === 'save'} disabled={!encryption && fields.some((f) => f.secret && vals[f.name].trim())}>Save</Button>
          {group.test && <Button type="button" variant="secondary" icon="send" loading={busy === 'test'} onClick={test}>Test connection</Button>}
        </div>
      </form>
    </Card>
  );
}
