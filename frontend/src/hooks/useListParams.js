import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PAGE_SIZES, storePageSize, storedPageSize } from '../components/common/DataTable.jsx';

/**
 * List state (page, page size, sort, search and filters) kept in the URL so it survives a visit to a detail
 * screen and the Back button. `prefix` namespaces the keys when a page shows several tables.
 * Any change other than the page itself returns to page 1.
 */
export function useListParams({ filters = [], prefix = '', defaults = {} } = {}) {
  const [params, setParams] = useSearchParams();
  const k = (name) => `${prefix}${name}`;
  const get = (name) => params.get(k(name)) ?? defaults[name] ?? '';

  const urlSize = Number(params.get(k('ps')));
  const pageSize = PAGE_SIZES.includes(urlSize) ? urlSize : storedPageSize();
  const page = Math.max(1, parseInt(params.get(k('page')), 10) || 1);
  const values = Object.fromEntries(['q', 'sort', 'order', ...filters].map((n) => [n, get(n)]));

  const set = useCallback((patch) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [name, v] of Object.entries(patch)) { if (v !== '' && v != null) next.set(k(name), String(v)); else next.delete(k(name)); }
      if (!('page' in patch)) next.delete(k('page'));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setParams, prefix]);

  const setPage = useCallback((p) => set({ page: p > 1 ? p : '' }), [set]);
  const setPageSize = useCallback((n) => { storePageSize(n); set({ ps: n }); }, [set]);
  /** Header click toggles the direction; an explicit `order` (sort bar on phones) sets it. */
  const setSort = useCallback((key, order) => {
    const sameKey = (params.get(k('sort')) ?? defaults.sort) === key;
    const cur = params.get(k('order')) ?? defaults.order ?? 'asc';
    set({ sort: key, order: order ?? (sameKey && cur === 'asc' ? 'desc' : 'asc') });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, set]);

  /** Query object for the API: non-empty values only. */
  const query = { ...Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '')), page, pageSize };
  return { values, page, pageSize, set, setPage, setPageSize, setSort, query, key: JSON.stringify(query) };
}

/** Text box value that reports changes after a short pause, and follows the value if it changes elsewhere. */
export function useDebouncedValue(value, onChange, delay = 350) {
  const [text, setText] = useState(value);
  const last = useRef(value);
  useEffect(() => { if (value !== last.current) { last.current = value; setText(value); } }, [value]);
  useEffect(() => {
    if (text === last.current) return undefined;
    const t = setTimeout(() => { last.current = text; onChange(text); }, delay);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  return [text, setText];
}
