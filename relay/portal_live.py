#!/usr/bin/env python3
"""portal-live — keep Wand Circle live on a Portal plugged into this machine.

One command for an always-on wand display:

    python relay/portal_live.py

It keeps the app on screen, until stopped (Ctrl+C): started if it is not
running, brought back when the Portal has sat on its home screen or photo frame
for a minute, and screen-pinned so a stray swipe cannot leave it.

The wands are the Portal's own business: the app reaches them with the Portal's
Bluetooth, and nothing here is in their way. If this machine stops, the wands
carry on; only the pinning and the bringing-back stop.

    python relay/portal_live.py --relay      the old way: this machine's Bluetooth listens for the wands

With --relay it also runs the wand relay (restarted if it ever exits, or stops
answering) and forwards the relay's port to the Portal over the USB cable (adb
reverse), so the app reaches it at ws://127.0.0.1 and no Wi-Fi address has to
stay put. That is for a display whose own Bluetooth cannot be used, or as a
stand-in while something is wrong with it.

    python relay/portal_live.py --release    give the Portal back: unpin it and stop holding the screen
    python relay/portal_live.py --hold       take it again (undoes --release)
    python relay/portal_live.py --no-pin     keep it in front without pinning

--release and --hold talk to the copy that is already running (through a flag
file next to this script), so the choice survives a restart of either machine.
On the Portal itself, touching and holding Back and Home unpins; the circle
then returns once the home screen has been idle.

Only the standard library is used here; the relay needs bleak and websockets
(see wand_relay.py).
"""

import argparse
import os
import re
import shutil
import subprocess
import sys
import time

APP = "io.github.rayhe.tvwand"
ACTIVITY = APP + "/.MainActivity"
HERE = os.path.dirname(os.path.abspath(__file__))
RELEASED = os.path.join(HERE, ".released")  # present while the Portal has been given back
HEARTBEAT = os.path.join(HERE, ".heartbeat")  # touched by the relay every 10 s while it is working
STALE = 90  # seconds without a heartbeat before the relay is taken to have hung

# Whatever is in front, the circle only takes the screen back from the Portal's
# own idle screens. A call, the settings app or anything else somebody opened on
# purpose is left alone until they leave it.
IDLE_PACKAGES = ("com.facebook.alohaapps.launcher", "com.facebook.alohaapps.superframe")


def say(*parts):
    print(time.strftime("%H:%M:%S"), *parts, flush=True)


def find_adb(explicit=None):
    exe = "adb.exe" if os.name == "nt" else "adb"
    home = os.path.expanduser("~")
    candidates = [
        explicit,
        os.environ.get("ADB"),
        shutil.which("adb"),
        *[os.path.join(root, "platform-tools", exe)
          for root in (os.environ.get("ANDROID_HOME"), os.environ.get("ANDROID_SDK_ROOT")) if root],
        os.path.join(home, "android-toolchain", "sdk", "platform-tools", exe),
        os.path.join(home, "AppData", "Local", "Android", "Sdk", "platform-tools", exe),
        os.path.join(home, "Library", "Android", "sdk", "platform-tools", exe),
        os.path.join(home, "Android", "Sdk", "platform-tools", exe),
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    sys.exit("adb not found. Install Android platform-tools, or pass --adb PATH.")


class Portal:
    def __init__(self, adb, serial=None):
        self.adb = adb
        self.serial = serial

    def run(self, *args, timeout=20):
        cmd = [self.adb] + (["-s", self.serial] if self.serial else []) + list(args)
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                                 encoding="utf-8", errors="replace")
            return out.returncode, (out.stdout or "") + (out.stderr or "")
        except (subprocess.TimeoutExpired, OSError) as e:
            return 1, str(e)

    def shell(self, command, timeout=20):
        return self.run("shell", command, timeout=timeout)

    def attached(self):
        """The serial of an authorised device, picking the only one if none was named."""
        try:
            out = subprocess.run([self.adb, "devices"], capture_output=True, text=True, timeout=20).stdout or ""
        except (subprocess.TimeoutExpired, OSError):
            return None
        ready = [line.split()[0] for line in out.splitlines()[1:] if line.strip().endswith("device")]
        waiting = [line.split()[0] for line in out.splitlines()[1:] if "unauthorized" in line]
        if self.serial:
            return self.serial if self.serial in ready else None
        if waiting and not ready:
            say("the Portal is asking to allow USB debugging: tap Allow on its screen")
        return ready[0] if ready else None

    def installed(self):
        rc, out = self.shell("pm path " + APP)
        return rc == 0 and "package:" in out

    def forward(self, port):
        rc, out = self.run("reverse", "--list")
        if "tcp:%d" % port in out:
            return True
        rc, out = self.run("reverse", "tcp:%d" % port, "tcp:%d" % port)
        if rc != 0:
            say("could not forward the relay port:", out.strip())
        return rc == 0

    def front(self):
        """(package, task id) of the activity on screen, or (None, None)."""
        rc, out = self.shell("dumpsys activity activities")
        m = re.search(r"mResumedActivity: ActivityRecord\{\S+ \S+ ([\w.]+)/\S+ t(\d+)\}", out)
        return (m.group(1), int(m.group(2))) if m else (None, None)

    def pinned(self):
        rc, out = self.shell("dumpsys activity activities")
        m = re.search(r"mLockTaskModeState=(\w+)", out)
        return bool(m) and m.group(1) != "NONE"

    def start(self, relay):
        """Bring the app to the front and tell it where its wands come from ("none": its own Bluetooth)."""
        # pin false: the app's own pinning makes the Portal ask the viewer to
        # confirm. Pinning from here (am task lock) does not ask.
        rc, out = self.shell("am start -n %s --es relay %s --ez live true --ez pin false" % (ACTIVITY, relay))
        if rc != 0 or "Error" in out:
            say("could not start the app:", out.strip())
            return False
        return True

    def pin(self, task):
        rc, out = self.shell("am task lock %d" % task)
        return rc == 0 and "Exception" not in out

    def unpin(self):
        self.shell("am task lock stop")


class Relay:
    """The wand relay as a child process, started again whenever it stops."""

    def __init__(self, port, extra):
        self.cmd = [sys.executable, "-u", os.path.join(HERE, "wand_relay.py"), "--port", str(port),
                    "--heartbeat", HEARTBEAT, "--log", os.path.join(HERE, "wand_relay.log")] + extra
        self.proc = None
        self.started = 0.0
        self.wait_until = 0.0
        self.backoff = 2.0

    def hung(self):
        """Running, but its heartbeat has stopped: a Bluetooth call has taken the whole relay with it."""
        if time.monotonic() - self.started < STALE:
            return False  # give it time to start
        try:
            return time.time() - os.path.getmtime(HEARTBEAT) > STALE
        except OSError:
            return True

    def keep(self):
        now = time.monotonic()
        if self.proc is not None and self.proc.poll() is None:
            if not self.hung():
                if now - self.started > 120:
                    self.backoff = 2.0
                return
            say("the relay has stopped answering; stopping it")
            self.stop()
        if self.proc is not None:
            say("the relay stopped (exit %s); starting it again in %.0f s" % (self.proc.returncode, self.backoff))
            self.proc = None
            self.wait_until = now + self.backoff
            self.backoff = min(60.0, self.backoff * 2)
        if now < self.wait_until:
            return
        say("starting the wand relay")
        self.started = now
        self.proc = subprocess.Popen(self.cmd)

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def main():
    ap = argparse.ArgumentParser(description="Keep Wand Circle live on a Portal attached over USB.")
    ap.add_argument("--adb", help="path to adb (default: found on PATH or in the Android SDK)")
    ap.add_argument("--serial", help="the device to manage, if more than one is attached")
    ap.add_argument("--relay", action="store_true",
                    help="reach the wands with this machine's Bluetooth instead of the Portal's: "
                         "run the wand relay and point the app at it")
    ap.add_argument("--port", type=int, default=8770, help="relay port (default 8770)")
    ap.add_argument("--also", metavar="WS_URL", action="append", default=[],
                    help="another address for the same relay, tried if USB forwarding is down "
                         "(e.g. ws://192.168.1.20:8770); implies --relay")
    ap.add_argument("--no-pin", action="store_true", help="do not screen-pin the app")
    ap.add_argument("--no-relay", action="store_true",
                    help="with --relay: do not run the relay here (it runs elsewhere)")
    ap.add_argument("--away", type=int, default=60, metavar="SECONDS",
                    help="how long the Portal's own idle screen may hold the front before the circle "
                         "takes it back (default 60)")
    ap.add_argument("--every", type=float, default=5.0, metavar="SECONDS", help="how often to check (default 5)")
    ap.add_argument("--release", action="store_true",
                    help="give the Portal back: unpin it and stop holding its screen")
    ap.add_argument("--hold", action="store_true", help="hold the Portal's screen again, after --release")
    ap.add_argument("relay_args", nargs=argparse.REMAINDER,
                    help="after --, extra arguments for wand_relay.py (e.g. -- --simulate 2); implies --relay")
    args = ap.parse_args()

    portal = Portal(find_adb(args.adb), args.serial)

    if args.release:
        open(RELEASED, "w").close()
        serial = portal.attached()
        if serial:
            portal.serial = serial
            portal.unpin()
        say("released: the Portal is unpinned and the circle will not take its screen (--hold undoes this)")
        return
    if args.hold:
        if os.path.exists(RELEASED):
            os.remove(RELEASED)
        say("holding: a running portal_live.py takes the Portal's screen again within a few seconds")
        return

    relay_args = [a for a in args.relay_args if a != "--"]
    relayed = args.relay or args.no_relay or bool(args.also) or bool(relay_args)
    # What the app is told: the relay's addresses, or "none" for the Portal's own Bluetooth.
    wands_from = ",".join(["ws://127.0.0.1:%d" % args.port] + args.also) if relayed else "none"
    relay = Relay(args.port, relay_args) if relayed and not args.no_relay else None
    pin = not args.no_pin
    away_since = 0.0  # 0: take the screen straight away the first time round
    was_attached = None
    was_released = None
    warned_missing = False
    told = None  # the device whose app has been told where its wands come from

    say("keeping Wand Circle live (%s, %s)" % ("relay " + wands_from if relayed else "the Portal's own Bluetooth",
                                               "pinned" if pin else "not pinned"))
    try:
        while True:
            if relay:
                relay.keep()

            serial = portal.attached()
            if serial != was_attached:
                say("Portal %s attached" % serial if serial else "no Portal attached: waiting for one")
                was_attached = serial
                told = None
            if serial:
                portal.serial = serial
                if not portal.installed():
                    if not warned_missing:
                        say("Wand Circle is not installed on it (adb install app-debug.apk)")
                        warned_missing = True
                else:
                    warned_missing = False
                    if relayed:
                        portal.forward(args.port)
                    released = os.path.exists(RELEASED)
                    if released != was_released:
                        if released:
                            say("released: leaving the Portal's screen alone (--hold to take it again)")
                        elif was_released:
                            say("holding the Portal's screen again")
                            away_since = 0.0
                        was_released = released
                    package, task = portal.front()
                    if released:
                        pass  # the relay and the port stay up; the screen is the Portal's own
                    elif package == APP:
                        away_since = None
                        if told != serial and portal.start(wands_from):
                            # It was already in front, perhaps set up the other
                            # way by an earlier run. Telling it again changes
                            # nothing if it was not.
                            told = serial
                        if pin and not portal.pinned():
                            say("pinned" if portal.pin(task) else "could not pin (the Portal refused)")
                    elif package is None or package in IDLE_PACKAGES:
                        # The Portal is on its own home screen or photo frame.
                        if away_since is None:
                            away_since = time.monotonic()
                        if time.monotonic() - away_since >= args.away:
                            say("bringing the circle to the front (was: %s)" % package)
                            if portal.start(wands_from):
                                told = serial
                            away_since = None
                    else:
                        away_since = None  # somebody is using the Portal for something else
                if args.serial is None:
                    portal.serial = None  # look again next time: it may be replugged
            time.sleep(args.every)
    except KeyboardInterrupt:
        say("stopping (the Portal stays as it is; --release unpins it)")
    finally:
        if relay:
            relay.stop()


if __name__ == "__main__":
    main()
