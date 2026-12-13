# Wand Circle 🪄📺

An Android TV app for **Harry Potter: Magic Caster Wands**. Leave it open and every wand that wakes up nearby connects on its own. Each wand gets a wizard or witch on screen who holds it and moves it the way you do. Built for a big screen (a 115" TCL Google TV), on the driver from [web-wand](https://github.com/rayhe/web-wand).

- **Automatic.** The app scans all the time. Wake a wand (a flick or a squeeze of the grip) and it joins the circle in a swirl of sparks. When a wand sleeps or leaves, its avatar vanishes. It handles up to 16 wands, and the lineup re-frames itself for any number: up to a handful stand in a shallow arc, past that the arc widens into a circle and the camera pulls back.
- **An avatar per wand.** Each wizard or witch is built procedurally: robe, trim, pointed hat, beard or long hair, and a name like *Morwenna Starweaver*. The look comes from the wand's name, so the same wand always gets the same character, and a name already in the circle re-rolls so two wands are never the same person. On joining, the wand buzzes and lights up in its avatar's colour, so everyone can tell which avatar is theirs.
- **Motion.** The wand's gyro and accelerometer are fused with web-wand's Mahony filter, which also learns the sensor's axis alignment. Each avatar mirrors its wand: point at the screen and the avatar points out, with a slight turn to the side so the wand reads side-on. Two-bone IK moves the arm, and the head and body follow the wand. Characters face the viewer wherever they stand in the arc, and the body swings round with its own wand, so swinging across the room turns the wizard, not just their arm.
- **Spells.** When the wand recognises a spell, the avatar casts it: Lumos lights the tip, Incendio throws fire, Aguamenti a water arc, Protego a shield bubble, levitation spells lift the caster, and so on. Unknown spells burst in a colour of their own. The wand answers with web-wand's light-and-buzz effects. Holding all four grip buttons leaves a glowing trail from the tip.
- **A spellbook.** To cast, hold all four grip buttons, draw the spell's shape and let go. A card in the corner keeps showing a shape to try (web-wand's 64 gestures, drawn stroke by stroke), and a spell that is cast shows the shape it was, next to its name. Each name tag shows the grip as four dots, which turn gold when the wand is listening, so a caster can tell a missed spell from a grip the wand never felt.
- **Always on.** Used as a display rather than an app somebody opens (a Portal, a tablet on a stand), it starts itself after a reboot, can be screen-pinned, recovers by itself if the page's renderer or the graphics context is lost, and quietly reloads itself now and then while the circle is empty.

**Remote:** **OK** re-centres every wand (point them at the screen first, since there's no compass). You rarely need it: heading drift is corrected automatically whenever a wand rests. **Menu** summons or dismisses three demo wizards, for trying it without wands. On a touchscreen, tap to re-centre; tap the version label to show a live telemetry panel.

## Install on the TV

1. On the TV, open **Settings > System > About** and select **Android TV OS build** 7 times to enable Developer options. Then open **Settings > System > Developer options** and turn on **USB debugging** (and **Network debugging** or **Wireless debugging** if listed).
2. Note the TV's IP address, under **Settings > Network & Internet**.
3. From a computer with [platform-tools](https://developer.android.com/tools/releases/platform-tools):

   ```bash
   adb connect <tv-ip>:5555        # Android 11+ wireless debugging: adb pair <ip>:<pair-port> first
   adb install -r app-debug.apk
   ```

   Accept the "Allow USB debugging?" prompt on the TV. **Wand Circle** then shows up in the apps row.

The APK is attached to the [latest release](../../releases/latest). You can also sideload it with *Send Files to TV* or *Downloader*.

On first launch, allow the Bluetooth ("Nearby devices") permission. The wands must not be connected to a phone app at the same time.

## Install on a Meta Portal (or any device that cannot scan)

A Portal ("aloha", Android 9) runs a Bluetooth stack with its BLE scanner turned off: every
`startScan` fails with `SCAN_FAILED_INTERNAL_ERROR`, the Settings app can never discover a BLE
accessory, and the wand advertises on a rotating *random* address that Android 9 has no API to
address. So no app on the Portal can reach a wand directly — root doesn't help, `adbd` won't even
run as root on a production build.

(Classic discovery, `startDiscovery()`, is no way round it either: on a Portal+ it runs, but twenty
rounds of it reported only BR/EDR devices and never an LE one.)

`relay/wand_relay.py` bridges it. Run the relay on any machine that can see the wand (this works
with bleak on Windows, macOS and Linux); it keeps the BLE link and forwards packets as JSON over a
WebSocket, while the Portal runs the whole scene and parses every packet exactly as it would
natively. The only things that differ from a native link are that the Portal never touches its own
radio and that the relay (not the Portal) is what has to be near the wands.

### An always-on wand display

With the Portal plugged into the relay machine over USB, one command does everything and keeps
doing it:

```bash
pip install bleak websockets
adb install -r app-debug.apk
python relay/portal_live.py
```

`portal_live.py` runs the relay (and restarts it if it exits), forwards the relay's port to the
Portal through the cable (`adb reverse`, so the app uses `ws://127.0.0.1:8770` and no Wi-Fi address
has to stay put), starts the app, brings it back whenever the Portal's home screen or photo frame
has had the screen for a minute, and screen-pins it so a stray swipe cannot leave it. Somebody
using the Portal for something else on purpose (a call, Settings) is left alone until they are done.

- A pinned Portal shows nothing else, incoming calls included. To use it as a Portal, touch and
  hold **Back** and **Home** on its screen to unpin; the circle comes back once the home screen has
  been idle for a minute.
- `python relay/portal_live.py --release` gives the Portal back for good: it unpins it and tells
  the running copy to leave the screen alone (the relay keeps running). `--hold` takes it again.
- `--no-pin` keeps the circle in front without pinning. `--also ws://<relay-ip>:8770` adds a Wi-Fi
  address for the same relay, used if the cable is unplugged.
- The relay connects every wand that wakes within its range and keeps it, so a wand it holds
  cannot join the circle on a TV at the same time.
- To have it start with Windows, put a shortcut to `pythonw relay\portal_live.py` in the Startup
  folder (`shell:startup`).

### Without USB

```bash
uv run --with bleak --with websockets python relay/wand_relay.py --port 8770
adb shell am start -n io.github.rayhe.tvwand/.MainActivity --es relay ws://<relay-host>:8770
```

Several addresses can be given, separated by commas; the app tries them in turn. The relay address
is remembered, so from then on the app uses it however it is started, including by itself after a
reboot. The app reconnects on its own if the relay drops, notices a link that has gone silent
without closing, and keeps the wizards on screen through a short blip.

### Launch settings

Settings are passed as launch extras and remembered:

| Extra | Meaning |
| --- | --- |
| `--es relay ws://host:port` | Get wands from a relay. `none` goes back to this device's own Bluetooth. |
| `--ez live true` | An always-on display: start at boot, show over the lock screen, keep the wands when another app comes in front. On by default except on a TV. |
| `--ez pin true` | Screen-pin the app. Without device-owner rights the system may ask to confirm; `adb shell am task lock <task>` (what `portal_live.py` does) pins without asking. |
| `--ei return 120` | Come back to the front 120 seconds after leaving it, with no computer attached. Off by default, because the app cannot tell an idle home screen from a call. |
| `--es query "grip=7/10"` | Extra page parameters. `grip=7/10` writes the grip sensitivity the official app uses to every wand: try it if a wand's grip dots never light. `none` clears them. |

## Debugging

- **Telemetry panel:** tap the version label, press **T**, or launch with `--ez telemetry true`.
  Per wand: address, packets/s, bytes/s, age of the last packet, battery, type, firmware, serial,
  tilt/yaw/roll, a breakdown of packet kinds, the grip buttons held and their sensitivity, and the
  spells cast. Plus the relay's address, message count, round-trip time and drops, uptime and scene FPS.
- **Pretend wands:** `python relay/wand_relay.py --simulate 2 --no-ble` serves two wands that are
  not there. They speak the real packet format (motion, grip, a spell every few seconds, answers to
  commands), so the relay, the app and the scene can be tested end to end with no hardware.
- **Crowd preview:** `?demowands=N` stands in N demo wizards, so you can check the layout without N
  wands. In the app: `--es query "demowands=10"`.
- **WebView console:** `adb logcat -s WandConsole` (the page's `console.log` reaches logcat).

## Build

JDK 17 and the Android SDK (platform 35, build-tools 35.0.0):

```bash
./gradlew assembleDebug           # app/build/outputs/apk/debug/app-debug.apk
```

The scene is a plain static web page in `app/src/main/assets/www`, so you can work on it in a desktop browser:

```bash
python -m http.server 8000 --directory app/src/main/assets/www
```

Open http://localhost:8000. Without the Android bridge it starts three demo wands (`?nodemo` turns them off). **Enter** re-centres and **M** toggles demos. In the app, `window.wandCircle` exposes the stage and players, and the WebView can be debugged with `chrome://inspect` over adb.

## How it works

Android WebView has no Web Bluetooth, so the app splits in two:

| Part | Files | Job |
| --- | --- | --- |
| Native | `MainActivity.java`, `WandManager.java` | Scans without stopping for `MCW-` wands, connects one at a time, raises the MTU (IMU packets don't fit in 23 bytes), subscribes to notifications and battery, and serialises GATT writes per wand. Events reach the page in one batch per frame. |
| Bridge | `www/native-wand.js` | `NativeWand` extends web-wand's `MagicCasterWand` with the native link as its transport. Packet parsing, macros and IMU start/retry are reused unchanged. |
| Relay | `relay/wand_relay.py`, `www/relay.js` | For devices that cannot reach a wand themselves: the relay host keeps the BLE link and the page speaks the same event JSON over a WebSocket, so nothing above the transport changes. |
| Always on | `BootReceiver.java`, `relay/portal_live.py` | Starts the app after a reboot; from the relay machine, keeps the relay running, the port forwarded and the app in front and pinned. |
| Spellbook | `www/spellbook.js`, `www/spell-shapes.js` | The gesture for each spell, drawn stroke by stroke: one to try in the corner, and the one just cast. |
| Motion | `www/tracker.js`, `www/orientation.js` | Per-wand fusion and alignment learning, as in web-wand's Motion card. |
| Scene | `www/stage.js`, `www/avatar.js`, `www/app.js` | three.js stone circle, avatars, IK, particle spells, HUD. |

`wand.js`, `orientation.js`, `demo.js` and `spell-shapes.js` are copied from web-wand (commit `8710e12`). three.js r160 is vendored, so the app runs offline.

## Credits

The wand protocol comes from community reverse-engineering, mainly [eigger/hass-magic-caster-wand](https://github.com/eigger/hass-magic-caster-wand) (MIT), by way of [web-wand](https://github.com/rayhe/web-wand). The avatars, names and scene are original.

This is an unofficial fan project, not affiliated with or endorsed by Warner Bros., Wizarding World or the wand's makers. Harry Potter is a trademark of Warner Bros. Entertainment Inc.

## License

[MIT](LICENSE)
