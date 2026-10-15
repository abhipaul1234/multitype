# wordfreq-en-25000 (Easy mode word list)

`wordfreq-en-25000-log.json` is used by KeyFury's Easy typing mode.

- **Source:** https://github.com/aparrish/wordfreq-en-25000 (Adam Parrish)
- **License:** Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0),
  https://creativecommons.org/licenses/by-sa/4.0/
- **Format:** JSON array of `[word, log10_frequency]` pairs, most frequent first.

## Changes made by KeyFury

The file itself is unmodified. At runtime (`src/components/typing/textSources.ts`) the list is
filtered to the most common purely alphabetic lowercase words (abbreviations, numerals,
contractions, web-corpus noise and a few explicit words are removed), and words are drawn with
weights derived from the frequency values. That derived selection is an adaptation of the data
and is shared under the same CC BY-SA 4.0 terms.
