// Plans section of the Goals page: free text the owner works on with an LLM
// outside the app. The page never shows the text. It only creates a plan from
// the template, exports it as a Markdown file, imports the file back and
// deletes it.
//
// Import takes off a code fence around the whole file, then matches it to a
// plan by its "# Plan: …" heading, or by its file name as Export writes it. A
// match replaces that plan's text after a one-line confirm; no match adds a
// new plan.
//
// Loaded after helpers.js and goals.js, sharing their top-level scope.

const planList = document.getElementById('plan-list');
const planFileInput = document.getElementById('plan-file-input');

let plans = [];

document.addEventListener('DOMContentLoaded', function() {
    if (!getAuthToken()) return;

    document.getElementById('plan-new-btn').addEventListener('click', newPlan);
    document.getElementById('plan-import-btn').addEventListener('click', () => planFileInput.click());
    document.getElementById('plan-sample-btn').addEventListener('click', () => downloadText('plan-sample.md', planTemplate('Untitled plan', isoDate(new Date()), true)));
    planFileInput.addEventListener('change', importPlanFile);

    planList.addEventListener('click', e => {
        const exportBtn = e.target.closest && e.target.closest('[data-plan-export]');
        const deleteBtn = e.target.closest && e.target.closest('[data-plan-delete]');
        if (exportBtn) exportPlan(Number(exportBtn.dataset.planExport));
        if (deleteBtn) deletePlan(Number(deleteBtn.dataset.planDelete));
    });

    loadPlans();
});

// The file every plan starts as. The instructions are addressed to the LLM
// and travel inside the file, so any exported plan can be pasted into a chat
// as it is. `withGuide` adds the owner's how-to, for the sample only.
function planTemplate(name, today, withGuide) {
    const guide = withGuide ? `
## How to use this file (for you)

This is a plan file from the Goals page. It is where a plan you have worked out
with an AI is kept between conversations, so the next one can pick up where the
last left off. The app stores the text and never reads it.

1. On the Goals page, press **New** (or **Import** this sample) and **Export**
   the plan to get its file.
2. Start a chat with an AI. Attach or paste the whole file and say what you
   want to work on: "help me plan paying off the car", "update this, I got a
   raise", "what should I do next?".
3. When you are done, ask: **"Give me the updated plan file."**
4. Save the reply as a \`.md\` file and **Import** it on the Goals page. A file
   whose \`# Plan:\` heading matches a plan replaces it; anything else is added
   as a new plan.

You can delete this section; the AI instructions below should stay.
` : '';

    return `# Plan: ${name}

Status: idea
Created: ${today}
Updated: ${today}
${guide}
## Instructions for the AI

This is a personal finance plan file. The person keeps it in their budgeting
app and brings it to an AI to think a plan through, then saves the updated file
back. The file is the only memory between conversations: anything not written
here is forgotten. Work on the plan with them as they ask, then follow these
rules whenever you write the file.

**Returning the file**
- When asked for the updated plan, return the whole file, from \`# Plan:\` to the
  end, in one code block fenced with four backticks (\`\`\`\`markdown … \`\`\`\`),
  so a code block inside the plan cannot end it early. Not a summary, not a
  diff, not only the sections that changed.
- Keep the \`# Plan: <name>\` heading exactly as it is unless asked to rename the
  plan: the app matches the file to the plan by it.
- Keep this "Instructions for the AI" section word for word, and keep every
  section heading below, in order. Write "None yet." under a heading with
  nothing in it rather than removing it.
- Set \`Updated:\` to today's date. Set \`Status:\` to one of idea, active,
  on hold, done.

**Writing it**
- Write for a reader who was not in the conversation: a future AI, or the
  person months from now. Each point should make sense on its own.
- Be concrete. Amounts in dollars, dates as YYYY-MM-DD, names of the actual
  accounts, cards and people involved. "Pay $400/mo to the Chase card until
  2027-06" beats "pay down the card".
- Say why. A decision without its reason gets re-argued next time.
- Never invent numbers. Mark anything estimated with "(est.)" and anything
  assumed with "(assumption)", so it can be checked later.
- Bullets, not paragraphs. Keep it short enough to read in two minutes; move
  detail that no longer matters into the log rather than letting sections grow.
- Keep what is decided apart from what is not. When an open question is
  settled, move it to Decisions with the date and the reason.
- Steps are a checklist: \`- [ ]\` to do, \`- [x]\` done, each with a date or
  trigger where there is one. Tick steps off rather than deleting them.
- Add one Log entry for every conversation, newest first, saying what changed
  and why. Never edit or delete old log entries.

## Summary

None yet.

## Goal

What success looks like, with an amount and a date if there is one.

## Current situation

The facts the plan rests on: income, balances, rates, deadlines, constraints.

## Decisions

None yet.

## Steps

None yet.

## Numbers

Any working: budgets, payoff schedules, comparisons.

## Open questions

None yet.

## Log

- ${today}: Plan created.
`;
}

async function loadPlans() {
    try {
        const response = await fetch('/api/plans', { headers: getAuthHeaders() });
        if (!response.ok) throw new Error('Failed to load plans');
        plans = await response.json();
        renderPlans();
    } catch (error) {
        console.error('Error loading plans:', error);
        planList.innerHTML = '<p class="empty-note" style="color: #ef4444;">Error loading plans.</p>';
    }
}

function renderPlans() {
    planList.innerHTML = plans.length
        ? plans.map(plan => `
            <div class="goal-row plan-row">
                <span class="goal-name">${escapeHtml(plan.name)}</span>
                <span class="goal-figures">${shortDate(isoDate(new Date(plan.updated_at)))}</span>
                <button type="button" class="small-btn" data-plan-export="${plan.id}">Export</button>
                <button type="button" class="small-btn" data-plan-delete="${plan.id}">Delete</button>
            </div>
        `).join('')
        : '<p class="empty-note">No plans yet.</p>';
}

// The AI returns the file inside a code fence. Copied with its reply, the
// fence would be saved as part of the plan, so a fence around the whole text
// comes off.
function unfencePlan(text) {
    const match = text.trim().match(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/);
    return match ? match[2] + '\n' : text;
}

// The name a file is for: its "# Plan: …" heading, else its first "# "
// heading, else the file name without its extension.
function planNameFrom(text, fileName) {
    const lines = text.split(/\r?\n/);
    const plan = lines.find(l => /^#\s+Plan:\s*\S/i.test(l));
    if (plan) return plan.replace(/^#\s+Plan:\s*/i, '').trim();
    const heading = lines.find(l => /^#\s+\S/.test(l));
    if (heading) return heading.replace(/^#\s+/, '').trim();
    return fileName.replace(/\.[^.]+$/, '').trim() || 'Imported plan';
}

// "Car payoff" -> "car-payoff", for file names and for matching one back.
function planSlug(name) {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'plan';
}

function planFileName(name) {
    return `plan-${planSlug(name)}.md`;
}

// The plan a file replaces: same heading name, or the file name Export gave it.
function matchPlan(list, name, fileName) {
    const slug = planSlug(name);
    return list.find(p => planSlug(p.name) === slug)
        || list.find(p => planFileName(p.name) === fileName.toLowerCase());
}

function downloadText(fileName, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

async function savePlan(id, name, body) {
    const response = await fetch(id ? `/api/plans/${id}` : '/api/plans', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({ name, body })
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Failed to save plan');
}

async function newPlan() {
    const name = (prompt('Plan name') || '').trim();
    if (!name) return;
    try {
        await savePlan(null, name, planTemplate(name, isoDate(new Date()), false));
        await loadPlans();
    } catch (error) {
        console.error('New plan error:', error);
        alert(`${error.message}. Please try again.`);
    }
}

async function exportPlan(id) {
    try {
        const response = await fetch(`/api/plans/${id}`, { headers: getAuthHeaders() });
        if (!response.ok) throw new Error('Failed to load plan');
        const plan = await response.json();
        downloadText(planFileName(plan.name), plan.body);
    } catch (error) {
        console.error('Export plan error:', error);
        alert(`${error.message}. Please try again.`);
    }
}

async function importPlanFile(e) {
    const file = e.target.files[0];
    e.target.value = ''; // so the same file can be picked again
    if (!file) return;

    try {
        const text = unfencePlan(await file.text());
        if (!text.trim()) return alert('That file is empty.');
        const name = planNameFrom(text, file.name);
        const existing = matchPlan(plans, name, file.name);
        if (existing && !confirm(`Replace ${existing.name}?`)) return;
        await savePlan(existing ? existing.id : null, existing ? existing.name : name, text);
        await loadPlans();
    } catch (error) {
        console.error('Import plan error:', error);
        alert(`${error.message}. Please try again.`);
    }
}

async function deletePlan(id) {
    const plan = plans.find(p => p.id === id);
    if (!plan || !confirm(`Delete ${plan.name}?`)) return;
    try {
        const response = await fetch(`/api/plans/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
        if (!response.ok) throw new Error('Failed to delete plan');
        await loadPlans();
    } catch (error) {
        console.error('Delete plan error:', error);
        alert(`${error.message}. Please try again.`);
    }
}
