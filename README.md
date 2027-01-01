# Reader Aloud

> **This is Reader Aloud, a modified version of [Third Mind Reader](https://github.com/Hipst3rMusic/obsidian-third-mind-reader) 1.1.0 by Rohan Bell.** It is licensed under AGPL-3.0-or-later, like the original, and has been modified from December 2026. It is not the original plugin and not a release by its author.
>
> What this fork adds: read-aloud. Press **P** to hear the book, with the spoken sentence and word highlighted and the pages turning to follow the voice. It works with system voices, OpenRouter voices and local speech servers (Kokoro-FastAPI, Ollama or any OpenAI-compatible speech server). It is built for a computer, iPhone, iPad and Android. So far it is tested on a computer only; see [Limits](#limits).
>
> This fork's home is [skobylite/obsidian-reader-aloud](https://github.com/skobylite/obsidian-reader-aloud). Please do not send read-aloud problems to the original author. The rest of this page is the original author's description of the reader, with the install steps and a few notes changed for this fork.

---

<p align="center">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/hero.png">
  <img src="assets/hero.webp" alt="Third Mind Reader on a tablet, a laptop and a phone: the Library, a drawn chapter initial, search, a highlight and an AI conversation">
</picture>
</p>

<p align="center">
An opinionated E-book &amp; PDF reader for Obsidian. Books open as tabs like anything else in your vault, designed to be minimal and unobtrusive to ensure the reading experience stays front and centre, and every highlight you make is written straight into a plain markdown note just like any other note in your vault.
</p>

> **How this was built:** the code here is largely AI-generated and directed by me — [see below](#how-this-was-built).


## Why this exists

Most reading setups scatter your thinking. You read in one app, take notes in another, and the ideas you actually cared about end up spread across formats you'll never open again. It gets messy quickly; ask me how I know.

Third Mind Reader keeps all of it in one place. Your highlights and annotations become a companion note the moment you make them: tagged, linked back to the book, visible in graph view. Nothing to sync, nothing to export. If you uninstalled the plugin tomorrow, every note you'd made would still be sitting in your vault as ordinary markdown.

## Design approach

Third Mind Reader is a tool to help you capture thoughts as you read, and answer questions without needing to break the reading flow. Its aesthetics are also designed to be warm and literary; it should carry the same character as the smell of a page or the quiet anticipation of a library. Your thoughts need **space** to emerge, and the design is built to accommodate for this.

I thought the act of annotation can look different too, with the technologies available to us now. Which is why I created the Gloss Bar to enable some interesting interactions and capture thoughts in the best way when annotating. If you'd prefer to only annotate, Lite mode keeps the experience simple and AI-free.

Everything follows my design system; I'm a designer by trade, and spent a lot of time curating the experience. While the design is opinionated, that doesn't mean it's rigid. Look for the 3C logo in the library and the reader, where you can toggle my styling or use your Obsidian's settings and themes.

## Reading

![A book open as a two-page spread, its chapter opening with a drawn initial](assets/reader-spread.png)

A two-page spread or a single page, depending on the window size you prefer. It's got all the standard bells & whistles: chapter navigation, table-of-contents panel, in-book search across the whole book, a live progress bar, and per-book position memory so you come back where you left. Body text follows Obsidian's own text size, but you can override this in the settings. Any images you click on open in Obsidian's native image viewer, where you can zoom in on the small print.

Chapters open with a drawn initial, from fifteen ornamental styles. By default, each open draws a new one; you can keep one per book, choose a single style, or switch back to a plain drop cap in the settings. The real letter stays in the text, so highlights and search work as usual.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/initials.png">
  <img src="assets/initials.webp" alt="Opening a book from the Library: the first chapter appears and its initial grows into place">
</picture>

FB2 books (`.fb2` and `.fbz`) open just like EPUBs. The source file is never modified.

## Read aloud

This fork can read your book out loud. Press **P** in a book, or tap the headphones button in the reader toolbar. The sentence being read is highlighted, and so is the word when the voice reports its timing. Pages turn by themselves to follow the voice. If you turn a page yourself, the player offers **Return** (back to the voice) and **Read here** (start reading from this page).

Reading starts at your text selection if you have one. Otherwise it starts where you last stopped, if that is on the page, or else at the first sentence on the page.

On a computer with **Quick highlight** on, a mouse selection opens its note field at once; press Enter to keep it as a highlight. Click the headphones button to start reading from that selection instead (the highlight is not kept). **P** in the note field types a letter.

### Keys

| Key | Action |
| --- | --- |
| `p` | Play or pause |
| `Shift`+`p` | Stop |
| `Shift`+`←` / `→` | Skip back or forward (15 seconds by default) |
| `,` / `.` | Slower or faster (0.5× to 3×) |
| `Shift`+`↑` / `↓` | Volume (not on iPhone or iPad) |

The player also has a speed menu, a sleep timer, a voice picker and a switch for automatic page turns. These are in the command palette, with no hotkey set, so you can add your own: play or pause, stop, skip back and forward, faster and slower, choose a voice, **Return**, **Read here** and automatic page turns. The sleep timer and the speed menu are in the player only.

### Voices

Choose the voice source in **Settings → Reader Aloud → Read aloud**. The choice is kept for each device.

- **System voices.** The voices of your computer, iPhone or iPad. They are free, work offline and send nothing anywhere.
- **Local server.** A speech server you run yourself, on your computer or your network. The text goes only to the address you enter. For the presets, that is your own computer or network. There are two presets:
  - **Kokoro-FastAPI**, at `http://localhost:8880/v1`. It gives exact word timing.
  - **Ollama**, at `http://localhost:11434/v1`, with the `phonon` model. It reads English only.
  - **Custom** works with any server that speaks the OpenAI `/audio/speech` format. Set the address (ending in `/v1`), the model, the voice and the audio format.
- **OpenRouter.** Cloud voices from [OpenRouter](https://openrouter.ai). You need an OpenRouter API key, which is kept in Obsidian's secret storage, never in the plugin's data file. These voices cost money: the model picker shows an estimate for an hour of listening (about 54,000 characters), and the first time you play a paid voice the plugin tells you the price. **The text being read is sent to OpenRouter**, and from there to the model's provider. If OpenRouter can't be reached, reading carries on with the system voice and goes back to the OpenRouter voice when it can. On a locked phone, reading pauses instead.

In the voice picker, each voice has a **Play sample** button, so you can hear it before you choose it. **Test voice** in the settings plays the voice you chose.

### Phones and tablets

- System voices stop when the screen locks. Keep the screen on (the **Keep screen awake** setting), or use a server voice.
- Server voices are built to keep playing when the screen locks. On iPhone and iPad they also show play and pause on the lock screen. Android has no lock-screen controls in this version. This is not yet checked on a real device.
- To use a local server from a phone, run the server on your computer and point the phone at the computer's address on the network. On Android use its numeric address, such as `http://192.168.1.20:8880/v1`. iPhone and iPad block plain `http` to a numeric address, so there use the computer's `.local` name, such as `http://my-mac.local:8880/v1`, or `https`. On a phone, `localhost` means the phone itself. The server must accept connections from the network: for Ollama, start it with `OLLAMA_HOST=0.0.0.0`.

### Notes

Reader Aloud can also read your Markdown notes aloud. Your note is not changed.

- **On a computer:** open the note, then choose **Open this note in the reader** in the command palette. You can also right-click the note, its tab or a link to it, and choose **Open in Reader Aloud**.
- **On iPhone or iPad:** open the note, tap **⋯** at the top right, then tap **Open in Reader Aloud**. It is in the first row. In the Files list you can also press and hold the note.
- Then press **P** or tap the headphones button. On a phone, if you don't see the headphones, tap the middle of the page first. You get the same player, voices, word highlight and page turns as for a book.

What you hear:

- The note's text, headings, lists, quotes and callouts.
- Not read: properties (frontmatter), code blocks, maths, comments, footnotes (unless you turn off **Skip footnotes**), and the "(View Highlight)", "(View Tweet)" and "(Location …)" links at the end of Readwise highlights. Those links stay on the page, so you can still tap them.
- A web address is read as its site name, such as "example.com". A line that is only a label and an address, such as "URL: …", is not read.
- Links to other notes are read as their names. A tag is read without the #.
- Pictures from your vault are shown in place. An embedded note, section or block is shown and read in place. Notes embedded inside it show only their name.
- HTML written in a note keeps its paragraphs, headings, lists and links. Its styling is not kept.

Notes are read by the voice you chose for an unknown language.

For notes, saved highlights, bookmarks, chapter initials and the AI features are off. Opening a note in the reader does not change the note or add any file to your vault.

### Limits

- Read aloud is tested on a computer (macOS). The iPhone, iPad and Android versions use the same code, but they are not yet tested on a real device.
- PDFs are not read aloud. EPUB and FB2 books and Markdown notes are.
- Android has no system voices in Obsidian, so on Android choose a local server or OpenRouter.
- On Linux, system voices need speech-dispatcher. Without it, choose a local server or OpenRouter.
- On a phone or in a narrow pane, for a few pages after a jump (for example from Contents), the player sits a little higher and covers the last lines. Those pages turn a line or two before the voice gets there.
- For about a second after you tap or scroll the page, the page does not turn by itself. A few words can be read under the player before the next page shows.
- After you rotate a phone while it reads, the page can jump back to the line being read and then move on again.
- With one book open in two tabs, the book reopens at the place of the tab that saved last. That may not be where the voice stopped.
- A note is shown as it was when you opened it. If you change it while it is open in the reader, open it in the reader again to see the change.
- Every note is read by the same voice, whatever its language. In a note that mixes languages, one voice reads all of it.
- Notes look a little different from Obsidian: properties are hidden, closed callouts are shown open, maths shows as its source, and pictures from the web are not shown. Dataview and other plugin blocks are not run: their code is shown instead.
- Tasks in a note cannot be ticked in the reader.
- Some messages still say "book" for a note: "Finished reading the book." at the end, and "This part of the book could not be loaded." if a part fails to load. The "How to use the Reader" sheet also lists book features that are off for notes.

## Gloss — The Annotation Layer

Select any text and a small toolbar appears. The name derives from the medieval scholarly practice of _glossing_; of annotating manuscripts between the lines and in the margins. This interaction is the heart of the whole thing, and the reason I built this reader.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/gloss.png">
  <img src="assets/gloss.webp" alt="Selecting a passage raises the Gloss toolbar; choosing Emphasise opens a note, a [[link]] is typed with suggestions, and the highlight settles">
</picture>

What the toolbar offers depends on whether you've set up an AI provider. With one, there are five modes:

| | Mode | What it does |
| --- | --- | --- |
| `1` | Emphasise | A plain highlight with your own note. No AI. |
| `2` | Exclaim | Captures your reaction, and opens it as a conversation |
| `3` | Explain | Asks for a quick clarification of the passage |
| `4` | Examine | Digs deeper, with citations |
| `5` | Enquiry | Opens an open-ended back-and-forth |

**If you don't want AI anywhere near your reading, you don't have to have it.** AI is off until you add a provider, and with it off the reader runs in Lite mode: the toolbar offers Emphasise alone, and the annotations pane drops its conversation tab. You get a clean highlighter and a notes file, and the plugin doesn't bother you about any AI stuff. Add a provider and the other four modes appear.

These modes are only the defaults. In Settings → Glossbar you can rename them, edit their prompts, hide the ones you don't use, and add your own with its own prompt, icon and colour. Five fit on the bar at once.

You can type `[[` while annotating and get the same file suggestions you'd get anywhere else in Obsidian, which makes connecting a passage to something already in your vault about as frictionless as it gets. Easy breezy.

## Companion notes

One note per book, created on your first annotation and filed in an Annotations folder inside your Library (or wherever you point it in settings). It has frontmatter, tags, and a wikilink back to the source file. The plugin finds each note by that link rather than by its name, so you can rename or move a note without it losing track of its book. You can choose what new notes are called, too.

Annotations sit under a heading for their chapter, in book order. Each one is a colour-coded callout carrying the quote, your note, and if you used an AI mode, the full exchange written out verbatim with each reply headed by the provider that wrote it. Callouts start collapsed or expanded, your choice; and a button in the note's header opens or closes them all at once.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/companion.png">
  <img src="assets/companion.webp" alt="A book beside its companion note: an annotation made in the book appears in the note as a callout under its chapter heading">
</picture>

They're first-class vault notes from the moment they exist, so your reading feeds the same graph as everything else you think about. Also, a fun side effect is that you can share your annotations with other readers who use the plugin and read the same book/file; all your annotations will appear for them just the same!

![Companion notes linked to their books in graph view](assets/07-graph-view.png)

## The annotations pane

A slide-in panel listing every highlight in the book, grouped by chapter. Click one to jump straight to it.

![The annotations pane listing highlights by chapter](assets/annotations-pane.png)

Anything AI gets its own tab, where the conversation unfolds in place; with the pinned quote, chat and model picker.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/conversation.png">
  <img src="assets/conversation.webp" alt="Asking Explain about a passage: the question appears in the Conversations tab and a short reply streams in beside the source">
</picture>

**Local first.** Point it at Ollama or LM Studio and nothing ever leaves your machine. Cloud providers (Anthropic, OpenAI, Gemini, OpenRouter) work too if you'd rather, with your own key. Either way, the whole exchange goes to the companion note rather than being trapped in a chat window somewhere.

## Bookmarks

Mark any page. A bookmark is an annotation with no text range: so same annotation note, same list.

![A bookmarked page in the reader](assets/bookmark.png)

## PDFs

The same Gloss toolbar works inside Obsidian's own PDF viewer. Annotations anchor as standard Obsidian PDF deep links, so they behave properly with graph, search, and other PDF plugins. PDFs show up in the Library alongside your books.

Already highlighted a PDF in Preview or Acrobat? You can Import highlights by clicking them individually, or use the button in the PDF toolbar and all highlights come in as annotations, their notes included.

![The Gloss toolbar over a selection in a PDF](assets/09-pdf-gloss.png)

## The Library

A shelf of every book and PDF in your Library folder, with covers, reading progress and annotation counts, current reads sorted to the top, and subfolders as collections. The first time you enable the plugin it asks where your library is: point it at a folder you already keep books in, or let it make one for you.

On desktop, Import books brings in single files or a whole folder, subfolders and all. Books exported from Apple Books work too, even though they arrive unzipped.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/library.png">
  <img src="assets/library.webp" alt="The Library shelf: covers, reading progress and annotation counts">
</picture>

## Mobile

There's a full reader for phones and tablets. Tap the edges to turn pages, tap the middle for controls, everything sized for touch. On phones, pages turn vertically by default: swipe up and the next whole page glides in. If you prefer turning sideways, switch it in **Settings → Appearance → Page turns**.

No line gets cut in half, and a selection can carry on past the end of the page. The line under the page shows the page number; bring up the controls and it shows how much of the chapter is left, in scrolls or in minutes at your own pace. This is also customisable in the settings.

![Three phones: a chapter opening with a drawn initial, a page with the controls and progress bar showing, and the Gloss toolbar over a selection](assets/mobile-reader.png)

Tablets get an experience close to the desktop one; phones get a layout built for them.

![A two-page spread on a tablet, its chapter opening with a drawn initial](assets/tablet-reader.png)

If you'd rather keep inference local but read on your phone, turn on deferred AI: your questions are saved into the companion note as you read, and answered automatically by your local model the next time that book opens on desktop.

![Three phones: writing a gloss note, the annotations pane, and a conversation](assets/mobile-annotations.png)

## Install

Reader Aloud is not in the Obsidian community plugin list. For now, build it from source:

1. Clone [skobylite/obsidian-reader-aloud](https://github.com/skobylite/obsidian-reader-aloud).
2. Run `npm ci`, then `npm run build`.
3. Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/reader-aloud/`.
4. If Third Mind Reader is installed, turn it off first (**Settings → Community plugins**). Both plugins open the same book files, so only one can be on.
5. In Obsidian, go to **Settings → Community plugins** and enable **Reader Aloud**.
6. Open any `.epub` in your vault to start reading, or open a note and choose **Open in Reader Aloud**, and press **P** to hear it read aloud.

Third Mind Reader's settings and reading positions do not carry over automatically. To bring them across, copy its `data.json` from `.obsidian/plugins/third-mind-reader/` into `.obsidian/plugins/reader-aloud/` before you turn Reader Aloud on. Hotkeys need setting again.

## Keys

A cheat sheet — **"How to use the reader"** — opens the first time you open a book. To bring it back: the **?** button at the bottom of the table-of-contents panel, or the command palette.

| Key | Action |
| --- | --- |
| `←` / `→` | Previous / next page |
| `t` | Table of contents |
| `h` | Highlights & annotations pane |
| `b` | Create or remove a bookmark |
| `s` | Search in book |
| `1`–`5` | Gloss options, in the order they appear on the bar (while text is selected) |
| `Esc` | Close a panel, or dismiss the Gloss toolbar |
| `p` | Read aloud, or pause (this fork) |
| `Shift`+`p` | Stop reading aloud (this fork) |
| `Shift`+`←` / `→`, `,` / `.` | Skip, and change the speed, while reading aloud (this fork; see [Read aloud](#read-aloud)) |

On mobile, tap the left or right edge to turn the page and the middle to reveal the controls. On phones, you can also swipe up or down to turn it.

## Requirements & disclosures

- **Desktop and mobile.** Phones and tablets are fully supported, though Android has seen less testing than iOS; reports welcome. Importing books from outside the vault is desktop-only (it uses Node/Electron APIs mobile doesn't have). Books already in your vault open anywhere.
- **DRM-free books only.** Encrypted EPUBs (Adobe DRM, Readium LCP) are detected and refused with an explanation rather than opening as garbage. This won't change; LCP decryption needs a certified licensee key an open-source plugin has nowhere to keep. Font-obfuscated books (common in InDesign exports) are unaffected and open normally.
- **Network use is optional.** AI features send the text you select plus your prompt to the provider you configure. **No network request is made unless you actively use an AI feature.** In this fork, read aloud also makes network requests: an OpenRouter voice sends the text being read to OpenRouter, a local server source sends it to the server address you set, the OpenRouter pickers load OpenRouter's public model list, and the settings page asks a local server for its voice list. While the system voice stands in for an OpenRouter voice, the plugin asks OpenRouter now and then whether it can be reached; that request holds no key and no text. System voices make no request. If a speech server answers with a redirect, Obsidian follows it and sends the same request, with the text and any API key, to the new address, so use only a server you trust. No telemetry, no ads.
- **Streaming replies.** Replies from an OpenAI-compatible server (LM Studio, Ollama, OpenRouter, Groq) stream in through one `fetch` call, because Obsidian's `requestUrl` waits for the whole reply. If the server refuses it, the reply comes through `requestUrl` instead. Anthropic, OpenAI and Gemini always use `requestUrl`.
- **API keys.** Cloud providers need your own key, entered in settings and held in Obsidian's encrypted secret storage. Local models need none of course.
- **Your data.** Annotations are written to companion notes in your vault. The source EPUB is never touched.
- **Builds of this fork.** Reader Aloud is not a signed Third Mind Reader release. There is no release of this fork yet. When there is one, it is built by GitHub Actions from [skobylite/obsidian-reader-aloud](https://github.com/skobylite/obsidian-reader-aloud), and you can check it with `gh attestation verify main.js -R skobylite/obsidian-reader-aloud`.
- **Pop-out windows.** The reader works in Obsidian's main window; a book moved into a pop-out window says so and offers to move itself back. Full pop-out support is on the list.

## How this was built

The code in this repository is largely AI-generated. I directed it: architecture, specs, review, and a lot of testing and fine tuning. I wrote very little of the TypeScript by hand.

What I did author is the part I'm actually qualified for: the product and system design, the interactions, the reading experience, and the design language underneath it. Most features started as a written spec before any code existed, and the visual system predates the plugin entirely. So while the implementation is generated, **the decisions are mine, as is the responsibility.**

I'm saying this up front because you should know it before installing something, and in the spirit of FOSS you should know how a thing was made.

What that means in practice:

- **I'm still learning.** I understand how the codebase fits together, and that understanding has already fixed real bugs. I won't be as fast as a maintainer who wrote every line, but I intend for the code to keep getting better.
- **Bug reports are genuinely useful.** I'd much rather hear about a problem than not.
- **Fork it.** It's AGPL-3.0. If you'd do this better, please do.

Building this has given me a new appreciation for how professionals write software, and I'm still working out what doing it properly looks like.

## Credits & licensing

- Reader Aloud is a modified version of [Third Mind Reader](https://github.com/Hipst3rMusic/obsidian-third-mind-reader) by Rohan Bell. The read-aloud changes were made from December 2026 and are licensed under the same AGPL-3.0-or-later.
- Licensed under **AGPL-3.0-or-later** — see [LICENSE](LICENSE).
- Built on [jszip](https://stuk.github.io/jszip/) (MIT), [@chenglou/pretext](https://github.com/chenglou/pretext) (MIT), and [DOMPurify](https://github.com/cure53/DOMPurify) (MPL-2.0 / Apache-2.0).
- Markdown notes are converted with markdown-it, markdown-it-footnote, markdown-it-mark, linkify-it, mdurl, punycode.js and uc.micro (MIT licence) and entities (BSD-2-Clause licence).
- Chapter initials are drawn by [Initialis](https://github.com/azlen/initialis) by Azlen Elza (MIT), vendored in `initials/vendor` with its licence.
- Bundled fonts: Rosarivo, Labrada, Kode Mono, and Cyrillic subsets of Alegreya and Kurale (SIL Open Font License; see [OFL.txt](OFL.txt)).
- Several of the speed and memory fixes, and per-chapter language, follow work in Stephen Jayakar's fork [sj-obsidian-epub](https://github.com/stephenjayakar/sj-obsidian-epub). Thank you, Stephen.
- If you build your own reader on this code, a one-line credit to **Third Mind Reader** is appreciated. "Third Mind Reader" / "TMR" is a held name — please rename your fork, thanks.

## Contributing

I'm not looking for external contributions at the moment, but I'd encourage you to **fork it and make the reader yours**. Suggestions and bug reports are welcome via issues, or the feedback button in the plugin settings.

For this fork, please report issues at [skobylite/obsidian-reader-aloud](https://github.com/skobylite/obsidian-reader-aloud), not to the original author.

If you're feeling generous, you can support the original author here:

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M7I223W2ID)
