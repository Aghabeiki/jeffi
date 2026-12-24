# Morning brief

One brief for the home from calendar, weather and reminders, written once a day, plus a line or two for each person.

```json settings
{
  "name": "Morning brief",
  "description": "A short brief of the day, with a line for each person.",
  "change": "First version",
  "triggers": [
    { "kind": "schedule", "at": "07:00" },
    { "kind": "button", "key": "refresh", "name": "New brief" }
  ],
  "reads": ["calendar.family", "weather.home", "todo.reminders"],
  "sensors": [{ "kind": "sensor", "key": "text", "name": "Brief" }],
  "inputs": [{ "type": "select", "key": "length", "name": "Length", "default": "short", "options": ["short", "long"] }],
  "personalFields": [
    { "type": "text", "key": "station", "name": "Station" },
    { "type": "weekdays", "key": "gymDays", "name": "Gym days" },
    { "type": "text", "key": "note", "name": "Note" }
  ],
  "steps": ["Read calendar", "Read weather", "Read reminders", "Write a short brief"],
  "limits": { "timeoutMs": 60000 }
}
```

```js run
const key = `brief:${ctx.today}`;
const fresh = ["button", "manual"].includes(ctx.trigger.kind);
if (!fresh && await store.has(key)) return await store.get(key);
const cal = await step("Read calendar", () => tools.ha.call("calendar.get_events",
  { duration: "24:00" }, { target: { entity_id: "calendar.family" }, response: true }));
const wx = await step("Read weather", () => tools.ha.call("weather.get_forecasts",
  { type: "hourly" }, { target: { entity_id: "weather.home" }, response: true }));
const todo = await step("Read reminders", () => tools.ha.call("todo.get_items",
  {}, { target: { entity_id: "todo.reminders" }, response: true }));
const brief = await step("Write a short brief", () =>
  ai.text(`Write a ${ctx.inputs.length} brief.`, { data: { cal, wx, todo } }));
await store.set(key, brief, { expires: "24h" });
await expose.sensor("text", brief);
return brief;
```

```js forPerson
if (!Object.values(person.fields).some((value) => value.length > 0)) return;
const { station, gymDays = [], note } = person.fields;
const weekday = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(ctx.today).getUTCDay()];
const gymToday = gymDays.includes(weekday);
return await ai.text("Add 1–2 lines for this person only.",
  { data: { brief: shared, today: ctx.today, gymToday, station, note } });
```
