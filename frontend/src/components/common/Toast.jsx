import { createContext, useCallback, useContext, useState } from 'react';
import { Icon } from './Icon.jsx';

const Ctx = createContext({ push: () => {} });
export const useToast = () => useContext(Ctx);

export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const push = useCallback((message, tone = 'success') => {
    const id = Math.random().toString(36).slice(2);
    setItems((l) => [...l, { id, message, tone }]);
    setTimeout(() => setItems((l) => l.filter((x) => x.id !== id)), 5000);
  }, []);
  return (
    <Ctx.Provider value={{ push, success: (m) => push(m, 'success'), error: (m) => push(m, 'danger') }}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => <div key={t.id} className={`toast toast-${t.tone}`}><Icon name={t.tone === 'danger' ? 'error' : 'success'} /><span>{t.message}</span></div>)}
      </div>
    </Ctx.Provider>
  );
}
