#!/usr/bin/env python3
"""
build-scowl-dictionary.py
Builds the offline spelling dictionary used by Free Will mode from the official
English Speller Database (ESDB, formerly SCOWL): https://github.com/en-wl/wordlist

Reproduce:
  1. Download + extract the release source (tag rel-2026.02.25):
       https://github.com/en-wl/wordlist/archive/refs/tags/rel-2026.02.25.tar.gz
  2. Inside the extracted folder build the database (needs Python 3.7+, SQLite 3.33+):
       python -X utf8 combine.py create-db scowl.db
  3. From the Type_master folder run:
       python scripts/build-scowl-dictionary.py --scowl-dir <extracted folder>

Outputs (public/datasets/scowl-en-70/):
  words.txt        sorted, lowercase, one word per line, no duplicates
  meta.json        configuration, counts, source release, sha256 of words.txt
(COPYRIGHT-SCOWL.txt and README.md are maintained by hand next to them.)

Nothing here is needed at runtime; the app only loads words.txt.
"""
import argparse, hashlib, json, os, re, subprocess, sys

# ESDB word-list configuration (see README "Basic Usage" and "SIZE" / "VARIANT-LEVEL").
SIZE = 70                 # "large": found in most dictionaries; recommended upper bound for spell checking
SPELLINGS = "A,B,Z,C"     # American, British -ise, British -ize (Oxford), Canadian (Australian 'D' omitted)
VARIANT_LEVEL = 3         # 0-3: non-variants, equal forms, and disagreement-preferred forms; no 'common'/'variant' spellings
RELEASE = "rel-2026.02.25"

# Real two-letter English words (standard dictionary / Scrabble-core set). ESDB size 70 also holds
# initialisms, chemical symbols, etc. ("bb", "cd"), which must not validate as words.
TWO_LETTER = set("""ad ah am an as at aw ax be by do eh er ex go ha he hi ho id if in is it me my no
of oh ok on or ox pi so to uh um up us we ye yo""".split())
ONE_LETTER = set("a i o".split())
# Vowel-less tokens of up to 4 letters are almost always leftover abbreviations (ltd, gps, mrs, tsp ...);
# these genuine interjections/words are kept.
NO_VOWEL_OK = set("brr cwm hmm nth shh psst pssst zzz".split())
TOKEN = re.compile(r"^[a-z]+(?:'[a-z]+)*$")  # letters, internal apostrophes (hyphenated forms are validated per part at runtime)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scowl-dir", required=True, help="extracted ESDB source folder containing scowl.db")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "public", "datasets", "scowl-en-70"))
    a = ap.parse_args()

    cmd = [sys.executable, "-X", "utf8", "-m", "libscowl", "word-list", str(SIZE), SPELLINGS, str(VARIANT_LEVEL),
           "--deaccent", "--wo-poses=abbr"]
    raw = subprocess.run(cmd, cwd=a.scowl_dir, capture_output=True, check=True, encoding="utf8").stdout.split("\n")
    raw = [w for w in raw if w]

    lower_entries = {w for w in raw if w == w.lower()}
    kept, dropped = set(), {"initialism": 0, "short": 0, "shape": 0}
    for w in raw:
        lw = w.lower()
        if len(w) > 1 and w == w.upper() and lw not in lower_entries:
            dropped["initialism"] += 1          # NASA, ICAO, CT's ... (only when no ordinary lowercase entry exists)
            continue
        if not TOKEN.match(lw):
            dropped["shape"] += 1
            continue
        base = lw.split("'")[0]
        if len(lw) == 1 and lw not in ONE_LETTER or len(lw) == 2 and lw not in TWO_LETTER:
            dropped["short"] += 1
            continue
        if len(base) == 1 and base not in ONE_LETTER and "'" in lw:  # "b's", "x's" ...
            dropped["short"] += 1
            continue
        if len(base) <= 4 and not re.search(r"[aeiouy]", base) and base not in NO_VOWEL_OK:
            dropped["short"] += 1
            continue
        kept.add(lw)

    words = sorted(kept)
    out = os.path.abspath(a.out)
    os.makedirs(out, exist_ok=True)
    body = "\n".join(words) + "\n"
    with open(os.path.join(out, "words.txt"), "w", encoding="utf8", newline="\n") as f:
        f.write(body)
    meta = {
        "source": "English Speller Database (SCOWL) https://github.com/en-wl/wordlist",
        "release": RELEASE,
        "esdbSize": SIZE, "spellings": SPELLINGS.split(","), "variantLevel": VARIANT_LEVEL,
        "options": ["--deaccent", "--wo-poses=abbr"],
        "rawEntries": len(raw), "words": len(words), "dropped": dropped,
        "bytes": len(body.encode("utf8")),
        "sha256": hashlib.sha256(body.encode("utf8")).hexdigest(),
    }
    with open(os.path.join(out, "meta.json"), "w", encoding="utf8") as f:
        json.dump(meta, f, indent=2)
        f.write("\n")
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
