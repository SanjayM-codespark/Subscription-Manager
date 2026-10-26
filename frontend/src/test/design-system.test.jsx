import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Icon, ICON_NAMES } from '../components/common/Icon.jsx';
import { Button, EmptyState, Modal } from '../components/common/ui.jsx';

const src = (...p) => fs.readFileSync(path.resolve(__dirname, '..', ...p), 'utf8');

describe('Montserrat', () => {
  it('is the only font family and all four weights are loaded', () => {
    const css = src('styles.css');
    expect(css).toMatch(/--font-sans:\s*'Montserrat'/);
    expect(css).not.toMatch(/Inter|Roboto,\s*sans-serif;\s*\}/);
    const fontFamilies = [...css.matchAll(/font-family:\s*([^;}]+)/g)].map((m) => m[1].trim());
    expect(fontFamilies.every((f) => f === 'var(--font-sans)' || f.includes('var(--font-sans)'))).toBe(true);
    const main = src('main.jsx');
    for (const w of [400, 500, 600, 700]) expect(main).toContain(`@fontsource/montserrat/${w}.css`);
  });

  it('only uses the four approved weights', () => {
    const weights = [...src('styles.css').matchAll(/font-weight:\s*([^;}]+)/g)].map((m) => m[1].trim());
    const allowed = new Set(['var(--fw-regular)', 'var(--fw-medium)', 'var(--fw-semibold)', 'var(--fw-bold)', '400', '500', '600', '700']);
    expect(weights.filter((w) => !allowed.has(w))).toEqual([]);
  });

  it('form controls and tables inherit the shared family', () => {
    expect(src('styles.css')).toMatch(/html, body, button, input, textarea, select, table \{ font-family: var\(--font-sans\); \}/);
  });
});

describe('Font Awesome icons', () => {
  it('every registered icon renders as an SVG that is hidden from screen readers', () => {
    for (const name of ICON_NAMES) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector('svg');
      expect(svg, name).not.toBeNull();
      expect(svg.getAttribute('aria-hidden'), name).toBe('true');
      unmount();
    }
  });

  it('a meaningful icon gets an accessible name', () => {
    render(<Icon name="warning" label="Warning" />);
    expect(screen.getByRole('img', { name: 'Warning' })).toBeInTheDocument();
  });

  it('an unknown icon renders nothing instead of breaking the page', () => {
    const { container } = render(<Icon name="does-not-exist" />);
    expect(container.querySelector('svg')).toBeNull();
  });

  it('buttons keep their text label; the icon is decorative', () => {
    render(<Button icon="add">Add renewal</Button>);
    const btn = screen.getByRole('button', { name: 'Add renewal' });
    expect(btn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('the dialog close control is an icon-only button with an accessible name', () => {
    render(<Modal title="Example" onClose={() => {}}>body</Modal>);
    expect(screen.getByRole('button', { name: 'Close' }).querySelector('svg')).not.toBeNull();
  });

  it('empty states show an icon', () => {
    const { container } = render(<EmptyState title="Nothing here" />);
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('no emoji or Unicode pictograms remain in UI source (one icon library only)', () => {
    const files = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'test') walk(p); else if (/\.(jsx|js)$/.test(e.name)) files.push(p);
    });
    walk(path.resolve(__dirname, '..'));
    const offenders = files.filter((f) => /[←-⇿☀-➿\u{1F000}-\u{1FAFF}＋×]/u.test(fs.readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
