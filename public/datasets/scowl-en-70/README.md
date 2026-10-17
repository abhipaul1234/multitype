# scowl-en-70 — offline English dictionary (Free Will mode)

`words.txt` is the spelling dictionary used to decide whether a typed word is a recognised English word.
It is loaded once by the browser from this static file; there are no runtime API calls.

## Source

- **English Speller Database (ESDB, formerly SCOWL and Friends)** by Kevin Atkinson, https://github.com/en-wl/wordlist
- Release **rel-2026.02.25** (source tarball of that tag; database built locally with the project's `combine.py`).
- Documentation consulted: the project `README.md` (branch `v2`): sizes, spellings, variant levels, word filter.

## Licence

ESDB is distributed under an MIT-like permissive licence (use, copy, modify, distribute and sell, provided the copyright
notice is kept). The full notice is in `COPYRIGHT-SCOWL.txt` in this folder and must stay with `words.txt`.
It is derived from public-domain sources (12dicts, ENABLE2K and others) plus COCA-derived frequency data; the notice explains this.
Two extra notices exist but do **not** apply here: the Australian ("AU"/`D`) notice, because no Australian-region words are
requested, and the UKACD notice, because that only applies to generated lists larger than size 80 (this is size 70).

## Configuration

| Setting | Value | Why |
|---|---|---|
| ESDB size | **70** ("large") | The documentation recommends 60 for spell checking and describes 70 as a reasonable larger list. 80+ contains obscure Scrabble words and is "not reasonable for spell checking". |
| Spellings | **A, B, Z, C** | American, British *-ise*, British *-ize*/Oxford, Canadian. Both `colour`/`color` and `organise`/`organize` are accepted. Australian (`D`) is not requested. |
| Variant level | **3** | Includes non-variants, equal forms and "disagreement" forms; excludes "common variant", "variant", "acceptable", archaic, uncommon and invalid-misspelling levels (4-9). `thier`, `teh`, `recieve` are therefore not accepted. |
| Options | `--deaccent --wo-poses=abbr` | Plain ASCII letters; abbreviations removed. ESDB's default word filter also keeps only letters with internal apostrophes. |
| Inflections | included | ESDB expands plurals, verb forms, comparatives and possessives (`walked`, `happier`, `cats`, `niece's`). |

Command used: `python -X utf8 -m libscowl word-list 70 A,B,Z,C 3 --deaccent --wo-poses=abbr`

## Post-processing (`scripts/build-scowl-dictionary.py`)

171,554 raw entries become **166,930 words** (1.65 MB, about 0.44 MB gzipped).

- Lower-cased and de-duplicated, so lookup is case-insensitive (`Computer` equals `computer`).
- Dropped 680 all-caps initialisms that have no ordinary lowercase entry (NASA, ICAO...).
- Dropped one- and two-letter tokens that are not real words (kept: `a i o` and 42 real two-letter words) and
  vowel-less tokens of four letters or fewer that are leftover abbreviations (`ltd`, `gps`, `mrs`; kept `brr hmm shh zzz` etc.). 597 entries.
- Nothing else was pruned. Offensive words are **not** removed because this is a spelling check, not a text generator.

`meta.json` records the counts and the SHA-256 of `words.txt`.

## Format

UTF-8, `\n`-separated, sorted, lowercase. Apostrophes are kept (`don't`, `it's`). Hyphenated words are not stored;
the app should validate each hyphen-separated part.

## Known limitations

- Proper nouns appear only when ESDB lists them as ordinary words (`paris` yes, most surnames no), always lowercase.
- Valid-but-uncommon words appear only up to size 70; very rare words, new slang and brand names may be rejected. `ok` is
  not in the list (`okay` is); `gonna`, `wanna`, `ain't` are.
- Word-level only: real-word errors (`form` for `from`) are valid by design.
- ESDB itself says size 70 may contain a few errors.
- Possessives of arbitrary nouns are only present when ESDB generated them.

## Rebuild

See the header of `scripts/build-scowl-dictionary.py`.
