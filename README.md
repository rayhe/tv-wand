# Wand Circle 🪄📺

An Android TV app for **Harry Potter: Magic Caster Wands**. Leave it open and every wand that wakes up nearby connects on its own. Each wand gets a wizard or witch on screen who holds it and moves it the way you do. Built for a big screen (a 115" TCL Google TV), on the driver from [web-wand](https://github.com/rayhe/web-wand).

- **Automatic.** The app scans all the time. Wake a wand (a flick or a squeeze of the grip) and it joins the circle in a swirl of sparks. When a wand sleeps or leaves, its avatar vanishes. It handles up to 16 wands, and the lineup re-frames itself for any number: up to a handful stand in a shallow arc, past that the arc widens into a circle and the camera pulls back.
- **An avatar per wand.** Each witch or wizard is built procedurally: robe, trim, pointed hat, plaits or a beard, and a name like *Morwenna Starweaver*. The look comes from the wand's name, so the same wand always gets the same character, and a first name already in the circle re-rolls so no two share one. Everyone starts as a witch; tap a name tag to swap that one between witch and wizard, and the wand keeps the choice (`kind=wizard` or `kind=mixed` changes what they start as). On joining, the wand buzzes and lights up in its avatar's colour, so everyone can tell which avatar is theirs.
- **Motion.** The wand's gyro and accelerometer are fused with web-wand's Mahony filter. The wand's length is the sensor's y axis, with the tip at +y: that was measured from where the sensor sits relative to the point two children swung their wands about, and anyone can check it with **Wands up!** (below). Each gyro's reading at rest (as much as 5° a second on these wands) is measured whenever the wand lies still and taken off, so headings do not creep. Each avatar mirrors its wand: point at the screen and the avatar points out, with a slight turn to the side so the wand reads side-on. Two-bone IK moves the arm, and the head and body follow the wand. Characters face the viewer wherever they stand in the arc, and the body swings round with its own wand, so swinging across the room turns the wizard, not just their arm.
- **Spells, cast by drawing.** Draw a spell's shape in the air and stop: the avatar casts it. Lumos lights the tip, Incendio throws fire, Aguamenti a water arc, Protego a shield bubble, levitation spells lift the caster, and so on; unknown spells burst in a colour of their own, and the wand answers with web-wand's light-and-buzz effects. The app recognises the drawing itself, from the path the tip traced, so no grip is needed. (The wand's own recogniser only listens while all four grip pads are held, which small hands rarely manage: in a four-minute recording of children playing, it recognised nothing.) The matcher forgives size, tilt, squashing, a wind-up before the shape and an overshoot after it.
- **Made for children.** A big card shows one spell to try: its shape, a gold dot where to start, a spark running along the line to show the direction, and a few words ("Draw a mountain"). The caster's own drawing appears over the shape in their wizard's colour as they make it, and the wand tip leaves a line of light in the scene. Getting the spell on the card earns a star and a fanfare and turns the card to the next one, in an order that climbs from a swipe to shapes with two parts. A child who keeps waving without stopping still gets the card's spell the moment its shape appears. A near miss gets one hint ("Bigger!", "Start at the dot").
- **Wands up!** Everybody points at the ceiling, then at the screen, and each name lights up as its wand gets there. The first step settles which end of the wand is the tip (the sensor axis pointing up is it; the wands vote, so one left dangling at somebody's side cannot turn the rest round), and the second makes where each wand points count as straight ahead. It runs by itself the first time a wand is picked up, until a circle has confirmed the tip once; after that it is the button in the corner, **Up** on a remote, or the words "wands ready".
- **It talks.** Every instruction and hint is also spoken, through the device's own text-to-speech, and there are chimes for a spell, a win and a near miss, because the youngest casters cannot read the screen. Saying a spell's name turns the card to that spell and says how to draw it, wherever something is listening (see [Voice](#voice)).
- **Always on.** Used as a display rather than an app somebody opens (a Portal, a tablet on a stand), it starts itself after a reboot, can be screen-pinned, recovers by itself if the page's renderer or the graphics context is lost, and quietly reloads itself now and then while the circle is empty.

**Remote:** **Up** starts *Wands up!*. **OK** re-centres every wand (point them at the screen first, since there's no compass). You rarely need it: heading drift is corrected automatically whenever a wand rests. **Left** and **Right** turn the practice card to the previous or next spell. **Menu** summons or dismisses three demo wizards, for trying it without wands. On a touchscreen: the **Wands up!** button, tap a name tag to swap witch and wizard, tap anywhere else to re-centre, and tap the version label to show a live telemetry panel.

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

A Portal ("aloha", Android 9) gives third-party apps no Bluetooth LE at all. Every `startScan`
fails with `SCAN_FAILED_INTERNAL_ERROR`, the Settings app can never discover a BLE accessory, and
`connectGatt` returns null even for a wand whose address is already known (tried as a direct and
as a background connection). So no app on the Portal can reach a wand directly — root doesn't
help, `adbd` won't even run as root on a production build.

(Classic discovery, `startDiscovery()`, is no way round it either: on a Portal+ it runs, but twenty
rounds of it reported only BR/EDR devices and never an LE one.)

The relay is only a pipe for the radio: spell recognition, the practice card and the voice all run
in the app on the Portal.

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
| `--es query "ease=normal"` | Extra page parameters, joined with `&`; `none` clears them. `ease=easy` (the default), `normal` or `strict` sets how forgiving casting is. `voice=off` and `sound=off` silence the speech and the chimes. `grip=7/10` writes the grip sensitivity the official app uses to every wand, for the wand's own spell detection. `kind=wizard` or `kind=mixed` changes what avatars start as (witches by default). `tip=-y` forces which sensor axis is the tip, over the measured default and over anything *Wands up!* found. |

## Voice

The app speaks through Android's text-to-speech (`Voice.java`); a Portal has an engine built in. It
only talks while a real wand is in the circle.

Listening for spell words is half built. The page knows what to do with words it is given: it
matches them to a spell by sound, since recognisers return things like "loo moss" and "expel your
arm us", then turns the card to that spell and says how to draw it ("next" and "back" turn the
card too). What is missing is something to do the hearing on the device:

- A Portal has no speech recognition service for apps, and its camera/microphone privacy switch
  silences the microphone for every app while it is on.
- In a desktop browser, `?listen` uses the browser's recogniser (which sends audio to the browser
  maker), for trying it out.
- Anything else can deliver words as a `{ "type": "heard", "text": "..." }` event, or call
  `window.wandCircle.heard("lumos")`.

## Debugging

- **Telemetry panel:** tap the version label, press **T**, or launch with `--ez telemetry true`.
  Per wand: address, packets/s, bytes/s, age of the last packet, battery, type, firmware, serial,
  tilt/yaw/roll, a breakdown of packet kinds, the grip pads touched and their sensitivity, the
  spells cast, how fast the tip is moving, and what the last drawing was taken for and how well it
  scored. Plus the relay's address, message count, round-trip time and drops, uptime, scene FPS,
  the casting settings in force, which sensor axis is taken for the tip and where that came from
  (measured, checked by *Wands up!*, or the URL), and each gyro's reading at rest.
- **Pretend wands:** `python relay/wand_relay.py --simulate 2 --no-ble` serves two wands that are
  not there. They speak the real packet format (motion, grip, a spell every few seconds, answers to
  commands), so the relay, the app and the scene can be tested end to end with no hardware.
- **Demo wizards** (desktop preview, or **Menu**) draw whatever spell is on the card as raw motion
  packets, so what casts their spells is the app's own recogniser, end to end.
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

Open http://localhost:8000. Without the Android bridge it starts three demo wands (`?nodemo` turns them off). **Enter** re-centres, **M** toggles demos, **U** or the up arrow starts *Wands up!*, and the left and right arrows turn the practice card. In the app, `window.wandCircle` exposes the stage, the players, the practice card and the *Wands up!* ritual, and the WebView can be debugged with `chrome://inspect` over adb.

## How it works

Android WebView has no Web Bluetooth, so the app splits in two:

| Part | Files | Job |
| --- | --- | --- |
| Native | `MainActivity.java`, `WandManager.java` | Scans without stopping for `MCW-` wands, connects one at a time, raises the MTU (IMU packets don't fit in 23 bytes), subscribes to notifications and battery, and serialises GATT writes per wand. Events reach the page in one batch per frame. |
| Bridge | `www/native-wand.js` | `NativeWand` extends web-wand's `MagicCasterWand` with the native link as its transport. Packet parsing, macros and IMU start/retry are reused unchanged. |
| Relay | `relay/wand_relay.py`, `www/relay.js` | For devices that cannot reach a wand themselves: the relay host keeps the BLE link and the page speaks the same event JSON over a WebSocket, so nothing above the transport changes. |
| Always on | `BootReceiver.java`, `relay/portal_live.py` | Starts the app after a reboot; from the relay machine, keeps the relay running, the port forwarded and the app in front and pinned. |
| Casting | `www/caster.js`, `www/spellmatch.js` | Cuts a wand's motion into drawings (it starts when the tip moves and ends when it stops), flattens each onto the plane the caster drew it on, and matches it against the 64 spell shapes: resampled, scaled, turned within a limit, compared by dynamic time warping. Also checks a wand that is still moving for the card's spell. |
| Practice card | `www/lessons.js`, `www/spell-shapes.js` | The spell to try, the lesson order, the caster's ink over the shape, and the hints. |
| Voice | `Voice.java`, `www/voice.js`, `www/sounds.js` | Spoken instructions through the device's text-to-speech, matching heard words to spells, and synthesised chimes. |
| Motion | `www/tracker.js`, `www/orientation.js`, `www/ritual.js` | Per-wand fusion with web-wand's Mahony filter, the sensor alignment (measured, and checked by *Wands up!*), each gyro's resting offset, and re-centring. |
| Scene | `www/stage.js`, `www/avatar.js`, `www/app.js` | three.js stone circle, avatars, IK, particle spells, HUD. |

`wand.js` and `spell-shapes.js` are copied from web-wand (commit `8710e12`); `orientation.js` and `demo.js` started there and have since changed. three.js r160 is vendored, so the app runs offline.

## Credits

The wand protocol comes from community reverse-engineering, mainly [eigger/hass-magic-caster-wand](https://github.com/eigger/hass-magic-caster-wand) (MIT), by way of [web-wand](https://github.com/rayhe/web-wand). The avatars, names and scene are original.

This is an unofficial fan project, not affiliated with or endorsed by Warner Bros., Wizarding World or the wand's makers. Harry Potter is a trademark of Warner Bros. Entertainment Inc.

## License

[MIT](LICENSE)
