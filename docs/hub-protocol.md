# Hub protocol

The hub is an ESP32-C6 that runs its own Zigbee network with one mains-powered smart
plug and reports to the core over Wi-Fi. Unlike the ESP heartbeat, the hub itself is meant to sit
on the router's UPS: its reports say nothing about the mains by themselves — **the plug** does.
The hub reads the plug's voltage every second; any answer means the plug — so the mains — is
alive (it has no battery). A silence of the **alert delay** means the mains is gone since the
plug's last answer; the first answer after that means it is back. The hub decides this itself and
tells the core when it happened by its own clock (the last answer before the silence, the first
one after it), so the core gets exact times even when the internet was down in between.

A shorter silence is a problem of the link, not the light. Such gaps are counted (`plug.gaps`) and
tell the admin. A blink of the power shorter than the delay looks the same (the TS011F does not
announce itself when it starts again, and needs 3–4 s to: a 5 s unplug is ~8.4 s of silence) and
is not an outage on purpose. The time in the notice stays exact; the delay is only how soon it
comes.

**The alert delay is 55 s, always** (0.2.7): one number, whatever the signal. It comes from the
hub's own journal of 22–26.11.2026 — 4 days beside its router, 166 silences of 3 s and more, 10
real outages (each matched by a second device on the same mains) and 5 false «off» of 22–52 s in
one night. That night the plug fell silent 62 times in 100 minutes, up to 51.7 s, with the hub's
own Wi-Fi working all the while and the mains steady. The delays before — 15 to 24 s by the plug's
signal — let through every false «off» there has been (the earlier ones were 15 to 23 s long).
Replayed on that journal, a flat delay gives 5 false «off» at 17 s, 3 at 30 s, 1 at 40 s and none
at 55 s. A delay that followed the link (30 s when calm, 75 s for ten minutes after a silence)
gave none either and told real outages sooner, but it is a rule to trust where 55 s is a number.

The last 2 s of the delay are a look of their own (0.2.6): the hub sends a plain report — what an
alert would do to the shared radio anyway — and reads the plug every 0.4 s.

Why the plug goes quiet with the mains on is not known yet. The hub journals every silence of 3 s
or more (`silences`), since 0.2.7 with the radio's own counters over its first half-minute: a dead
plug should show sends that nobody acknowledged on a quiet channel, a deaf radio a busy channel,
damaged frames or Wi-Fi taking the radio. Once that is seen on real cases, the delay can follow
the evidence instead of the clock.

The hub also tells the plug to come on whenever the power returns (Tuya `0x8002` and ZCL
`StartUpOnOff` of its On/Off cluster) and turns it on after its own start and after an outage.

Firmware: `firmware/hub/`. Measurements behind this design (2026-11-15): a hub on a plain charger
outlives the plug by only 0–200 ms after a power cut — not enough to send anything with Wi-Fi on —
so the supported setup is the hub on the router's UPS. On a UPS the core learned of a cut 5.0 s
after the plug's last answer (then the threshold; now the alert delay) and of the light coming
back within milliseconds.

## Request

`POST /iot/hub`, header `X-Signature: <lowercase hex HMAC-SHA256(secret, raw body)>`, JSON body:

```json
{
  "v": 1,
  "dev": "hub-2a4c11",
  "boot": "9f3a1c2e",
  "seq": 17,
  "up": 1234.567,
  "rst": "sw",
  "why": "Wi-Fi went silent",
  "fw": "0.2.7",
  "plug": {
    "paired": true,
    "mains": "on",
    "since": 15.2,
    "voltage": 228.4,
    "rssi": -61,
    "gaps": 0,
    "longestGap": 0,
    "delay": 55,
    "ch": 20,
    "rssiAvg": -62
  },
  "events": [{ "up": -310.4, "mains": "off" }, { "up": 1210.882, "mains": "on" }],
  "wifi": {
    "rssi": -68,
    "ch": 8,
    "drops": 2,
    "reason": 200,
    "down": 4.6,
    "kicks": 0,
    "lost": 0,
    "redone": 5,
    "errConn": 1,
    "errSend": 0,
    "errWait": 4
  },
  "radio": { "noack": 412, "ackCoex": 9, "rxCoex": 57, "busy": 3, "crc": 1280 },
  "ota": { "state": "idle", "version": null, "error": null, "rejected": null },
  "silences": [
    {
      "up": 1100.4,
      "len": 15.22,
      "ok": 3,
      "fail": 12,
      "held": 0.0,
      "reports": 1,
      "conns": 0,
      "drops": 0,
      "sinceReport": 2.1,
      "endSinceReport": 0.2,
      "end": "read",
      "off": false,
      "saved": true,
      "rssi": -36,
      "noack": 22,
      "ackCoex": 0,
      "rxCoex": 3,
      "busy": 41,
      "crc": 96,
      "stNoack": 4,
      "stBusy": 8,
      "stOther": 0,
      "stLast": 0
    }
  ]
}
```

| Field             | Meaning                                                                                |
| ----------------- | -------------------------------------------------------------------------------------- |
| `v`               | protocol version, `1`                                                                  |
| `dev`             | device id from `config/sites.yaml` (`kind: hub`)                                       |
| `boot`            | random hex generated once per boot, never reused                                       |
| `seq`             | request counter, starts at 0 after boot, +1 per request                                |
| `up`              | seconds since boot, with milliseconds, when the request was built                      |
| `rst`             | reset reason of this boot, as in the ESP protocol (`poweron`, `brownout`, `sw`, …)     |
| `why`             | 0.2.6+, only when the hub restarted itself: its word on it (see Restarts)              |
| `fw`              | firmware version                                                                       |
| `build`           | 0.2.7+: `prod`, `debug`, `rehearsal` or `secure` (firmware/hub/README.md → Builds)     |
| `plug.paired`     | a plug is paired                                                                       |
| `plug.mains`      | `on` (plug answers), `off` (plug silent) or `unknown` (not decided yet after boot)     |
| `plug.since`      | hub uptime (s) when the current `mains` verdict began, `null` if unknown               |
| `plug.voltage`    | last voltage the plug measured, V, `null` if none yet                                  |
| `plug.rssi`       | signal of the plug's last answer, dBm, `null` if none                                  |
| `plug.gaps`       | silences shorter than the alert delay since the boot: gaps of the radio link           |
| `plug.longestGap` | the longest of them, s                                                                 |
| `plug.delay`      | the alert delay, s (55 since 0.2.7; it followed the plug's signal before)              |
| `plug.ch`         | 0.2.7+: the Zigbee network's channel (11–26), `null` until the network is up           |
| `plug.rssiAvg`    | the plug's signal averaged over about a minute, dBm, `null` if none                    |
| `events`          | mains changes the core has not acknowledged yet, oldest first, by hub uptime (s)       |
| `events[].up`     | negative (0.2.6+): that long before this boot — the event outlived a restart           |
| `wifi.rssi`       | the router's signal at the hub, dBm (firmware 0.2.5+; the whole `wifi` is optional)    |
| `wifi.ch`         | the router's channel                                                                   |
| `wifi.drops`      | times a working Wi-Fi was lost since the boot                                          |
| `wifi.reason`     | reason of the last drop (ESP-IDF `wifi_err_reason_t`: 200 = beacon timeout), 0 if none |
| `wifi.down`       | how long the last drop lasted, s (until the address was back)                          |
| `wifi.kicks`      | reconnects the hub's watchdog had to force                                             |
| `wifi.lost`       | reports that got no answer, neither on the kept connection nor on a new one            |
| `wifi.redone`     | reports whose kept connection was dead and that went through on a new one              |
| `wifi.errConn`    | 0.2.7+: requests that got no answer because no connection came up (address, TCP, TLS)  |
| `wifi.errSend`    | 0.2.7+: …because the request could not be written                                      |
| `wifi.errWait`    | 0.2.7+: …because the reply never came                                                  |
| `radio.noack`     | 0.2.7+, the Zigbee radio since the boot: sends that no acknowledgement came to         |
| `radio.ackCoex`   | waits for an acknowledgement that Wi-Fi cut short by taking the radio                  |
| `radio.rxCoex`    | receptions (and own acknowledgements) that Wi-Fi cut short                             |
| `radio.busy`      | sends put off because the channel was busy                                             |
| `radio.crc`       | frames that came damaged                                                               |
| `ota.state`       | `idle`, `downloading`, `ready` (waits to restart into it) or `failed`                  |
| `ota.version`     | the version being downloaded / ready / failed, else `null`                             |
| `ota.error`       | why the last attempt failed (`http 403`, `sha256`, `version`, …), else `null`          |
| `ota.rejected`    | a version that did not confirm itself and was rolled back, else `null`                 |
| `silences`        | 0.2.6+: the plug's silences of 3 s and more not acknowledged yet (at most 6 a request) |

One entry of `silences` (all of it is diagnostics; the mains verdict does not depend on it):

| Field            | Meaning                                                                               |
| ---------------- | ------------------------------------------------------------------------------------- |
| `up`             | the plug's last answer before the silence, hub uptime (s)                             |
| `len`            | how long it lasted, s (until the plug's next message)                                 |
| `ok`, `fail`     | reads within it that the radio delivered to the plug / did not                        |
| `held`           | of it, the time Wi-Fi had the radio (a connect, the router's check), s                |
| `reports`        | requests to the core started within it                                                |
| `conns`          | those of them that had to open a new connection                                       |
| `drops`          | Wi-Fi drops within it                                                                 |
| `sinceReport`    | from the start of the last request before it to its start, s (`null`: none yet)       |
| `endSinceReport` | from the start of the last request to its end, s                                      |
| `end`            | the plug's message that ended it: `read` (an answer), `report`, `default`, `announce` |
| `off`            | it was told as an outage                                                              |
| `saved`          | it outlasted the delay and the plug answered in the last look                         |
| `rssi`           | the signal of the message that ended it, dBm                                          |
| `noack` … `crc`  | 0.2.7+: the radio's counters (as in `radio`) over its first 30 s                      |
| `stNoack`        | 0.2.7+: its failed reads the Zigbee stack put down to no acknowledgement (`0xe9`)     |
| `stBusy`         | …to a busy channel (`0xe1`)                                                           |
| `stOther`        | …to anything else; `stLast` is the last such status                                   |

Times are hub uptimes, not clock times: the core converts them as
`receivedAt − (up − event.up) × 1000`. No clock sync is needed and an internet gap does not shift
anything.

The hub sends a request every **30 s**, at once after a mains change and when its Wi-Fi is back,
and keeps resending every few seconds (3 s, then slower up to 30 s) while requests fail. It drops
the events and the silences up to the acknowledged `seq`.

## Restarts

The hub restarts itself when its watchdog finds it stuck (`main/watch.c`), for an update and to
switch between the setup page and normal work. Since 0.2.6:

- the events not yet acknowledged outlive that (RTC memory; a power cut clears it). While any wait,
  the hub notes its uptime against the RTC clock every second; that clock runs through a restart,
  so the next boot knows how long ago each event was and sends it with a negative `up`. The core
  applies such an event only if it is later than the start of the state it already has (it may
  have got it from a request whose answer was lost). A core that refuses the request with `400`
  (one from before 0.2.6) makes the hub drop them;
- `why` says what restarted it: one of the watchdog's rules (`the event loop stopped`,
  `the Wi-Fi reconnect hung`, `the Wi-Fi driver stopped answering`,
  `no Wi-Fi events after a reconnect`, `Wi-Fi went silent`), a start that found no plug and sent
  the hub back to its setup page (0.2.7: `Zigbee did not start`, `no plug found`; see Provisioning),
  `update`, `setup page`, `pairing`, `back to work`, `console`. Leaving a setup page such a start
  opened, the next start says so: `pairing after: no plug found`, `back to work after: Zigbee did
  not start`. A crash says nothing: `rst` is `panic` or `wdt` then.

Measured need (2026-11-20): the home's internet was down for 2.5 hours, the hub restarted itself
85 minutes in, and nothing kept why; an outage in that time would have been lost with the restart.

What `why` showed at once (23–25.11.2026): four restarts by `Wi-Fi went silent`, each a minute or
three after a delivered report, the router alive. The rule — not connected and no Wi-Fi event for
5 minutes — counted from the driver's last event, and a steady link has none for hours; so when
the watchdog forced a reconnect and the driver said nothing of the disconnect at once (it holds
such events back while it shares the radio), the next check 5 s later restarted the hub. Since
0.2.7 the 5 minutes run from the later of the last event and the moment the hub itself took the
link for lost.

The connection is kept between requests. The internet drops such connections whenever it likes
(measured 2026-11-18 at a home with a busy line: several times an hour, and a PC next to the hub
lost its own at the same moments), so a request that got no answer at all is sent once more at
once, on a new connection (0.2.5; before that the hub waited for the next half-minute, a 64-s hole
each time).

## Wi-Fi

The hub shares one radio between Wi-Fi and Zigbee. Measured on the bench (2026-11-18): in the
steady state Wi-Fi stays up for hours; what breaks it is the router (one that changes its channel
by itself does it many times a day) and a weak signal. Since 0.2.5:

- the driver's «beacon timeout» warning makes the hub look 3 s later (and once more after 3 s)
  whether the driver still has the router: it drops it without an event when it shares the radio;
- the reconnect first tries the router it just had, starting from its channel (found in a fraction
  of a second when the router stayed, in one pass over the channels when it moved), then any
  router of the network; retries after 0.5, 1, 2, 4… up to 30 s;
- while Wi-Fi connects (and while the driver checks its router) the hub does not read the plug,
  and the plug's silence in that time does not count towards the alert delay: a reconnect is not
  a power cut;
- the watchdog (`main/watch.c`) stays behind all that.

On its very first start (0.2.7) a hub forms its Zigbee network **before** it connects Wi-Fi — up
to 20 s; a network restored after a restart is up within a second. Forming one begins with an
energy scan of the channels, and on ESP-IDF 5.5.6 a scan that Wi-Fi interrupts never ends: the
driver does not enable the interrupt for that case and the ESP32-C6 Zigbee library has no handler
for it either, so the radio stays «scanning» for good. Found 2026-11-27 on a new hub, the first one
the product firmware ever had to form a network for (the bench's first hub got its network from an
earlier test firmware without Wi-Fi): Wi-Fi and reports worked, but no network after an hour — the
radio stuck in its ED state, one ED scan broken by coexistence. Every hub fresh from the factory
would have been like that. A hub whose network is not up 3 minutes after the start now goes back
to its setup page (`why`: `Zigbee did not start`; see Provisioning).

After a start the hub does not know the mains until the plug answers, and it calls it off only
after the alert delay of the plug's own silence (Wi-Fi's hold taken off), as for any silence. It
used to take 10 s from the start, shorter than a plug needs to find its restarted coordinator
again: on 2026-11-27 the first answer came 10.5 s after Wi-Fi let go of the radio, and the core
would have told every subscriber of an outage that was not one.

The core keeps the `wifi` block in `hub_health`: a row for every change of its counters or channel
and at least every 10 minutes — since 0.2.7 with `radio`, the Zigbee channel and where the
requests broke. «Мої будинки» shows the signal and says when it is weak (below −75 dBm).

## Response

`200 {"ok": true, "ack": 17}` — `ack` is the `seq` the core processed (and maybe `ota`, see
Updates). `401`/`403` for a missing or
wrong signature (the hub keeps the events and retries later), `400` for a body it cannot read.

The core drops requests with a `seq` not greater than the last one of the same `boot`, and boots it
has already moved past (replays).

## What the core concludes

- `plug.mains` / `events` → the site's power, at the times the hub measured.
- The hub silent for 2 min → an admin alert only: on a UPS its silence means no internet (or a dead
  hub), not an outage.
- The hub silent for 10 min (`unknownAfterMs` in sites.yaml) → the site stops showing the hub's
  last word: its power is `unknown` since the last report (`noLink` in the API; the site, the
  widget and `/status` say «немає зв'язку з будинком»). No power event, no notice to subscribers.
  The next report brings the hub's verdict back, and the changes it kept through the silence are
  recorded and announced at their real times as always. After a restart of the core both silences
  count from its start, not through its downtime; one already told before the restart stays told.
- The hub back with a new `boot` and `rst` = `poweron`/`brownout` → the hub itself lost power (no
  UPS, or the UPS ran out): if the light was on, it went off around the hub's last request
  (approximate), and came back when the plug first answered after the boot.
- Other reset reasons (`sw`, `panic`, `wdt`, …) are the hub restarting itself: nothing about the
  mains.
- Every boot goes to `hub_boots` (when it began, `rst`, `why`, the firmware) and every entry of
  `silences` to `hub_silences`, once each: the record to read when a hub restarted or told an
  outage that was not one.

## Updates

Firmware with `ota` in its reports can be updated over the air. CI publishes the GitHub release
`hub-v<version>` (`firmware/hub/version.txt`) with two builds of it — the production one
(`svitlo4u_hub.bin`) and the debug one for the hub kept at the bench (`svitlo4u_hub_debug.bin`,
firmware/hub/README.md → Builds). The core mirrors both (only an ESP32-C6 image of that project
whose embedded version is the tag's and whose bytes match the release digest) into its cache and
the R2 bucket, and offers a hub only the build it runs (`build` in its reports; none said means
`prod`, firmware before 0.2.7). A build the core does not know is offered nothing, and the hub
itself refuses an image of another project: an image never reaches a board it cannot run on.

**Stable and test releases.** A release is stable — every hub takes it — or a test one: a GitHub
pre-release, made when `firmware/hub/channel.txt` says `test`. A test release reaches only the
hubs the admin put on test releases; when it has proved itself, `channel.txt` back to `stable`
(the same version) makes the release stable and every hub takes it. In the core's cache a test
image is `hub-<version>.test.bin`: after a restart the core knows it before it asks GitHub again.

**Which firmware a hub gets** is its own row's `firmware` (table `hubs`; a sites.yaml hub starts
with its `firmware`, a bench hub with `latest`):

- `latest` — the newest stable release, upgrades only (the default);
- `test` — the newest release, test ones included, upgrades only: the hubs that try a version
  before the rest (the bench's hub first, then whichever owner agrees to);
- `x.y.z` — exactly that version, a test one too, also a downgrade (to take a hub back at once);
- `off` — no updates.

The admin sets it in the admin chat: `/firmware <hub> stable|test|off|x.y.z`; `/firmware` alone
lists the releases and every hub — what it last said it runs (`hubs.fw`, `hubs.build`,
`hubs.seen_at`, a hub without a building too) and what it gets. `cli/hub.ts firmware` does the
same at the bench. A hub moved from `test` back to `latest` stays on the newer test version until a
newer stable one; pin a version to take it back at once.

When a hub should take a version and the moment is safe — the light is on, no events wait, the hub
is not busy with another update — the reply says:

```json
{
  "ok": true,
  "ack": 17,
  "ota": {
    "version": "0.2.1",
    "url": "https://….r2.cloudflarestorage.com/…/svitlo4u_hub-0.2.1.bin?X-Amz-…",
    "size": 1486880,
    "sha256": "4924c5c0…",
    "sig": "9b1d…"
  }
}
```

`sig` is the lowercase hex HMAC-SHA256 with the hub's secret of these lines joined by `\n`:
`ota`, `dev`, `boot` and `seq` of the report it answers, `version`, `size`, `sha256`.

`url` is a presigned R2 link valid for 15 minutes, or a path (`/iot/hub/firmware/hub-0.2.1.bin`)
on the report server when the core has no R2. The signature binds the offer to this hub and to the
report it answers, so it cannot be replayed or forged without the secret; the hash then covers the
bytes wherever they come from.

The hub:

1. checks the signature; skips the version it runs, the one it rejected, and one that failed less
   than 10 minutes ago;
2. downloads into the other app slot while it keeps working, checks the size, SHA-256, the image
   and its project/version;
3. restarts into it once nothing is waiting to be sent, the light is on and no pairing is open
   (`rst` = `sw`, so the core concludes nothing about the mains);
4. keeps the new image after its first acknowledged report with Zigbee up. A crash before that
   makes the bootloader go back; no such report within 10 minutes makes the hub go back itself.
   The old image then reports the new version as `ota.rejected` and never takes it again.

The core tells the admin chat when a hub comes back on another version and when one was rejected.

## Provisioning

Each hub has an id and a secret given when it is flashed (USB console: `provision <id> <secret>`,
see `firmware/hub/README.md`), stored in its NVS and on the server:

- a hub of a site in `config/sites.yaml`: in `deploy/.env` under the `secretEnv` of the device;
- a hub for someone else's building: in the database. `cli/hub.ts new` (run by
  `firmware/hub/tools/factory.py`) creates it with no building and no owner, and gives the
  sticker's link `t.me/<bot>?start=own-<hub id>-<code>`. The code is the first 10 base32
  characters of the HMAC-SHA256 of the text `svitlo4u-claim` keyed with the hub's secret: only the
  sticker (or the secret) gives it.

The first scan of the sticker makes the person the hub's owner. A hub without a building asks for
its address (YASNO's search gives the queue) and a name and creates it (`b-` + 10 random characters, its page only by link);
its reports drive the building from then on. Until then the core answers the hub's reports (and
may update it) but they drive nothing. The owner gets the hub's service news (silent, back,
updated, rolled back) in their private chat, as the admin does, and «Мої будинки» in the Mini App;
releasing the hub there lets the next scan take it, with the building and its history.

Wi-Fi and the plug are set by the user on the hub's own setup page. One radio cannot serve an
access point and a Zigbee network at once, so the hub has two modes and restarts to switch:

- **setup** — with no Wi-Fi saved, or after holding BOOT for 5 s: the open access point
  `Svitlo4U-XXXX` with the page (a captive portal), no Zigbee. The user picks the home network and
  enters its password; the hub checks it.
- **normal** — home Wi-Fi, Zigbee and reports, no access point. «Під'єднати розетку» on the page
  restarts into it with pairing open for 180 s (also a short BOOT press); the device that joins
  becomes the plug.

A start that ends with no plug sends the hub back to the setup page by itself (0.2.7), so the
person begins again with Wi-Fi and tries the whole way once more: no Zigbee network 3 minutes after
the start (`Zigbee did not start`), or the search the start opened for a plug — a hub without one,
or «Під'єднати розетку» — closed with none (`no plug found`). The saved Wi-Fi stays (the page shows
it connected and can change it), and the page says why the hub is back. Nobody comes: a page whose
home Wi-Fi works returns the hub to work by itself after 15 minutes, and the next start tries
again.
