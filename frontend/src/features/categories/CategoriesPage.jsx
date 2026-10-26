import { useState } from 'react';
import { categories as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Card, ConfirmDialog, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';

export function CategoriesPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const list = useListParams();
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => api.list(wid, list.query), [wid, list.key]);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  const manage = can('categories.manage');

  const add = async (e) => {
    e.preventDefault();
    setError('');
    if (!name.trim()) { setError('Enter a category name'); return; }
    try { await api.create(wid, { name }); setName(''); toast.success('Category added'); state.reload(); } catch (err) { setError(apiError(err).message); }
  };
  const save = async () => {
    try { await api.update(wid, editing.id, { name: editing.name }); setEditing(null); toast.success('Category renamed'); state.reload(); } catch (err) { toast.error(apiError(err).message); }
  };
  const remove = async () => {
    try { const r = await api.remove(wid, removing.id); toast.success(r.deactivated ? 'Category is in use, so it was deactivated' : 'Category deleted'); setRemoving(null); state.reload(); } catch (err) { toast.error(apiError(err).message); }
  };

  return (
    <>
      <PageHeader icon="categories" title="Categories" subtitle="System categories are shared; add your own for this workspace." />
      {manage && (
        <Card icon="add" title="Add a category">
          <form className="row" onSubmit={add} noValidate>
            <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} error={error} maxLength={100} />
            <Button type="submit" icon="add" style={{ alignSelf: 'flex-end' }}>Add category</Button>
          </form>
        </Card>
      )}
      <Card pad={false}>
        <div className="filters"><Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Category name" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <DataTable caption="Categories" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!list.values.q} onPage={list.setPage} onPageSize={list.setPageSize}
          empty={<EmptyState icon="categories" title="No categories found" text={list.values.q ? 'No categories match your search.' : undefined} />}
          columns={[
            { key: 'n', header: 'Name', render: (c) => (editing?.id === c.id
              ? <Field aria-label="Category name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
              : c.name) },
            { key: 't', header: 'Type', render: (c) => <Badge tone={c.isSystem ? 'neutral' : 'info'}>{c.isSystem ? 'System' : 'Workspace'}</Badge> },
            { key: 'a', header: '', render: (c) => (manage && !c.isSystem ? (
              <div className="row">
                {editing?.id === c.id
                  ? <><Button size="sm" icon="save" onClick={save}>Save</Button><Button size="sm" variant="secondary" icon="close" onClick={() => setEditing(null)}>Cancel</Button></>
                  : <><Button size="sm" variant="secondary" icon="edit" onClick={() => setEditing({ id: c.id, name: c.name })}>Rename</Button><Button size="sm" variant="secondary" icon="delete" onClick={() => setRemoving(c)}>Delete</Button></>}
              </div>
            ) : null) },
          ]} />
      </Card>
      {removing && <ConfirmDialog danger title={`Delete “${removing.name}”?`} message="If renewals use this category it is deactivated instead of deleted." confirmLabel="Delete" onConfirm={remove} onClose={() => setRemoving(null)} />}
    </>
  );
}
