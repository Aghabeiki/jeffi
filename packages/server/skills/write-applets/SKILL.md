---
name: write-applets
description: "Connect an app or web API to Home Assistant, or write any other applet: code, helpers, triggers, limits. Load before applet_draft."
---

# Writing applets

An applet is a small program that runs on a trigger and ends. You write it with `applet_draft` and change it with
`applet_edit`; an admin reads the code, approves it and starts it in the app. You cannot approve, start, stop or delete
one, so never say that it runs. You can try a saved version with made-up answers (`applet_try`, below).
Never save a draft just to try something out: try the version that exists.
Approving the code approves every call in it: nothing is checked or asked again while it runs.

## Applet or Home Assistant automation?

- Home Assistant automation (`ha_config`): a simple rule between entities, such as a time or a state change that calls a
  service. It keeps working without Jeffi. Turning a light on for motion and off later is one: offer the
  automation first, and write an applet only if the person still wants one.
- Applet: it needs real code, web calls, AI text or choices, memory between runs, a retry later, or a part for each person.

## Before you write

1. Look up the real entity ids and service names (`ha_entities`). Never guess one. `applet_list` names the `notify` services.
   Use a state as Home Assistant writes it, looked up first: a `person` is `home`, `not_home` or a zone's name, never
   `away`.
2. `applet_list` and `applet_read`: change an existing applet with `applet_edit`, or rewrite it by passing its `id` to
   `applet_draft`. Without `id` you make a second applet, even with the same name.
3. Read an example: `skill_read` with `file` `examples/family-budget.md` (a web API and a form),
   `examples/daycare.md` (a login, news to phones and calendar) or `examples/morning-brief.md` (AI and a personal part).

## The skeleton

`applet_draft` takes `settings` (data), `run` and, only for a personal applet, `forPerson`. The two bodies are plain
JavaScript statements: no function line, no `import` or `export`, and no declaration with a helper's name. They run in a
sandbox with no Node and no network except the helpers. `import()` and syntax the sandbox does not know fail only at
run time. There is no `Intl`, `URL` or `setTimeout`. `ctx.now` is UTC, so leave the time out of a message (the phone
shows when it arrived). `getHours()` and `toLocale…` do not use Home Assistant's zone: take
the local date, time and weekday from `ctx.local`, or from `tools.time.local(at)` for another instant. Never work out
summer time yourself. To run at a time of day or only in a part of it, use `at` or `between`.

Settings:

| Key | What |
|---|---|
| `name` | Required, at most 60 characters. |
| `description` | Required, at most 500 characters. |
| `change` | Required: what this version changes, in one line. |
| `triggers` | Required, may be `[]`. See below. |
| `reads` | Entity ids the code reads. |
| `sensors` | `[{ "kind": "sensor" or "binary_sensor", "key": "next", "name": "Next pickup" }]`, the applet's own entities. The key `problem` is taken. |
| `inputs` | `[{ "type": "number", "key": "hours", "name": "Hours before", "default": 12, "unit": "h" }]`. Types `number`, `text`, `select` (with `options`). Every input has a `default`. |
| `personalFields` | `[{ "type": "text" or "weekdays", "key": "station", "name": "Station" }]`, only with `forPerson`. |
| `followUps` | `[{ "key": "retry", "name": "Try again" }]`, every key `later` uses. |
| `secrets` | Names of secrets the code reads, such as `["city_api_key"]`. |
| `steps` | The step names, as in the code. |
| `limits` | `timeoutMs` (default 10000; raise it for AI), `memoryMb` (128), `aiCalls` (5), `aiTokens` (20000). |

Keys of sensors, inputs and buttons are lower-case letters, digits and `_`.

## Helpers

Every helper except `log`, `console.log` and `ctx` returns a promise.

- `tools.ha.read(entityId)` → `{ entity_id, state, attributes, last_changed }`. Throws for an unknown entity or without
  Home Assistant.
- `tools.ha.call("domain.service", data?, { target?, response? })` → `null`, or with `response: true` the service's
  answer (calendar events, weather forecasts and to-do items come this way).
- `tools.time.local(at)` → `{ date, time, weekday, offset }` in `ctx.timeZone`, like `ctx.local`, for any instant: ISO
  text with `Z` or an offset, or milliseconds. Such as `(await tools.time.local(event.start)).time`. A date alone is not
  an instant and is refused.
- `tools.http(method, url, { headers?, query?, json?, body? }?)` → `{ status, headers, body, json() }`. Any answer that
  is not 2xx throws, with `error.status`. A redirect to another host is not followed. At most 2 MB, 1,000 query names
  and 200 headers. Write the host as
  text in the call where you can, so that the admin can see it when reading the code.
- `ai.text(prompt, { data? })` → text. `ai.json(prompt, schema, { data? })` → a value that matches the JSON Schema (one
  retry, which counts as a call). `ai.choose(prompt, options, { data? })` → one of `options`. Put outside content in
  `data`, not in the prompt. The AI has no tools. An answer that is cut off or
  empty, or data too large for the model, is an error.
- `store.get(key)` (or `null`), `store.has(key)`, `store.set(key, value, { expires: "1d" }?)`, `store.delete(key)`:
  JSON values kept between runs, 1 MB per applet.
- `later("15m", { key, data? })` runs the applet again after that time (`s`, `m`, `h`, `d`); the same key replaces the
  waiting one. `later.cancel(key)`. Refused while the applet is off.
- `expose.sensor(key, value, attributes?)`, `expose.binary(key, on)`: write a declared sensor. `on` is `true` or `false`,
  not a state such as `"on"`. In Home Assistant (MQTT) the attributes `unit_of_measurement`, `device_class`, `icon`,
  `friendly_name` and `state_class` are dropped, among others: put a unit in the sensor's name or value.
- `secrets.get(name)` → the value of a declared secret.
- `step(name, fn)` runs `fn` as a named step of the run; `step.skip(name, reason)` records one not taken.
- `log(...values)`, `console.log(...values)`: the run's log.
- `ctx.local`: the start of the run on the clock of `ctx.timeZone`: `{ date: "YYYY-MM-DD", time: "HH:MM",
  weekday: "mon" … "sun", offset }` (`offset` in minutes east of UTC).
- `ctx.trigger` (`{ kind, data }`), `ctx.inputs`, `ctx.today` (`YYYY-MM-DD`, the same as `ctx.local.date`), `ctx.now`
  (ISO), `ctx.timeZone`,
  `ctx.applet` (`{ name, version }`), `ctx.test` (true in Run now and its follow-up, which cannot set another while the
  applet is off).

Admins see what `run` returns: return a short text (anything else is shown as compact JSON). Members see only declared
sensors and their own part; without either, the applet is hidden from them. Restricted and room-limited accounts see
only their own part.
When applets are shown in Home Assistant (MQTT), everyone on the broker can read what `run` returns and the sensors,
so put nothing private in them.

## Triggers

Every form:

```json triggers
[
  { "kind": "schedule", "every": "5m" },
  { "kind": "schedule", "at": "07:00" },
  { "kind": "state", "entity": "binary_sensor.door", "from": "off", "to": "on" },
  { "kind": "state", "entity": "sensor.temperature", "above": 25, "below": 40, "between": { "start": "22:00", "end": "06:00" } },
  { "kind": "event", "event": "my_event", "data": { "room": "hall" } },
  { "kind": "button", "key": "run_now", "name": "Run" },
  { "kind": "input", "key": "hours" },
  { "kind": "call", "input": { "type": "object" }, "output": { "type": "object" } }
]
```

- `schedule`: `every` (at least 10 s) or daily `at`, in Home Assistant's time zone. Missed ticks are not made up.
- `state`: `from` and `to`, or `above` and `below`, not both. `unavailable` and `unknown` count only when named. A number
  trigger fires when the value crosses into the range, not at each change inside it, and never on the first number it
  sees. `ctx.trigger.data` is `{ entity, from, to }`.
- `event`: a named Home Assistant event; `data` must match. `state_changed` is refused. `ctx.trigger.data` is the event's.
  `jeffi_applet_finished` is Jeffi's own, delivered from its finished runs with `{ applet, run_id, ok, result }` and
  `error` for a failed one; an applet never gets its own.
- `button` and `call`: a button entity of the applet, and an automation calling it over MQTT (needs applets shown in Home Assistant). `input`: a change of a declared input.
  `ctx.trigger.data` is `{ button }` for a button and `{ input, value }` for an input; for a `call` it is the caller's `input` itself. With `output` declared, a call's
  run fails when what `run` returns does not fit it, although the work is done.
- `ctx.trigger.kind` is also `"follow_up"` (from `later`; `data` is `{ followUp, data }`) or `"manual"` (an admin's Run
  now).

One run at a time per applet; up to 10 wait and more are dropped.

## Change a version

`applet_edit` changes parts of the draft, or without one of the active or the newest approved version (the one `revision`
is of), and saves the result as the draft. The answer names the version it was made from. Use it for a small change; use `applet_draft` to rewrite, or to add or remove `forPerson`.

- `revision`: of the version you change, from `applet_read` or your last save. If it changed since, read it again.
- `change`: what the new version changes, in one line.
- `settings`: only the keys that change, each whole (all of `triggers`, say); `limits` is merged.
- `edits`: `[{ "body": "run", "oldText": "…", "newText": "…" }]`. `oldText` stands exactly once in that body; edits do
  not overlap. Copy code, never hidden text (`***`, `[REDACTED]`).

Saving what the draft or the active version says already saves nothing.

## Try it

Try every draft once it is saved, before you say that it is ready, and tell the admin that you tried it with made-up
answers. `applet_try` runs a saved version in the real engine: the draft, else the active version, else the newest
approved one, or the `version` you name. No service call, request or AI model is made and nothing is stored; secrets and
people are made up. What a try shows goes into the chat, like any tool's answer. Entity states are the real ones, as
they were when the try began, with yours on top. It finds mistakes; it is no proof.
All runs together 30 s, the applet at most 128 MB. A try that runs out of time or memory can end with no result:
try fewer runs or less data. Real calls happen only after the admin approves and presses Run now.

Give up to 10 `runs`. Storage, sensors and follow-ups are kept from one to the next; so are `states`, `inputs` and
`answers`; new answers to the same call replace the earlier ones. A run takes `trigger` (`{ kind, data }`, `data` as `ctx.trigger.data`; default `manual`), `at` (ISO with `Z`
or an offset; the clock then stands still between helper calls), `states`, `inputs` and `answers`. Beside `runs`: `version`, `store` (what it holds at the start), `people` (up to
2 sets of personal fields, for `forPerson`) and `real_store`. The more runs, the shorter each one's details.

`real_store: true` starts `run`'s store as a copy of the applet's real one, known secrets hidden, with `store` on top; the
real one is not changed. Use it only to test against data that exists, else make values up. Do not repeat private values from
it in the chat. Saved inputs, sensors and waiting follow-ups are not copied, nor is what `forPerson` stored.

```json try
{
  "id": 3,
  "runs": [
    { "trigger": { "kind": "state", "data": { "entity": "binary_sensor.door", "to": "on" } }, "at": "2027-01-15T23:10:00+01:00",
      "answers": [{ "to": "GET https://api.example.com/status", "value": { "open": true } }] },
    { "trigger": { "kind": "follow_up", "data": { "followUp": "check" } }, "at": "2027-01-15T23:20:00+01:00",
      "answers": [{ "to": "GET https://api.example.com/status", "status": 503 }] }
  ]
}
```

- `answers.to` is `"METHOD https://host/path"` (without the query), a service such as `"weather.get_forecasts"`, or
  `"ai"`. Answers to one call are used in order, and the last one repeats. `error` makes the call fail with that text;
  `status` is for web requests. A web request, an AI call and a service call with `response: true` need an answer.
- A `follow_up` run takes a follow-up that an earlier run left (`data`: `{ followUp, person? }`, `person` 1 or 2). A
  `state` run sets the entity to `to`.
- Try the failures you handle, too: a refused login, a missing value.
- You may fetch a public page with the web tool and give its real answer. Never ask for or enter a password or key.
- A try does not check blocked ports or special headers (`content-length`, `transfer-encoding`, `upgrade` and such).
- A try cannot show the shape, order and delays of real answers, whether a login is accepted, a device that is
  unavailable, or that a service takes your data.

## Personal part

`forPerson` runs after a successful `run`, once for each account, with the same helpers plus
`person` (`{ name, fields }`; a `text` field is a string, `weekdays` a list such as `["mon", "fri"]`) and `shared` (what
`run` returned). A field nobody filled in is missing. What it returns only that person sees. Get personal answers, such
as gym days, from this form (`personalFields`): do not ask in chat for everyone's.

- `store` and `later` are private to that person (100 KB), and `expose` is refused.
- Its follow-ups run only `forPerson`, for that person: `shared` is `null` then, so put what it needs in `data`.
- A follow-up that returns nothing keeps the person's last result; `""` clears it. An ordinary run that returns nothing
  clears it.
- Each person gets 2 AI calls and 5000 tokens.

## Limits and rules

- **Await every call**, inside `Promise.all` and your own async functions too: a failure nobody awaits may go unnoticed.
- **Read an entity's state first** when a failure must be noticed: Home Assistant skips an unavailable device and
  reports success.
- **Secrets:** name them in `secrets`, read them with `secrets.get`, and ask the admin to fill them in under
  Settings → Applet secrets. Never ask for a secret in chat or put one in code: such a draft is refused.
- Approved code can send a secret or a person's fields anywhere with `tools.ha.call` or `tools.http`. Send only what the
  job needs, and tell the admin where it goes.
- **Safety applets** (leaks, heat, doors) also check on a schedule, not only on a change.
- **Warn once, then again next time:** the applet must also start when the value is normal again (a second trigger, or a
  schedule), or it never learns that the warning is over.
- **Handle the failures you can expect:** say in plain words what is wrong and what to do, tell people once and not at
  every run, never repeat a call that can do harm (a refused login, a payment), and read the answer of a call that writes
  something. Let everything unexpected fail the run.
- A run keeps 1,000 steps and 5,000 log lines (256 KB); step names and reasons 200 characters, errors 4,000. A text
  over 256 KB is not kept, only its length.
- `run` or `forPerson` returns at most 2 MB and makes at most 10,000 helper calls (`log` and steps are free).
- A sensor with its attributes is at most 256 KB. Keep a schema's `pattern` simple: a check over 200 ms fails, and all of a
  run's checks have 1 s together.
- There is **no SSH** and no host, file or memory access in an applet.
- AI: at most 200000 tokens per applet per day (the admin can change it); at the limit the applet is turned off, and its
  waiting follow-ups still run, without AI.
- A run that is cut off by the timeout or a restart fails; its last call may still have happened.
- The model is the default, or what the admin picks for the applet. You can suggest one, not set it.
