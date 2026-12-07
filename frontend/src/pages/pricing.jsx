import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { billing } from '../api/index.js';
import { useAsync } from '../hooks/useAsync.js';
import { useCountry } from '../hooks/useCountry.js';
import { Badge, Button, ErrorState, Field, Spinner } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { formatMinor, intervalAdj, intervalLabel } from '../utils/format.js';
import { SHOW_PERSONAL } from '../utils/oldScreens.js';

const CHECKOUT_KEY = 'rm.checkout';

/** Remembers what the visitor chose and what they were shown, so registration can detect a stale price. */
export function saveChoice(choice) { try { sessionStorage.setItem(CHECKOUT_KEY, JSON.stringify(choice)); } catch { /* storage may be unavailable */ } }
export function readChoice() { try { return JSON.parse(sessionStorage.getItem(CHECKOUT_KEY) ?? 'null'); } catch { return null; } }
export function clearChoice() { try { sessionStorage.removeItem(CHECKOUT_KEY); } catch { /* ignore */ } }

/** The tax wording for a price, from the rules the administrator configured. */
export function TaxNote({ price }) {
  if (!price) return null;
  if (price.taxInclusive) return <small className="muted">{price.taxNote || (price.taxLabel ? `Includes ${price.taxLabel}.` : 'Includes applicable taxes.')}</small>;
  if (price.taxMinor > 0) {
    return <small className="muted">+ {formatMinor(price.taxMinor, price.currency, price.exponent)} {price.taxLabel || 'tax'}{price.taxRatePercent ? ` (${price.taxRatePercent}%)` : ''} = <strong>{formatMinor(price.totalMinor, price.currency, price.exponent)}</strong> at checkout.</small>;
  }
  return <small className="muted">{price.taxNote || 'Applicable taxes are not included.'}</small>;
}

export function PlanCard({ plan, interval, market, action, showTrial = true }) {
  const price = plan.prices[interval];
  const yearly = interval === 'year';
  const trial = showTrial && price ? plan.trial : null;
  return (
    <article className={`plan-card ${plan.recommended ? 'is-recommended' : ''}`} aria-labelledby={`plan-${plan.code}`}>
      {plan.recommended && <Badge tone="info" icon="star">Best value</Badge>}
      <h3 id={`plan-${plan.code}`}>{plan.name}</h3>
      <p className="muted plan-desc">{plan.description}</p>
      {price ? (
        <div className="plan-price" aria-label={`${formatMinor(price.perMonthMinor, price.currency, price.exponent)} ${price.currency} per month${yearly ? `, billed yearly at ${formatMinor(price.amountMinor, price.currency, price.exponent)}` : ''}`}>
          <span className="plan-amount">{formatMinor(price.perMonthMinor, price.currency, price.exponent)}</span>
          <span className="muted plan-unit">{price.currency} · per month</span>
          {yearly && <small className="muted plan-billed">Billed yearly as <strong>{formatMinor(price.amountMinor, price.currency, price.exponent)}</strong></small>}
          {yearly && price.savingPercent > 0 && <Badge tone="success">Save {price.savingPercent}%</Badge>}
          <TaxNote price={price} />
        </div>
      ) : (
        <div className="plan-price"><span className="muted">Not available in {market?.name ?? 'your country'} for {intervalAdj(interval).toLowerCase()} billing.</span></div>
      )}
      {trial && (
        <div className="plan-trial">
          <Badge tone="success" icon="trial">Free trial available</Badge>
          <strong className="plan-trial-days">{trial.days} {trial.days === 1 ? 'Day' : 'Days'} Free Trial</strong>
          <small className="muted">No payment details needed. After the trial, upgrade to the paid plan ({formatMinor(price.totalMinor, price.currency, price.exponent)} {price.currency}, {yearly ? 'billed yearly' : 'billed monthly'}) to continue using the service.</small>
        </div>
      )}
      <ul className="plan-features">
        {plan.highlights.map((h) => <li key={h}><Icon name="success" />{h}</li>)}
      </ul>
      {action(price)}
    </article>
  );
}

/**
 * Landing-page pricing: one country selector drives every price on the page. Inside the account, `country` pins the
 * market of the customer's subscription, `embedded` drops the page heading, and `action(plan, price, ctx)` replaces
 * the default "Choose" link with the account's own checkout button.
 */
export function PricingSection({ country: pinned, embedded, action }) {
  const [params] = useSearchParams();
  const auto = useCountry(pinned ?? params.get('country'));
  const country = pinned ?? auto.country;
  const [interval, setInterval_] = useState('year');
  // wait for the country lookup so the first prices shown are the right ones, not the default market's
  const pricing = useAsync(() => (auto.detecting ? Promise.resolve(null) : billing.pricing(country)), [country, auto.detecting]);
  const plans = useMemo(() => (pricing.data?.plans ?? []).filter((p) => SHOW_PERSONAL || p.audience !== 'personal'), [pricing.data]);
  const intervals = useMemo(() => [...new Set(plans.flatMap((p) => p.intervals))], [plans]);
  const shown = intervals.includes(interval) ? interval : intervals[0] ?? 'month';
  // the best saving any plan gets on yearly billing, as calculated by the server
  const maxSaving = Math.max(0, ...plans.map((p) => p.prices.year?.savingPercent ?? 0));

  return (
    <section id={embedded ? undefined : 'pricing'} className="pricing" aria-labelledby={embedded ? undefined : 'pricing-title'} aria-label={embedded ? 'Plans' : undefined}>
      {!embedded && <p className="lp-eyebrow pricing-eyebrow">Pricing</p>}
      {!embedded && <h2 id="pricing-title">Simple, transparent pricing</h2>}
      <p className="muted pricing-sub">{embedded ? 'Prices are in your subscription currency. Nothing is charged automatically; you pay when you choose a plan.' : 'Prices are shown in the currency of your country. Every plan renews by a fresh payment, so nothing is ever charged automatically.'}</p>
      <div className="pricing-controls">
        {intervals.length > 1 && (
          <div className="seg" role="group" aria-label="Billing period">
            {intervals.map((i) => <button key={i} type="button" aria-pressed={shown === i} className={shown === i ? 'is-active' : ''} onClick={() => setInterval_(i)}>{intervalAdj(i)}</button>)}
          </div>
        )}
        {intervals.includes('year') && maxSaving > 0 && <span className="lp-saving-hint">Save up to {maxSaving}% with yearly billing</span>}
      </div>
      {(auto.detecting || (pricing.loading && !pricing.data)) && <div className="plans" role="status" aria-busy="true"><span className="sr-only">Finding prices for your country</span>{[0, 1, 2].map((i) => <div key={i} className="plan-skeleton" />)}</div>}
      {pricing.error && <ErrorState message={pricing.error} onRetry={pricing.reload} />}
      {pricing.data?.fallbackUsed && <p className="form-notice" role="status"><Icon name="info" />Plans are not priced for {pricing.data.requestedCountry} yet, so these are {pricing.data.market.name} prices in {pricing.data.market.currency}.</p>}
      {pricing.data?.unavailable && <p className="form-notice" role="status"><Icon name="info" />Plans are not available in your country yet. Choose another country to see prices.</p>}
      {pricing.data && !pricing.data.unavailable && (
        <div className="plans">
          {plans.map((p) => (
            <PlanCard key={p.code} plan={p} interval={shown} market={pricing.data.market} showTrial={!action} action={(price) => {
              if (price && action) return action(p, price, { interval: shown, countryCode: pricing.data.market.countryCode });
              if (!price) return <Button variant="secondary" disabled>Unavailable</Button>;
              const base = `/register?plan=${p.code}&interval=${shown}&country=${pricing.data.market.countryCode}`;
              const remember = () => saveChoice({ planCode: p.code, interval: shown, country: pricing.data.market.countryCode, currency: price.currency, totalMinor: price.totalMinor });
              // a plan with a free trial leads with it; paying straight away stays one click away
              return p.trial ? (
                <>
                  <Link className={`btn ${p.recommended ? 'btn-primary' : 'btn-secondary'}`} to={`${base}&trial=1`} onClick={remember}><Icon name="trial" />Start Free Trial</Link>
                  <Link className="plan-subscribe-link" to={base} onClick={remember}>Or subscribe now</Link>
                </>
              ) : (
                <Link className={`btn ${p.recommended ? 'btn-primary' : 'btn-secondary'}`} to={base} onClick={remember}><Icon name="card" />Choose {p.name}</Link>
              );
            }} />
          ))}
          {plans.length === 0 && <p className="muted">Plans will be published soon.</p>}
        </div>
      )}
    </section>
  );
}
