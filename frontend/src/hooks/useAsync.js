import { useCallback, useEffect, useRef, useState } from 'react';
import { apiError } from '../api/client.js';

/** useAsync(fn, deps) -> { loading, error, data, reload }. Ignores stale responses. */
export function useAsync(fn, deps = []) {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const seq = useRef(0);
  const run = useCallback(() => {
    const id = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    Promise.resolve()
      .then(fn)
      .then((data) => { if (id === seq.current) setState({ loading: false, error: null, data }); })
      .catch((e) => { if (id === seq.current) setState({ loading: false, error: apiError(e).message, data: null }); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { run(); }, [run]);
  return { ...state, reload: run };
}
