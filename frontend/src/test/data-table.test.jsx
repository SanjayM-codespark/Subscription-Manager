import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, RecordCount, RecordIdCell, localMeta } from '../components/common/DataTable.jsx';

const UUID = '3f2b8c1e-9a4d-4e7b-8c55-0d1f6a2b7c90';
const cols = [{ key: 'name', header: 'Name', render: (r) => r.name }];
const meta = (over = {}) => ({ page: 1, pageSize: 10, total: 248, totalPages: 25, hasNextPage: true, hasPreviousPage: false, ...over });
const rows = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `${String(from + i).padStart(8, '0')}-0000-4000-8000-000000000000`, number: from + i + 1, name: `Row ${from + i + 1}` }));

beforeEach(() => { try { localStorage.clear(); } catch { /* ignore */ } });

describe('RecordIdCell', () => {
  it('shows the record number and keeps the database ID in the tooltip', () => {
    render(<RecordIdCell number={7} uuid={UUID} />);
    const code = screen.getByText('7');
    expect(code).toHaveAttribute('title', `Record ID ${UUID}`);
    expect(screen.queryByText('3f2b8c1e')).toBeNull();
  });
  it('shows a dash when there is no number', () => {
    render(<RecordIdCell number={null} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });
});

describe('RecordCount', () => {
  it('reports the visible range and the matching total from the server meta', () => {
    render(<RecordCount meta={meta({ page: 3 })} rowCount={10} />);
    expect(screen.getByRole('status')).toHaveTextContent('Showing 21–30 of 248 records');
  });
  it('handles the last, partial page, one record and none', () => {
    const { rerender } = render(<RecordCount meta={meta({ page: 25 })} rowCount={8} />);
    expect(screen.getByRole('status')).toHaveTextContent('Showing 241–248 of 248 records');
    rerender(<RecordCount meta={meta({ total: 1, totalPages: 1 })} rowCount={1} />);
    expect(screen.getByRole('status')).toHaveTextContent('Showing 1–1 of 1 record');
    rerender(<RecordCount meta={meta({ total: 0, totalPages: 0 })} rowCount={0} />);
    expect(screen.getByRole('status')).toHaveTextContent('Showing 0–0 of 0 records');
    rerender(<RecordCount meta={meta({ total: 12, totalPages: 2 })} rowCount={10} filtered />);
    expect(screen.getByRole('status')).toHaveTextContent('of 12 matching records');
  });
});

describe('DataTable (server paged)', () => {
  it('puts the real ID first and keeps it distinct from the row position', () => {
    render(<DataTable caption="T" columns={cols} rows={rows(3, 20)} meta={meta({ page: 3 })} onPage={() => {}} onPageSize={() => {}} />);
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers[0]).toBe('ID');
    const firstCell = screen.getAllByRole('row')[1].querySelector('td code');
    expect(firstCell.textContent).toBe('21'); // numbering follows the record, not the position on the page
    expect(firstCell).toHaveAttribute('title', expect.stringContaining('00000020-0000-4000'));
  });

  it('first and previous are disabled on page 1; next and last navigate', async () => {
    const onPage = vi.fn();
    render(<DataTable caption="T" columns={cols} rows={rows(10)} meta={meta()} onPage={onPage} onPageSize={() => {}} />);
    expect(screen.getByRole('button', { name: 'First page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.getByText('Page 1 of 25')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(onPage).toHaveBeenLastCalledWith(2);
    await userEvent.click(screen.getByRole('button', { name: 'Last page' }));
    expect(onPage).toHaveBeenLastCalledWith(25);
  });

  it('next and last are disabled on the last page', () => {
    render(<DataTable caption="T" columns={cols} rows={rows(8)} meta={meta({ page: 25, hasNextPage: false, hasPreviousPage: true })} onPage={() => {}} onPageSize={() => {}} />);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Last page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'First page' })).toBeEnabled();
  });

  it('offers 10, 25, 50 and 100 rows per page and reports the choice', async () => {
    const onPageSize = vi.fn();
    render(<DataTable caption="T" columns={cols} rows={rows(10)} meta={meta()} onPage={() => {}} onPageSize={onPageSize} />);
    const select = screen.getByRole('combobox', { name: 'Rows per page' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['10', '25', '50', '100']);
    await userEvent.selectOptions(select, '50');
    expect(onPageSize).toHaveBeenCalledWith(50);
    expect(localStorage.getItem('rm.pageSize')).toBe('50');
  });

  it('moves to the last valid page when the requested page is past the end', () => {
    const onPage = vi.fn();
    render(<DataTable caption="T" columns={cols} rows={[]} meta={meta({ page: 4, total: 25, totalPages: 3 })} onPage={onPage} onPageSize={() => {}} />);
    expect(onPage).toHaveBeenCalledWith(3);
  });

  it('shows an empty state with "Showing 0–0 of 0 records"', () => {
    render(<DataTable caption="T" columns={cols} rows={[]} meta={meta({ total: 0, totalPages: 0 })} onPage={() => {}} onPageSize={() => {}} filtered />);
    expect(screen.getByText('No records found')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Showing 0–0 of 0 matching records');
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('shows an error with retry when nothing loaded, and a spinner on first load', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<DataTable caption="T" columns={cols} rows={undefined} error="Network down" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Network down');
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(onRetry).toHaveBeenCalled();
    rerender(<DataTable caption="T" columns={cols} rows={undefined} loading />);
    expect(screen.getByRole('status', { name: '' })).toBeDefined();
  });

  it('sorting: header buttons call onSort and expose aria-sort', async () => {
    const onSort = vi.fn();
    render(<DataTable caption="T" columns={[{ key: 'name', header: 'Name', sortKey: 'name', render: (r) => r.name }]} rows={rows(2)} meta={meta({ total: 2, totalPages: 1 })}
      sort="name" order="desc" onSort={onSort} onPage={() => {}} onPageSize={() => {}} />);
    expect(screen.getByRole('columnheader', { name: /name/i })).toHaveAttribute('aria-sort', 'descending');
    await userEvent.click(screen.getByRole('button', { name: /name/i }));
    expect(onSort).toHaveBeenCalledWith('name');
  });
});

describe('DataTable (complete list paged in the browser)', () => {
  it('slices the rows and keeps IDs stable across pages', async () => {
    render(<DataTable caption="T" columns={cols} rows={rows(23)} />);
    expect(screen.getByRole('status')).toHaveTextContent('Showing 1–10 of 23 records');
    expect(screen.getAllByRole('row')[1].querySelector('td code').textContent).toBe('1');
    await userEvent.click(screen.getByRole('button', { name: 'Last page' }));
    expect(screen.getByRole('status')).toHaveTextContent('Showing 21–23 of 23 records');
    const nums = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('td code').textContent);
    expect(nums).toEqual(['21', '22', '23']);
  });

  it('can hide the ID column for aggregate rows that have no record ID', () => {
    render(<DataTable caption="T" columns={cols} rows={rows(2)} showId={false} />);
    expect(screen.queryByRole('columnheader', { name: 'ID' })).toBeNull();
  });

  it('localMeta matches the API shape', () => {
    expect(localMeta(23, 3, 10)).toEqual({ page: 3, pageSize: 10, total: 23, totalPages: 3, hasNextPage: false, hasPreviousPage: true });
  });
});
