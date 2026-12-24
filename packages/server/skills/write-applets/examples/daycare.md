# Daycare

Every 10 minutes: new messages of the daycare's app go to the phones, and new schedule entries into the family calendar.
Uses a login with a token, secrets, and a memory of what was already sent. A moved or cancelled entry keeps its old time
in the calendar.

The app and its addresses are invented. To replace: `daycare.example.com`, the paths, and the fields of the answers. The
person has to find out the real ones; never guess them. Also the calendar, and `notify.family` with the phones' service
(`applet_list` names them).

```json settings
{
  "name": "Daycare",
  "description": "New daycare messages on the phones, and its schedule in the family calendar.",
  "change": "First version",
  "triggers": [{ "kind": "schedule", "every": "10m" }],
  "reads": ["calendar.family"],
  "secrets": ["daycare_user", "daycare_password"],
  "steps": ["Messages", "Schedule"],
  "limits": { "timeoutMs": 30000 }
}
```

```js run
try {
  await step("Messages", sendMessages);
  await step("Schedule", addToCalendar);
} catch (error) {
  // Told once, not at every poll, until a run succeeds again.
  if (!await store.has("failing")) {
    await tools.ha.call("notify.family", { message: `The daycare check failed: ${error.message}` });
    await store.set("failing", true);
  }
  throw error;
}
await store.delete("failing");
return "Checked for news";

async function sendMessages() {
  const { messages } = await get("messages");
  // The first run sends nothing old: it only remembers what is there.
  const sent = (await store.get("messages")) ?? messages.map((m) => m.id);
  for (const m of messages.filter((m) => !sent.includes(m.id))) {
    await tools.ha.call("notify.family", { title: m.title, message: m.text });
    sent.push(m.id);
    await store.set("messages", sent.slice(-5000));
  }
  await store.set("messages", sent.slice(-5000));
}
async function addToCalendar() {
  const { events } = await get("schedule");
  // Home Assistant skips an unavailable calendar and reports success.
  const calendar = await tools.ha.read("calendar.family");
  if (calendar.state === "unavailable") throw new Error("calendar.family is unavailable");
  const added = (await store.get("events")) ?? [];
  for (const e of events.filter((e) => !added.includes(e.id))) {
    await tools.ha.call("calendar.create_event",
      { summary: e.title, start_date_time: e.start, end_date_time: e.end },
      { target: { entity_id: "calendar.family" } });
    added.push(e.id);
    await store.set("events", added.slice(-5000));
  }
}
async function get(path) {
  const ask = (token) => tools.http("GET", `https://daycare.example.com/api/${path}`,
    { headers: { authorization: `Bearer ${token}` } });
  const token = (await store.get("token")) ?? (await login());
  const res = await ask(token).catch(async (error) => {
    if (error.status !== 401) throw error;
    return ask(await login());
  });
  return res.json();
}
async function login() {
  // A wrong password at every poll could lock the account: after a refusal only an admin's Run now tries again.
  const refused = "The daycare refused the login. Correct the secrets, then press Run now";
  if (ctx.trigger.kind !== "manual" && await store.has("refused")) throw new Error(refused);
  const json = { username: await secrets.get("daycare_user"), password: await secrets.get("daycare_password") };
  const res = await tools.http("POST", "https://daycare.example.com/api/login", { json }).catch(async (error) => {
    if (![400, 401, 403].includes(error.status)) throw error;
    // An earlier failure may have been told already: this one says what to do.
    if (!await store.has("refused")) await store.delete("failing");
    await store.set("refused", true);
    throw new Error(refused);
  });
  await store.delete("refused");
  const { token, expires_in } = res.json();
  await store.set("token", token, { expires: `${expires_in}s` });
  return token;
}
```
