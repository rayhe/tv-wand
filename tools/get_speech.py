#!/usr/bin/env python3
"""Fetch what the app needs to hear spell words, and put it where the build looks.

Two downloads from the sherpa-onnx project's GitHub releases (Apache-2.0), both
checked against known SHA-256 sums:

  sherpa-onnx-2.0.4.aar (58 MB)     the speech library for Android
  sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01-mobile.tar.bz2 (16 MB)
                                    a small English keyword-spotting model

They are too big for this repository, so they are not in it. Without them the
app builds and runs as before; it just does not listen.

The model's encoder is repaired on the way in: see repair() below.

usage: get_speech.py [--from DIR]    DIR already holds the two files (no download)
(standard library only)
"""
import hashlib
import re
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIBS = ROOT / "app/libs"
KWS = ROOT / "app/src/speech/assets/kws"
BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
MODEL = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01-mobile"
FILES = {
    "sherpa-onnx-2.0.4.aar": (f"{BASE}/v2.0.4/sherpa-onnx-2.0.4.aar",
                              "1a0408dd0b315e20c2f7a340476c56e5581e923f44e0dc38e9f7750640905efc"),
    f"{MODEL}.tar.bz2": (f"{BASE}/kws-models/{MODEL}.tar.bz2",
                         "2e6ac2577310bfa2f4b6b5fab0478b868c9d0b2cb2c51b3e13b50581b588864d"),
}
# What the app uses from the model, and what it is called in the app.
WANTED = {
    "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "encoder.int8.onnx",
    "decoder-epoch-12-avg-2-chunk-16-left-64.onnx": "decoder.onnx",
    "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "joiner.int8.onnx",
    "tokens.txt": "tokens.txt",
    "bpe.model": None,  # only for tools/make_keywords.py; kept beside this script's downloads
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


# ---------- Just enough protobuf to mend an ONNX file ----------

def _varint(b, i):
    value = shift = 0
    while True:
        c = b[i]
        i += 1
        value |= (c & 0x7F) << shift
        if not c & 0x80:
            return value, i
        shift += 7


def _fields(b):
    """Each field of a message: (number, value or None, its bytes exactly as they are)."""
    i = 0
    while i < len(b):
        start = i
        key, i = _varint(b, i)
        kind, value = key & 7, None
        if kind == 0:
            _, i = _varint(b, i)
        elif kind == 2:
            n, i = _varint(b, i)
            value, i = b[i:i + n], i + n
        elif kind == 5:
            i += 4
        elif kind == 1:
            i += 8
        else:
            raise ValueError(f"unexpected protobuf field type {kind}")
        yield key >> 3, value, b[start:i]


def _field(number, payload):
    out, n = bytearray([number << 3 | 2]), len(payload)
    while True:
        out.append(n & 0x7F | (0x80 if n > 0x7F else 0))
        n >>= 7
        if not n:
            return bytes(out) + payload


def repair(model):
    """Mend the encoder of the "-mobile" keyword model, which cannot run as published.

    This model works on a fixed 16 frames at a time. Each of its six
    "downsample" steps is meant to pad those frames up to a multiple of 2, 4 or
    8 by repeating the last frame, then fold them into groups. Sixteen needs no
    padding, but in this fixed-size copy the padding has been left as "always
    add the last frame once more": 17 frames, which will not fold into 8 pairs,
    and the speech runtime stops with "the input tensor cannot be reshaped".

    So: in each downsample step, take the extra frame back out of the Concat
    that adds it. The check is strict; anything that is not exactly that
    pattern is refused rather than guessed at.
    """
    parts = list(_fields(model))
    graphs = [i for i, (number, _, _) in enumerate(parts) if number == 7]
    if len(graphs) != 1:
        raise ValueError("not an ONNX model with one graph")
    nodes = list(_fields(parts[graphs[0]][1]))

    def read(node):
        inputs, outputs, name, op = [], [], "", ""
        for number, value, _ in _fields(node):
            if number == 1:
                inputs.append(value.decode())
            elif number == 2:
                outputs.append(value.decode())
            elif number == 3:
                name = value.decode()
            elif number == 4:
                op = value.decode()
        return inputs, outputs, name, op

    made_by = {}
    for number, value, _ in nodes:
        if number == 1:
            inputs, outputs, name, op = read(value)
            for o in outputs:
                made_by[o] = (inputs, op)
    mended, out = 0, []
    for number, value, raw in nodes:
        if number == 1:
            inputs, outputs, name, op = read(value)
            if op == "Concat" and re.fullmatch(r"/downsample(_\d+|_output)?/Concat_1", name):
                extra_inputs, extra_op = made_by.get(inputs[1], ([], "")) if len(inputs) == 2 else ([], "")
                if extra_op != "Slice" or extra_inputs[:1] != inputs[:1]:
                    raise ValueError(f"{name} is not the padding step expected; leaving the model alone")
                seen, kept = 0, []
                for n2, v2, raw2 in _fields(value):
                    if n2 == 1:
                        seen += 1
                        if seen == 2:
                            continue  # the frame too many
                    kept.append(raw2)
                raw = _field(1, b"".join(kept))
                mended += 1
        out.append(raw)
    if mended != 6:
        raise ValueError(f"expected 6 downsample steps to mend, found {mended}; leaving the model alone")
    parts[graphs[0]] = (7, None, _field(7, b"".join(out)))
    return b"".join(raw for _, _, raw in parts)


def main():
    source = Path(sys.argv[2]) if len(sys.argv) == 3 and sys.argv[1] == "--from" else None
    if len(sys.argv) > 1 and source is None:
        sys.exit(__doc__)
    cache = ROOT / "build/speech-downloads"
    cache.mkdir(parents=True, exist_ok=True)
    for name, (url, want) in FILES.items():
        found = next((p for p in ([source / name] if source else []) + list(source.rglob(name) if source else []) if p.is_file()), None)
        path = found or cache / name
        if not path.is_file():
            if source:
                sys.exit(f"{name} is not in {source}")
            print(f"downloading {name} ...")
            urllib.request.urlretrieve(url, path)
        got = sha256(path)
        if got != want:
            sys.exit(f"{path} is not the file expected (SHA-256 {got}, wanted {want}). Not used.")
        FILES[name] = path
    LIBS.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(FILES["sherpa-onnx-2.0.4.aar"], LIBS / "sherpa-onnx-2.0.4.aar")
    KWS.mkdir(parents=True, exist_ok=True)
    with tarfile.open(FILES[f"{MODEL}.tar.bz2"]) as tar:
        for member in tar.getmembers():
            base = Path(member.name).name
            if not member.isfile() or base not in WANTED:
                continue
            target = (KWS / WANTED[base]) if WANTED[base] else cache / base
            with tar.extractfile(member) as src:
                data = src.read()
            if base.startswith("encoder"):
                data = repair(data)
            target.write_bytes(data)
    print(f"speech library -> {(LIBS / 'sherpa-onnx-2.0.4.aar').relative_to(ROOT)}")
    print(f"keyword model  -> {KWS.relative_to(ROOT)}")
    print("To change the words it listens for: python tools/make_keywords.py build/speech-downloads/bpe.model")


if __name__ == "__main__":
    main()
