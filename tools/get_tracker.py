#!/usr/bin/env python3
"""Fetch what AR mode needs to find people in the camera's picture, and put it where the build looks.

Two downloads from Google's MediaPipe project (Apache-2.0), both checked
against known SHA-256 sums:

  tasks-vision-1.5.0.tgz (19 MB)      the library, from the npm registry
  pose_landmarker_lite.task (6 MB)    the model that finds a person's joints

They are too big for this repository, so they are not in it. Without them the
app builds and runs as before; it just has no AR mode.

The library runs on the device, but as published it also reports its own usage
to Google about once a minute (which task ran, how long it took, on what sort
of device; not the picture). That part is taken out on the way in: see
quieten() below.

usage: get_tracker.py [--from DIR]    DIR already holds the two files (no download)
(standard library only)
"""
import hashlib
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "app/src/camera/assets/www/vendor/mediapipe"
LIBRARY, MODEL = "tasks-vision-1.5.0.tgz", "pose_landmarker_lite.task"
FILES = {
    LIBRARY: ("https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.5.0.tgz",
              "a7c5ae711487d0d68b30d8d725d8fd468f89b3573a80d37d22879cab57db1350"),
    MODEL: ("https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
            "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a"),
}
# What the app uses from the library.
WANTED = {"vision_bundle.mjs", "vision_wasm_internal.js", "vision_wasm_internal.wasm", "LICENSE", "NOTICE"}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def quieten(bundle):
    """Take the usage reporting out of the library.

    Reports are queued and sent off by one function, to one address. The
    function is made to empty the queue and say it is done, and the address is
    replaced as well. Each must be there exactly once, or the file is refused
    rather than guessed at.
    """
    for old, new in [
        ('flush(t,e){if(this.error)e?.("net-send-failed")',
         'flush(t,e){this.j=[];t?.();return;if(this.error)e?.("net-send-failed")'),
        ("https://odml.pa.googleapis.com/v1/log", "about:blank#reporting-removed"),
    ]:
        if bundle.count(old) != 1:
            raise ValueError("the library's usage reporting is not where it is expected; not using it")
        bundle = bundle.replace(old, new)
    return bundle


def main():
    source = Path(sys.argv[2]) if len(sys.argv) == 3 and sys.argv[1] == "--from" else None
    if len(sys.argv) > 1 and source is None:
        sys.exit(__doc__)
    cache = ROOT / "build/tracker-downloads"
    cache.mkdir(parents=True, exist_ok=True)
    have = {}
    for name, (url, want) in FILES.items():
        path = next(source.rglob(name), None) if source else cache / name
        if path is None:
            sys.exit(f"{name} is not in {source}")
        if not path.is_file():
            print(f"downloading {name} ...")
            urllib.request.urlretrieve(url, path)
        got = sha256(path)
        if got != want:
            sys.exit(f"{path} is not the file expected (SHA-256 {got}, wanted {want}). Not used.")
        have[name] = path
    OUT.mkdir(parents=True, exist_ok=True)
    found = set()
    with tarfile.open(have[LIBRARY]) as tar:
        for member in tar.getmembers():
            base = Path(member.name).name
            if not member.isfile() or base not in WANTED or base in found:
                continue
            with tar.extractfile(member) as src:
                data = src.read()
            if base == "vision_bundle.mjs":
                data = quieten(data.decode("utf-8")).encode("utf-8")
            (OUT / base).write_bytes(data)
            found.add(base)
    if found != WANTED:
        sys.exit(f"missing from the library: {', '.join(sorted(WANTED - found))}")
    shutil.copyfile(have[MODEL], OUT / MODEL)
    print(f"tracker -> {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
