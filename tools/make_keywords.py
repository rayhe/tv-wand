#!/usr/bin/env python3
"""Write the list of words the app listens for: app/src/speech/assets/kws/keywords.txt.

The keyword model (see get_speech.py) spells what it hears in word pieces from a
fixed list of 500, so every spell name has to be cut into those same pieces the
way the model's own tokeniser would. That tokeniser is a SentencePiece
"unigram" model (despite the file's name, bpe.model): every piece has a score,
and a word is cut the way that makes the scores add up highest. That is short
enough to do here, with nothing to install.

The model has never heard of "Wingardium Leviosa". It will spell such a word
the way an English speaker might write down what they heard ("WHEN GARDIUM
LEVIOSA"), so each spell is listed under its real spelling, under a few
guesses, and under the spellings the model itself came up with when it was
played the word: those are in spellings.txt, and they roughly doubled how
often a spell is recognised.

usage: make_keywords.py path/to/bpe.model     (standard library only)
"""
import re
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHAPES = ROOT / "app/src/main/assets/www/spell-shapes.js"
OUT = ROOT / "app/src/speech/assets/kws/keywords.txt"
SPELLINGS = Path(__file__).resolve().parent / "spellings.txt"

# Extra spellings by ear, for the spells children are taught first and the
# ones most often said. Everything else is listed under its own spelling.
BY_EAR = {
    "lumos": ["LOOMOS", "LOOMOSE", "LUMOSE", "LOO MOSS"],
    "protego": ["PROTAYGO", "PRO TAY GO", "PROTEGGO"],
    "impedimenta": ["IMPEDIMENTER"],
    "ventus": ["VENTIS", "VENTOUS"],
    "expelliarmus": ["EXPELIARMUS", "EXPEL E ARMUS", "EXPELLY ARMUS"],
    "stupefy": ["STUPIFY", "STEWPIFY"],
    "aguamenti": ["AGWAMENTY", "AQUAMENTI", "AGUA MENTY"],
    "accio": ["AKIO", "AXIO", "AKEYO", "ASSIO"],
    "reducto": ["REDUCTOE", "RE DUCTO"],
    "confringo": ["CONFRINGOE"],
    "wingardium_leviosa": ["WINGARDIUM LEVIOSAR", "WIN GUARDIUM LEVIOSA", "WINGARDIAM LEVIOSA", "LEVIOSA"],
    "incendio": ["INSENDIO", "IN SENDIO"],
    "ascendio": ["ASENDIO", "A SENDIO"],
    "alohomora": ["ALOHA MORA", "ALOHO MORA"],
    "expecto_patronum": ["EXPECTO PATRONUS", "EXPECTO PETRONUM"],
    "riddikulus": ["RIDICULOUS", "RIDICULUS"],
    "reparo": ["REPAIRO"],
    "revelio": ["REVEALIO"],
}

# Things to say that are not spells. Only phrases nobody says by accident:
# "go back" and "next one" were tried, and turned the card whenever somebody
# talked about anything else.
COMMANDS = {
    "wands_up": ["WANDS UP", "WAND UP"],
    "wands_ready": ["WANDS READY", "WAND READY"],
    "next_spell": ["NEXT SPELL"],
}

BOOST = 1.5  # how hard the search leans towards these words
THRESHOLD = 0.25  # how sure it must be; lower hears more, and mishears more
SHORT_THRESHOLD = 0.35  # for phrases of three pieces or fewer, which are easy to mishear


def pieces_of(model_path):
    """The model's word pieces and their scores, read straight from the SentencePiece file."""
    data = Path(model_path).read_bytes()

    def varint(i):
        value = shift = 0
        while True:
            b = data[i]
            i += 1
            value |= (b & 0x7F) << shift
            if not b & 0x80:
                return value, i
            shift += 7

    scores = {}
    i = 0
    while i < len(data):
        key, i = varint(i)
        field, kind = key >> 3, key & 7
        if kind == 2:
            size, i = varint(i)
            chunk, i = data[i:i + size], i + size
            if field != 1:  # 1 = one word piece
                continue
            j, piece, score = 0, None, 0.0
            while j < len(chunk):
                k = chunk[j]
                j += 1
                if k == 0x0A:  # the piece's text
                    n = chunk[j]
                    j += 1
                    piece = chunk[j:j + n].decode("utf-8")
                    j += n
                elif k == 0x15:  # its score
                    score = struct.unpack_from("<f", chunk, j)[0]
                    j += 4
                elif k & 7 == 0:  # some other number
                    while chunk[j] & 0x80:
                        j += 1
                    j += 1
                else:
                    break
            if piece is not None:
                scores[piece] = score
        elif kind == 0:
            _, i = varint(i)
        elif kind == 5:
            i += 4
        elif kind == 1:
            i += 8
        else:
            raise ValueError(f"unexpected field type {kind} in {model_path}")
    return scores


def encode(text, scores):
    """Cut text into the pieces whose scores add up highest (SentencePiece's unigram rule)."""
    s = "▁" + text.strip().upper().replace(" ", "▁")
    longest = max(len(p) for p in scores)
    best = [(0.0, None)] + [(float("-inf"), None)] * len(s)  # best[i]: (score, start of last piece) for s[:i]
    for end in range(1, len(s) + 1):
        for start in range(max(0, end - longest), end):
            piece = s[start:end]
            if piece in scores and best[start][0] + scores[piece] > best[end][0]:
                best[end] = (best[start][0] + scores[piece], start)
    if best[-1][1] is None:
        raise ValueError(f"{text!r} cannot be spelled with the model's pieces")
    pieces, end = [], len(s)
    while end:
        start = best[end][1]
        pieces.append(s[start:end])
        end = start
    return pieces[::-1]


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    scores = pieces_of(sys.argv[1])
    spells = dict(re.findall(r'^\s*(\w+): \{"name": "([^"]+)"', SHAPES.read_text(encoding="utf-8"), re.M))
    lines, seen = [], set()

    heard = {}
    for line in SPELLINGS.read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.startswith("#"):
            label, pieces = line.split("\t")
            if any(p not in scores for p in pieces.split()):
                raise ValueError(f"spellings.txt: {pieces!r} has pieces the model does not have")
            heard.setdefault(label, []).append(pieces)

    def add(label, spelling=None, pieces=None):
        tokens = pieces or " ".join(encode(spelling, scores))
        if tokens in seen:
            return
        seen.add(tokens)
        threshold = SHORT_THRESHOLD if len(tokens.split()) <= 3 else THRESHOLD
        lines.append(f"{tokens} :{BOOST} #{threshold} @{label.upper()}")

    labels = {key: [re.sub(r"^The ", "", name)] + BY_EAR.get(key, []) for key, name in spells.items()}
    labels.update(COMMANDS)
    unknown = set(heard) - set(labels)
    if unknown:
        raise ValueError(f"spellings.txt names things that are not spells or commands: {sorted(unknown)}")
    for label, spellings in labels.items():
        for spelling in spellings:
            add(label, spelling)
        for pieces in heard.get(label, []):
            add(label, pieces=pieces)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(lines)} ways of saying {len(spells)} spells and {len(COMMANDS)} commands -> {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
