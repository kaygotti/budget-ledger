# Budget ledger

A small web app for tracking income, expenses and monthly budgets, served by GitHub Pages.

## Pages

- `index.html` is Home: add entries, set categories (with Spending, Savings/Investing, and Debt payoff roles + priority pins) and budgets, import and export.
- `dashboard.html` is the Dashboard: month-by-month charts, true cash-flow KPIs, instant zero-token signals, on-demand Claude AI budget coach, and sticky-column tables with a tab for each person plus Combined.
- `goals.html` is Goals: Savings & Investment account balance tracking, 30-second Month-End Balance Check-In, and an interactive Debt Snowball / Avalanche / Keep-in-Pocket payoff simulator.

## Files

- `assets/shell.js` is the shared header, menu, theme toggle, sign-in, sign-out, and normalization helpers. Every page loads it.
- `assets/ledger.js`, `assets/dashboard.js`, and `assets/goals.js` are the code for each page.
- `assets/app.css` is the one stylesheet.
- `assets/supabase.js` is the Supabase client library, vendored unmodified.
- `supabase/schema.sql` documents the database tables, constraints, RPCs, and access rules.
- `supabase/functions/budget-summary/index.ts` is the JWT-verified Supabase Edge Function powering the on-demand Claude AI summary.

## Data

Sign-in and data are handled by Supabase. Each account can change only its own budget and goals. People on the ledger's member list can view each other's budgets and run non-persisted what-if debt simulations on each other's tabs. No personal budget data is stored in this repository.

## Publishing

The site is served from the `gh-pages` branch. Keep `main` and `gh-pages` on the same commit.
When a script or stylesheet changes, bump the `?v=` number on its link in all HTML pages so browsers pick up the new file.
