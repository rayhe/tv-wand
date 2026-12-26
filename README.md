# Wand Circle 🪄📺

An Android TV app for **Harry Potter: Magic Caster Wands**. Leave it open and every wand that wakes up nearby connects on its own. Each wand gets a wizard or witch on screen who holds it and moves it the way you do. Built for a big screen (a 115" TCL Google TV), on the driver from [web-wand](https://github.com/rayhe/web-wand).

- **Automatic.** The app scans all the time. Wake a wand (a flick or a squeeze of the grip) and it joins the circle in a swirl of sparks. When a wand sleeps or leaves, its avatar vanishes. It handles up to 16 wands, and the lineup re-frames itself for any number: up to a handful stand in a shallow arc, past that the arc widens into a circle and the camera pulls back.
- **An avatar per wand.** Each witch or wizard is built procedurally: robe, trim, pointed hat, plaits or a beard, and a name like *Morwenna Starweaver*. The look comes from the wand's name, so the same wand always gets the same character, and a first name already in the circle re-rolls so no two share one. Everyone starts as a witch; tap a name tag to swap that one between witch and wizard, and the wand keeps the choice (`kind=wizard` or `kind=mixed` changes what they start as). On joining, the wand buzzes and lights up in its avatar's colour, so everyone can tell which avatar is theirs.
- **Motion.** The wand's gyro and accelerometer are fused with web-wand's Mahony filter. The wand's length is the sensor's y axis, with the tip at +y: that was measured from where the sensor sits relative to the point two children swung their wands about, and anyone can check it with **Wands up!** (below). Each gyro's reading at rest (as much as 5° a second on these wands) is measured whenever the wand lies still and taken off, so headings do not creep. Each avatar mirrors its wand: point at the screen and the avatar points out, with a slight turn to the side so the wand reads side-on. Two-bone IK moves the arm, and the head and body follow the wand. Characters face the viewer wherever they stand in the arc, and the body swings round with its own wand, so swinging across the room turns the wizard, not just their arm.
- **Spells, cast by drawing.** Draw a spell's shape in the air and stop: the avatar casts it. Lumos lights the tip, Incendio throws fire, Aguamenti a water arc, Protego a shield bubble, levitation spells lift the caster, and so on; unknown spells burst in a colour of their own, and the wand answers with web-wand's light-and-buzz effects. The app recognises the drawing itself, from the path the tip traced, so no grip is needed. (The wand's own recogniser only listens while all four grip pads are held, which small hands rarely manage: in a four-minute recording of children playing, it recognised nothing.) The matcher forgives size, tilt, squashing, a wind-up before the shape and an overshoot after it.
- **Made for children.** A big card shows one spell to try: its shape, a gold dot where to start, a spark running along the line to show the direction, and a few words ("Draw a mountain"). The caster's own drawing appears over the shape in their wizard's colour as they make it, and the wand tip leaves a line of light in the scene. Getting the spell on the card earns a star and a fanfare and turns the card to the next one, in an order that climbs from a swipe to shapes with two parts. A child who keeps waving without stopping still gets the card's spell the moment its shape appears. A near miss gets one hint ("Bigger!", "Start at the dot"). A wand that drops out (out of reach, or nearly empty) and is back within ten minutes keeps its character and its stars.
- **Wands up!** Everybody points at the ceiling, then at the screen, and each name lights up as its wand gets there. The first step settles which end of the wand is the tip (the sensor axis pointing up is it; the wands vote, so one left dangling at somebody's side cannot turn the rest round), and the second makes where each wand points count as straight ahead. It runs by itself the first time a wand is picked up, until a circle has confirmed the tip once; after that it is the button in the corner, **Up** on a remote, or the words "wands ready".
- **It talks, in seven voices.** Every instruction and hint is also spoken, because the youngest casters cannot read the screen: a teacher explains, a herald welcomes each wand and cheers a win, and every witch and wizard calls out their own spells in a voice of their own. There are chimes for a spell, a win and a near miss. It listens too: say a spell's name and the card turns to that spell and says how to draw it; "next spell" turns the card, and "wands up" or "wands ready" starts *Wands up!* (see [Voice](#voice)).
- **AR mode.** With a camera, the screen turns into a magic mirror. When somebody with a wand steps into view, the circle gives way to the camera's picture, and everybody in it is a witch or a wizard. Whoever holds a wand wears its character's hat and robe, with their stars and name on the front, and their spells fly from the wand in their hand; up to four people are dressed. The camera also sets the wand straight by itself. When nobody is there, the circle comes back. (See [AR mode](#ar-mode).)
- **Always on.** Used as a display rather than an app somebody opens (a Portal, a tablet on a stand), it starts itself after a reboot, can be screen-pinned, recovers by itself if the page's renderer or the graphics context is lost, and quietly reloads itself now and then while the circle is empty.

**Remote:** **Up** starts *Wands up!*. **OK** re-centres every wand (point them at the screen first, since there's no compass). You rarely need it: heading drift is corrected automatically whenever a wand rests. **Left** and **Right** turn the practice card to the previous or next spell. **Menu** summons or dismisses three demo wizards, for trying it without wands. On a touchscreen: the **Wands up!** button, the **AR mode** badge, tap a name tag to swap witch and wizard, tap anywhere else to re-centre, and tap the version label to show a live telemetry panel.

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

## Install on a Meta Portal

A Portal ("aloha", Android 9) has a Bluetooth LE radio but does not declare it, and Android hands
its LE service only to apps on a device that does. So the standard calls fail there: every
`startScan` ends in `SCAN_FAILED_INTERNAL_ERROR` and `connectGatt` returns null.
[portal_issue.md](portal_issue.md) has the detail, written up as a bug report for Meta.

The app gets round it (`LeAccess.java`). On a device that has Bluetooth but no declared LE, it
binds the Bluetooth app's GATT service itself and hands that to the adapter; scanning and
connecting then work as they do anywhere else. Nothing has to be set: a Portal finds wands with
its own radio, like a TV. This leans on Android internals, so it is only tried on such a device.
It was written for Android 9 and would not work from Android 11 on.

Android 9 has a second trap. An app that is killed while it scans, as every `adb install` does, can
leave its entry in the Bluetooth service's list. The next scan may be given the same number, and then
everything heard goes to the dead entry: the scan runs, nothing reports an error, and no wand is ever
found. So the app watches its own scan. If it hears nothing from anybody for a few seconds it clears
that number's leftovers and starts again (`scan 6 has heard nothing for 12 s` in the log). On a Portal
it also remembers every wand that has joined, and waits for those by address as well.

And a third: the Portal's Bluetooth service takes about 20 ms over each thing it hears. With some
fifty devices in range, a full-strength scan (`SCAN_MODE_LOW_LATENCY`) brings in half as much again
as it can handle. It falls minutes behind and answers nothing in time, so scans are refused with
error 2 and wands cannot connect. There the app scans gently (`SCAN_MODE_LOW_POWER`, about 20% of one
processor core instead of all of it), closes any scan an earlier run left open, and if the service is
busy says so and waits for it.

### An always-on wand display

With the Portal plugged into a computer over USB, one command keeps the circle on its screen:

```bash
adb install -r app-debug.apk
python relay/portal_live.py
```

`portal_live.py` starts the app, brings it back whenever the Portal's home screen or photo frame
has had the screen for a minute, and screen-pins it so a stray swipe cannot leave it. Somebody
using the Portal for something else on purpose (a call, Settings) is left alone until they are done.

The wands do not depend on the computer: they are connected to the Portal, and stay if the computer
is off. Only the pinning and the bringing-back stop. (With no computer at all, `--ei return 120`
has the app bring itself back; it cannot pin itself without asking.)

- A pinned Portal shows nothing else, incoming calls included. To use it as a Portal, touch and
  hold **Back** and **Home** on its screen to unpin; the circle comes back once the home screen has
  been idle for a minute.
- `python relay/portal_live.py --release` gives the Portal back for good: it unpins it and tells
  the running copy to leave the screen alone. `--hold` takes it again.
- `--no-pin` keeps the circle in front without pinning.
- To have it start with Windows, put a shortcut to `pythonw relay\portal_live.py` in the Startup
  folder (`shell:startup`).
- A wand that announces itself but never finishes connecting is tried again each time it is
  heard. After five failures in a row the circle says once that it is not answering, and goes on
  trying without showing it until it does.

## A relay, for a device that cannot reach the wands

Some screens cannot reach a wand themselves: no usable Bluetooth LE, or too far from where the
wands are. `relay/wand_relay.py` bridges it. Run the relay on any machine that can see the wand
(this works with bleak on Windows, macOS and Linux); it keeps the BLE link and forwards packets as
JSON over a WebSocket, while the device runs the whole scene and parses every packet exactly as it
would natively. The relay is only a pipe for the radio: spell recognition, the practice card and
the voice all run in the app. What differs from a native link is that the device never touches
its own radio and that the relay is what has to be near the wands.

A Portal used to need this, before the app could reach its Bluetooth. It still can use it:

```bash
pip install bleak websockets
python relay/portal_live.py --relay
```

With `--relay`, `portal_live.py` also runs the relay (and restarts it if it exits), forwards the
relay's port to the Portal through the cable (`adb reverse`, so the app uses `ws://127.0.0.1:8770`
and no Wi-Fi address has to stay put) and points the app at it. Run it without `--relay` again to
go back to the Portal's own Bluetooth.

- `--also ws://<relay-ip>:8770` adds a Wi-Fi address for the same relay, used if the cable is
  unplugged.
- The relay connects every wand that wakes within its range and keeps it, so a wand it holds
  cannot join the circle on a TV at the same time.
- The relay is built not to need looking after. Every Bluetooth call has a deadline, so a call
  that never returns costs one attempt and not the wand (one such call once left two wands marked
  "connecting", and ignored, for two days). `portal_live.py` starts the relay again if it exits or
  if its heartbeat stops, and the relay stops itself once a day, when no wand is in use, to be
  started fresh. A wand that announces itself but never answers is tried at every advert, and
  after five failures the circle says it may need charging. The log is kept in
  `relay/wand_relay.log`; `python relay/test_relay.py` replays the faults with fake wands.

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
| `--es query "ease=normal"` | Extra page parameters, joined with `&`; `none` clears them. `ease=easy` (the default), `normal` or `strict` sets how forgiving casting is. `voice=off` and `sound=off` silence the speech and the chimes; `tts` has the device's own text-to-speech say everything instead of the recorded voices. `grip=7/10` writes the grip sensitivity the official app uses to every wand, for the wand's own spell detection. `kind=wizard` or `kind=mixed` changes what avatars start as (witches by default). `tip=-y` forces which sensor axis is the tip, over the measured default and over anything *Wands up!* found. |
| `--ez listen false` | Do not listen for spell words. `true` (the default, where the build can listen) also gives a listener that has stopped working another try. |

## AR mode

AR mode has no switch to find: it comes on when the camera sees somebody holding a wand and goes off
a few seconds after the last of them has left. The badge at the bottom right says what it is doing
("AR mode: step into view", "camera is covered", "Tap to allow the camera"), and a tap turns AR mode
off or on, which is remembered. Wands whose holders cannot be seen keep their avatars, small, in the
corner. If someone stands behind the spell card, the card moves to the other side.

Everybody in view gets a costume, up to four people. One who holds a wand wears its character's, with
their score on the chest: a star with the number in it, and the first name under it. It is part of the
cloth, so it moves with them, and the floating name tag stays away. It also says when the wand's
battery is low. Tapping the robe swaps witch and wizard, as tapping the name tag does in the circle.
The others wear a spare costume with a moon on it, wizard and witch by turns, never in a colour
somebody else has on.

**What the camera is used for.** The picture is looked at on the device, frame by frame, to find
where people are, and drawn on the screen. It is not recorded, and nothing leaves the device: the app
answers every web request the page makes and refuses any that is not for its own files. The camera is
on only while a wand has moved in the last minute or so and the app is on the screen. The first time,
the device asks whether to allow it. If the answer was no, or nobody has been asked, the badge has a
gold ring ("Tap to allow the camera"), and tapping it puts the question again, wand or no wand.

**How it works** (all in `www/`):

- *Finding people* (`ar-worker.js`). MediaPipe's pose tracker finds 33 joints per person, in a worker.
  The more people it can follow, the longer a look takes: on a Portal+, with the game running, about
  100 ms for one person, 180 for two and 310 for four. So there are three trackers, and the
  smallest that will do is in charge. When it has as many people as it can follow, the next one up
  takes a look every two and a half seconds and takes over if it sees more. Each is loaded when the
  one before it is at work.
- *Staying on the person* (`people.js`, `ar.js`). A look takes longer than a frame lasts, so the
  picture is shown a fraction of a second late and the costume is drawn for the moment that frame was
  taken. It does not trail behind. With several people in the room the tracker misses somebody in one
  look out of three, so whoever goes missing is remembered for eight seconds, and comes back in the
  same costume with the same wand.
- *Whose wand is whose* (`pairing.js`). A wand says how it turns and the camera sees how each hand
  moves; the wand is in the hand that does the same thing at the same time. Between two looks a hand
  is only known by where it got to, so the wand is measured by the same stretch of time. A second or two of waving
  settles it. Somebody who waves from the wrist moves their hand much less than the wand; then it goes
  to whoever has been most like it over some ten seconds, as a guess that is given up for a better one.
  A wand whose movement matches nobody in view is left without an owner, and so is one
  that several people match because they are all waving in step.
- *Setting the wand straight* (`calibrate.js`). A wand knows up from down but not which way it faces.
  The forearm holding it gives that to within some ten degrees. While AR mode is on, each wand's tip
  is lit in its character's colour, and when the camera can follow that light the fit gets finer. If
  the wands turn out to have their ends swapped, that is put right too, as *Wands up!* would.
- *The costume* (`outfit.js`). Hat, robe, cape, sleeves and beard in the colours of the avatar the
  wand has in the circle, drawn over the person's own clothes. The front of the robe is a texture the
  score is drawn on, and it is drawn again only when the score changes.
- *Keeping up* (`fuse.js`, `stage.js`). What costs time on a Portal is the number of things drawn, not
  their size, so parts that never move against each other are baked into one mesh. The circle takes
  about 40 draw calls with one player (180 before), the mirror about 15 per person. The mirror is
  drawn 1280 pixels wide, as wide as the camera's picture.

The tracker is too big for this repository. Fetch it once, and the next build has AR mode; without it
the app builds as before and shows no badge:

```bash
python tools/get_tracker.py    # 19 MB library + 6 MB model, from npm and Google
./gradlew assembleDebug
```

As published, MediaPipe's library reports its own usage to Google about once a minute (not the
picture). `get_tracker.py` takes that out, and refuses the file if it is not where it expects it.

A Portal has two cameras to choose from: a shared, self-framing one (camera 0), and the sensor behind
it, which the Portal's own software holds. The app wants the first, and changes over to it at once if
it is handed the other. The lens cover or the privacy switch
stops AR mode and leaves everything else running.

`window.wandCircle.ar.report`, and the telemetry panel, give the state, the timings, and how well each
wand matches each hand. `?noar` starts the page without AR mode; the app adds it by itself if the page
has died twice in one launch.

## Voice

The circle has a cast of seven voices:

- **the teacher**, who names each spell, says how to draw it, gives the hints and runs *Wands up!*;
- **the herald**, who welcomes each wand by its avatar's name and cheers when a spell from the card
  is cast;
- **three witches and two wizards**, one for each avatar, who call out the spells they cast. A
  newcomer gets a voice nobody of its kind in the circle is using, so three children with three
  wands hear three different witches.

They are recordings: one short sound file for each of the 498 lines the app can say, in
`www/voices` (3 MB in all), found through `voices/manifest.json` by the words of the line. The
lines are fixed, so nothing is synthesised on the device. Anything without a recording is spoken by
the device's own text-to-speech instead (`Voice.java`; a Portal has an engine built in), which is
how everything was spoken before: a line added to the page and not yet recorded, a file that will
not play. `?tts` uses the device's voice for everything, and `voice=off` silences speech. The
circle only talks while a real wand is in it.

### Making the voices

`tools/make_voices.py` made them with a speech model, [VoxCPM2](https://github.com/OpenBMB/VoxCPM)
(Apache-2.0). The voices are invented. Each is described in words ("an elderly man with a very
deep, low bass voice, warm and jolly, like a kindly grandfather"), the model speaks one sentence to
that description, and that sentence is then the reference every line of that character is spoken
from. No real person's voice was copied, and none should be.

```bash
pip install voxcpm            # and its model, openbmb/VoxCPM2 (5 GB), from Hugging Face
python tools/make_voices.py lines                               # what is said, and by whom
python tools/make_voices.py design --model DIR --work DIR       # a new reference per voice: new voices
python tools/make_voices.py speak  --model DIR --work DIR       # every line that has no take yet
python tools/make_voices.py pack   --work DIR                   # trim, level, encode, write the manifest
```

The seven references are kept in `tools/voice-refs`. `speak` uses them when the work folder has none,
so a new or reworded line can be spoken in the voice the circle already has: skip `design`, which
would invent the cast afresh. The takes themselves are not kept, so `speak` in an empty work folder
records everything again; `--only teacher` or `--redo` narrows it.

The tool reads the lines out of the page's sources, so a reworded lesson is picked up by the next
`speak`, and `window.wandCircle.voiceCheck()` in the page lists any line that has no recording. A
graphics card is not needed: on a 16-core processor a second of speech takes about five seconds to
make, the whole set under an hour, and `speak --shard 0/3`, `1/3` and `2/3` side by side cut that by
a third. (`pip install voxcpm` wants its whole demo stack; `--no-deps` plus numpy, transformers,
einops, inflect, addict, wetext, huggingface-hub, pydantic, tqdm, simplejson, sortedcontainers,
soundfile, librosa and safetensors is enough to speak.)

What was learnt doing it:

- **Say "low" if you mean low.** The model leans towards high, excitable voices. A "jolly old wizard
  with a deep, booming voice" whose sample sentence was full of exclamation marks came out at
  240 Hz, a woman's pitch, and everybody else higher still. Describing the pitch outright and keeping the
  sample calm put the herald at 88 Hz and the teacher at 189 Hz. Each voice is the take, out of
  three or four, whose measured pitch suited the character.
- **Check them with the listener.** Nobody can listen to 498 recordings twice. `export` writes
  copies the app's own recogniser can be played (see [Listening](#listening)), which says what
  each line sounds like to a machine. It wrote the 51 full sentences down almost word for word
  ("NOW TRY LOUMOS DRAW A MOUNTAIN UP THEN DOWN"), and it is how two voices were thrown out: a
  "little girl" whose spells came back as "laugh", "thank you" and nothing at all, and an
  excitable young witch not much better. Their replacements were chosen by the same test, and 30
  lines were recorded a second time and the clearer take kept. A small recogniser spelling
  made-up words is a rough judge, so this finds the bad recordings, not the best ones; that still
  takes ears.
- **The model starts on the first sound.** Its recordings have no silence before the first
  phoneme. A person does not mind; a recogniser loses the first syllable ("Hooray" is written down
  as "ray"), which looks exactly like a recording with its beginning cut off. `export` adds the
  run-in.
- **The app must not hear itself.** The recogniser picks the spell out of the teacher's "Now try
  Lumos" as readily as out of a child's, so listening pauses for the length of each recording.

### Listening

Say a spell's name and the card turns to that spell and says how to draw it. "Next spell" turns the
card. "Wands up" or "wands ready" starts *Wands up!*, but only while somebody has a wand in their
hand, since "hands up" across the room sounds much the same.

A small keyword model does the hearing, on the device ([sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx),
Apache-2.0). Nothing that is heard is recorded and nothing leaves the device; it is not a speech
recogniser, and knows only the phrases in `app/src/speech/assets/kws/keywords.txt`. It listens only
while the circle is on the screen, and stops while the app itself is talking, so that it does not
obey its own "Now try Lumos". The microphone badge above the *Wands up!* button says what state it
is in: "Say a spell!", "Microphone is off" (on a Portal, the camera and microphone privacy switch
silences the microphone for every app), or "Tap to let me listen" when the permission was refused.

The speech library and the model are too big for this repository. Fetch them once, and the next
build listens; without them the app builds as before and does not:

```bash
python tools/get_speech.py     # 58 MB library + 16 MB model, from sherpa-onnx's GitHub releases
./gradlew assembleDebug
```

Three things about it that are not obvious:

- **The listener runs in a process of its own** (`EarsService`, `android:process=":ears"`). The
  speech library is native code, and when it fails it takes its process with it; an always-on
  display must not go dark because of a microphone. If the listener dies it is left off until the
  next launch, and after dying twice in one version it stays off until `--ez listen true`.
- **The model's encoder is repaired as it is fetched.** As published, the fixed-size "mobile" copy
  of this model pads 16 frames to 17 in each of its downsampling steps and then cannot fold them
  into pairs, so the runtime aborts on the first thing it hears. `get_speech.py` takes the extra
  frame back out (six graph nodes; it refuses to touch anything that is not exactly that pattern).
- **The model has never heard of Wingardium Leviosa.** It spells what it hears from 500 word pieces,
  like somebody writing down a word they do not know: "WHEN GARDIUM LEVIOSA", "ACKIO", "STEW PUFFI".
  `keywords.txt` therefore lists each spell under its real spelling and under the spellings the
  model itself produced when played the word (`tools/spellings.txt`). With Windows' two built-in
  voices saying all 64 spells two ways at two speeds, the real spellings alone were recognised 54%
  of the time, and 91% with the model's spellings added (78% for a voice whose spellings were not
  used). Children's voices across a room have not been measured. Words that are also ordinary
  English cannot be told apart: "knocks" is Nox, and "that's ridiculous" is Riddikulus.

To change what it listens for, edit `tools/make_keywords.py` or `tools/spellings.txt` and run
`python tools/make_keywords.py build/speech-downloads/bpe.model`. To find how the model spells a new
word, or to test a list, play it recordings (16 kHz mono WAV) in a debug build:

```bash
adb push recordings /data/local/tmp/recordings
adb shell run-as io.github.rayhe.tvwand cp -r /data/local/tmp/recordings files/
adb shell am start -n io.github.rayhe.tvwand/.MainActivity \
    --es hear /data/data/io.github.rayhe.tvwand/files/recordings   # add --ez write true to have them written down
adb logcat -s WandCircle
```

A `keywords.txt` in that folder adds its phrases for the test, so a list can be tried without a
rebuild.

Elsewhere: in a desktop browser `?listen` uses the browser's recogniser (which sends audio to the
browser maker), for trying things out, and anything can deliver words as a
`{ "type": "heard", "text": "..." }` event or call `window.wandCircle.heard("lumos")`. Words that
are not one of the app's own labels are matched to a spell by sound, since recognisers return things
like "loo moss" and "expel your arm us".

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
| Native | `MainActivity.java`, `WandManager.java`, `LeAccess.java` | Scans without stopping for `MCW-` wands, connects one at a time, raises the MTU (IMU packets don't fit in 23 bytes), subscribes to notifications and battery, and serialises GATT writes per wand. Events reach the page in one batch per frame. `LeAccess` first reaches Bluetooth LE on a device that has it but does not declare it (a Portal). |
| Bridge | `www/native-wand.js` | `NativeWand` extends web-wand's `MagicCasterWand` with the native link as its transport. Packet parsing, macros and IMU start/retry are reused unchanged. |
| Relay | `relay/wand_relay.py`, `www/relay.js` | For devices that cannot reach a wand themselves: the relay host keeps the BLE link and the page speaks the same event JSON over a WebSocket, so nothing above the transport changes. |
| Always on | `BootReceiver.java`, `relay/portal_live.py` | Starts the app after a reboot; from a computer on USB, keeps the app in front and pinned (and, with `--relay`, the relay running and its port forwarded). |
| Casting | `www/caster.js`, `www/spellmatch.js` | Cuts a wand's motion into drawings (it starts when the tip moves and ends when it stops), flattens each onto the plane the caster drew it on, and matches it against the 64 spell shapes: resampled, scaled, turned within a limit, compared by dynamic time warping. Also checks a wand that is still moving for the card's spell. |
| AR mode | `www/ar.js`, `www/ar-worker.js`, `www/people.js`, `www/pairing.js`, `www/calibrate.js`, `www/outfit.js` | The camera's picture, finding people in it, whose hand each wand is in, lining wands up with the arms that hold them, and the costumes with the score on them. |
| Practice card | `www/lessons.js`, `www/spell-shapes.js` | The spell to try, the lesson order, the caster's ink over the shape, and the hints. |
| Voice | `www/voice.js`, `www/voices/`, `www/sounds.js`, `Voice.java`, `tools/make_voices.py` | The cast's recorded lines, played one remark at a time; the device's text-to-speech for anything unrecorded; matching heard words to spells; synthesised chimes. |
| Listening | `Ears.java`, `EarsService.java`, `src/speech/…/Listener.java`, `tools/` | A keyword model on the device, in a process of its own, that reports the spell or command it hears. `src/nospeech` holds the stand-in for a build without the speech library. |
| Motion | `www/tracker.js`, `www/orientation.js`, `www/ritual.js` | Per-wand fusion with web-wand's Mahony filter, the sensor alignment (measured, and checked by *Wands up!*), each gyro's resting offset, and re-centring. |
| Scene | `www/stage.js`, `www/avatar.js`, `www/fuse.js`, `www/app.js` | three.js stone circle, avatars, IK, particle spells, HUD; `fuse.js` bakes still parts into one mesh. |

`wand.js` and `spell-shapes.js` are copied from web-wand (commit `8710e12`); `orientation.js` and `demo.js` started there and have since changed. three.js r160 is vendored, so the app runs offline.

## Credits

The wand protocol comes from community reverse-engineering, mainly [eigger/hass-magic-caster-wand](https://github.com/eigger/hass-magic-caster-wand) (MIT), by way of [web-wand](https://github.com/rayhe/web-wand). The avatars, names and scene are original. The voices were made with [VoxCPM2](https://github.com/OpenBMB/VoxCPM) (OpenBMB, Apache-2.0) from written descriptions; they are nobody's. AR mode finds people with [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Google, Apache-2.0).

This is an unofficial fan project, not affiliated with or endorsed by Warner Bros., Wizarding World or the wand's makers. Harry Potter is a trademark of Warner Bros. Entertainment Inc.

## License

[MIT](LICENSE)
