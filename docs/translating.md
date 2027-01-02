# Translating for people who sign

People who sign can read the page and the emails in their own language. This guide is for everybody who wants to translate
or check a language. You need no programming, and you can do all of it on GitHub in the browser.

Polish (`pl`) and Romanian (`ro`) are there as **drafts**. A machine wrote them and nobody has confirmed them, so the service does
not use them for real signatures. Corrections are very welcome.

## What is translated

| File | What it has | Who has to check it |
| --- | --- | --- |
| `src/languages/pl.txt` | The pages for signing and for the finished files, the refusals and the emails | One person who grew up with the language |
| `src/languages/statements/pl.1.txt` | What people agree to when they sign, and the two notes above it | A translator, a second person who translates it back into English without seeing the original, and somebody with legal training who compares both |

Not translated: the document, its title, the message of the sender and the questions in the boxes, because those are the sender's
words. The certificate is in English and has the exact words that somebody agreed to. The office screens, the page for placing boxes
and the pages where senders and staff sign in are in English too: they are for people who send, not for people who sign.

## How a file looks

```
step.read_more
  English one: Read {count} more page
  English other: Read {count} more pages
  one: Przeczytaj jeszcze {count} stronę
  few: Przeczytaj jeszcze {count} strony
  many: Przeczytaj jeszcze {count} stron
```

- The first line is the name of the text. Leave it as it is.
- The lines with `English` have the words that the translation was made from. Copy them from `src/languages/en-GB.txt`, which also explains many of the texts.
- `text:` has the translation. A text that depends on a number has one line for each form that your language needs. The checks tell you which ones are missing.
- `{count}` and everything else in curly brackets is filled in later. Keep each one, and write it in the same way. They may stand in another order.
- Write whole sentences, as short as in English: buttons and the bar at the bottom have little room on a phone.
- Do not write web or email addresses, `<` or `>`.
- Speak to everybody politely, and do not assume whether the reader is a man or a woman.
- Say the same thing with the same word everywhere. "Sign document" in a sentence has to be the same as on the button.
- In a language that writes `1250,50`, write amounts like that. The page takes both.

When somebody changes an English text, its translation no longer fits. People then see the new English words until the
translation and its `English` line are corrected. The same happens with a text that is missing.

## The words that people agree to

The files in `src/languages/statements` are different. A statement never falls back to English piece by piece: if anything is
missing, the whole language stays off.

Once a file is confirmed, it is never changed again, because people have agreed to these words. To improve them, add a file with the next number,
for example `pl.2.txt`, and leave the old one. The confirmed one stays in use until the new one is confirmed too.

Use only letters and signs that the certificate can print. The checks refuse the others. Curly quotation marks are among them.

## Drafts and confirmed files

The second or third line of each file says its state:

```
state: draft, written by a machine, nobody has confirmed it
state: confirmed on 2027-03-01 by Anna Example, Jan Example
```

A statement also needs its fingerprint, so that no letter changes afterwards. Put 64 zeros there, run
`pnpm exec vitest run src/languages`, and the check says which fingerprint is right. Write it there and in the list in `src/languages/__tests__/statements.test.ts`:

```
state: confirmed on 2027-03-01 by Anna Example, Jan Example, Law Office Example, fingerprint 0000…
```

- Write a name only when that person agrees that it is public. A name on GitHub is enough.
- Never confirm what a machine has written without people who checked every line.
- No program can check whether a confirmation is true. Whoever merges the pull request has to ask the people who are named.
- Both files of a language have to be confirmed. Until then the operator can name the language in `SIGNING_LANGUAGES`, but the service writes a warning to its log and uses English.

## Look at your translation

Start the service [on your own computer](../README.md#running-it) with `SIGNING_LANGUAGES=pl` in `.env`. Only there, a draft can be used.
Every page then says that it is a draft. Look at the page for signing on a narrow screen too, and fill in something wrong on purpose.

## A new language

Add `src/languages/<code>.txt` and `src/languages/statements/<code>.1.txt`, where the code is the two or three letters of the language, for example
`uk` for Ukrainian. Begin the first one with `name:` and the name of the language in its own words. Only languages that are written from left to right, in Latin,
Greek or Cyrillic letters, can be used now. The certificate cannot print others yet.
