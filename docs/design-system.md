# Design system and UI standards

These rules are mandatory for every page and component. Do not add another font family or icon library without an explicit requirement.

## Typography: Montserrat only
- Loaded in `frontend/src/main.jsx` from `@fontsource/montserrat` (weights 400, 500, 600, 700; bundled with the app, so nothing is fetched from a third party).
- One token, `--font-sans`, in `frontend/src/styles.css`, with a sans-serif fallback. `html, body, button, input, textarea, select, table`, `<code>` and the chart text (Recharts) all use it.
- Weights: **400** body, **500** labels and navigation, **600** buttons and subheadings, **700** page headings and metrics. Use the tokens `--fw-regular/medium/semibold/bold`; no other weights.

## Icons: Font Awesome only
- Packages: `@fortawesome/fontawesome-svg-core`, `react-fontawesome`, `free-solid-svg-icons`, `free-regular-svg-icons`.
- Icons are chosen in **one place**, `components/common/Icon.jsx`, by concept name: `<Icon name="renewals" />`. Pages never import Font Awesome directly. A name that does not exist in the installed package fails the build.
- Common names: `dashboard`, `renewals`, `calendar`, `deadline`, `payments`, `receipt`, `company`, `team`, `notifications`, `reports`, `settings`, `add`, `edit`, `delete`, `search`, `filter`, `view`, `complete`, `success`, `warning`, `error`. The full list is the `ICONS` map.
- Use the shared components rather than placing icons by hand: `Button icon="add"`, `Card icon="..."`, `PageHeader icon="..."`, `Badge icon="..."`, `EmptyState icon="..."`. Status badges take `toneIcon(tone)` from `utils/format.js`, so a state looks the same on every page.
- Accessibility: icons are decorative and hidden from screen readers by default. An icon-only control must be a `<button>` with `aria-label` (and `title`), as in the modal close button. Keep a text label whenever clarity matters. Buttons are for actions, links are for navigation.
- No emoji or Unicode pictograms (arrows, ticks, crosses, bullets-as-icons). A test fails if any appear in the source.

## Tokens
Colours, spacing (`--space-1..6`), radii (`--radius-sm/--radius/--radius-lg`), shadows, type sizes (`--fs-*`) and control heights (`--control-h`, `--control-h-sm`) are defined once at the top of `styles.css` (with a dark-mode override for colours). New CSS should use them instead of literal values.

**Brand colour:** primary is `#D71920` (`--primary`; hover `--primary-d` #b0141a; tint `--primary-soft`). Dark mode uses a lighter `#f0494f` for contrast. Use the token, never a literal. The same hex is used for the email button, favicon and first chart colour.

## Shared components (`components/common/ui.jsx`)
`Button`, `Card`, `PageHeader`, `Badge`, `Field` (inputs, selects, textareas), `Modal`, `ConfirmDialog`, `DataTable`, `Pagination`, `EmptyState`, `ErrorState`, `Spinner`, `Async`; toasts in `Toast.jsx`. Build pages from these so typography, spacing, focus rings (`:focus-visible`) and responsive behaviour stay identical everywhere.

## Verification checklist (run before closing a frontend phase)
1. `npm test -w frontend` (includes `design-system.test.jsx`: fonts, weights, icon registry, no pictograms) and `npm run build`.
2. Look at the page at about 1366 px and about 390 px wide: no horizontal scroll, icons aligned with their text, buttons wrap cleanly.
3. In the browser, computed `font-family` of body, headings, buttons, inputs, tables, badges and chart text is Montserrat.
4. Every icon-only control has an accessible name; every form control has a label.
