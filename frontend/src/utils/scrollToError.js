/**
 * After a button is clicked, the first NEW error on the page (the red message at the top of a form, or a field's own
 * error) is scrolled into view, so it is never left off-screen. Works for every form and dialog without changes to them.
 */
const ERROR = '.form-error[role="alert"], .field.has-error';
const WAIT_MS = 20000; // a slow request may answer late

const inView = (el) => {
  const r = el.getBoundingClientRect();
  const bar = document.querySelector('.topbar')?.offsetHeight ?? 0; // the top bar stays on screen while scrolling
  return r.top >= bar && r.bottom <= window.innerHeight;
};

export function startErrorScroll() {
  let until = 0;
  let before = new Map();
  let queued = false;
  const snapshot = () => new Map([...document.querySelectorAll(ERROR)].map((el) => [el, el.textContent]));

  const arm = (e) => {
    const button = e.target?.closest?.('button');
    if (e.type === 'click' && (!button || button.disabled)) return;
    before = snapshot();
    until = Date.now() + WAIT_MS;
  };

  const check = () => {
    queued = false;
    if (Date.now() > until) return;
    // new, or with a different message than before the click
    const found = [...document.querySelectorAll(ERROR)].find((el) => !before.has(el) || before.get(el) !== el.textContent);
    if (!found) return;
    until = 0;
    if (inView(found)) return;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    found.scrollIntoView?.({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    // a field's own error: the cursor goes there too
    found.querySelector?.('[aria-invalid="true"]')?.focus?.({ preventScroll: true });
  };

  const observer = new MutationObserver(() => {
    if (queued || Date.now() > until) return;
    queued = true;
    requestAnimationFrame(check);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'aria-invalid'] });
  document.addEventListener('click', arm, true);
  document.addEventListener('submit', arm, true);
  return () => {
    observer.disconnect();
    document.removeEventListener('click', arm, true);
    document.removeEventListener('submit', arm, true);
  };
}
