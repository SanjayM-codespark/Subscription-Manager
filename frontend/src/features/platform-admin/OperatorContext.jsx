import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { operatorAuth } from '../../api/index.js';
import { setOperatorCsrf, setOperatorHandlers } from '../../api/client.js';

// Operator identity is independent of the customer AuthContext: different account, cookie and API.
const Ctx = createContext(null);
export const useOperator = () => useContext(Ctx);

export function OperatorProvider({ children }) {
  const [state, setState] = useState({ loading: true, operator: null });

  const clear = useCallback(() => {
    setOperatorCsrf('');
    setState({ loading: false, operator: null });
  }, []);
  const requirePasswordChange = useCallback(() => {
    setState((s) => (s.operator ? { ...s, operator: { ...s.operator, mustChangePassword: true } } : s));
  }, []);

  useEffect(() => {
    setOperatorHandlers({ unauthorized: clear, passwordChange: requirePasswordChange });
    operatorAuth.me()
      .then(({ operator, csrfToken }) => { setOperatorCsrf(csrfToken); setState({ loading: false, operator }); })
      .catch(() => setState({ loading: false, operator: null }));
  }, [clear, requirePasswordChange]);

  const login = useCallback(async (creds) => {
    const { operator, csrfToken } = await operatorAuth.login(creds);
    setOperatorCsrf(csrfToken);
    setState({ loading: false, operator });
    return operator;
  }, []);

  const logout = useCallback(async () => {
    try { await operatorAuth.logout(); } finally { clear(); }
  }, [clear]);

  const changePassword = useCallback(async (body) => {
    await operatorAuth.changePassword(body);
    setState((s) => ({ ...s, operator: s.operator && { ...s.operator, mustChangePassword: false } }));
  }, []);

  const value = useMemo(() => ({ ...state, login, logout, changePassword }), [state, login, logout, changePassword]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
