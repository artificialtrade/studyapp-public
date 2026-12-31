# Study App

A local maths workbook for reading PDFs, writing with a stylus and organising handwritten pages. The browser uses vanilla JavaScript modules, with a Python server for local storage. No build step or account is needed for the workbook.

## Try the workbook

1. Install Python 3.11 or later. From this directory run `python3 server.py`.
2. Open [the local workbook](http://127.0.0.1:18190/) on the same computer. The first launch provides a blank practice page.
3. Write on the page, switch pages and reload. The server stores your work in `data/`. Stop it with Ctrl+C.

To use a PDF you have permission to read, place it at `data/books/practice.pdf`, creating the folder first. Restart the server and reload the page. Back up the data directory before replacing a book: annotations use the book identifier and page number.

## Privacy and limits

This is a single-user, loopback-only app without a public authentication layer. Do not expose the server to the internet. Keep your own backups of `data/` and keep that folder out of Git. No course materials, chat history or personal study records ship with this edition.

External tutor and voice requests are disabled by default. The optional experimental integrations require explicit opt-in via `STUDYAPP_EXTERNAL=1`; the Gemini adapter reads `STUDYAPP_GEMINI_KEY` from the server environment. Never commit credentials. External features can transmit questions, page content, images or audio to providers and may incur charges. Provider availability and live voice are not covered by the local tests.

## Development

Run `python3 -m unittest discover -s tests` with Node.js available for JavaScript checks. The workspace test starts a disposable local server and does not use your saved notebooks.

- `src/ink.js` handles pen input, stroke rendering and background saves.
- `src/bookview.js` and `src/books.js` handle the PDF viewer and annotations.
- `src/notebooks.js` manages notebooks and pages.
- `server.py` serves the app and stores workbook state.

The bundled PDF.js files under `src/vendor/` retain the Mozilla Foundation notices. Their Apache 2.0 licence is included in [the vendor directory](src/vendor/Apache-2.0.txt).
