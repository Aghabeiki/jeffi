# Family budget

The month's budget of the household from Sure, a budget app the family hosts itself, in sensors, and a form in Home
Assistant that adds an expense. Uses a web API and a secret. It follows Sure's API documentation and was not tried
against a real server.

To replace: `sure.example.com` with the address of the Sure server, the account to book on, and the categories in the
select with the household's own names. Ask the person for them, and for an API key with write access (the secret).

The form keeps its values after "Add expense", so the same entry is refused for 2 minutes. Sure's `external_id` stops a
repeated request, such as a press within an hour after a lost answer, from saving it twice.

```json settings
{
  "name": "Family budget",
  "description": "This month's household budget from Sure, and a form to add an expense.",
  "change": "First version",
  "triggers": [
    { "kind": "schedule", "every": "1h" },
    { "kind": "button", "key": "add", "name": "Add expense" }
  ],
  "sensors": [
    { "kind": "sensor", "key": "budget", "name": "Budget" },
    { "kind": "sensor", "key": "spent", "name": "Spent" },
    { "kind": "sensor", "key": "left", "name": "Left" }
  ],
  "inputs": [
    { "type": "number", "key": "amount", "name": "Amount", "default": 0 },
    { "type": "text", "key": "what", "name": "What", "default": "" },
    { "type": "select", "key": "category", "name": "Category", "default": "Groceries", "options": ["Groceries", "Restaurants", "Transport"] }
  ],
  "secrets": ["sure_api_key"],
  "steps": ["Add expense", "Refresh"],
  "limits": { "timeoutMs": 30000 }
}
```

```js run
const account = "00000000-0000-0000-0000-000000000000"; // the id of the account the expenses are booked on
const headers = { "X-Api-Key": await secrets.get("sure_api_key") };
if (ctx.trigger.kind !== "button") return await step("Refresh", refresh);

const { amount, what, category } = ctx.inputs;
const cents = Math.round(amount * 100);
const name = what.trim();
if (!(cents > 0) || !name) throw new Error("Fill in the amount and what it was, then press Add expense");
const { categories } = await household();
const line = categories.find((c) => c.category.name === category);
if (!line) throw new Error(`The budget in Sure has no category "${category}"`);
const entry = JSON.stringify([cents, name, category]);
let last = await store.get("last");
if (last?.entry !== entry) last = { entry, id: `jeffi-${Date.parse(ctx.now)}` };
else if (last.saved) throw new Error("This expense was saved less than 2 minutes ago, so it was not added again");
// Written before the request: a press after a lost answer sends the same external_id.
await store.set("last", last, { expires: "1h" });
const transaction = { account_id: account, date: ctx.today, amount: cents / 100, name, nature: "expense",
  category_id: line.category.id, external_id: last.id, source: "jeffi" };
const saved = await step("Add expense", () => tools.http("POST",
  "https://sure.example.com/api/v1/transactions", { headers, json: { transaction } })).catch((error) => {
  if (error.status >= 400 && error.status < 500) throw new Error(`Sure refused the expense, so this press did not save it: ${error.message}`);
  throw new Error(`The expense may have been saved. Press Add expense again now, or check in Sure first. (${error.message})`);
});
let id;
try { id = saved.json().id; } catch {} // not JSON: not Sure's answer either
if (!id) throw new Error("Sure did not confirm the expense. Look there before you add it again");
await store.set("last", { ...last, saved: true }, { expires: "2m" });
return await step("Refresh", refresh).catch((error) => {
  throw new Error(`The expense was saved, but the sensors were not updated: ${error.message}`);
});

async function get(path, query) {
  const res = await tools.http("GET", `https://sure.example.com/api/v1/${path}`, { headers, query });
  return res.json();
}
async function household() {
  const since = new Date(Date.parse(ctx.today) - 62 * 86400000).toISOString().slice(0, 10);
  const { budgets } = await get("budgets", { start_date: since, per_page: 100 });
  const budget = budgets.find((b) => b.current && b.owner === null);
  if (!budget) throw new Error("Sure has no household budget for today");
  const { budget_categories } = await get("budget_categories", { budget_id: budget.id, per_page: 100 });
  return { budget, categories: budget_categories };
}
async function refresh() {
  const { budget, categories } = await household();
  // The lists have no spending: it is in each budget and budget category.
  const total = await get(`budgets/${budget.id}`);
  const lines = await Promise.all(categories.map((c) => get(`budget_categories/${c.id}`)));
  const perCategory = Object.fromEntries(lines.map((l) => [l.category.name, l.available_to_spend_cents / 100]));
  await expose.sensor("budget", total.budgeted_spending_cents / 100, { currency: total.currency });
  await expose.sensor("spent", total.actual_spending_cents / 100);
  await expose.sensor("left", total.available_to_spend_cents / 100, perCategory);
  return `${(total.available_to_spend_cents / 100).toFixed(2)} ${total.currency} left`;
}
```
