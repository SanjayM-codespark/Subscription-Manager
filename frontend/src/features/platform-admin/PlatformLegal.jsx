import { useEffect, useState } from 'react';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, Field, PageHeader } from '../../components/common/ui.jsx';
import { LegalText } from '../../components/common/LegalText.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

const LABEL = { privacy: 'Privacy Policy', terms: 'Terms and Conditions' };

function Editor({ page, onSaved }) {
  const toast = useToast();
  const [title, setTitle] = useState(page.title);
  const [body, setBody] = useState(page.body);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => { setTitle(page.title); setBody(page.body); }, [page]);
  const dirty = title !== page.title || body !== page.body;

  const save = async (e) => {
    e.preventDefault();
    if (!title.trim()) { toast.error('Enter a page title'); return; }
    setSaving(true);
    try { await api.saveLegal(page.slug, { title, body }); toast.success(`${LABEL[page.slug]} published`); onSaved(); } catch (err) { toast.error(apiError(err).message); } finally { setSaving(false); }
  };

  return (
    <Card icon="legal" title={LABEL[page.slug]} actions={dirty ? <Badge tone="warn" icon="warning">Unsaved changes</Badge> : <Badge tone="success" icon="success">Published</Badge>}>
      <form className="stack legal-editor" onSubmit={save} noValidate>
        <p className="muted" style={{ margin: 0 }}>
          Shown on the public <code>/{page.slug}</code> page and linked from the site footer. Last updated {formatDateTime(page.updatedAt)}{page.updatedBy ? ` by ${page.updatedBy}` : ''}.
        </p>
        <Field label="Page title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
        <Field label="Content" as="textarea" value={body} onChange={(e) => setBody(e.target.value)} maxLength={50000}
          hint="Start a line with ## for a heading. Separate paragraphs with a blank line. HTML is not interpreted." />
        <div className="row">
          <Button type="submit" icon="save" loading={saving} disabled={!dirty}>Publish changes</Button>
          <Button type="button" variant="secondary" icon="view" onClick={() => setPreview((v) => !v)}>{preview ? 'Hide preview' : 'Preview'}</Button>
          <Button type="button" variant="secondary" icon="retry" disabled={!dirty} onClick={() => { setTitle(page.title); setBody(page.body); }}>Discard</Button>
        </div>
      </form>
      {preview && (
        <article className="prose" aria-label={`${LABEL[page.slug]} preview`}>
          <h1>{title}</h1>
          <LegalText body={body} />
        </article>
      )}
    </Card>
  );
}

export function PlatformLegal() {
  const state = useAsync(() => api.legalPages(), []);
  return (
    <>
      <PageHeader icon="legal" title="Legal pages" subtitle="The Privacy Policy and Terms shown on the public website. Changes go live as soon as you publish." />
      <Async state={state}>{(pages) => (
        <div className="stack">{pages.map((p) => <Editor key={p.slug} page={p} onSaved={state.reload} />)}</div>
      )}</Async>
    </>
  );
}
