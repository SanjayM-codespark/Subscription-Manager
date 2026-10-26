import { useEffect, useState } from 'react';
import { Button, EmptyState, ErrorState, Spinner } from './ui.jsx';
import { Icon } from './Icon.jsx';

export const PAGE_SIZES = [10, 25, 50, 100];
const SIZE_KEY = 'rm.pageSize';

export const storedPageSize = () => {
  try { const n = Number(localStorage.getItem(SIZE_KEY)); return PAGE_SIZES.includes(n) ? n : 10; } catch { return 10; }
};
export const storePageSize = (n) => { try { localStorage.setItem(SIZE_KEY, String(n)); } catch { /* storage may be unavailable */ } };

const fmt = (n) => Number(n).toLocaleString('en-US');

/** Builds the same shape the API returns, for lists that are paged in the browser (small, already complete lists). */
export const localMeta = (total, page, pageSize) => {
  const totalPages = Math.ceil(total / pageSize);
  return { page, pageSize, total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
};

/** The record number (1, 2, 3 ...). The underlying database ID is available in the tooltip for support and debugging. */
export function RecordIdCell({ number, uuid }) {
  if (number == null || number === '') return <span className="muted">—</span>;
  return <span className="record-id"><code title={uuid ? `Record ID ${uuid}` : undefined}>{number}</code></span>;
}

export function RecordCount({ meta, rowCount, filtered }) {
  const total = meta?.total ?? 0;
  const size = meta?.pageSize ?? 10;
  const from = total === 0 ? 0 : (meta.page - 1) * size + 1;
  const to = total === 0 ? 0 : Math.min(total, from + (rowCount ?? size) - 1);
  return (
    <p className="record-count" role="status" aria-live="polite">
      Showing {fmt(from)}–{fmt(to)} of {fmt(total)} {filtered ? 'matching ' : ''}{total === 1 ? 'record' : 'records'}
    </p>
  );
}

export function PageSizeSelector({ value, onChange }) {
  return (
    <label className="page-size">
      <span>Rows per page</span>
      <select value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label="Rows per page">
        {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );
}

export function TablePagination({ meta, rowCount, filtered, onPage, onPageSize }) {
  const pages = Math.max(meta.totalPages, 1);
  const first = meta.page <= 1;
  const last = meta.page >= pages;
  return (
    <div className="table-foot">
      <RecordCount meta={meta} rowCount={rowCount} filtered={filtered} />
      <PageSizeSelector value={meta.pageSize} onChange={onPageSize} />
      <nav className="pagination" aria-label="Pagination">
        <Button variant="secondary" size="sm" icon="first" aria-label="First page" title="First page" disabled={first} onClick={() => onPage(1)} />
        <Button variant="secondary" size="sm" icon="prev" aria-label="Previous page" title="Previous page" disabled={first} onClick={() => onPage(meta.page - 1)} />
        <span className="page-indicator">Page {fmt(Math.min(meta.page, pages))} of {fmt(pages)}</span>
        <Button variant="secondary" size="sm" icon="forward" aria-label="Next page" title="Next page" disabled={last} onClick={() => onPage(meta.page + 1)} />
        <Button variant="secondary" size="sm" icon="last" aria-label="Last page" title="Last page" disabled={last} onClick={() => onPage(pages)} />
      </nav>
    </div>
  );
}

/**
 * Shared table. Columns: { key, header, render?, className?, sortKey? } (sortKey makes the header sortable).
 * A leading ID column (the record's real primary key, `idKey`) is added unless `showId={false}`.
 * Server-paged: pass `meta` (+ onPage/onPageSize); otherwise the complete `rows` are paged in the browser.
 */
export function DataTable({
  columns, rows = [], rowKey = 'id', idKey = 'number', showId = true, caption,
  meta, onPage, onPageSize, loading, error, onRetry, filtered, empty,
  sort, order, onSort,
}) {
  const [local, setLocal] = useState({ page: 1, size: storedPageSize() });
  const server = !!meta;
  const total = server ? meta.total : rows.length;
  const size = server ? meta.pageSize : local.size;
  const page = server ? meta.page : Math.min(local.page, Math.max(Math.ceil(total / size), 1));
  const view = server ? rows : rows.slice((page - 1) * size, page * size);
  const shownMeta = server ? meta : localMeta(total, page, size);

  const goPage = server ? onPage : (p) => setLocal((s) => ({ ...s, page: p }));
  const goSize = (n) => { storePageSize(n); if (server) onPageSize?.(n); else setLocal({ page: 1, size: n }); };

  // a deletion or a narrower filter can leave the requested page past the end: move to the last valid page
  useEffect(() => {
    if (server && !loading && meta.totalPages > 0 && meta.page > meta.totalPages) onPage?.(meta.totalPages);
  }, [server, loading, meta, onPage]);

  if (error && !rows.length) return <ErrorState message={error} onRetry={onRetry} />;

  const cols = showId ? [{ key: '__id', header: 'ID', className: 'col-id', render: (r) => <RecordIdCell number={r[idKey]} uuid={r.id ?? r.userId} /> }, ...columns] : columns;
  const sortable = columns.filter((c) => c.sortKey);
  const waiting = loading && !rows.length;
  const empty_ = !loading && !total;

  return (
    <div className="data-table" aria-busy={!!loading}>
      {onSort && sortable.length > 0 && (
        <div className="sort-bar">
          <label>
            <span>Sort by</span>
            <select value={sort ?? ''} onChange={(e) => e.target.value && onSort(e.target.value, order ?? 'asc')} aria-label="Sort by">
              {!sort && <option value="">Choose a column</option>}
              {sortable.map((c) => <option key={c.sortKey} value={c.sortKey}>{c.header}</option>)}
            </select>
          </label>
          <Button variant="secondary" size="sm" icon={order === 'desc' ? 'sort-desc' : 'sort-asc'} aria-label={order === 'desc' ? 'Sorted descending, switch to ascending' : 'Sorted ascending, switch to descending'}
            disabled={!sort} onClick={() => onSort(sort, order === 'desc' ? 'asc' : 'desc')} />
        </div>
      )}
      <div className={`table-wrap ${loading && rows.length ? 'is-stale' : ''}`}>
        <table className="table">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr>
              {cols.map((c) => {
                const active = c.sortKey && sort === c.sortKey;
                return (
                  <th key={c.key} scope="col" className={c.className} aria-sort={active ? (order === 'desc' ? 'descending' : 'ascending') : undefined}>
                    {c.sortKey && onSort ? (
                      <button type="button" className="th-sort" onClick={() => onSort(c.sortKey)}>
                        {c.header}<Icon name={active ? (order === 'desc' ? 'sort-desc' : 'sort-asc') : 'sort'} />
                        <span className="sr-only">, sort {active && order !== 'desc' ? 'descending' : 'ascending'}</span>
                      </button>
                    ) : c.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {view.map((r) => (
              <tr key={r[rowKey]}>
                {cols.map((c) => <td key={c.key} data-label={c.header} className={c.className}>{c.render ? c.render(r) : r[c.key]}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {waiting && <Spinner />}
      {empty_ && (empty ?? <EmptyState title="No records found" text={filtered ? 'No records match the current search or filters.' : undefined} />)}
      {!waiting && <TablePagination meta={shownMeta} rowCount={view.length} filtered={filtered} onPage={goPage} onPageSize={goSize} />}
      {error && rows.length > 0 && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
