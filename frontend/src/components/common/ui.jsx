import { forwardRef, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.jsx';

/** `icon` is an icon concept name from Icon.jsx; icon-only buttons must pass aria-label. */
export function Button({ variant = 'primary', size, loading, icon, children, className = '', ...props }) {
  return (
    <button className={`btn btn-${variant} ${size ? `btn-${size}` : ''} ${className}`} disabled={loading || props.disabled} {...props}>
      {loading ? <span className="spinner spinner-sm" aria-hidden /> : icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export function Card({ title, icon, actions, children, className = '', pad = true }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{icon && <Icon name={icon} />}{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      <div className={pad ? 'card-body' : ''}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, icon, subtitle, actions }) {
  return (
    <div className="page-head">
      <div>
        <h1>{icon && <Icon name={icon} />}{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

export function Badge({ tone = 'neutral', icon, children }) {
  return <span className={`badge badge-${tone}`}>{icon && <Icon name={icon} />}{children}</span>;
}

/**
 * Filter tabs with a count badge (e.g. All / Active / Suspended). `tabs` = [{ value, label, count }];
 * the empty value means "all". Keyboard: arrow keys move between tabs.
 */
export function StatusTabs({ label, tabs, value, onChange }) {
  const onKey = (e) => {
    const i = tabs.findIndex((t) => t.value === value);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : null;
    if (next) { e.preventDefault(); onChange(next.value); }
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKey}>
      {tabs.map((t) => (
        <button key={t.value || 'all'} type="button" role="tab" aria-selected={t.value === value} tabIndex={t.value === value ? 0 : -1}
          className={`tab ${t.value === value ? 'is-active' : ''}`} onClick={() => onChange(t.value)}>
          {t.label}<span className="tab-count">{t.count ?? 0}</span>
        </button>
      ))}
    </div>
  );
}

export function Spinner({ label = 'Loading…' }) {
  return <div className="center-pad" role="status"><span className="spinner" aria-hidden /><span className="sr-only">{label}</span></div>;
}

export function EmptyState({ title, text, action, icon = 'info' }) {
  return (
    <div className="empty">
      <Icon name={icon} />
      <h3>{title}</h3>
      {text && <p className="muted">{text}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ message = 'Something went wrong.', onRetry }) {
  return (
    <div className="empty" role="alert">
      <Icon name="error" />
      <h3>Could not load this</h3>
      <p className="muted">{message}</p>
      {onRetry && <Button variant="secondary" icon="retry" onClick={onRetry}>Try again</Button>}
    </div>
  );
}

/** Loads async data with consistent loading / error / empty handling. */
export function Async({ state, empty, children }) {
  if (state.loading) return <Spinner />;
  if (state.error) return <ErrorState message={state.error} onRetry={state.reload} />;
  const d = state.data;
  const isEmpty = !d || (Array.isArray(d) && !d.length) || (Array.isArray(d.items) && !d.items.length);
  if (empty && isEmpty) return empty;
  return children(state.data);
}

export const Field = forwardRef(function Field({ label, error, hint, as = 'input', children, className = '', ...props }, ref) {
  const id = useId();
  const Tag = as;
  const [shown, setShown] = useState(false);
  const isPassword = props.type === 'password';
  const input = (
    <Tag id={id} ref={ref} aria-invalid={!!error} aria-describedby={error ? `${id}-e` : undefined} {...props} type={isPassword && shown ? 'text' : props.type}>{children}</Tag>
  );
  return (
    <div className={`field ${error ? 'has-error' : ''} ${className}`}>
      {label && <label htmlFor={id}>{label}{props.required && <span aria-hidden> *</span>}</label>}
      {isPassword ? (
        <div className="input-affix">
          {input}
          <button type="button" className="icon-btn affix-btn" onClick={() => setShown((v) => !v)} aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown} title={shown ? 'Hide password' : 'Show password'}>
            <Icon name={shown ? 'hide' : 'view'} />
          </button>
        </div>
      ) : input}
      {hint && !error && <small className="muted">{hint}</small>}
      {error && <small id={`${id}-e`} className="error-text" role="alert">{error}</small>}
    </div>
  );
});

export function Modal({ title, onClose, children, footer, wide }) {
  const ref = useRef(null);
  // Callers usually pass a new onClose function on every render. Keeping the latest one in a ref means the effect below
  // runs only when the dialog opens and closes; otherwise it would pull focus back to the dialog after every keystroke.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement;
    ref.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') closeRef.current(); };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); prev?.focus?.(); };
  }, []);
  // Rendered into <body>: a modal opened from inside the sidebar or top bar would otherwise sit in that element's stacking
  // context and the page's charts and cards would paint over it.
  const dialog = (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <header><h2>{title}</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close" title="Close"><Icon name="close" /></button></header>
        <div className="modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}

export function ConfirmDialog({ title, message, confirmLabel = 'Confirm', danger, loading, onConfirm, onClose }) {
  return (
    <Modal title={title} onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant={danger ? 'danger' : 'primary'} icon={danger ? 'warning' : 'confirm'} loading={loading} onClick={onConfirm}>{confirmLabel}</Button>
      </>
    )}>
      <p>{message}</p>
    </Modal>
  );
}
