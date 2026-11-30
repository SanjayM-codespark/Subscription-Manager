import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faAnglesLeft, faAnglesRight, faScaleBalanced, faEyeSlash, faArrowLeft, faArrowRight, faCopy, faSort, faSortDown, faSortUp, faBan, faBars, faBell, faBoxArchive, faBuilding, faCalendarCheck, faCalendarDays,
  faChartColumn, faCheck, faChevronLeft, faChevronRight, faCircleCheck, faCircleExclamation, faCircleInfo, faCircleNotch,
  faClipboardList, faClock, faClockRotateLeft, faDownload, faEnvelope, faEye, faFileCsv, faFilter, faFloppyDisk, faGauge,
  faGear, faHouse, faKey, faMagnifyingGlass, faMobileScreen, faMoneyBillWave, faPaperclip, faPaperPlane, faPenToSquare,
  faPlus, faReceipt, faRepeat, faRightFromBracket, faRightToBracket, faRotateRight, faShieldHalved, faSliders, faTags,
  faTrash, faTriangleExclamation, faUpload, faUser, faUserPlus, faUsers, faUserShield, faXmark,
  faHourglassHalf, faChevronDown, faFileInvoice, faFilePdf, faCreditCard, faGlobe, faStar, faLock, faLayerGroup, faPlug, faCoins, faAddressBook, faHandshake, faArrowsRotate,
} from '@fortawesome/free-solid-svg-icons';
import { faBell as faBellOutline } from '@fortawesome/free-regular-svg-icons';

/**
 * The only place icons are chosen. Pages refer to icons by concept name (`<Icon name="renewals" />`),
 * so the same concept always looks the same everywhere and swapping a glyph is a one-line change.
 * A missing export fails the build, which is how every icon here is verified to exist.
 */
const ICONS = {
  // navigation and areas
  dashboard: faGauge, renewals: faCalendarCheck, calendar: faCalendarDays, deadline: faClock, repeat: faRepeat,
  payments: faMoneyBillWave, receipt: faReceipt, company: faBuilding, team: faUsers, user: faUser, invite: faUserPlus,
  notifications: faBell, 'notifications-idle': faBellOutline, reports: faChartColumn, settings: faGear, categories: faTags,
  reminders: faClock, audit: faClipboardList, security: faShieldHalved, devices: faMobileScreen, operator: faUserShield,
  config: faSliders, home: faHouse, history: faClockRotateLeft, key: faKey, email: faEnvelope,
  // actions
  add: faPlus, edit: faPenToSquare, delete: faTrash, search: faMagnifyingGlass, filter: faFilter, view: faEye, close: faXmark,
  menu: faBars, back: faArrowLeft, next: faArrowRight, prev: faChevronLeft, forward: faChevronRight, signin: faRightToBracket,
  signout: faRightFromBracket, cancel: faBan, archive: faBoxArchive, complete: faCircleCheck, save: faFloppyDisk, send: faPaperPlane,
  hide: faEyeSlash, legal: faScaleBalanced, first: faAnglesLeft, last: faAnglesRight, copy: faCopy, sort: faSort, 'sort-asc': faSortUp, 'sort-desc': faSortDown,
  down: faChevronDown, trial: faHourglassHalf, card: faCreditCard, globe: faGlobe, star: faStar, lock: faLock, plans: faLayerGroup, webhook: faPlug, price: faCoins,
  clients: faAddressBook, services: faHandshake, renew: faArrowsRotate, retry: faRotateRight, download: faDownload, invoice: faFileInvoice, pdf: faFilePdf, csv: faFileCsv, upload: faUpload, attach: faPaperclip, confirm: faCheck,
  // status
  success: faCircleCheck, warning: faTriangleExclamation, error: faCircleExclamation, info: faCircleInfo, loading: faCircleNotch,
};

/**
 * Decorative by default (hidden from screen readers). Pass `label` only for an icon that carries meaning
 * on its own; icon-only buttons should name the *button* with aria-label instead.
 */
export function Icon({ name, label, spin, className = '', ...rest }) {
  const icon = ICONS[name];
  if (!icon) {
    if (import.meta.env.DEV) console.warn(`Unknown icon "${name}"`);
    return null;
  }
  const a11y = label ? { role: 'img', 'aria-label': label, 'aria-hidden': false } : { 'aria-hidden': true };
  return <FontAwesomeIcon icon={icon} fixedWidth spin={spin} className={`icon ${className}`.trim()} {...a11y} {...rest} />;
}

export const ICON_NAMES = Object.keys(ICONS);
