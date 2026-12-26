#!/usr/bin/env python3
"""Record the circle's voices with a speech model (VoxCPM2).

The app speaks a fixed set of lines, so they are made once, here, and shipped
as short sound files: `app/src/main/assets/www/voices/<voice>/<id>.ogg` plus
`manifest.json`, which the page reads to find the recording of a line
(www/voice.js). A line with no recording is spoken by the device's own
text-to-speech, so the app works without any of this.

The voices are invented: each is described in words, the model speaks one
sample sentence in a voice of that description, and that sample is then the
reference every line of that character is spoken from. Nobody real is copied.

    python tools/make_voices.py lines                       # what is said, and by whom
    python tools/make_voices.py design --model DIR --work DIR [voice ...]
    python tools/make_voices.py speak  --model DIR --work DIR [--shard 0/3]
    python tools/make_voices.py export --work DIR --to DIR  # 16 kHz copies, to test by ear or by machine
    python tools/make_voices.py pack   --work DIR           # trim, level, encode, write the manifest

`lines` needs nothing. `export` and `pack` need numpy and soundfile. `design`
and `speak` need the `voxcpm` package and its model (openbmb/VoxCPM2, 5 GB);
on a processor alone a second of speech takes five to ten seconds to make, and
several `speak --shard i/n` can run side by side. `--work` is a folder for the
raw takes; it is not part of the app. Run `speak` again to fill in whatever is
missing; `--redo` makes named takes again with another seed.

The lines themselves are read from the page's sources, so a change to a
lesson's words is picked up here; `window.wandCircle.voiceCheck()` in the page
lists any line that still has no recording.
"""

import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WWW = ROOT / "app/src/main/assets/www"
OUT = WWW / "voices"
KEPT = ROOT / "tools/voice-refs"  # each voice's reference, so a new line can be spoken in the same voice

# Who is in the cast. `about` is all the model is told about the voice, and
# `sample` is what it says in that voice to fix it. The model leans towards
# high, excitable voices: a "deep old wizard" described with exclamation marks
# came out at a woman's pitch. Saying "low" outright and keeping the samples
# calm brought each voice to where its description puts it. `seed` picks the
# take whose measured pitch suited the character best, out of three or four.
VOICES = {
    "teacher": {
        "about": "A mature woman in her fifties with a low, warm, calm alto voice, gentle and reassuring, "
                 "speaking slowly and clearly, like a kind teacher reading a bedtime story",
        "sample": "Hello, my dears. Hold your wand gently, take a slow breath, and we will make some magic together.",
        "seed": 4,
    },
    "herald": {
        "about": "An elderly man with a very deep, low bass voice, warm and jolly, like a kindly grandfather",
        "sample": "Well done indeed. That was a splendid piece of magic, my young friend. Splendid.",
        "seed": 3,
    },
    "witch1": {
        "about": "A cheerful young woman with a bright, clear, friendly voice, speaking distinctly",
        "sample": "Watch this. I am going to cast the biggest, brightest spell you have ever seen.",
        "seed": 2,
    },
    "witch2": {
        "about": "A grown woman with a deep, rich, low contralto voice, bold and dramatic like a stage actress",
        "sample": "Stand back, everyone. This spell is mine, and it is going to be magnificent.",
        "seed": 3,
    },
    "witch3": {
        "about": "A lively old woman with a crackly, spirited voice, like a storybook witch, speaking clearly",
        "sample": "It is my turn now. I know this one, I really do. Here it comes, ready or not.",
        "seed": 2,
    },
    "wizard1": {
        "about": "A young man with a clear, warm, medium-low voice, friendly and energetic",
        "sample": "Watch this. I am going to cast the biggest, brightest spell you have ever seen.",
        "seed": 3,
    },
    "wizard2": {
        "about": "An old man with a very low, rough, gravelly bass voice, slow and grand",
        "sample": "Stand back, everyone. This spell is mine, and it is going to be magnificent.",
        "seed": 2,
    },
}
# Which voices a witch or a wizard in the circle can be given (app.js casterVoice).
CASTERS = {"witch": ["witch1", "witch2", "witch3"], "wizard": ["wizard1", "wizard2"]}

# Spell names the model reads wrongly as written, and what to write instead.
# Only the model sees these; the line is still filed under its real words.
SAY_AS = {}

RATE = 48000  # what the model produces, and what the recordings are kept at


def key_of(text):
    """What a line is filed under. Must match keyOf() in www/voice.js."""
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def id_of(voice, text):
    return hashlib.sha1(f"{voice}|{key_of(text)}".encode()).hexdigest()[:10]


def quoted(block):
    """The string literals in a piece of JavaScript ('…' only, as the sources use)."""
    return [s.replace("\\'", "'") for s in re.findall(r"'((?:[^'\\]|\\.)*)'", block)]


def spoken_lines():
    """Every (voice, text) the app can say. Must match spokenLines() in www/app.js."""
    shapes = dict(re.findall(r'^\s*(\w+): \{"name": "([^"]+)"', (WWW / "spell-shapes.js").read_text(encoding="utf-8"), re.M))
    lessons_js = (WWW / "lessons.js").read_text(encoding="utf-8")
    app_js = (WWW / "app.js").read_text(encoding="utf-8")
    voice_js = (WWW / "voice.js").read_text(encoding="utf-8")
    avatar_js = (WWW / "avatar.js").read_text(encoding="utf-8")

    lessons = [(k, say) for k, say in re.findall(r"\{ key: '(\w+)', how: '[^']*', say: '((?:[^'\\]|\\.)*)' \}", lessons_js) if k in shapes]
    tips = re.findall(r"^\s*\w+: \{ show: '[^']*', say: '((?:[^'\\]|\\.)*)' \},", lessons_js, re.M)
    cheers = quoted(re.search(r"const CHEERS = \[(.*?)\];", app_js, re.S).group(1))
    fixed = quoted(re.search(r"export const LINES = \{(.*?)\};", voice_js, re.S).group(1))
    names = quoted(re.search(r"export const WITCH_NAMES = \[(.*?)\];", avatar_js, re.S).group(1)) \
        + quoted(re.search(r"export const WIZARD_NAMES = \[(.*?)\];", avatar_js, re.S).group(1))
    if not (lessons and tips and cheers and fixed and len(names) > 8 and len(shapes) > 8):
        sys.exit("could not read the lines out of the page's sources; has their layout changed?")

    lines = []
    for k, say in lessons:
        lines.append(("teacher", f"Now try {shapes[k]}. {say}"))
        lines.append(("teacher", say))
    lines += [("teacher", f"{name}.") for name in shapes.values()]
    lines += [("teacher", line) for line in fixed + tips]
    lines += [("herald", cheer) for cheer in cheers]
    for name in names:
        lines += [("herald", f"Welcome, {name}!"), ("herald", f"Hello, {name}!")]
    for voices in CASTERS.values():
        for voice in voices:
            lines += [(voice, f"{name}!") for name in shapes.values()]

    seen, unique = set(), []
    for voice, text in lines:
        if (voice, key_of(text)) not in seen:
            seen.add((voice, key_of(text)))
            unique.append((voice, text))
    return unique


def text_for_model(text):
    for word, instead in SAY_AS.items():
        text = re.sub(rf"\b{re.escape(word)}\b", instead, text)
    return text


def expected_seconds(text):
    """Roughly how long a line should take to say, and the range that is believable."""
    letters = len(re.sub(r"[^A-Za-z]", "", text))
    pauses = len(re.findall(r"[.,!?]", text[:-1]))
    guess = 0.25 + 0.072 * letters + 0.22 * pauses
    return guess, 0.3 + 0.038 * letters, 0.9 + 0.15 * letters + 0.5 * pauses


# ---------- Sound ----------

def trimmed(wav, lead=0.02, tail=0.09):
    """Cut the silence off both ends, keeping a breath of it, and fade the edges."""
    import numpy as np

    wav = np.asarray(wav, dtype=np.float32)
    frame = RATE // 100
    n = len(wav) // frame
    if n < 5:
        return wav
    level = np.sqrt((wav[: n * frame].reshape(n, frame) ** 2).mean(axis=1))
    loud = np.nonzero(level > max(level.max() * 0.03, 1e-4))[0]
    if not len(loud):
        return wav
    a = max(0, int(loud[0] * frame - lead * RATE))
    b = min(len(wav), int((loud[-1] + 1) * frame + tail * RATE))
    cut = wav[a:b].copy()
    fade_in, fade_out = min(len(cut) // 4, RATE // 200), min(len(cut) // 4, RATE // 25)
    cut[:fade_in] *= np.linspace(0, 1, fade_in, dtype=np.float32)
    cut[-fade_out:] *= np.linspace(1, 0, fade_out, dtype=np.float32)
    return cut


def levelled(wav, target=0.11, ceiling=0.89):
    """The same loudness for everybody: by the loud parts' average, kept under a ceiling."""
    import numpy as np

    frame = RATE // 50
    n = max(1, len(wav) // frame)
    level = np.sqrt((wav[: n * frame].reshape(n, -1) ** 2).mean(axis=1)) if len(wav) >= frame else np.array([np.sqrt((wav ** 2).mean())])
    voiced = level[level > level.max() * 0.25]
    rms = float(np.sqrt((voiced ** 2).mean())) if len(voiced) else 0.0
    peak = float(np.abs(wav).max())
    if rms <= 0 or peak <= 0:
        return wav
    return wav * min(target / rms, ceiling / peak)


def to_16k(wav):
    """48 kHz to 16 kHz, for speech recognisers: low-pass, then every third sample."""
    import numpy as np

    taps = 97
    t = np.arange(taps) - (taps - 1) / 2
    fir = np.sinc(t / 3.2) / 3.2 * np.hamming(taps)
    fir /= fir.sum()
    return np.convolve(wav, fir, mode="same")[::3].astype(np.float32)


# ---------- The model ----------

class Speaker:
    def __init__(self, model_dir, threads):
        os.environ.setdefault("TQDM_DISABLE", "1")
        import warnings

        warnings.filterwarnings("ignore")
        import torch
        from voxcpm import VoxCPM

        if threads:
            torch.set_num_threads(threads)
        self.torch = torch
        # No denoiser (the references are the model's own clean speech) and no
        # compiling (it needs a C++ toolchain, and buys little on a processor).
        self.tts = VoxCPM(voxcpm_model_path=str(model_dir), zipenhancer_model_path=None, enable_denoiser=False, optimize=False).tts_model
        self.caches = {}

    def say(self, text, seed, reference=None, steps=10, cfg=2.0):
        import numpy as np

        cache = None
        if reference is not None:
            if reference not in self.caches:
                self.caches[reference] = self.tts.build_prompt_cache(reference_wav_path=str(reference))
            cache = self.caches[reference]
        self.torch.manual_seed(seed)
        with self.torch.inference_mode():
            wav, _, _ = self.tts.generate_with_prompt_cache(
                target_text=re.sub(r"\s+", " ", text), prompt_cache=cache,
                inference_timesteps=steps, cfg_value=cfg, retry_badcase=True)
        return np.asarray(wav.squeeze(0).float().cpu().numpy(), dtype=np.float32)


def design(args):
    import soundfile as sf

    names = args.voices or list(VOICES)
    ref = Path(args.work) / "ref"
    ref.mkdir(parents=True, exist_ok=True)
    speaker = Speaker(args.model, args.threads)
    for name in names:
        voice = VOICES[name]
        t = time.time()
        wav = speaker.say(f"({voice['about']}){voice['sample']}", seed=args.seed or voice["seed"], steps=args.steps)
        sf.write(ref / f"{name}.wav", trimmed(wav, lead=0.05, tail=0.15), RATE)
        print(f"{name}: {len(wav) / RATE:.1f}s in {time.time() - t:.0f}s", flush=True)


def speak(args):
    import soundfile as sf

    work = Path(args.work)
    shard, shards = (int(x) for x in args.shard.split("/"))
    redo = set(filter(None, args.redo.split(",")))
    todo = [(v, t) for i, (v, t) in enumerate(spoken_lines()) if i % shards == shard]
    if args.only:
        todo = [(v, t) for v, t in todo if v in args.only.split(",")]
    todo = [(v, t) for v, t in todo if id_of(v, t) in redo or (not redo and not (work / "raw" / v / f"{id_of(v, t)}.wav").exists())]
    print(f"{len(todo)} lines to speak", flush=True)
    if not todo:
        return
    speaker = Speaker(args.model, args.threads)
    log = (work / f"speak-{shard}.jsonl").open("a", encoding="utf-8")
    began = time.time()
    for n, (voice, text) in enumerate(todo, 1):
        reference = work / "ref" / f"{voice}.wav"
        if not reference.exists():
            kept = KEPT / f"{voice}.flac"
            if not kept.exists():
                sys.exit(f"no reference for {voice}: run design first")
            # The voice the app already speaks in, as kept in the repository.
            import soundfile as sf
            wav, rate = sf.read(kept, dtype="float32")
            reference.parent.mkdir(parents=True, exist_ok=True)
            sf.write(reference, wav, rate, subtype="PCM_16")
        guess, low, high = expected_seconds(text)
        base = int(id_of(voice, text), 16) % 100000 + 7919 * args.attempt
        best = None
        for attempt in range(3):
            wav = trimmed(speaker.say(text_for_model(text), seed=base + attempt, reference=reference, steps=args.steps))
            secs = len(wav) / RATE
            if best is None or abs(secs - guess) < abs(best[1] - guess):
                best = (wav, secs, attempt)
            if low <= secs <= high:
                break
        wav, secs, attempt = best
        out = work / "raw" / voice
        out.mkdir(parents=True, exist_ok=True)
        sf.write(out / f"{id_of(voice, text)}.wav", wav, RATE)
        log.write(json.dumps({"voice": voice, "text": text, "id": id_of(voice, text), "seconds": round(secs, 2),
                              "seed": base + attempt, "believable": low <= secs <= high}) + "\n")
        log.flush()
        if n % 10 == 0 or n == len(todo):
            print(f"{n}/{len(todo)} in {time.time() - began:.0f}s", flush=True)


def export(args):
    import numpy as np
    import soundfile as sf

    work, to = Path(args.work), Path(args.to)
    to.mkdir(parents=True, exist_ok=True)
    rows = []
    for voice, text in spoken_lines():
        raw = work / "raw" / voice / f"{id_of(voice, text)}.wav"
        if not raw.exists():
            continue
        wav, rate = sf.read(raw, dtype="float32")
        assert rate == RATE
        name = f"{voice}-{id_of(voice, text)}.wav"
        # The model's sound starts on the first phoneme with no silence before
        # it. A person does not mind; a recogniser misses the first syllable
        # ("Hooray" comes out as "ray"), so give it the run-in it expects.
        quiet = np.zeros(8000, dtype=np.float32)
        sf.write(to / name, np.concatenate([quiet, to_16k(levelled(wav)), quiet, quiet]), 16000, subtype="PCM_16")
        rows.append(f"{name}\t{voice}\t{text}")
    (to / "expect.tsv").write_text("\n".join(rows) + "\n", encoding="utf-8")
    print(f"{len(rows)} recordings -> {to}")


def pack(args):
    import soundfile as sf

    work = Path(args.work)
    manifest = {
        "about": "Recorded lines for the circle's voices, made by tools/make_voices.py. voices: voice -> line -> [file, milliseconds].",
        "casters": CASTERS,
        "voices": {},
    }
    wanted, missing, size, fresh = set(), [], 0, 0
    for voice, text in spoken_lines():
        ident = id_of(voice, text)
        raw = work / "raw" / voice / f"{ident}.wav"
        if not raw.exists():
            missing.append((voice, text))
            continue
        wav, rate = sf.read(raw, dtype="float32")
        assert rate == RATE
        wav = levelled(trimmed(wav))
        out = OUT / voice / f"{ident}.ogg"
        out.parent.mkdir(parents=True, exist_ok=True)
        # A take that has not changed keeps its file: the encoder never writes the same bytes twice,
        # and 498 files that differ only in that would bury the real change.
        if args.all or not out.exists() or out.stat().st_mtime < raw.stat().st_mtime:
            # Opus at 48 kHz: about 4 kB for a second of speech at this setting.
            sf.write(out, wav, RATE, format="OGG", subtype="OPUS", compression_level=args.level)
            fresh += 1
        size += out.stat().st_size
        wanted.add(out)
        manifest["voices"].setdefault(voice, {})[key_of(text)] = [ident, round(len(wav) * 1000 / RATE)]
    for old in OUT.glob("*/*.ogg"):
        if old not in wanted:
            old.unlink()
    # Keep the references the takes were spoken from: without them the voices cannot be made again.
    KEPT.mkdir(parents=True, exist_ok=True)
    for voice in manifest["voices"]:
        reference = work / "ref" / f"{voice}.wav"
        if reference.exists():
            wav, rate = sf.read(reference, dtype="int16")
            sf.write(KEPT / f"{voice}.flac", wav, rate, format="FLAC", subtype="PCM_16")
    (OUT / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(wanted)} recordings ({fresh} new), {size / 1e6:.1f} MB -> {OUT}")
    if missing:
        print(f"{len(missing)} lines have no recording yet (the device's own voice will say them), e.g. {missing[:3]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="what", required=True)
    sub.add_parser("lines")
    for name in ("design", "speak"):
        p = sub.add_parser(name)
        p.add_argument("--model", required=True, help="folder holding the VoxCPM2 model")
        p.add_argument("--work", required=True, help="folder for references and raw takes")
        p.add_argument("--threads", type=int, default=0)
        p.add_argument("--steps", type=int, default=10, help="the model's refinement steps per piece of sound")
    sub.choices["design"].add_argument("voices", nargs="*")
    sub.choices["design"].add_argument("--seed", type=int, default=0, help="try another take of a voice")
    sub.choices["speak"].add_argument("--shard", default="0/1", help="i/n: take every n-th line, starting at the i-th")
    sub.choices["speak"].add_argument("--only", default="", help="voices to speak, comma-separated")
    sub.choices["speak"].add_argument("--redo", default="", help="ids to speak again, comma-separated")
    sub.choices["speak"].add_argument("--attempt", type=int, default=0, help="with --redo: a different number gives a different take")
    p = sub.add_parser("export")
    p.add_argument("--work", required=True)
    p.add_argument("--to", required=True)
    p = sub.add_parser("pack")
    p.add_argument("--work", required=True)
    p.add_argument("--level", type=float, default=0.9, help="Opus compression, 0 (largest) to 1 (smallest)")
    p.add_argument("--all", action="store_true", help="encode every take again, not only the new ones")
    args = ap.parse_args()

    if args.what == "lines":
        lines = spoken_lines()
        for voice in VOICES:
            mine = [t for v, t in lines if v == voice]
            print(f"{voice:8s} {len(mine):4d} lines, about {sum(expected_seconds(t)[0] for t in mine) / 60:.1f} min   e.g. {mine[0]!r}")
        print(f"{len(lines)} lines in all")
    else:
        {"design": design, "speak": speak, "export": export, "pack": pack}[args.what](args)


if __name__ == "__main__":
    main()
