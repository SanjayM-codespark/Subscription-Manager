import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/common/Icon.jsx';
import { PricingSection } from './pricing.jsx';
import { PublicFooter } from './public.jsx';
import './landing.css';

// Every claim on this page describes something the application does today. There are no customer counts, logos,
// testimonials or certifications, and the dashboard preview is labelled as sample data.

const NAV = [['features', 'Features'], ['how-it-works', 'How It Works'], ['pricing', 'Pricing'], ['faq', 'FAQ']];

/** Which section is on screen, so the matching nav link can be marked as the current one. */
function useActiveSection(ids) {
  const [active, setActive] = useState('');
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const seen = new Map();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting ? e.intersectionRatio : 0);
      const best = [...seen].sort((a, b) => b[1] - a[1])[0];
      setActive(best && best[1] > 0 ? best[0] : '');
    }, { rootMargin: '-30% 0px -50% 0px', threshold: [0, 0.1, 0.5] });
    ids.forEach((id) => { const el = document.getElementById(id); if (el) io.observe(el); });
    return () => io.disconnect();
  }, [ids]);
  return active;
}

const SECTION_IDS = NAV.map(([id]) => id);

function Header() {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const button = useRef(null);
  const panel = useRef(null);
  const active = useActiveSection(SECTION_IDS);

  const close = (refocus = false) => { setOpen(false); if (refocus) button.current?.focus(); };

  // Escape closes the menu and gives focus back to its button; a click elsewhere or a wider window closes it too
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') close(true); };
    const onDown = (e) => { if (!panel.current?.contains(e.target) && !button.current?.contains(e.target)) close(); };
    const onResize = () => { if (window.innerWidth >= 900) close(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    panel.current?.querySelector('a')?.focus();
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); window.removeEventListener('resize', onResize); };
  }, [open]);

  return (
    <header className="lp-header">
      <div className="lp-container lp-header-row">
        <Link to="/" className="lp-brand" aria-label="Subscription Manager, home">
          <span className="brand-mark" aria-hidden><Icon name="confirm" /></span>
          <span className="lp-brand-name">Subscription Manager</span>
        </Link>
        <nav className="lp-nav" aria-label="Main">
          {NAV.map(([id, label]) => <a key={id} href={`#${id}`} aria-current={active === id ? 'true' : undefined}>{label}</a>)}
        </nav>
        <div className="lp-actions">
          <Link to="/login" className="btn btn-secondary"><Icon name="signin" />Login</Link>
          <a href="#pricing" className="btn btn-primary">Get Started</a>
        </div>
        <button ref={button} type="button" className="lp-menu-btn icon-btn" aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} aria-controls={menuId} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'close' : 'menu'} />
        </button>
      </div>
      <div id={menuId} ref={panel} className="lp-mobile" hidden={!open}>
        <nav aria-label="Mobile">
          {NAV.map(([id, label]) => <a key={id} href={`#${id}`} onClick={() => close()}>{label}</a>)}
        </nav>
        <div className="lp-mobile-actions">
          <Link to="/login" className="btn btn-secondary" onClick={() => close()}><Icon name="signin" />Login</Link>
          <a href="#pricing" className="btn btn-primary" onClick={() => close()}>Get Started</a>
        </div>
      </div>
    </header>
  );
}

const SAMPLE_ROWS = [
  ['company', 'Unit rental · Shop A-12', 'in 3 days', 'warn', 'Due soon'],
  ['team', 'Tuition · Term fees', 'in 12 days', 'info', 'Upcoming'],
  ['security', 'Maintenance contract', 'in 26 days', 'info', 'Upcoming'],
  ['receipt', 'Invoice INV-0042', '2 days ago', 'danger', 'Overdue'],
];
const SAMPLE_BARS = [38, 54, 42, 72, 50, 64];
const SAMPLE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];

/** A drawn example of the dashboard. It is built from CSS only and says plainly that it shows sample data. */
function ProductPreview() {
  return (
    <figure className="lp-preview">
      <div className="lp-window" aria-hidden>
        <div className="lp-window-bar"><i /><i /><i /><b>Dashboard</b></div>
        <div className="lp-window-body">
          <div className="lp-tiles">
            <div className="lp-tile"><small>Active subscriptions</small><strong>24</strong></div>
            <div className="lp-tile"><small>Due in 30 days</small><strong>5</strong></div>
            <div className="lp-tile is-alert"><small>Overdue</small><strong>1</strong></div>
          </div>
          <div className="lp-panels">
            <div className="lp-panel">
              <div className="lp-panel-title">Expiring soon</div>
              <ul className="lp-rows">
                {SAMPLE_ROWS.map(([icon, name, when, tone, label]) => (
                  <li key={name}>
                    <span className="lp-row-icon"><Icon name={icon} /></span>
                    <span className="lp-row-text"><b>{name}</b><small>{when}</small></span>
                    <span className={`badge badge-${tone}`}>{label}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="lp-panel">
              <div className="lp-panel-title">Renewals by month</div>
              <div className="lp-bars">
                {SAMPLE_BARS.map((h, i) => <span key={SAMPLE_MONTHS[i]} style={{ height: `${h}%` }}><em>{SAMPLE_MONTHS[i]}</em></span>)}
              </div>
            </div>
          </div>
          <div className="lp-reminder">
            <span className="lp-row-icon is-accent"><Icon name="notifications" /></span>
            <span className="lp-row-text"><b>Reminder</b><small>Emailed to the client: rental renews in 3 days</small></span>
          </div>
        </div>
      </div>
      <figcaption>Illustrative example with sample data</figcaption>
    </figure>
  );
}

function Hero() {
  return (
    <section className="lp-hero" aria-labelledby="hero-title">
      <div className="lp-container lp-hero-grid">
        <div className="lp-hero-copy">
          <p className="lp-eyebrow">Subscription Manager</p>
          <h1 id="hero-title">Run Every Client Subscription in One Place.</h1>
          <p className="lp-lead">For businesses that bill clients again and again: rentals, tuition, maintenance contracts, IT services and more. Track each subscription, invoice on time, remind clients before expiry and collect payment.</p>
          <div className="lp-cta-row">
            <a href="#pricing" className="btn btn-primary lp-btn-lg">Explore Plans<Icon name="next" /></a>
            <a href="#how-it-works" className="btn btn-secondary lp-btn-lg">See How It Works</a>
          </div>
          <ul className="lp-checks">
            <li><Icon name="success" />Email reminders to clients and staff</li>
            <li><Icon name="success" />Invoices, receipts and statements</li>
            <li><Icon name="success" />Client portal with online payment</li>
          </ul>
        </div>
        <ProductPreview />
      </div>
    </section>
  );
}

const FEATURES = [
  ['clients', 'Clients and Dependents', 'Keep each client with contacts, your own fields and documents, plus the people they pay for, such as students. Import clients and subscriptions from a spreadsheet.'],
  ['renew', 'Subscriptions and Renewals', 'Build a catalogue of what you sell, subscribe clients to it with a billing schedule, then quote, renew, suspend or cancel. Act on many at once.'],
  ['invoice', 'Invoices and Money', 'Create invoices from the schedule, record payments and send receipts. Track client credit, deposits and statements.'],
  ['notifications', 'Automatic Reminders', 'Email clients and your team before expiry, due dates, visits and document expiry, with your own wording, skipping weekends and holidays.'],
  ['payments', 'Client Portal and Online Payment', 'Send a client a private link to see their invoices and documents, approve a renewal quotation and pay with your own Razorpay account.'],
  ['team', 'Team, Tasks and Reports', 'Give each person a role, schedule visits and tasks, and follow revenue, dues and expiries on the dashboard and reports.'],
];

function Features() {
  return (
    <section id="features" className="lp-section" aria-labelledby="features-title">
      <div className="lp-container">
        <div className="lp-head">
          <p className="lp-eyebrow">Features</p>
          <h2 id="features-title">Everything from the first sale to the next renewal</h2>
          <p className="lp-sub">One organised place for who subscribes to what, what is owed and what expires next.</p>
        </div>
        <div className="lp-feature-grid">
          {FEATURES.map(([icon, title, text]) => (
            <article key={title} className="lp-feature">
              <span className="lp-feature-icon"><Icon name={icon} /></span>
              <h3>{title}</h3>
              <p>{text}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

const STEPS = [
  ['Create Your Company', 'Choose a plan or start a free trial, confirm your email and set up your company with its services and invoice details.'],
  ['Add Clients and Subscriptions', 'Enter them one by one or import them from a spreadsheet. The billing schedule is worked out for you.'],
  ['Bill, Remind and Renew', 'Send invoices and reminders, record or collect payments, and renew from your dashboard.'],
];

function HowItWorks() {
  return (
    <section id="how-it-works" className="lp-section lp-section-alt" aria-labelledby="how-title">
      <div className="lp-container">
        <div className="lp-head">
          <p className="lp-eyebrow">How It Works</p>
          <h2 id="how-title">Up and running in three steps</h2>
        </div>
        <ol className="lp-steps">
          {STEPS.map(([title, text], i) => (
            <li key={title}>
              <span className="lp-step-no" aria-hidden>{i + 1}</span>
              <h3><span className="sr-only">Step {i + 1}: </span>{title}</h3>
              <p>{text}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

const TRUST = [
  ['calendar', 'Know what expires and when', 'Expiring and overdue items are on your dashboard, in your company\'s timezone.'],
  ['receipt', 'Know who owes what', 'Dues, ageing, statements and receipts come from the same invoices.'],
  ['categories', 'Keep the history', 'Every term, invoice and payment of a client stays on file.'],
  ['security', 'Control who sees what', 'Roles limit each person to their work, and changes are recorded in an audit history.'],
];

function Trust() {
  return (
    <section className="lp-section" aria-labelledby="trust-title">
      <div className="lp-container lp-trust">
        <div className="lp-trust-intro">
          <p className="lp-eyebrow">Why teams use it</p>
          <h2 id="trust-title">Stay organized, stay ahead</h2>
          <p className="lp-sub">Money clients pay online goes to your own payment account.</p>
        </div>
        <ul className="lp-trust-list">
          {TRUST.map(([icon, title, text]) => (
            <li key={title}>
              <span className="lp-feature-icon"><Icon name={icon} /></span>
              <div><h3>{title}</h3><p>{text}</p></div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

const FAQS = [
  ['What is Subscription Manager?', 'It is a web application for businesses that bill clients repeatedly. It holds your clients, what they subscribe to, their invoices and payments, and reminds them and your team before each date.'],
  ['What kinds of business is it for?', 'Any business with repeat billing, for example property rental, tuition and training, maintenance contracts, IT and digital services. Ready-made service presets help you start.'],
  ['How do reminders work?', 'Reminders go by email, on the days you set, before and after expiry and due dates, and before visits and document expiry. You can switch them off for a company, a client or a subscription. WhatsApp messages are not available yet.'],
  ['Can my clients pay online?', 'Yes, once you add your own Razorpay keys. Clients pay from a private link; you can also record payments received by other means.'],
  ['How does subscription pricing vary by country?', 'Each plan has a price set for each supported country, in that country\'s currency. We use your approximate location to show the matching prices. If plans are not priced for your country, the United States prices are shown instead.'],
  ['How do I access my account after registration?', 'Choose a plan, enter your details and pay, or start a free trial. Your account is activated only after the payment is confirmed, then you receive an email with a link to verify your address. After that you can sign in with Login.'],
  ['Is there a free trial?', 'Plans that show a free trial let you start without entering any payment details. Register, verify your email and use the plan for the trial period. Nothing is charged automatically: when the trial ends you can upgrade to the paid plan, or keep a read-only account with your data intact.'],
  ['What happens when my subscription expires?', 'Subscriptions do not renew automatically; you pay again to extend them. When a paid term ends there is a short grace period. After that your company becomes read-only: your data is kept and can still be viewed, but nothing can be added or changed and reminders pause until you renew.'],
];

function Faq() {
  const [open, setOpen] = useState(0);
  const base = useId();
  return (
    <section id="faq" className="lp-section lp-section-alt" aria-labelledby="faq-title">
      <div className="lp-container lp-faq">
        <div className="lp-head">
          <p className="lp-eyebrow">FAQ</p>
          <h2 id="faq-title">Frequently asked questions</h2>
        </div>
        <div className="lp-accordion">
          {FAQS.map(([q, a], i) => {
            const isOpen = open === i;
            return (
              <div key={q} className={`lp-qa ${isOpen ? 'is-open' : ''}`}>
                <h3>
                  <button type="button" id={`${base}-q${i}`} aria-expanded={isOpen} aria-controls={`${base}-a${i}`} onClick={() => setOpen(isOpen ? -1 : i)}>
                    <span>{q}</span><Icon name="down" />
                  </button>
                </h3>
                <div id={`${base}-a${i}`} role="region" aria-labelledby={`${base}-q${i}`} hidden={!isOpen}><p>{a}</p></div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section className="lp-final" aria-labelledby="final-title">
      <div className="lp-container lp-final-inner">
        <h2 id="final-title">Never Lose Track of a Renewal.</h2>
        <p>Bring clients, subscriptions, invoices and reminders into one place.</p>
        <a href="#pricing" className="btn btn-primary lp-btn-lg">Explore Plans<Icon name="next" /></a>
      </div>
    </section>
  );
}

export function Landing() {
  return (
    <div className="public-page landing">
      <a href="#main" className="lp-skip">Skip to content</a>
      <Header />
      <main id="main">
        <Hero />
        <Features />
        <HowItWorks />
        <PricingSection />
        <Trust />
        <Faq />
        <FinalCta />
      </main>
      <PublicFooter />
    </div>
  );
}
