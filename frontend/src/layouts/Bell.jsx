import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { notifications as notifApi } from '../api/index.js';
import { Icon } from '../components/common/Icon.jsx';
import { onNotificationsChanged } from '../utils/notificationEvents.js';

const POLL_MS = 20000;

/**
 * The unread count in the top bar. It recounts on its own: when the page changes, when a notification is read or arrives
 * anywhere in the app, every 20 seconds while the tab is visible, and when the tab or window comes back into view.
 */
export function Bell() {
  const [count, setCount] = useState(0);
  const loc = useLocation();
  const latest = useRef(0);

  const refresh = useCallback(() => {
    const mine = ++latest.current; // an older answer arriving late must not overwrite a newer one
    return notifApi.list({ unread: 'true', pageSize: 1 }).then((r) => { if (mine === latest.current) setCount(r.unreadCount); }).catch(() => {});
  }, []);

  useEffect(() => { refresh(); }, [loc.pathname, refresh]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    const timer = setInterval(visible, POLL_MS);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', visible);
    const off = onNotificationsChanged(refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); window.removeEventListener('focus', visible); off(); };
  }, [refresh]);

  return (
    <Link to="/app/notifications" className="bell btn btn-secondary btn-sm" aria-label={`Notifications${count ? `, ${count} unread` : ''}`}>
      <Icon name={count > 0 ? 'notifications' : 'notifications-idle'} />{count > 0 && <span className="bell-count">{count > 99 ? '99+' : count}</span>}
    </Link>
  );
}
