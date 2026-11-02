import { useEffect, useState } from 'react';

const DETECT_URL = 'https://api.country.is/';
const CACHE = 'rm.detectedCountry';
const readCache = () => { try { return sessionStorage.getItem(CACHE); } catch { return null; } }; // '' means "tried, no answer"
const writeCache = (v) => { try { sessionStorage.setItem(CACHE, v); } catch { /* storage may be unavailable */ } };

/**
 * The visitor's country for pricing: the one carried in the page address (?country=IN, set when a plan was chosen),
 * otherwise the country api.country.is reports for the visitor's IP address (asked once per browser session; the visitor's
 * IP necessarily reaches that service). If it cannot be determined, `country` stays null and the server prices its default
 * market (United States). Browser language and timezone are not used.
 */
export function useCountry(fromUrl) {
  const explicit = /^[A-Z]{2}$/.test(fromUrl ?? '') ? fromUrl : null;
  const cached = readCache();
  const [detected, setDetected] = useState(cached || null);
  const [detecting, setDetecting] = useState(!explicit && cached === null);

  useEffect(() => {
    if (explicit || cached !== null) return undefined;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    fetch(DETECT_URL, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { const c = /^[A-Z]{2}$/.test(j?.country ?? '') ? j.country : ''; writeCache(c); setDetected(c || null); })
      .catch(() => writeCache(''))
      .finally(() => { clearTimeout(timer); setDetecting(false); });
    return () => { clearTimeout(timer); ctl.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [explicit]);

  return { country: explicit ?? detected, detecting };
}
