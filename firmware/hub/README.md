# svitlo4u hub

ESP32-C6 (SuperMini, 4 MB flash) with its own Zigbee network and one mains-powered smart plug: it
tells the core when the light goes and comes back. Meant to sit on the router's UPS. Protocol and
the reasoning behind it: [docs/hub-protocol.md](../../docs/hub-protocol.md).

## Build

ESP-IDF **v5.5.6** (the version esp-zigbee-sdk recommends), target `esp32c6`:

```bash
idf.py set-target esp32c6
idf.py build
```

Components (`espressif/esp-zigbee-lib` 2.x, `espressif/led_strip`) come from the component
registry on the first build; `dependencies.lock` pins them.

The version is `version.txt` (it goes into the image and the reports).

## Builds

One tree gives two builds of every version:

|         | production (the default)                                          | debug                                                                                                                     |
| ------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Command | `idf.py build`                                                    | `idf.py -B build-debug -DHUB_BUILD=debug build`                                                                           |
| Image   | `build/svitlo4u_hub.bin`                                          | `build-debug/svitlo4u_hub_debug.bin`                                                                                      |
| For     | hubs in other people's homes                                      | the hub kept at the bench                                                                                                 |
| Reports | the mains, the hub's Wi-Fi, why it restarted, the plug's silences | the same, plus the radio's hardware counters over every silence, the stack's word on each failed read, and `build: debug` |
| Console | `status`, `reboot`, and `provision` while the hub has no identity | every command below                                                                                                       |
| Logs    | warnings and errors                                               | everything                                                                                                                |

The production build reads nothing it does not need: the radio's counters come straight from the
chip's registers, and that stays at the bench until it has proved harmless. The two differ by
`CONFIG_HUB_DEBUG` (`main/Kconfig.projbuild`) and by the project name inside the image, and a hub
takes only an update of its own project — a debug image cannot land in someone's home, whatever
the server offers.

Every build says which it is in its reports (`build`: `prod`, `debug`, and the protected
`rehearsal` and `secure` below, each with its own project name: `svitlo4u_hub_rehearsal`,
`svitlo4u_hub_secure`), and the core offers a hub images of its own build only.

## Flash

The first flash writes everything (the bootloader with rollback, the partition table, the update
slot selector, the app); later the hub updates itself over the air.

Over USB from download mode (hold BOOT while plugging in): `idf.py -p COM6 flash`. After that the
board stays in download mode until it is replugged.

Over the chip's built-in JTAG (same cable, no buttons, no replug):

```bash
openocd -f board/esp32c6-builtin.cfg -c "init; reset halt; program_esp build/bootloader/bootloader.bin 0x0 verify; program_esp build/partition_table/partition-table.bin 0x8000 verify; program_esp build/ota_data_initial.bin 0x19000 verify; program_esp build/svitlo4u_hub.bin 0x20000 verify; reset run; shutdown"
```

Writing `ota_data_initial.bin` matters after an update: the hub may run from the second slot,
and without it a fresh app in the first one would not boot. Settings in NVS (identity, Wi-Fi, the
plug) survive both. A JTAG reset does not fully reset the radio: power-cycle the board (or `reboot`
in the console) before testing Wi-Fi.

## Release

Bump `version.txt` and push to `main`: CI builds both images and publishes the GitHub release
`hub-v<version>` (`svitlo4u_hub.bin`, `svitlo4u_hub_debug.bin` and their SHA-256). The core picks
it up within 30 minutes and offers each hub the build it runs (docs/hub-protocol.md → Updates). A
push without a new version only builds.

`channel.txt` says who gets a new version: `stable` — every hub; `test` — a GitHub pre-release
that only the hubs put on test releases take (`/firmware <hub> test` in the admin chat). To give a
test version to everyone, set `channel.txt` back to `stable` without changing the version: CI makes
the release stable.

## Protection

A hub as it is flashed above keeps its identity and the home's Wi-Fi password in plain flash:
whoever holds the board and a cable can read them. The protected production build closes that:

- **flash encryption** — the settings (encrypted NVS with its keys in an encrypted partition) and
  the firmware cannot be read out of the chip;
- **Secure Boot V2** — the chip runs only a bootloader and an app signed with the project's key
  (ECDSA P-256), so nobody can flash something that reads the secrets back.

Both are burnt into the chip's fuses on the first start and **cannot be undone**: from then on the
board takes firmware only over the air, signed. So it is played through first:

```bash
# 1. the rehearsal: the same protection with the fuses kept in a flash partition — a full erase
#    brings the board back
idf.py -B build-rehearsal -DHUB_SECURE=rehearsal build
# 2. the real thing, for a chip that is to be locked
idf.py -B build-secure -DHUB_SECURE=on build
```

The protected build has its own partition table (`partitions.secure.csv`: the table sits higher
for the bigger bootloader, the app slots stay where they are, so every hub takes the same
update). Its images come out unsigned and are signed after the build
(`espsecure.py sign_data --version 2 --keyfile <key>`); the key is made once
(`espsecure.py generate_signing_key --version 2 --scheme ecdsa256 <key>`) and never sits in this
repository — whoever has it can make firmware every locked hub will run, and without it no locked
hub can ever be updated.

Signed images are flashed exactly as they are —
`esptool.py write_flash --flash_mode keep --flash_freq keep --flash_size keep …` (the bootloader at
`0x0`, the table at `0xF000`, `ota_data_initial.bin` at `0x19000`, the app at `0x20000`). Without
`keep` esptool rewrites the bootloader's header and its signature no longer matches.

The chip checks the signatures with its ECC block, and the check fails while that block's memory is
switched off. mbedTLS switches it off after every use of the hardware, that is after any TLS
connection, and neither a restart nor the chip's ROM switches it back on (only a power cut does): a
locked hub would refuse its own, correctly signed firmware after an update, a `reboot` or a
watchdog restart. So the protected builds keep the hardware ECC off (`CONFIG_MBEDTLS_HARDWARE_ECC=n`
in `sdkconfig.defaults.secure`) and do their TLS arithmetic in software. The register is
`PCR_ECC_PD_CTRL` (`0x600960DC`): `0x2` after a power cut, `0x1` once mbedTLS has used the block.
A board that has run another firmware may still have it off: unplug it and plug it back in before
its first protected start (that start only loops on «signature bad» otherwise; nothing is burnt
before the check passes), or set it over JTAG:
`openocd -f board/esp32c6-builtin.cfg -c init -c halt -c "mww 0x600960dc 2" -c resume -c shutdown`.

State of this (2026-11-26): the rehearsal ran on a real board. The first start verified both
signatures, went through enabling Secure Boot and flash encryption on the virtual fuses and
restarted into the app (the setup page up, the production console answering); an identity given
over the console survived a restart in the encrypted settings, and a second one was refused; an
app signed with another key was refused by the bootloader («signature bad», nothing to boot); the
chip's real fuses read the same before and after.

The second rehearsal (2026-11-27), on a board that had run the open firmware for weeks: its first
start refused the correctly signed app («signature bad»), because the old firmware's TLS had left
the ECC memory off (above). With the memory back on, the same start went through, and a plain
`reboot` with it off brought the refusal back. Rebuilt with the hardware ECC off, the board went
through its first protected start, took a real identity from `tools/factory.py` (a second
`provision` was refused) and kept it over a restart. On Wi-Fi it paired the plug and reported over
TLS, the ECC register stayed `0x2`, and a `reboot` after the reports started cleanly. Not done yet:
an update over the air on a protected build; the project's real key and CI signing with it; a board
whose fuses are really burnt.

## Provision

Each hub needs an id and a secret that the server knows. A hub for someone else's building comes
from the bench script: the server creates it, the hub gets its identity over USB and a sticker
with the owner's QR is written (deploy/README.md → Hubs for other buildings):

```bash
python tools/factory.py --port COM6 --ssh <server>
```

A hub of a site in `config/sites.yaml` (`kind: hub`, its secret in `deploy/.env`) is provisioned by
hand in the USB console (115200, any terminal; one command per line):

```text
provision hub-xxxxxx <secret>
status
```

The production build takes an identity only while it has none (to give a hub another one, erase
its flash and flash it again) and knows `status` and `reboot` besides. The debug build's other
commands: `server <url|default>` (report URL, default `https://svitlo4u.info/iot/hub`),
`wifi <ssid> <password>`, `wifi-forget`, `portal` and `work` (into the setup page and back),
`pair`, `plug-forget`, `sleep on|off`, `test loop-stuck|wifi-lost|kick-stuck|beacon-lost|conn-dead`
to break the hub the way the watchdog must fix, and `test setup-again` (as if the start's search
had found no plug: back to the setup page).

## Use

- **First start** (no Wi-Fi saved): the hub opens the Wi-Fi network `Svitlo4U-XXXX`; the phone
  shows the setup page. Pick the home 2.4 GHz network, enter its password, then «Під'єднати
  розетку»: the hub restarts and looks for the plug for 3 minutes — hold the plug's button for
  5 s until its light blinks fast. No plug by then (or no Zigbee network 3 minutes after the
  start): the hub opens `Svitlo4U-XXXX` again, and the page says why — start over from Wi-Fi.
- **BOOT button**: a short press opens pairing for 180 s, holding it 5 s restarts into the setup
  page.
- **Updates**: on their own when the light is on; `status` in the console shows the slot, the
  state and a version that was rolled back.
- **Watchdog** (`main/watch.c`): the Wi-Fi driver lost the router without telling the firmware
  (it happens when the router changes its channel) → the hub reconnects within ~15 s; no answer
  from the server for 3 minutes while Wi-Fi looks connected → it reconnects too (again after 3, 6,
  12… up to 30 minutes); a stuck event loop, a stuck driver, a reconnect that hangs or Wi-Fi that
  goes quiet → it restarts. `status` shows the reconnects and why it last restarted itself.
- **Router**: a fixed 2.4 GHz channel (1, 6 or 11) instead of «auto» spares the hub those drops.
- **Light** — the board's WS2812 under the clear mark in the case's lid (a roof over a lit window):
  steady while all is well, blinking while someone is needed. The board's blue LED stays dark: in
  the case it sits under the button's spring and would only tint the mark.

  | The hub                                                             | The mark                        |
  | ------------------------------------------------------------------- | ------------------------------- |
  | the light is on                                                     | orange, steady (the lit window) |
  | the light is off (the hub on its UPS)                               | dim blue, steady                |
  | starting, the plug not heard yet                                    | dim warm white, steady          |
  | the setup page is open                                              | warm white, slow blinking       |
  | looking for the plug                                                | warm white, fast blinking       |
  | no identity or plug, the server refuses it, or 2 min without answer | red, blinking                   |

  Red for 2 minutes without an answer means Wi-Fi, the router or the internet: a router that is not
  on a UPS shows it at every outage.

  The LED on these SuperMini boards takes its colours red first (`LED_STRIP_COLOR_COMPONENT_FMT_RGB`
  in `main.c`), not a WS2812's usual green first: with that one the orange shows green, and the
  firmware before 0.2.7 lit red for «light on». A board from another maker may want it back.
