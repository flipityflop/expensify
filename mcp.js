// Read-only MCP server, so an AI (Claude's custom connectors, or any MCP
// client) can read the finances without a CSV export.
//
// Transport: MCP "Streamable HTTP", stateless. Every request is one JSON-RPC
// POST answered with plain JSON; there is no session and no SSE stream, which
// suits a serverless function. GET and DELETE get 405, as the spec allows.
//
// Auth: the secret is part of the URL (/mcp/<MCP_SECRET>), because Claude's
// "Add custom connector" dialog only takes a URL. A wrong secret gets a plain
// 404. The connector can never write: every tool is a SELECT.

const crypto = require('crypto');

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MIN_SECRET_LENGTH = 32;

const INSTRUCTIONS = [
    'Personal finance data, read-only. Money is in US dollars.',
    'In transactions, amount is negative for spending and positive for income.',
    'Monthly plan: income - debt payment - savings = left for spending.',
    'Budget goals with period "monthly" or "yearly" are per category;',
    'budget targets override a monthly category for one month (YYYY-MM).',
    'Dates are YYYY-MM-DD.'
].join(' ');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Second lock on read-only (the first is that every tool below is a SELECT):
// anything that is not one plain SELECT is refused before it reaches the
// database. No semicolons, so nothing can be chained after it.
function isReadOnlySql(sql) {
    return typeof sql === 'string' && /^\s*SELECT\s/i.test(sql) && !sql.includes(';');
}

function readOnly(query) {
    return (sql, params = []) => {
        if (!isReadOnlySql(sql)) return Promise.reject(new Error('Refused: the connector is read-only'));
        return query(sql, params);
    };
}

// Reserved budget_goals rows that hold the monthly plan, not a category.
const PLAN_KEYS = { __income__: 'income', __debt_payment__: 'debt_payment', __savings__: 'savings' };

const TOOLS = [
    {
        name: 'get_overview',
        title: 'Financial overview',
        description: 'Everything except individual transactions: the monthly plan, budget goals and targets, '
            + 'fixed expenses, credit cards, investment and retirement accounts, debts, savings goals, '
            + 'cash flow items, cash on hand, the category list, and the date range of recorded transactions.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'get_transactions',
        title: 'Transactions',
        description: 'Individual expenses and income, newest first, with their total. Filter by date range, '
            + 'category, type, or text found in the description, merchant or event.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'First date, YYYY-MM-DD, inclusive.' },
                to: { type: 'string', description: 'Last date, YYYY-MM-DD, inclusive.' },
                category: { type: 'string', description: 'Exact category name.' },
                type: { type: 'string', enum: ['expense', 'income', 'all'], description: 'Default all.' },
                search: { type: 'string', description: 'Text to find in what, merchant or event.' },
                limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Default 200.' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'get_spending_summary',
        title: 'Spending summary',
        description: 'Totals spent and earned per category over a date range, optionally split by month. '
            + 'Spent is a positive number.',
        inputSchema: {
            type: 'object',
            properties: {
                from: { type: 'string', description: 'First date, YYYY-MM-DD, inclusive.' },
                to: { type: 'string', description: 'Last date, YYYY-MM-DD, inclusive.' },
                by_month: { type: 'boolean', description: 'Split each category by month. Default false.' }
            },
            additionalProperties: false
        }
    }
].map(tool => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: false } }));

// ---- argument validation: each returns { error } or { args } --------------

function checkRange(input) {
    const { from, to } = input;
    if (from !== undefined && (typeof from !== 'string' || !DATE_RE.test(from))) return { error: 'from must be YYYY-MM-DD' };
    if (to !== undefined && (typeof to !== 'string' || !DATE_RE.test(to))) return { error: 'to must be YYYY-MM-DD' };
    if (from && to && from > to) return { error: 'from is after to' };
    return { args: { from, to } };
}

function validateTransactions(input) {
    const range = checkRange(input);
    if (range.error) return range;
    const { category, search } = input;
    const type = input.type === undefined ? 'all' : input.type;
    const limit = input.limit === undefined ? 200 : input.limit;
    if (category !== undefined && typeof category !== 'string') return { error: 'category must be text' };
    if (search !== undefined && typeof search !== 'string') return { error: 'search must be text' };
    if (!['expense', 'income', 'all'].includes(type)) return { error: 'type must be expense, income or all' };
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return { error: 'limit must be a whole number from 1 to 1000' };
    return { args: { ...range.args, category, search, type, limit } };
}

function validateSummary(input) {
    const range = checkRange(input);
    if (range.error) return range;
    if (input.by_month !== undefined && typeof input.by_month !== 'boolean') return { error: 'by_month must be true or false' };
    return { args: { ...range.args, by_month: input.by_month === true } };
}

// Shared WHERE for a date range on expenses.
function rangeWhere({ from, to }) {
    const where = [];
    const params = [];
    if (from) { where.push('expense_date >= ?'); params.push(from); }
    if (to) { where.push('expense_date <= ?'); params.push(to); }
    return { where, params };
}

const round2 = n => Math.round(Number(n || 0) * 100) / 100;

// ---- tools ------------------------------------------------------------------

async function getOverview(query, extra) {
    const [goals, targets, fixed, cards, investments, retirement, debts, savings, cashFlow, cashBalance, txRange] = await Promise.all([
        query('SELECT category, amount, period, updated_at FROM budget_goals ORDER BY category'),
        query('SELECT category, month, amount FROM budget_targets ORDER BY month DESC, category'),
        query('SELECT category, name, amount, frequency, due_day, due_month FROM fixed_expenses ORDER BY category, name'),
        query('SELECT name, balance, balance_as_of, apr, annual_fee, fee_renewal, notes FROM credit_cards ORDER BY name'),
        query('SELECT name, kind, balance, balance_as_of, contribution, notes FROM investment_accounts ORDER BY name'),
        query('SELECT name, kind, balance, balance_as_of, annual_return, contribution, notes FROM retirement_accounts ORDER BY name'),
        query('SELECT name, total, paid, as_of, notes FROM debts ORDER BY name'),
        query('SELECT name, target, target_date, saved, notes FROM savings_goals ORDER BY target_date'),
        query('SELECT name, amount, direction, frequency, days, start_date FROM cash_flow_items ORDER BY name'),
        query('SELECT amount, as_of FROM cash_balance WHERE id = 1'),
        query('SELECT MIN(expense_date) AS first, MAX(expense_date) AS last, COUNT(*) AS count FROM expenses')
    ]);

    const plan = { income: null, debt_payment: null, savings: null };
    const budgetGoals = [];
    for (const g of goals) {
        if (PLAN_KEYS[g.category]) plan[PLAN_KEYS[g.category]] = g.amount;
        else budgetGoals.push(g);
    }
    if (plan.income !== null) {
        plan.left_for_spending = round2(plan.income - (plan.debt_payment || 0) - (plan.savings || 0));
    }

    return {
        today: extra.today(),
        monthly_plan: plan,
        budget_goals: budgetGoals,
        budget_targets: targets,
        fixed_expenses: fixed,
        credit_cards: cards,
        investment_accounts: investments,
        retirement_accounts: retirement,
        debts: debts.map(d => ({ ...d, remaining: round2(d.total - d.paid) })),
        savings_goals: savings.map(s => ({ ...s, left: round2(Math.max(0, s.target - s.saved)) })),
        cash_flow_items: cashFlow,
        cash_on_hand: cashBalance[0] || null,
        categories: extra.categories,
        transactions: txRange[0] || { first: null, last: null, count: 0 }
    };
}

async function getTransactions(query, args) {
    const { where, params } = rangeWhere(args);
    if (args.category) { where.push('category = ?'); params.push(args.category); }
    if (args.type === 'expense') where.push('is_positive = 0');
    if (args.type === 'income') where.push('is_positive = 1');
    if (args.search) {
        where.push("(what LIKE ? OR COALESCE(merchant, '') LIKE ? OR COALESCE(event, '') LIKE ?)");
        const like = `%${args.search}%`;
        params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [rows, totals] = await Promise.all([
        query(`SELECT id, expense_date AS date, amount, category, what, merchant, event, is_taxable
               FROM expenses ${whereSql} ORDER BY expense_date DESC, id DESC LIMIT ?`, [...params, args.limit]),
        query(`SELECT COUNT(*) AS count, SUM(amount) AS net FROM expenses ${whereSql}`, params)
    ]);
    const count = Number(totals[0] ? totals[0].count : 0);
    return {
        matching: count,
        returned: rows.length,
        truncated: count > rows.length,
        net_total: round2(totals[0] && totals[0].net),
        transactions: rows.map(r => ({ ...r, is_taxable: r.is_taxable ? true : false }))
    };
}

async function getSpendingSummary(query, args) {
    const { where, params } = rangeWhere(args);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const monthCol = args.by_month ? "substr(expense_date, 1, 7) AS month, " : '';
    const groupBy = args.by_month ? 'month, category' : 'category';
    const rows = await query(
        `SELECT ${monthCol}category,
                -SUM(CASE WHEN amount < 0 THEN amount ELSE 0 END) AS spent,
                SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS earned,
                COUNT(*) AS count
         FROM expenses ${whereSql} GROUP BY ${groupBy} ORDER BY ${args.by_month ? 'month DESC, ' : ''}spent DESC`,
        params
    );
    const out = rows.map(r => ({ ...r, spent: round2(r.spent), earned: round2(r.earned), count: Number(r.count) }));
    return {
        from: args.from || null,
        to: args.to || null,
        total_spent: round2(out.reduce((s, r) => s + r.spent, 0)),
        total_earned: round2(out.reduce((s, r) => s + r.earned, 0)),
        rows: out
    };
}

async function callTool(name, input, query, extra) {
    if (name === 'get_overview') return getOverview(query, extra);
    if (name === 'get_transactions') {
        const v = validateTransactions(input);
        if (v.error) return { error: v.error };
        return getTransactions(query, v.args);
    }
    if (name === 'get_spending_summary') {
        const v = validateSummary(input);
        if (v.error) return { error: v.error };
        return getSpendingSummary(query, v.args);
    }
    return undefined;
}

// ---- JSON-RPC ---------------------------------------------------------------

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolText = (data, isError) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) });

async function handleMessage(msg, query, extra) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid request');
    }
    const isNotification = msg.id === undefined || msg.id === null;
    if (isNotification) return null;

    const params = msg.params || {};
    switch (msg.method) {
        case 'initialize': {
            const asked = params.protocolVersion;
            return rpcResult(msg.id, {
                protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'expensify', title: 'Expense Tracker', version: '1.0.0' },
                instructions: INSTRUCTIONS
            });
        }
        case 'ping':
            return rpcResult(msg.id, {});
        case 'tools/list':
            return rpcResult(msg.id, { tools: TOOLS });
        case 'tools/call': {
            const input = params.arguments || {};
            if (typeof input !== 'object' || Array.isArray(input)) return rpcError(msg.id, -32602, 'arguments must be an object');
            let data;
            try {
                data = await callTool(params.name, input, query, extra);
            } catch (err) {
                return rpcResult(msg.id, toolText({ error: `Database error: ${err.message}` }, true));
            }
            if (data === undefined) return rpcError(msg.id, -32602, `Unknown tool: ${params.name}`);
            return rpcResult(msg.id, toolText(data, Boolean(data.error)));
        }
        default:
            return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
}

// Compare through a hash so the time taken says nothing about the secret.
function secretMatches(given, secret) {
    const a = crypto.createHash('sha256').update(String(given)).digest();
    const b = crypto.createHash('sha256').update(String(secret)).digest();
    return crypto.timingSafeEqual(a, b);
}

// query(sql, params) -> Promise<plain row objects>. The route is disabled (404)
// unless the secret is set and long enough to be unguessable.
function createMcpHandler({ secret, query, categories = [], today = () => new Date().toISOString().slice(0, 10) }) {
    const enabled = typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH;
    const extra = { categories, today };
    query = readOnly(query);

    return async function mcpHandler(req, res) {
        if (!enabled || !secretMatches(req.params.secret, secret)) {
            return res.status(404).json({ error: 'Not found' });
        }
        if (req.method !== 'POST') {
            res.set('Allow', 'POST');
            return res.status(405).json(rpcError(null, -32000, 'Method not allowed'));
        }
        const body = req.body;
        if (body === undefined || body === null || typeof body !== 'object') {
            return res.status(400).json(rpcError(null, -32700, 'Parse error'));
        }

        if (Array.isArray(body)) {
            const replies = (await Promise.all(body.map(m => handleMessage(m, query, extra)))).filter(Boolean);
            return replies.length ? res.json(replies) : res.status(202).end();
        }
        const reply = await handleMessage(body, query, extra);
        return reply ? res.json(reply) : res.status(202).end();
    };
}

module.exports = { createMcpHandler, isReadOnlySql, TOOLS, MIN_SECRET_LENGTH };
