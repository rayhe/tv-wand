#!/usr/bin/env python3
"""wand-relay — connect Magic Caster Wands on a machine that can see them and
serve them over a WebSocket, so a device that cannot (a Meta Portal, whose
Bluetooth stack has no working BLE scanner and cannot address a random-address
peripheral) can still run the scene.

    uv run --with bleak --with websockets python wand_relay.py [--port 8770]
    python wand_relay.py --simulate 2 --no-ble     # pretend wands, no Bluetooth

The relay listens all the time: it never stops scanning, a wand that wakes up
is connected within a few seconds, and the link is kept whether or not an app
is watching. Apps come and go; each gets the current wands when it connects.
Every Bluetooth call has a deadline (see within()), so one that never returns
costs one attempt and not the wand.

Protocol (JSON, one object per frame, both directions):
    -> {"type": "hello", "relay": "0.3.0", "wands": [mac, ...]}   first frame
    -> {"type": "found", "id": mac, "name": "MCW-xxxx"}
    -> {"type": "connected", "id": mac, "name": ...}
    -> {"type": "disconnected", "id": mac}
    -> {"type": "notify", "id": mac, "hex": "..."}
    -> {"type": "battery", "id": mac, "level": 87}
    -> {"type": "status", "code": "...", "text": "..."}
    -> {"type": "pong", "t": ...}
    <- {"type": "write", "id": mac, "hex": "..."}
    <- {"type": "disconnect", "id": mac}
    <- {"type": "ping", "t": ...}
"""

import argparse
import asyncio
import collections
import json
import logging
import math
import random
import struct

SERVICE = "57420001-587e-48a0-974c-544d6163c577"
COMMAND = "57420002-587e-48a0-974c-544d6163c577"
NOTIFY = "57420003-587e-48a0-974c-544d6163c577"
BATTERY_LEVEL = "00002a19-0000-1000-8000-00805f9b34fb"
NAME_PREFIX = "MCW-"
VERSION = "0.3.0"
MAX_WANDS = 16
CONNECT_SECONDS = 30  # everything it takes to connect a wand, or the attempt is dropped
NOT_ANSWERING = 5  # failed attempts in a row before the apps are told a wand is not answering
WRITE_SECONDS = 6  # an acknowledged write to a wand
BACKLOG = 400  # frames queued for one app before motion packets are shed
MSG_IMU = 0x2C

log = logging.getLogger("wand-relay")

clients = set()  # Client
wands = {}  # address -> WandLink | SimWand
failures = {}  # address -> connection attempts failed in a row
current_scanner = None


def _forget(task):
    """Collect what an abandoned task ends with, so asyncio does not complain about it."""
    if not task.cancelled():
        task.exception()


def _abandon(task):
    """Ask a task to stop, and go on asking for a while.

    Once is not enough for bleak's connect(), which can swallow a cancellation;
    and until it does unwind, it holds a Windows session open on the wand.
    """
    async def insist():
        for _ in range(10):
            if task.done():
                return
            task.cancel()
            await asyncio.sleep(1)
        if not task.done():
            log.warning("a Bluetooth call would not stop; leaving it behind")

    task.add_done_callback(_forget)
    asyncio.ensure_future(insist())


async def _hang_up(client):
    try:
        await within(30, client.disconnect())
    except Exception:
        pass


async def within(seconds, work):
    """The result of `work`, or TimeoutError once `seconds` have passed.

    Unlike asyncio.wait_for this does not wait for the work to agree to stop. A
    Windows Bluetooth call can go on for ever, and bleak's connect() swallows a
    cancellation that lands while it is fetching services again, so "cancel and
    wait" can wait for ever too. That is how a wand once sat marked "connecting"
    for two days, ignored every time it woke. Here the work is asked to stop and
    left behind.
    """
    task = asyncio.ensure_future(work)
    try:
        done, _ = await asyncio.wait([task], timeout=seconds)
    except asyncio.CancelledError:
        _abandon(task)
        raise
    if not done:
        _abandon(task)
        raise asyncio.TimeoutError("no answer in %g s" % seconds)
    return task.result()


class Client:
    """One connected app.

    Frames go through a queue with a single writer, so they leave in the order
    the wand sent them, and an app on a bad link sheds motion packets instead of
    backing the wands up. Spells, buttons and connection events are never shed.
    """

    def __init__(self, ws):
        self.ws = ws
        self.queue = collections.deque()
        self.wake = asyncio.Event()
        self.shed = 0

    def push(self, data, lossy=False):
        if lossy and len(self.queue) >= BACKLOG:
            self.shed += 1
            return
        self.queue.append(data)
        self.wake.set()

    async def pump(self):
        while True:
            await self.wake.wait()
            self.wake.clear()
            while self.queue:
                await self.ws.send(self.queue.popleft())


def broadcast(msg, lossy=False):
    if not clients:
        return
    data = json.dumps(msg)
    for client in clients:
        client.push(data, lossy)


def notify_frame(address, data):
    """A wand notification, on its way to every app."""
    broadcast({"type": "notify", "id": address, "hex": bytes(data).hex()},
              lossy=bool(data) and data[0] == MSG_IMU)


class WandLink:
    def __init__(self, device, name):
        self.device = device
        self.address = device.address
        self.name = name
        self.client = None
        self.connected = False
        self.connecting = False
        self.abandoned = False  # this attempt was given up on; a later one may own the wand
        self.battery = None
        self.last_packet = 0.0
        self.writes = 0
        self.write_failures = 0
        self.loop = asyncio.get_event_loop()
        self.began = self.loop.time()

    async def _open(self, client):
        try:
            await client.connect()
            await client.start_notify(NOTIFY, self._notified)
        finally:
            if self.abandoned:
                # Given up on while it was still at work, and it may have come
                # good since. Whatever it opened is closed, in a task of its
                # own, or Windows keeps a second session on the wand.
                asyncio.ensure_future(_hang_up(client))

    def _failed(self, why):
        """Give this attempt up and free the wand's address at once, whatever state the radio is in."""
        if self.abandoned:
            return
        self.abandoned = True
        self.connecting = False
        self.connected = False
        if wands.get(self.address) is self:
            wands.pop(self.address, None)  # let the next advert try again
        n = failures[self.address] = failures.get(self.address, 0) + 1
        if n <= NOT_ANSWERING or n % 30 == 0:
            log.warning("connect failed for %s (%s), %d in a row: %s", self.name, self.address, n, why)
        broadcast({"type": "disconnected", "id": self.address})
        if n == NOT_ANSWERING:
            # A wand that is flat, or charging, can go on announcing itself and never answer.
            log.warning("%s is nearby but not answering; it may need charging. Still trying.", self.name)
            broadcast({"type": "status", "code": "wake-wand", "id": self.address,
                       "text": "Wand %s is not answering. It may need charging." % self.name[len(NAME_PREFIX):]})
        asyncio.ensure_future(self.close())

    async def connect(self):
        from bleak import BleakClient

        if self.connected:
            return
        if failures.get(self.address, 0) < NOT_ANSWERING:
            log.info("connecting to %s (%s)", self.name, self.address)
        # The device object, not just its address: it carries the address type,
        # which a random-address peripheral cannot be reached without.
        self.client = BleakClient(self.device, disconnected_callback=self._gone, timeout=20.0)
        try:
            # One deadline over all of it: bleak's own covers only part.
            await within(CONNECT_SECONDS, self._open(self.client))
        except asyncio.CancelledError:
            self._failed("stopped")
            raise
        except Exception as e:
            self._failed(str(e) or type(e).__name__)
            return
        if self.abandoned:
            return  # the watchdog gave up on this attempt while it was finishing
        if failures.pop(self.address, 0) >= NOT_ANSWERING:
            log.info("%s is answering again", self.name)
        self.connecting = False
        self.connected = True
        self.last_packet = self.loop.time()
        try:
            props = ",".join(self.client.services.get_characteristic(COMMAND).properties)
        except Exception:
            props = "?"
        log.info("connected to %s (command: %s)", self.name, props)
        broadcast({"type": "connected", "id": self.address, "name": self.name})
        asyncio.ensure_future(self._read_battery())

    async def _read_battery(self):
        try:
            value = await within(10, self.client.read_gatt_char(BATTERY_LEVEL))
            if value:
                self.battery = value[0]
                log.info("%s: battery %d%%", self.name, self.battery)
                broadcast({"type": "battery", "id": self.address, "level": self.battery})
        except Exception:
            pass

    def _gone(self, _client):
        self.loop.call_soon_threadsafe(lambda: self.loop.create_task(self._dropped()))

    async def _dropped(self):
        if not self.connected:
            return
        self.connected = False
        log.info("lost %s", self.name)
        if wands.get(self.address) is self:
            wands.pop(self.address, None)
        broadcast({"type": "disconnected", "id": self.address})
        broadcast({"type": "status", "code": "wake-wand", "text": "A wand dozed off. Wake it to rejoin."})

    def _notified(self, _char, data: bytearray):
        # bleak calls this on the event loop already
        if self.abandoned:
            return
        self.last_packet = self.loop.time()
        notify_frame(self.address, data)

    async def write(self, data: bytes):
        if not self.connected or self.client is None:
            return
        self.writes += 1
        began = self.loop.time()
        how = "acknowledged"
        # Acknowledged writes first: a Write Command (no response) is dropped
        # silently by this wand when it is busy, which looks like "the wand
        # never lights up".
        # Neither may wait for ever: the app's messages are handled one at a
        # time, so a write that never returns would stop every wand's commands.
        client = self.client
        try:
            await within(WRITE_SECONDS, client.write_gatt_char(COMMAND, data, response=True))
        except Exception as first:
            how = "unacknowledged after %s" % type(first).__name__
            try:
                await within(WRITE_SECONDS / 2, client.write_gatt_char(COMMAND, data, response=False))
            except Exception as e:
                self.write_failures += 1
                if self.write_failures <= 3:
                    log.warning("write failed (%s) %s: %s", self.name, data.hex()[:24], e or type(e).__name__)
                return
        took = (self.loop.time() - began) * 1000
        if self.writes <= 12 or took > 1500:
            log.info("%s: write %s (%s, %.0f ms)", self.name, data.hex()[:24], how, took)

    async def alive(self):
        """Cheap liveness probe: the link can look connected long after it died."""
        if not self.connected or self.client is None:
            return False
        try:
            await within(10, self.client.read_gatt_char(BATTERY_LEVEL))
            return True
        except Exception:
            return False

    async def close(self):
        self.connected = False
        client, self.client = self.client, None
        if client is not None:
            try:
                await within(30, client.disconnect())
            except Exception:
                pass


# ---------- Pretend wands, for testing the whole path without hardware ----------

GYRO_SCALE = 0.0010908308  # raw -> rad/s
ACCEL_SCALE = 0.00048828125  # raw -> g

# Each shape maps t in [0, 1] to a tip position in radians, as demo.js does.
SIM_CASTS = [
    ("Lumos", lambda t: (0.05 * math.sin(t * 6), 0.3 - 0.6 * t)),
    ("Incendio", lambda t: (-0.35 + 0.7 * t, 0.2 * (abs(((t * 4) % 2) - 1) * 2 - 1))),
    ("Wingardium_Leviosa", lambda t: (-0.35 + 0.6 * (t / 0.75), 0.18 * math.sin((t / 0.75) * math.pi)) if t < 0.75
        else (0.25 + 0.1 * ((t - 0.75) / 0.25), -0.3 * ((t - 0.75) / 0.25))),
    ("Protego", lambda t: (0.3 * math.cos(t * 2 * math.pi), 0.3 * math.sin(t * 2 * math.pi))),
    ("Aguamenti", lambda t: (-0.35 + 0.7 * t, 0.25 * math.sin(t * math.pi))),
    ("Expecto_Patronum", lambda t: (0.35 * t * math.cos(t * 14), 0.35 * t * math.sin(t * 14))),
]


class SimWand:
    """Speaks the wand's wire format: motion all the time and, every few
    seconds, a grip-hold, a gesture and the spell it "recognised". It answers
    the same commands a real wand does, so the app cannot tell the difference.
    """

    TICK = 0.02  # one motion packet per tick
    PER_PACKET = 2  # samples per packet

    def __init__(self, n):
        self.n = n
        self.address = "51:4D:00:00:00:%02X" % n
        self.name = "MCW-SIM%d" % n
        self.connected = False
        self.connecting = True
        self.battery = 60 + (n * 13) % 40
        self.last_packet = 0.0
        self.streaming = False
        self.index = 0
        self.elevation = 0.15
        self.heading = 0.0
        self.task = None

    def _send(self, data):
        if self.connected:
            notify_frame(self.address, bytes(data))

    def _sample(self, heading_rate, elevation_rate):
        s, c = math.sin(self.elevation), math.cos(self.elevation)
        # In the sensor's own axes, as a real wand reports them: the tip is +y
        # and the top is +z (WAND_ALIGNMENT in the app's tracker.js).
        gyro = (elevation_rate, heading_rate * s, heading_rate * c)
        accel = (0.0, s, c)
        clamp = lambda v: max(-32768, min(32767, round(v)))  # noqa: E731
        return struct.pack("<6h", *[clamp(g / GYRO_SCALE) for g in gyro], *[clamp(a / ACCEL_SCALE) for a in accel])

    def _imu(self, samples):
        if not self.streaming:
            return
        self._send(struct.pack("<BHB", MSG_IMU, self.index & 0xFFFF, len(samples)) + b"".join(samples))
        self.index += 1

    async def run(self):
        await asyncio.sleep(1.0 + self.n * 0.7)
        broadcast({"type": "found", "id": self.address, "name": self.name})
        await asyncio.sleep(0.8)
        self.connecting = False
        self.connected = True
        log.info("pretend wand %s is up", self.name)
        broadcast({"type": "connected", "id": self.address, "name": self.name})
        broadcast({"type": "battery", "id": self.address, "level": self.battery})
        cast = self.n  # so several pretend wands do not cast in unison
        dt = self.TICK / self.PER_PACKET
        while self.connected:
            # Rest, with a little wobble.
            for _ in range(int(random.uniform(2.0, 4.5) / self.TICK)):
                self._imu([self._sample(random.uniform(-0.03, 0.03), random.uniform(-0.03, 0.03))
                           for _ in range(self.PER_PACKET)])
                await asyncio.sleep(self.TICK)
            if not self.connected:
                break
            # Fingers land one by one, then the gesture, then let go.
            spell, shape = SIM_CASTS[cast % len(SIM_CASTS)]
            cast += 1
            for mask in (0x01, 0x03, 0x07, 0x0F):
                self._send([0x10, mask])
                await asyncio.sleep(0.09)
            steps = 140
            prev = shape(0)
            for i in range(1, steps + 1, self.PER_PACKET):
                samples = []
                for k in range(self.PER_PACKET):
                    cur = shape(min(1.0, (i + k) / steps))
                    heading_rate = -(cur[0] - prev[0]) / math.cos(self.elevation) / dt
                    elevation_rate = (cur[1] - prev[1]) / dt
                    samples.append(self._sample(heading_rate, elevation_rate))
                    self.elevation += elevation_rate * dt
                    self.heading += heading_rate * dt
                    prev = cur
                self._imu(samples)
                await asyncio.sleep(self.TICK)
            self._send([0x10, 0x00])
            # Drift back to a comfortable pose.
            back, turn = (0.15 - self.elevation) / 30, -self.heading / 30
            for _ in range(30):
                self._imu([self._sample(turn / dt, back / dt)])
                self.elevation += back
                self.heading += turn
                await asyncio.sleep(0.01)
            await asyncio.sleep(0.15)
            name = spell.encode()
            self._send(bytes([0x24, 0, 0, len(name)]) + name)

    async def write(self, data: bytes):
        if not data:
            return
        op = data[0]
        if op == 0x00:
            self._send([0x00, 0, 3])  # firmware 0.3
        elif op == 0x0E and len(data) > 1 and data[1] == 0x01:
            self._send(bytes([0x0E, 0x01]) + struct.pack("<I", 90000000 + self.n))  # serial
        elif op == 0x0E and len(data) > 1 and data[1] == 0x04:
            kind = ["HN", "DF", "LY", "HR", "AV", "WS"][self.n % 6]
            self._send(bytes([0x0E, 0x04]) + ("SIM%s%d" % (kind, self.n % 10)).encode())  # device id -> wand type
        elif op == 0x30:
            self.streaming = True
        elif op == 0x31:
            self.streaming = False
        elif op == 0xDD and len(data) > 1:
            self._send([0xDD, data[1], 7 if data[1] < 4 else 10])
        elif op == 0xDC and len(data) > 2:
            log.info("%s: grip threshold %d set to %d", self.name, data[1], data[2])
        # Lights and buzzes (0x68 macros, 0x40, 0x42) have nowhere to show.

    async def alive(self):
        return self.connected

    async def close(self):
        self.connected = False


# ---------- Real wands ----------

async def on_detection(device, advertisement):
    name = advertisement.local_name or device.name or ""
    named = name.startswith(NAME_PREFIX)
    if not named and SERVICE not in [u.lower() for u in (advertisement.service_uuids or [])]:
        return
    if not named:
        name = NAME_PREFIX + device.address.replace(":", "")[-4:]
    existing = wands.get(device.address)
    if existing is not None:
        # Still connecting, or up. A dead-but-registered link is retired by the
        # watchdog below, which frees the address for a fresh attempt.
        if existing.connected or existing.connecting:
            return
        wands.pop(device.address, None)
    if len(wands) >= MAX_WANDS:
        return
    link = WandLink(device, name)
    # Mark it before the task starts, or two adverts in one scan cycle would
    # schedule two connects to the same wand and wedge the link.
    link.connecting = True
    wands[device.address] = link
    if failures.get(device.address, 0) < NOT_ANSWERING:
        # A wand that has stopped answering is still tried at every advert, but
        # quietly: no "found" on the screen once a minute for a flat wand.
        broadcast({"type": "found", "id": device.address, "name": name})
    asyncio.ensure_future(link.connect())


async def watchdog():
    """Retire links that only look alive, and keep the Windows scanner fresh.

    bleak on Windows can hold a BleakClient that the radio dropped without a
    disconnect callback, and the scanner goes quiet after a long run. Both leave
    wands silently missing, so check in periodically.
    """
    ticks = 0
    scanner_due = False
    while True:
        await asyncio.sleep(30)
        ticks += 1
        now = asyncio.get_event_loop().time()
        for address, link in list(wands.items()):
            if isinstance(link, SimWand):
                continue
            if link.connecting and now - link.began > CONNECT_SECONDS + 15:
                # Cannot happen while connect() keeps its deadline. If it ever does,
                # the wand must still not be lost for good.
                link._failed("the attempt never finished")
                continue
            if not link.connected:
                continue
            quiet = now - link.last_packet if link.last_packet else 999
            if quiet < 120:
                continue
            if await link.alive():
                continue
            log.info("retiring stale link to %s", link.name)
            await link.close()
            wands.pop(address, None)
            broadcast({"type": "disconnected", "id": address})
        if ticks % 20 == 0:
            scanner_due = True
        # Not while a wand is half connected: leave the radio alone until it is through.
        if scanner_due and current_scanner is not None and not any(
                w.connecting for w in wands.values() if not isinstance(w, SimWand)):
            scanner_due = False
            await restart_scanner()
        shed = sum(c.shed for c in clients)
        if ticks % 10 == 0:
            log.info("%d wand(s), %d app(s)%s", sum(1 for w in wands.values() if w.connected), len(clients),
                     ", %d motion packets shed" % shed if shed else "")


async def heartbeat(path):
    """Touch a file every few seconds, so whoever started the relay can tell it from one that has hung."""
    while True:
        try:
            with open(path, "w") as f:
                f.write(str(int(asyncio.get_event_loop().time())))
        except OSError:
            pass
        await asyncio.sleep(10)


async def fresh_start(hours):
    """Stop once a day, at a moment when no wand is in use, to be started again.

    Windows' Bluetooth objects go stale in a process that runs for days. The
    supervisor (portal_live.py) starts the relay again within seconds.
    """
    loop = asyncio.get_event_loop()
    began = loop.time()
    quiet_since = None
    while True:
        await asyncio.sleep(60)
        busy = any(w.connected or w.connecting for w in wands.values() if not isinstance(w, SimWand))
        quiet_since = None if busy else (quiet_since or loop.time())
        if loop.time() - began > hours * 3600 and quiet_since and loop.time() - quiet_since > 600:
            log.info("up for %d h and no wand in use: stopping for a fresh start", hours)
            raise SystemExit(0)


async def restart_scanner():
    """A fresh scanner: the Windows one goes quiet after a long run."""
    global current_scanner
    old, current_scanner = current_scanner, None
    try:
        await within(15, old.stop())
    except Exception as e:
        log.warning("the scanner would not stop: %s", e or type(e).__name__)
    await asyncio.sleep(1)
    # A new one, not the old one started again, and retried until it works: a
    # scanner that failed to come back used to stay stopped.
    await start_scanner(quiet=True)


async def start_scanner(quiet=False):
    """Start scanning, and keep trying: Bluetooth may be off or not up yet at login."""
    global current_scanner
    from bleak import BleakScanner

    while True:
        try:
            scanner = BleakScanner(on_detection)
            await within(20, scanner.start())
            current_scanner = scanner
            if quiet:
                return
            log.info("scanning for %s* wands", NAME_PREFIX)
            return
        except Exception as e:
            log.warning("cannot scan yet (%s); retrying in 10 s", e)
            broadcast({"type": "status", "code": "relay-no-bluetooth",
                       "text": "The relay host's Bluetooth is off"})
            await asyncio.sleep(10)


async def handler(ws):
    from websockets.exceptions import ConnectionClosed

    client = Client(ws)
    # The snapshot first, then join the broadcast list, with no await between:
    # nothing can slip in ahead of hello or be missed after it.
    held = [w for w in wands.values() if w.connected]
    client.push(json.dumps({"type": "hello", "relay": VERSION, "wands": [w.address for w in held]}))
    for link in held:
        client.push(json.dumps({"type": "connected", "id": link.address, "name": link.name}))
        if link.battery is not None:
            client.push(json.dumps({"type": "battery", "id": link.address, "level": link.battery}))
    clients.add(client)
    pump = asyncio.ensure_future(client.pump())
    log.info("app connected (%d)", len(clients))
    try:
        async for raw in ws:
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "ping":
                client.push(json.dumps({"type": "pong", "t": msg.get("t")}))
                continue
            link = wands.get(msg.get("id"))
            if link is None:
                continue
            if kind == "write":
                try:
                    await link.write(bytes.fromhex(msg.get("hex", "")))
                except ValueError:
                    pass
            elif kind == "disconnect":
                await link.close()
                wands.pop(msg.get("id"), None)
                broadcast({"type": "disconnected", "id": msg.get("id")})
    except ConnectionClosed:
        pass  # the app was force-stopped or dropped off the network
    finally:
        clients.discard(client)
        pump.cancel()
        log.info("app disconnected (%d)", len(clients))


async def main(port, simulate, ble, heartbeat_file=None, fresh_hours=0):
    from websockets.asyncio.server import serve

    # A plain HTTP GET at the socket is not a bug worth a traceback.
    logging.getLogger("websockets.server").setLevel(logging.CRITICAL)

    async def ws_handler(ws, *_):
        await handler(ws)

    # ping_interval: the library's own keepalive also reaps apps that vanished.
    async with serve(ws_handler, "0.0.0.0", port, ping_interval=20, ping_timeout=20):
        log.info("relay %s listening on ws://0.0.0.0:%d", VERSION, port)
        for n in range(simulate):
            sim = SimWand(n + 1)
            wands[sim.address] = sim
            sim.task = asyncio.ensure_future(sim.run())
        if ble:
            asyncio.ensure_future(start_scanner())
        asyncio.ensure_future(watchdog())
        if heartbeat_file:
            asyncio.ensure_future(heartbeat(heartbeat_file))
        if fresh_hours > 0 and ble:
            await fresh_start(fresh_hours)
        await asyncio.Future()  # run until killed


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--simulate", type=int, default=0, metavar="N",
                    help="add N pretend wands that move and cast, for testing without hardware")
    ap.add_argument("--no-ble", action="store_true", help="do not use Bluetooth at all (with --simulate)")
    ap.add_argument("--heartbeat", metavar="FILE",
                    help="touch FILE every 10 s while the relay is working (portal_live.py restarts one that stops)")
    ap.add_argument("--fresh-every", type=float, default=24, metavar="HOURS",
                    help="exit after this long, when no wand is in use, to be started again (0: never; default 24)")
    ap.add_argument("--log", metavar="FILE",
                    help="also keep the log in FILE (1 MB, with three older ones beside it)")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    if args.log:
        import logging.handlers
        kept = logging.handlers.RotatingFileHandler(args.log, maxBytes=1_000_000, backupCount=3, encoding="utf-8")
        kept.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        logging.getLogger().addHandler(kept)
    try:
        asyncio.run(main(args.port, max(0, min(args.simulate, MAX_WANDS)), not args.no_ble,
                         args.heartbeat, args.fresh_every))
    except KeyboardInterrupt:
        pass
