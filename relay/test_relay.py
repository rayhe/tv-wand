#!/usr/bin/env python3
"""Checks that a Bluetooth call which never returns cannot cost the relay a wand.

    python relay/test_relay.py

No Bluetooth and no wands: bleak is replaced by a fake whose wands misbehave in
the ways real ones did. The faults are real ones: on 16 December 2026 two wands
were left marked "connecting" by a connect() that never came back, and the
relay ignored them for two days.
"""

import asyncio
import json
import sys
import types

import wand_relay as relay

MODES = {}  # address -> how the next client for it behaves
made = []  # every fake client, in order


class FakeClient:
    def __init__(self, device, disconnected_callback=None, timeout=None):
        self.address = device.address
        self.mode = MODES.get(device.address, "ok")
        self.disconnected = False
        self.notifying = None
        self.cancels = 0
        self.services = types.SimpleNamespace(
            get_characteristic=lambda _uuid: types.SimpleNamespace(properties=["write"]))
        made.append(self)

    async def connect(self):
        if self.mode in ("ok", "write-hangs"):
            return
        if self.mode == "late":
            # Longer than the deadline, deaf to being told to stop, and then it works.
            loop = asyncio.get_event_loop()
            end = loop.time() + 1.2
            while loop.time() < end:
                try:
                    await asyncio.sleep(end - loop.time())
                except asyncio.CancelledError:
                    self.cancels += 1
            return
        if self.mode == "refuses":
            raise OSError("refused")
        # "hangs": never returns, and swallows the first request to stop, as
        # bleak's connect() does while it is fetching services a second time.
        while True:
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                self.cancels += 1
                if self.cancels >= 2:
                    raise

    async def start_notify(self, _uuid, callback):
        self.notifying = callback

    async def disconnect(self):
        self.disconnected = True

    async def read_gatt_char(self, _uuid):
        return bytes([77])

    async def write_gatt_char(self, _uuid, _data, response=True):
        if self.mode == "write-hangs":
            await asyncio.sleep(3600)


class Listener:
    """Stands in for an app: keeps every frame the relay sends."""

    def __init__(self):
        self.frames = []
        self.shed = 0

    def push(self, data, lossy=False):
        self.frames.append(json.loads(data))

    def of(self, kind):
        return [f for f in self.frames if f["type"] == kind]


def advert(address):
    device = types.SimpleNamespace(address=address, name="MCW-" + address[-5:].replace(":", ""))
    return device, types.SimpleNamespace(local_name=device.name, service_uuids=[])


def check(what, ok):
    print(("ok    " if ok else "FAIL  ") + what)
    if not ok:
        check.failed += 1


check.failed = 0


async def main():
    sys.modules["bleak"] = types.SimpleNamespace(BleakClient=FakeClient)
    relay.CONNECT_SECONDS = 0.5
    relay.WRITE_SECONDS = 0.4
    app = Listener()
    relay.clients.add(app)

    # 1. A connect that never returns.
    a = "AA:00:00:00:00:01"
    MODES[a] = "hangs"
    await relay.on_detection(*advert(a))
    check("a wand being connected is marked so", a in relay.wands and relay.wands[a].connecting)
    await asyncio.sleep(0.9)
    check("a connect that never returns is given up at the deadline", a not in relay.wands)
    check("  and the apps are told the wand is gone", any(f["id"] == a for f in app.of("disconnected")))
    await asyncio.sleep(2.5)
    check("  and the stuck call is made to stop, though it ignored the first request", made[0].cancels >= 2)
    MODES[a] = "ok"
    await relay.on_detection(*advert(a))
    await asyncio.sleep(0.2)
    check("  and the wand connects the next time it is heard", a in relay.wands and relay.wands[a].connected)
    check("  and its battery is passed on", any(f["id"] == a and f["level"] == 77 for f in app.of("battery")))

    # 2. A connect that comes good after the deadline must not leave two links to one wand.
    b = "AA:00:00:00:00:02"
    MODES[b] = "late"
    await relay.on_detection(*advert(b))
    await asyncio.sleep(0.7)
    check("a slow connect is given up at the deadline", b not in relay.wands)
    MODES[b] = "ok"
    await relay.on_detection(*advert(b))
    await asyncio.sleep(1.0)
    late, good = [c for c in made if c.address == b]
    check("  the late one does get through in the end", late.notifying is not None)
    check("  and hangs up when it does", late.disconnected)
    check("  the new one has the wand", relay.wands[b].connected and not good.disconnected)
    before = len(app.of("notify"))
    late.notifying(None, bytearray([0x10, 0x01]))
    good.notifying(None, bytearray([0x10, 0x03]))
    heard = app.of("notify")[before:]
    check("  and only the new one's packets reach the apps", [f["hex"] for f in heard] == ["1003"])

    # 3. A wand that announces itself and never answers (flat, or charging).
    c = "AA:00:00:00:00:03"
    MODES[c] = "refuses"
    for _ in range(relay.NOT_ANSWERING + 3):
        await relay.on_detection(*advert(c))
        await asyncio.sleep(0.05)
    notes = [f for f in app.of("status") if f.get("id") == c]
    check("a wand that never answers is reported once, not at every try", len(notes) == 1)
    check("  as a passing note the installed app knows how to show", notes and notes[0]["code"] == "wake-wand")
    check("  and stops being announced as found", len([f for f in app.of("found") if f["id"] == c]) == relay.NOT_ANSWERING)
    check("  but is still tried at every advert", len([x for x in made if x.address == c]) == relay.NOT_ANSWERING + 3)
    MODES[c] = "ok"
    await relay.on_detection(*advert(c))
    await asyncio.sleep(0.2)
    check("  and joins as soon as it does answer", relay.wands[c].connected and c not in relay.failures)

    # 4. A write the wand never acknowledges must not hold up the others.
    d = "AA:00:00:00:00:04"
    MODES[d] = "write-hangs"
    await relay.on_detection(*advert(d))
    await asyncio.sleep(0.2)
    check("(the wand for the write test is connected)", relay.wands[d].connected)
    began = asyncio.get_event_loop().time()
    await relay.wands[d].write(bytes([0x31]))
    took = asyncio.get_event_loop().time() - began
    check("a write that is never acknowledged is given up (%.1f s)" % took, 0.3 < took < 1.5)

    # 5. The watchdog's backstop, should a deadline ever fail.
    e = "AA:00:00:00:00:05"
    stuck = relay.WandLink(advert(e)[0], "MCW-STUCK")
    stuck.connecting = True
    stuck.began -= relay.CONNECT_SECONDS + 60
    relay.wands[e] = stuck
    stuck._failed("the attempt never finished")
    check("an attempt stuck past its deadline can be thrown out", e not in relay.wands)

    for link in list(relay.wands.values()):
        await link.close()
    print("\n%s" % ("all passed" if not check.failed else "%d FAILED" % check.failed))
    return check.failed


if __name__ == "__main__":
    import logging
    logging.basicConfig(level=logging.CRITICAL)
    sys.exit(1 if asyncio.run(main()) else 0)
