import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { auth, workspaces as wsApi } from '../../api/index.js';
import { setCsrf, setUnauthorizedHandler } from '../../api/client.js';
import { can as canDo } from '../../utils/permissions.js';
import { SHOW_PERSONAL } from '../../utils/oldScreens.js';

const Ctx = createContext(null);
export const useAuth = () => useContext(Ctx);

const WS_KEY = 'rm.workspaceId'; // not a secret: just remembers the last selection; the server re-validates membership

export function AuthProvider({ children }) {
  const [state, setState] = useState({ loading: true, user: null });
  const [workspaces, setWorkspaces] = useState([]);
  const [currentId, setCurrentId] = useState(() => {
    try { return localStorage.getItem(WS_KEY); } catch { return null; }
  });

  const loadWorkspaces = useCallback(async () => {
    const all = await wsApi.list();
    const companies = all.filter((w) => w.type !== 'personal');
    // until there is a company, the hidden personal record keeps the account pages working
    const list = !SHOW_PERSONAL && companies.length ? companies : all;
    setWorkspaces(list);
    setCurrentId((prev) => {
      const valid = list.find((w) => w.id === prev) ?? list[0];
      return valid?.id ?? null;
    });
    return list;
  }, []);

  const clear = useCallback(() => {
    setCsrf('');
    setWorkspaces([]);
    setState({ loading: false, user: null });
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(clear);
    auth.me()
      .then(async ({ user, csrfToken }) => {
        setCsrf(csrfToken);
        setState({ loading: false, user });
        if (user.emailVerified) await loadWorkspaces(); // an unverified account has no access to workspace data yet
      })
      .catch(() => setState({ loading: false, user: null }));
  }, [clear, loadWorkspaces]);

  // The browser's Back button can restore a page from its back/forward cache, including the old signed-in screen.
  // When that happens, ask the server again: a signed-out session clears the screen instead of showing stale data.
  useEffect(() => {
    const onShow = (e) => { if (e.persisted) auth.me().catch(() => clear()); };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [clear]);

  const finishLogin = useCallback(async ({ user, csrfToken }) => {
    setCsrf(csrfToken);
    setState({ loading: false, user });
    await loadWorkspaces();
    return user;
  }, [loadWorkspaces]);

  /** Resolves with the user, or with { otpRequired, challenge, ... } when the platform asks for the emailed code first. */
  const login = useCallback(async (creds) => {
    const res = await auth.login(creds);
    if (res.otpRequired) return res;
    return finishLogin(res);
  }, [finishLogin]);

  const verifyOtp = useCallback(async (body) => finishLogin(await auth.verifyOtp(body)), [finishLogin]);

  const logout = useCallback(async () => {
    try { await auth.logout(); } finally { clear(); }
  }, [clear]);

  const selectWorkspace = useCallback((id) => {
    setCurrentId(id);
    try { localStorage.setItem(WS_KEY, id); } catch { /* storage unavailable */ }
  }, []);

  const refreshUser = useCallback(async () => {
    const { user } = await auth.me();
    setState((s) => ({ ...s, user }));
    if (user.emailVerified) await loadWorkspaces();
    return user;
  }, [loadWorkspaces]);

  const workspace = workspaces.find((w) => w.id === currentId) ?? null;

  const value = useMemo(() => ({
    ...state, workspaces, workspace, login, verifyOtp, logout, selectWorkspace, loadWorkspaces, refreshUser,
    can: (permission, opts) => (workspace ? canDo(workspace.role, permission, { ...opts, userId: state.user?.id }) : false),
  }), [state, workspaces, workspace, login, verifyOtp, logout, selectWorkspace, loadWorkspaces, refreshUser]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
