import axios from 'axios';

// The API sits under the same path as the screens (for example /Subscription-Manager), unless another address is given.
export const API_ROOT = import.meta.env.VITE_API_BASE_URL || (import.meta.env.BASE_URL || '/').replace(/\/$/, '');

// The session lives in an httpOnly cookie the browser manages; the CSRF token is kept only in memory.
let csrfToken = '';
export const setCsrf = (t) => { csrfToken = t || ''; };

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

export const http = axios.create({
  baseURL: `${API_ROOT}/api/v1`,
  withCredentials: true,
  timeout: 20000,
});

http.interceptors.request.use((config) => {
  if (csrfToken && config.method !== 'get') config.headers['X-CSRF-Token'] = csrfToken;
  return config;
});

http.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401 && !err.config?.url?.startsWith('/auth/')) onUnauthorized();
    return Promise.reject(err);
  },
);

/** Normalises an axios error into { message, fields } for forms and toasts. */
export function apiError(err) {
  const e = err?.response?.data?.error;
  if (e) return { message: e.message, code: e.code, fields: e.details || {}, status: err.response.status };
  if (err?.code === 'ECONNABORTED') return { message: 'The request timed out. Please try again.', fields: {} };
  if (!err?.response) return { message: 'Cannot reach the server. Check your connection.', fields: {} };
  return { message: 'Something went wrong. Please try again.', fields: {} };
}

/** Unwraps { success, data, meta }. */
export const unwrap = (res) => res.data.data;
export const unwrapPage = (res) => ({ items: res.data.data, meta: res.data.meta });

// ---- Operator console: separate client, cookie and CSRF token from the customer app.
let operatorCsrf = '';
export const setOperatorCsrf = (t) => { operatorCsrf = t || ''; };

let onOperatorUnauthorized = () => {};
let onPasswordChangeRequired = () => {};
export const setOperatorHandlers = ({ unauthorized, passwordChange }) => {
  onOperatorUnauthorized = unauthorized || (() => {});
  onPasswordChangeRequired = passwordChange || (() => {});
};

export const opHttp = axios.create({
  baseURL: `${API_ROOT}/api/v1/platform-admin`,
  withCredentials: true,
  timeout: 20000,
});

opHttp.interceptors.request.use((config) => {
  if (operatorCsrf && config.method !== 'get') config.headers['X-CSRF-Token'] = operatorCsrf;
  return config;
});

opHttp.interceptors.response.use(
  (r) => r,
  (err) => {
    const status = err.response?.status;
    if (status === 401 && !err.config?.url?.startsWith('/auth/')) onOperatorUnauthorized();
    if (status === 403 && err.response?.data?.error?.code === 'PASSWORD_CHANGE_REQUIRED') onPasswordChangeRequired();
    return Promise.reject(err);
  },
);
