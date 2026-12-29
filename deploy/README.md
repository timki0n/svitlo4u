# Deploy (Orange Pi 5B)

Stack: `core` + `cloudflared` + `mosquitto` + `zigbee2mqtt`, all in Docker Compose.
Images are arm64; `core` is built by CI and published to `ghcr.io/timki0n/svitlo4u-core`.

## One-time setup

```bash
sudo mkdir -p /opt/svitlo4u && sudo chown "$USER" /opt/svitlo4u
git clone https://github.com/timki0n/svitlo4u.git /opt/svitlo4u
cd /opt/svitlo4u/deploy
cp .env.example .env            # fill CLOUDFLARE_TUNNEL_TOKEN
```

### Zigbee dongle → `/dev/zigbee`

```bash
sudo cp udev/99-svitlo-zigbee.rules /etc/udev/rules.d/
sudo udevadm control --reload && sudo udevadm trigger
ls -l /dev/zigbee
```

No sudo? Skip the rule and set `ZIGBEE_DEVICE=/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0`
in `.env` (fine while it is the only CH340 device plugged in).

### MQTT users

Passwords go to `.env` (`MQTT_CORE_PASSWORD`) and `zigbee2mqtt/secret.yaml` only. Feed them through
stdin — never as command arguments, they would be visible in `ps`:

```bash
touch mosquitto/config/passwd
printf '%s\n%s\n' "$Z2M_PW" "$Z2M_PW" | docker compose run --rm -T mosquitto mosquitto_passwd /mosquitto/config/passwd zigbee2mqtt
printf '%s\n%s\n' "$CORE_PW" "$CORE_PW" | docker compose run --rm -T mosquitto mosquitto_passwd /mosquitto/config/passwd core
```

For ad-hoc `mosquitto_pub/sub` inside the container, put `-u core` / `-P …` into
`/root/.config/mosquitto_pub` and `/root/.config/mosquitto_sub` (again via stdin).

### zigbee2mqtt

```bash
cp zigbee2mqtt/configuration.example.yaml zigbee2mqtt/configuration.yaml
cp zigbee2mqtt/secret.example.yaml zigbee2mqtt/secret.yaml   # same password as above
docker compose up -d mosquitto zigbee2mqtt
```

Pairing UI: `ssh -L 8099:127.0.0.1:8099 svitlo`, then open http://localhost:8099.

### Zigbee plug (power confirmation)

The detector expects a mains-powered plug named `4u-plug` (Zbeacon TS011F, any Tuya TS011F with
metering works):

```bash
# open pairing for 254 s, then hold the plug button 5–10 s until the LED blinks fast
mosquitto_pub -t zigbee2mqtt/bridge/request/permit_join -m '{"time":254}'
mosquitto_pub -t zigbee2mqtt/bridge/request/device/rename -m '{"from":"<ieee>","to":"4u-plug"}'
# after a power outage the relay always comes back ON
mosquitto_pub -t zigbee2mqtt/4u-plug/set -m '{"power_outage_memory":"on"}'
```

Notes from measuring the real plug: `get voltage` is not supported, so the core reads
`haElectricalMeasurement.rmsVoltage` (`{"read":{…}}` on `/set`) — answers in 0.2–0.5 s, sometimes
2.5–3 s. The plug ignores reporting settings and can stay silent for an hour, so the core reads it
every minute. zigbee2mqtt availability does not notice the plug disappearing — the core's reads do.

zigbee2mqtt remembers every device's last state and by default sends it when it starts. A server
rebooted during an outage would then look like the plug answering, that is like the light's return
(2026-12-30). Two things prevent it: `cache_state_send_on_startup: false` in the example config, and
the core, which believes only messages with a `linkquality` — zigbee2mqtt adds it once it has heard
the plug since its own start, so never filter that attribute out. On an install set up earlier:

```bash
mosquitto_pub -t zigbee2mqtt/bridge/request/options -m '{"options":{"advanced":{"cache_state_send_on_startup":false}}}'
```

After a power loss zigbee2mqtt may lose a device from `zigbee2mqtt/database.db` (log: `Corrupted
database line`, `Currently 0 devices are joined`, then `Entity '4u-plug' is unknown`). The plug
stays paired in the coordinator, so its record is enough: stop zigbee2mqtt, keep the broken file
aside, copy the last good `database.db.tmp.<time>` (zigbee2mqtt renames a leftover temp file so on
start) over `database.db`, start zigbee2mqtt. Pair the plug again only without such a copy.

### Cloudflare Tunnel

Cloudflare dashboard → Zero Trust → Networks → Tunnels → **Create tunnel** (Cloudflared) → name `svitlo4u`
→ copy the token into `deploy/.env` → add public hostname `svitlo4u.info` → service `http://core:8080`.
Add a Cache Rule that bypasses cache for `/api/*`, `/iot/*`, `/telegram/*`. The web app at `/` is
served by the core itself (hashed `/assets/*` are immutable, `index.html` is revalidated), so the
default caching is fine for it.

The `cloudflared` image is pinned and Dependabot bumps it daily, so merging its PR keeps the tunnel on the latest release.

### Telegram

One bot serves many buildings: the sites that name the same `botTokenEnv` share it, and so do the
buildings hub owners create (below). A chat talks about the building it follows — a chat listed in
the site's `chats`, a `t.me/<bot>?start=<building>` link (or `/sub` in a private chat),
`?startgroup=<building>` for a group (its admin adds the bot; «Додати в групу» in «Мої будинки») —
a person's own building in a private chat, else the first site
in `config/sites.yaml` (ЖК 4U). A site may still have a bot of its own (another token):

1. @BotFather → `/newbot` → put the token into `deploy/.env` under the name from `botTokenEnv`.
2. For silent topics (`silentChats`) and clean chats (below) the bot must see all messages and
   delete them: @BotFather → `/setprivacy` → Disable, and make the bot a group admin with
   "Delete messages".
3. With `PUBLIC_URL` set, the core registers the webhook itself on start
   (`/telegram/<site id>`, checked with a secret token derived from the bot token) and the command menu.
4. `shadow: true` (the default) sends every announcement only to `adminChatId`, marked and with the
   measured delay — run it next to the old bots, then set `shadow: false` to switch over.
5. A bot that an old app still uses (its webhook) gets `commands: false`: the core only sends.
6. `webApp: { url: https://svitlo4u.info, text: Відкрити }` puts the web app on the bot's menu button
   (a Telegram Mini App); the core sets it on start. For an «Open» button in the bot's profile
   too: @BotFather → `/mybots` → the bot → Bot Settings → Configure Mini App → the same URL.

Commands: `/start`, `/status`, `/today`, `/tomorrow`, `/sub` (personal notifications, in a private
chat only: in a group it says so and changes nothing); in the admin
chat also `/health`, `/stats`, `/notify <HTML>` (announcement to all chats of the site),
`/testscreenshot [завтра]` (the schedule picture, to check how it looks) and `/hubs` (every hub,
its building, owner and last report). The first word of an admin command may name the building:
`/health hub-test`, `/notify b-k3f9a7x2qm Текст`; without it the command is about ЖК 4U.
`/public <building> on|off` (admin chat) puts a building its owner created into the public list —
the `/start` buttons, `/api/v1/sites`, the address search (by the address its owner gave when
claiming the hub, and by any the admin gave it in «Адреси будинків») — or takes it out; without
arguments it lists such buildings. They are born `link`: only the admin opens them.
`/pause <building> 30|60|180|off` (admin chat): «Обслуговування» of any building, ЖК 4U too — for
that long nothing its hub (or ESP) reports is recorded or announced, the site, the bot and the
widget say «Обслуговування» instead of the light; at the end the light comes from the hub again,
and a light other than before the pause is announced like any change. Owners start it themselves
in «Мої будинки». Without arguments it lists the pauses going on.
`/firmware [<hub> stable|test|off|x.y.z]` (admin chat): every hub — what it runs and which releases
it gets — and a hub put on the stable releases (the default), on the test ones too (it tries a new
version before the rest), on one version, or on none (docs/hub-protocol.md → Updates).

A plain `/start` in a private chat («Обрати будинок» in the menu) offers the bot's public buildings
as buttons — the first 20 in the order of `config/sites.yaml`, the chat's own marked ✓ — and, with
`webApp`, «Знайти за адресою», which opens the Mini App's «Мої будинки» (the address search is its
main button). A button does what the `t.me/<bot>?start=<building>` link does: the chat follows that
building only, it becomes the person's own, the admin chat gets a note. Buildings with
`access: link` get no button: their link or their hub's QR opens them. In a group `/start` only
describes the building the group follows. Until a person chooses, the other commands answer about
ЖК 4U.

A group (or its topic) and a channel that follow a building are set by the building's owner in
«Мої будинки» → «Чати й канали», one checkbox each: «Надсилати сповіщення» (on when the bot
comes; off, the chat keeps its building for `/status` but gets no notices) and, for a group,
«Видаляти повідомлення не адмінів» — a clean chat: the bot deletes every message there but those
of the group's admins and of the building's owners (`owners` in `sites.yaml`, its hub's owner:
they need not be the group's admins), and every command, theirs too, unanswered (only an admin's
«Додати в групу» link still points the chat at a building). The row warns when the bot lacks the
right a tick needs (to delete in a group, to post in a channel). A group that becomes a supergroup
keeps its ticks. `silentChats` in `sites.yaml` stay as they were: messages of others than the
admins and owners go, commands are answered. Without `/setprivacy` → Disable or the admin right the
bot sees nothing to delete. A chat that follows a building but that the core never heard about from
Telegram (followed before it kept track of the bot's chats) is looked up at the start: its name and
the bot's rights there.

A false alarm (the ESP fell silent and the plug answered too late, yet its uptime shows the light
never went) is corrected at once, and 10 s later the whole story — the outage, the light's return
if it was told, the correction — is deleted from every chat; what had not been delivered by then is
never sent. A message Telegram will not delete (over 48 h old where the bot is no admin) stays with
its correction.

Schedule notices carry a picture of that day's schedule card. The `renderer` service (headless
Chromium) opens the core's own `#/render/<site>/<today|tomorrow>` page and the core sends the
screenshot with the text as its caption (a text over 1024 characters follows the picture). If the
picture cannot be made within 15 s the notice goes out as text. Without `RENDERER_CDP_URL`
pictures are off. To make one by hand:

```bash
docker compose exec core node apps/core/src/cli/render.ts 4u tomorrow /tmp/tomorrow.png
```

«Світловий рік» (`svitlo4u.info/<building>/wrapped`) tells a building's last 365 days up to
yesterday as a story in slides; «Зараз» leads there once the building has been watched for 60
days. The numbers come from `GET /api/v1/sites/<building>/wrapped`, counted once a day. The page
is served with link-preview tags (Open Graph: the year's numbers and its picture), so a shared
link shows the year in any messenger. The same `renderer` draws its share pictures once a day:
`/<building>/wrapped/story.png` (1080×1920, for stories) and `/<building>/wrapped/og.png`
(1200×630, the link preview). Without `RENDERER_CDP_URL` the story still works; it is shared as a
link without a picture. Some slides ask first — the reader guesses the brightest month or the time
of day the light came back, or votes with the neighbours on what helped them through — and then
show how everyone answered (shares only from 5 answers). Answers are anonymous: a random id the
browser keeps, one answer per question, at most 24 an hour from one address
(`POST /api/v1/sites/<building>/wrapped/votes`, table `wrapped_votes`).

Undelivered messages are retried for 30 minutes (5 s → 3 min backoff) and survive restarts;
the admin chat hears about chats that reject messages, Yasno failures, zigbee2mqtt going offline
(or not up 3 minutes after the start, e.g. no MQTT broker), a plug silent for 10 minutes while
there is power, rejected heartbeats and core restarts (with the downtime).

### Buildings and their addresses

Every building has a page at `svitlo4u.info/<id>`; `svitlo4u.info` itself shows ЖК 4U (the first
public site in `config/sites.yaml`) — or the building this browser opened last. In
`config/sites.yaml`: `access: public` (default; listed in `/api/v1/sites`) or `link` (only by its
address), `scene: 4u` for the 3D figure of ЖК 4U (and its window game; default: none),
`owners: [<Telegram user id>]` for people who own the building without a hub of theirs (it shows
in their «Мої будинки»). The Mini App opens the person's own building (the one they followed or
opened last).

The button by the building's name opens «Мої будинки» for everyone: the building shown now, the
orange «Знайти мій будинок» right under it, in the Mini App the favorites (★), and the buildings
this device opened lately. «Знайти мій будинок» takes any Kyiv address from YASNO's own address
search (street, house; the core proxies and caches it for an hour). Where a public building has
that address, it opens (and becomes the person's building) or goes to the favorites; elsewhere the
person sees the address's queue and may leave a request («Залишити заявку»: whether they can run
Світло4U in the building, and only then whether they have an old phone that can stay on charge —
it could watch the power there, the quick start — a router that works without light, and want the
voltage; on the site also a phone or e-mail, in the Mini App the Telegram user is known; a line under the button says what is kept and why: the address and the
contact, to write to them about Світло4U). Requests land in the `requests` table and the admin chat
(`🙋 Заявка №…`), at most five per client in ten minutes. Only the admin (the user of the private
admin chat) gives a public building its address: in the Mini App, «Знайти мій будинок» → the
address → «Це «ЖК 4U»». Owners do not: the address a hub's owner names at the claim gives the queue
and goes to the admin's note about the new building. Private (`link`) buildings are never found by
their address.

### Hubs for other buildings

A hub is made at the bench and claimed by its owner (docs/hub-protocol.md → Provisioning):

1. Flash the hub (firmware/hub/README.md), plug it in by USB and run
   `python firmware/hub/tools/factory.py --port COM6 --ssh <server>`: the server creates the hub
   (`cli/hub.ts new` in the core's container), the hub gets its id and secret over USB, and
   `hub-xxxxxx.html` is the sticker to print (60×40 mm) with the QR.
2. The owner sets the hub up from its own Wi-Fi page, scans the QR: the bot asks for the address
   (street and house from YASNO's search: they give the queue) and a name and creates the building
   (`b-…`, only by link). From then on the owner gets the
   light notices and the hub's service ones, «Мої будинки» in the Mini App (rename, add the bot to the
   building's group, release the hub) and the page of the building.

No restart and no `config/sites.yaml` edit: such buildings and hubs live in the database (and its
backups). `cli/hub.ts list` shows them, `cli/hub.ts link <hub>` reprints a sticker's link.

«Мої будинки» also lists the groups and channels that get the building's notices. A group joins by
«Додати в групу» (the `startgroup` link; its admin adds the bot), a channel by «Додати в канал»
(the bot added as an admin that may post: it follows the owner's building by itself). For each
the owner sees what the bot may do there, turns a group into a feed (only its admins write, the
bot deletes the rest — it needs the «Delete messages» admin right) or removes the bot (it stops
the notices and leaves). Under the admin's note about a weak radio link «Дати знати» sends the
owner a hint.

### Core: sites and history

```bash
mkdir -p config data            # data must belong to uid 1000 (the image runs as `node`)
cp ../config/sites.example.yaml config/sites.yaml   # edit: devices, telegram; secrets go to .env
```

Import the old bot's history once (a copy of its database; `--adopt-open` continues an outage that
is going on right now, so its start is not lost):

```bash
mkdir -p /tmp/legacy && cp /opt/svitlo/svitlo_web/data/svitlo.db* /tmp/legacy/
docker compose run --rm -v /tmp/legacy:/legacy core node packages/storage/src/cli/import-legacy.ts   --db /app/data/svitlo4u.db --site 4u --name "ЖК 4U" --group 12.1   --legacy /legacy/svitlo.db --format svitlo --adopt-open
```

UDP 5005 must be free: the old bot listens there.

### Backups (Cloudflare R2)

Every night at `BACKUP_TIME` (03:30 Kyiv) the core makes a consistent copy of the database
(`VACUUM INTO`), checks its integrity, gzips it and uploads it to
`<prefix>daily/svitlo4u-YYYY-MM-DD.db.gz`; on the 1st of a month also to
`<prefix>monthly/svitlo4u-YYYY-MM.db.gz`. A failed run is retried every 30 minutes; after three
failures in a row the admin chat gets an alert. `/health` shows the last backup.

1. Cloudflare dashboard → R2 Object Storage → **Create bucket**, e.g. `svitlo4u-backups`
   (location: Automatic, storage class: Standard).
2. Bucket → Settings → **Object lifecycle rules** → add:
   - prefix `svitlo4u/daily/` → delete objects 30 days after upload;
   - prefix `svitlo4u/monthly/` → delete after 365 days (or keep).
3. R2 → **Manage API tokens** → Create **Account API token** → permission _Object Read & Write_,
   _Apply to specific buckets only_ → the backup bucket. Copy the Access Key ID, the Secret Access
   Key and the S3 endpoint `https://<account id>.r2.cloudflarestorage.com` (shown once).
4. Put them into `.env` (`BACKUP_S3_*`, `BACKUP_PREFIX=svitlo4u/`), then `docker compose up -d core`.
5. Check right away: `docker compose exec core node apps/core/src/cli/backup.ts`.

Restore: download an object, `gunzip` it, stop `core`, replace `data/svitlo4u.db` (remove
`svitlo4u.db-wal` / `-shm`), start `core`.

### Hub firmware (over the air)

Hub sites (`kind: hub`) update their hubs themselves: CI publishes the GitHub release
`hub-v<version>` when `firmware/hub/version.txt` changes on `main`, the core checks the releases
every 30 minutes, keeps the images in `data/firmware/` and — with the backup bucket configured —
uploads them to `<prefix>firmware/hub/` in the same R2 bucket (no new token: the backup one has
Object Read & Write). Hubs then download from a presigned R2 link valid for 15 minutes; without
R2 they download from the core (`/iot/hub/firmware/…`). The backup lifecycle rules cover only
`daily/` and `monthly/`, so the firmware stays.

Per hub in `config/sites.yaml`: `firmware: latest` (default), a pinned `"0.2.1"` (also to go back)
or `off`. An update waits until the light is on and the hub has nothing unsent; a firmware that does
not come back to the core within 10 minutes is rolled back by the hub, and the admin chat hears
about both.

## Run / update

```bash
docker compose pull && docker compose up -d
docker compose ps
curl -s http://127.0.0.1:8090/health
```

Rollback: set `CORE_TAG=sha-<previous commit sha>` in `.env` and `docker compose up -d`.

### Start after a boot

`restart: unless-stopped` is not enough after a power loss: on 2026-11-11 Docker started every
container but mosquitto. A line in the user's crontab (`crontab -e`, no sudo) starts whatever is
missing a minute after every boot; running containers are left as they are:

```cron
@reboot sleep 60 && cd $HOME/svitlo4u/deploy && docker compose up -d >> $HOME/svitlo4u/deploy/boot-up.log 2>&1
```
