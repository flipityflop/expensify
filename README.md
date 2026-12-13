# Expense Tracker

Personal expense + income tracker. Hosted on Vercel with a Turso (libSQL) database.

## Tech Stack

- **Hosting**: Vercel (serverless Node.js function)
- **Database**: Turso (hosted SQLite via `@libsql/client`)
- **Backend**: Express.js
- **Frontend**: Vanilla HTML/CSS/JS + Chart.js (CDN)
- **Auth**: Single password via `APP_PASSWORD` env var, stored as Bearer token in `localStorage`

## Environment Variables

Required in both `.env` (local) and Vercel dashboard (production):

| Var | Purpose |
|-----|---------|
| `TURSO_DATABASE_URL` | Turso database URL (use `https://` prefix, not `libsql://`, for serverless) |
| `TURSO_AUTH_TOKEN` | Turso auth token (generate via Turso dashboard) |
| `APP_PASSWORD` | Password to log into the app |
| `MCP_SECRET` | Optional. Turns on the read-only AI connector at `/mcp/<MCP_SECRET>`; at least 32 characters |
| `MCP_TURSO_AUTH_TOKEN` | Optional. A **read-only** Turso token the connector reads with, so the database refuses any write from it |

See `.env.example` for the template.

## Local Development

```
npm install
npm start
```

Then open `http://localhost:3000`. Uses the same Turso database as production by default — there is no separate local database.

## Database Schema

```sql
CREATE TABLE expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    amount REAL NOT NULL,
    is_positive INTEGER DEFAULT 0,             -- 0 = expense, 1 = income
    expense_date TEXT NOT NULL,                -- YYYY-MM-DD
    category TEXT NOT NULL,
    what TEXT NOT NULL,                        -- short description
    notes TEXT,                                -- FROZEN: pre-v3 backup, never written
    merchant TEXT,                             -- where (optional)
    event TEXT,                                -- why (optional, e.g. trip name)
    is_taxable INTEGER DEFAULT 0,              -- only meaningful for income
    submission_date TEXT DEFAULT CURRENT_TIMESTAMP,
    version INTEGER DEFAULT 1                  -- 1 = pre-Vercel migration, 2 = after
);

CREATE TABLE budget_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL UNIQUE,             -- or a reserved plan key, below
    amount REAL NOT NULL,
    period TEXT NOT NULL DEFAULT 'monthly',    -- 'monthly' | 'yearly'
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE budget_targets (                  -- a monthly group's budget set by hand
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,                    -- a monthly category
    month TEXT NOT NULL,                       -- YYYY-MM it applies to
    amount REAL NOT NULL,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (category, month)
);

CREATE TABLE debts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    total REAL NOT NULL,                       -- originally owed
    paid REAL NOT NULL DEFAULT 0,              -- cleared so far; remaining = total - paid
    notes TEXT,
    as_of TEXT,                                -- YYYY-MM-DD the balance is current as of
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE fixed_expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,                    -- one of the expense categories
    name TEXT NOT NULL,                        -- e.g. Phone, inside Bills & Insurance
    amount REAL NOT NULL,                      -- per `frequency`
    frequency TEXT NOT NULL DEFAULT 'monthly', -- 'monthly' | 'yearly'
    due_day INTEGER,                           -- 1-31, null = no due date
    due_month INTEGER,                         -- 1-12, yearly ones only
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE credit_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    balance REAL NOT NULL DEFAULT 0,           -- owed now; below 0 when in credit
    balance_as_of TEXT,                        -- YYYY-MM-DD the balance was read
    apr REAL,                                  -- percentage, e.g. 24.99; null = not known
    annual_fee REAL NOT NULL DEFAULT 0,
    fee_renewal TEXT,                          -- YYYY-MM-DD the fee posts; rolled forward yearly on the page
    notes TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE investment_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'Brokerage',    -- one of INVESTMENT_KINDS
    balance REAL NOT NULL DEFAULT 0,           -- what it is worth now
    balance_as_of TEXT,                        -- YYYY-MM-DD the balance was read
    contribution REAL NOT NULL DEFAULT 0,      -- paid in each month
    notes TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE retirement_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '401(k)',       -- one of RETIREMENT_KINDS
    balance REAL NOT NULL DEFAULT 0,
    balance_as_of TEXT,
    annual_return REAL,                        -- percentage, e.g. 7; null = not known
    contribution REAL NOT NULL DEFAULT 0,      -- paid in each month
    notes TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE savings_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    target REAL NOT NULL,                      -- what it costs
    target_date TEXT NOT NULL,                 -- YYYY-MM-DD it is wanted by
    saved REAL NOT NULL DEFAULT 0,             -- put by so far; left = target - saved
    notes TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE cash_flow_items (                 -- the budget page's cash flow
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    amount REAL NOT NULL,                      -- each time it comes round
    direction TEXT NOT NULL DEFAULT 'out',     -- 'in' | 'out'
    frequency TEXT NOT NULL DEFAULT 'monthly', -- 'monthly' | 'weekly' | 'biweekly'
    days TEXT,                                 -- monthly: days 1-31; weekly: weekdays 0-6 (0 = Sunday); comma-separated
    start_date TEXT,                           -- biweekly: a YYYY-MM-DD it falls on
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE cash_balance (                    -- one row: the cash on hand
    id INTEGER PRIMARY KEY CHECK (id = 1),
    amount REAL NOT NULL,
    as_of TEXT NOT NULL,                       -- YYYY-MM-DD, the browser's local date
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
```

The monthly amount a goal needs is worked out on the Goals page, not stored, so
it follows the date closing in.

The monthly plan on the budget page is three reserved rows in `budget_goals`,
kept out of the category list by their leading underscores:
`__income__`, `__debt_payment__` and `__savings__`.

The schema is created on cold start via `CREATE TABLE IF NOT EXISTS` in `server.js`.

One dimension per field: **category** = what was bought, **merchant** = where,
**event** = why. `notes` used to hold all three at once; `scripts/migrate-v3.js`
split it, and the column is kept unwritten as the in-place backup.

## API Endpoints

All require `Authorization: Bearer <APP_PASSWORD>` except `/api/login`.

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/login` | Validates password, returns it as token |
| `GET` | `/api/expenses` | All expenses, newest first |
| `POST` | `/api/expenses` | Add an expense (always written with `version = 2`) |
| `PUT` | `/api/expenses/:id` | Edit an expense (keeps its `submission_date` and `version`) |
| `DELETE` | `/api/expenses/:id` | Delete by id |
| `GET` | `/api/autocomplete/what?q=` | Suggest descriptions |
| `GET` | `/api/autocomplete/merchant?q=` | Suggest merchants |
| `GET` | `/api/autocomplete/event?q=` | Suggest events |
| `GET` | `/api/merchants-by-category?category=` | Top 6 merchants in a category (entry-form chips) |
| `GET` | `/api/budget-goals` | All budget goals |
| `PUT` | `/api/budget-goals` | Upsert one goal by category (yearly goals and the plan rows) |
| `GET` | `/api/budget-targets` | All monthly targets |
| `PUT` | `/api/budget-targets` | Upsert one target by category and month |
| `POST` | `/api/budget-targets/import` | Upsert many targets at once (`{ targets: [{ category, month, amount }] }`), all or nothing |
| `DELETE` | `/api/budget-targets?category=&month=` | Clear a target |
| `GET` | `/api/debts` | All debts, oldest first |
| `POST` | `/api/debts` | Add a debt |
| `PUT` | `/api/debts/:id` | Replace a debt's name, total, paid, notes and as-of date |
| `POST` | `/api/debts/:id/payoff` | Add to what is paid off and move the as-of date |
| `DELETE` | `/api/debts/:id` | Delete by id |
| `GET` | `/api/fixed-expenses` | All fixed expenses, by category |
| `POST` | `/api/fixed-expenses` | Add a fixed expense |
| `PUT` | `/api/fixed-expenses/:id` | Replace a fixed expense's category, name, amount, frequency and due date |
| `DELETE` | `/api/fixed-expenses/:id` | Delete by id |
| `GET` | `/api/credit-cards` | All credit cards |
| `POST` | `/api/credit-cards` | Add a card |
| `PUT` | `/api/credit-cards/:id` | Replace a card's name, balance and its as-of date, APR, annual fee, renewal date and notes |
| `DELETE` | `/api/credit-cards/:id` | Delete by id |
| `GET` | `/api/investment-accounts` | All investment accounts |
| `POST` | `/api/investment-accounts` | Add one |
| `PUT` | `/api/investment-accounts/:id` | Replace its name, kind, balance and as-of date, monthly contribution and notes |
| `DELETE` | `/api/investment-accounts/:id` | Delete by id |
| `GET` | `/api/retirement-accounts` | All retirement accounts |
| `POST` | `/api/retirement-accounts` | Add one |
| `PUT` | `/api/retirement-accounts/:id` | As above, plus the annual rate of return |
| `DELETE` | `/api/retirement-accounts/:id` | Delete by id |
| `GET` | `/api/savings-goals` | All savings goals, soonest first |
| `POST` | `/api/savings-goals` | Add a goal |
| `PUT` | `/api/savings-goals/:id` | Replace a goal's name, target, date, saved amount and notes |
| `POST` | `/api/savings-goals/:id/save` | Add to what is put by |
| `DELETE` | `/api/savings-goals/:id` | Delete by id |
| `GET` | `/api/cash-flow` | All cash flow items |
| `POST` | `/api/cash-flow` | Add one |
| `PUT` | `/api/cash-flow/:id` | Replace its name, amount, direction, frequency, days and start date |
| `DELETE` | `/api/cash-flow/:id` | Delete by id |
| `GET` | `/api/cash-balance` | The cash on hand and its date, or `null` |
| `PUT` | `/api/cash-balance` | Set the cash on hand and its date |

`/cards.html` redirects to `/accounts.html`, for shortcuts saved before the
page was renamed.

## Categories

Defined once in `public/categories.js` — the browser pages and the migration
scripts both read that file. Add a category there and nowhere else.

**Expense** (22): Groceries, Household Supplies, Restaurants & Takeout, Transportation, Car, Home & Furnishing, Household Help, Clothing & Accessories, Beauty & Wigs, Rent, Bills & Insurance, Health, Fitness, Tzedakah, Judaism, Gifts, Fun & Entertainment, Travel, Subscriptions & Software, Work Expenses, Shopping & Other, Debt, Fees & Taxes

**Income**: work, sidejob, gift, investment, other

Income is the `is_positive` toggle, not a category; the list above is the income
sub-type, a separate dimension only reachable behind that toggle.

The same file holds the kinds of account on the Accounts page —
`INVESTMENT_KINDS` and `RETIREMENT_KINDS`. They fill the modals' selects and are
what the server checks a saved account's `kind` against.

Budgets are monthly and worked out from fixed expenses and past spending,
except **Tzedakah** and **Travel**, whose goals are yearly and typed
(`YEARLY_CATEGORIES` in `public/categories.js`). Tzedakah's year is the Jewish
year, Rosh Hashanah (1 Tishrei) to the day before the next
(`HEBREW_YEAR_CATEGORIES`); Travel's is January to December.

## How the pages work

What each page does and why, and the rule on UI text (none unless it earns its
place), are in [AGENTS.md](AGENTS.md).

## Project Structure

```
expensify-site/
├── AGENTS.md              # How the pages work + UI text rule (CLAUDE.md imports it)
├── server.js              # Express app + libsql client
├── vercel.json            # Vercel routing (everything → server.js)
├── package.json
├── .env.example
├── scripts/               # Maintenance, run by hand with node
│   ├── db.js              # Shared Turso client
│   ├── backup.js          # Dump expenses to backups/*.json
│   ├── restore.js         # Restore from a dump (dry-run by default)
│   ├── migrate-v3.js      # Category remap + notes split (dry-run by default)
│   ├── test-csv-roundtrip.js
│   ├── test-hebrew-calendar.js
│   ├── test-budget.js
│   ├── test-fixed-expenses.js
│   ├── test-accounts.js
│   ├── test-debt.js
│   ├── test-goals.js
│   └── test-cash-flow.js
└── public/                # Served by Express static middleware
    ├── index.html         # Main entry form
    ├── login.html
    ├── budget.html        # Goals vs actual, per month, and the cash flow
    ├── all-expenses.html  # Filter / chart / export view
    ├── accounts.html      # Cards, investments, retirement + debt tracker
    ├── goals.html         # Savings goals and the monthly amount each needs
    ├── categories.js      # THE category list + account kinds - browser and scripts read it
    ├── hebrew-calendar.js # Rosh Hashanah for any year, for Tzedakah's year
    ├── auth.js            # Shared auth helpers + active-tab marking and sliding
    ├── helpers.js         # money, escaping, local dates, modal closing (budget, accounts, goals)
    ├── script.js
    ├── budget.js
    ├── cards.js           # Credit cards section of the accounts page
    ├── investments.js     # Investment accounts section
    ├── retirement.js      # Retirement accounts section + the growth projection
    ├── debts.js           # Debt tracker section of the accounts page
    ├── goals.js
    ├── fixed-expenses.js  # Fixed expenses: the modal, opened rows, due-date schedule
    ├── cash-flow.js       # Cash flow section of the budget page
    ├── all-expenses.js
    └── style.css
```

`public/all-expenses.css` was deleted: no page ever linked it. All styling is in
`style.css`.

## Checks

```bash
node scripts/migrate-v3.js --selftest   # category/merchant mapping rules
node scripts/test-csv-roundtrip.js      # export -> import survives a round trip
node scripts/test-hebrew-calendar.js    # Rosh Hashanah against published dates
node scripts/test-budget.js             # worked-out budgets, targets, plan, Tzedakah's year
node scripts/test-fixed-expenses.js     # next due dates, opened rows, schedule
node scripts/test-accounts.js           # card interest, fee renewal, order, totals, projection
node scripts/test-debt.js               # debt remaining + bar arithmetic
node scripts/test-goals.js              # months left, the monthly amount needed, the bar
node scripts/test-cash-flow.js          # cash flow dates, per month, cash now and the low point
```

`npm test` runs all nine. The first needs `TURSO_*` set; the others do not
touch the database.

## Deployment

Push to `main` → Vercel auto-deploys. Env vars must be set in the Vercel dashboard.

## AI connector (MCP, read-only)

`mcp.js` lets an AI read the data without a CSV export. It is an MCP server
(Streamable HTTP, stateless, JSON replies) mounted at `/mcp/<MCP_SECRET>`.

- **Off** unless `MCP_SECRET` is set to 32+ characters. A wrong secret gets 404.
- **Read-only, three ways:** every tool is a `SELECT`; the connector refuses
  any SQL that is not one plain `SELECT`; and with `MCP_TURSO_AUTH_TOKEN` set
  to a read-only Turso token it reads through its own client, so Turso itself
  refuses writes.
- **Tools:** `get_overview` (plan, goals, targets, fixed expenses, cards,
  accounts, debts, savings goals, cash flow, cash on hand), `get_transactions`
  (filter by dates, category, type, text) and `get_spending_summary`
  (per category, optionally by month).
- The secret is in the URL because Claude's custom connector dialog only takes
  a URL. Treat the URL as a password: change `MCP_SECRET` to revoke it.

Setup: generate a secret (`openssl rand -hex 32`), add `MCP_SECRET` (and
optionally `MCP_TURSO_AUTH_TOKEN` from `turso db tokens create <db> --read-only`)
in Vercel, redeploy, then in Claude add a custom connector with the URL
`https://<your-app>.vercel.app/mcp/<MCP_SECRET>`.

`scripts/test-mcp.js` runs the real server on a throwaway SQLite file and
checks that every table is unchanged after the tools run.
