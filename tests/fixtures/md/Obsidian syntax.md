---
tags:
  - reading
  - test/fixture
aliases:
  - Syntax test
  - Every feature
date: 2026-12-31
published: true
rating: 4
---
# ***Copywriting***

This note uses every piece of Obsidian syntax that the reader may meet. The frontmatter above must not be read aloud. Each section says in plain words what should be heard.

## Links

A plain wikilink: [[Plain note]]. A wikilink with an alias: [[Plain note|the plain one]]. A link to a heading: [[Plain note#First section]]. A link to a heading with an alias: [[Plain note#Second section|section two]]. A link to a block in this note: [[Obsidian syntax#^abc123]]. A link to a note that does not exist: [[Nowhere at all]].

A Markdown link to another note: [Plain note.md](./Plain%20note.md). Another one with angle brackets: [the plain note](<Plain note.md>). A Markdown link to a website: [Example](https://example.com/page?x=1&y=2 "A title").

A bare address in the text: https://example.org/bare-link and one in angle brackets: <https://example.org/angle-link>. An email in angle brackets: <someone@example.com>.

## Images and embeds

An image as a wikilink embed:

![[Obsidian syntax-assets/diagram.png]]

The same image by name only, with a width of 200:

![[diagram.png|200]]

An image as a Markdown image with a relative path:

![A small photo](./Obsidian%20syntax-assets/photo.png)

An image with a size in the alt text: ![Small photo|100x60](<Obsidian syntax-assets/photo.png>)

A remote image that cannot load: ![cover](http://127.0.0.1:9/none.png)

An embed of another note:

![[Plain note]]

An embed of a heading of another note:

![[Plain note#Second section]]

An embed of a file that does not exist:

![[Missing picture.png]]

![[Missing note]]

## Callouts

> [!note]
> A plain note callout with no title.

> [!tip] A callout with a title
> The body of the titled callout, with **bold** text.

> [!faq]+ A foldable callout that starts open
> This body is visible at first.

> [!warning]- A foldable callout that starts closed
> This body is hidden at first.

> [!info] The outer callout
> Text in the outer callout.
> > [!example] The inner callout
> > Text in the inner callout.

> [!banana] A callout of an unknown type
> Obsidian shows unknown types like a note.

## Table

| Left aligned | Centred | Right aligned |
| :----------- | :-----: | ------------: |
| **Bold** cell | *italic* cell | `code` cell |
| A [[Plain note\|link]] | ==highlight== | 1,234.50 |
| ~~struck~~ | Two words | 7 |

## Footnotes

Here is a sentence with a footnote reference.[^1] Here is another with a named footnote.[^gardens] And here is an inline footnote.^[This inline footnote lives right in the sentence.]

[^1]: The first footnote definition.
[^gardens]: A named footnote about gardens, with *italics*.

## Tasks

- [x] Buy seeds
- [ ] Turn the compost
- [x] Mend the fence
  - [ ] Find the hammer
  - [x] Buy nails
- [ ] Write the plan

## Code

Inline code: `if (a < b && c > d) return;` and `<br>` as text.

```js
// A code block with a language.
function compare(a, b) {
  if (a < b && b > 0) return "<less> & positive";
  return '<tag attr="x">&amp;</tag>';
}
```

```
A code block without a language.
<div class="box">Fish & chips</div>
1 < 2 > 0
```

~~~python
print("A tilde fence with < > & inside")
~~~

```dataview
TABLE file.mtime AS "Modified"
FROM #reading
WHERE published = true
SORT file.mtime DESC
```

## Maths

Inline maths: $e^{i\pi} + 1 = 0$ and the area $A = \pi r^2$.

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

## Tags, comments, highlights

This line has tags inline: #reading and #project/alpha and #2026-plan.

This sentence has %%a hidden inline comment%% in the middle.

%%
This whole block is a comment.
It must never be shown or read.
%%

This line has ==a highlighted phrase== and ~~a struck phrase~~.

<!-- An HTML comment that must never be shown or read. -->

## Raw HTML

<details>
<summary>Click to see the hidden part</summary>
The text inside the details element.
</details>

A line with a break<br>inside it, and a <span style="color: red; font-weight: bold">red span</span> in the middle.

<iframe src="http://127.0.0.1:9/frame.html" width="300" height="100"></iframe>

<script>window.__fixtureScriptRan = true; document.title = "SCRIPT RAN";</script>

<img src="http://127.0.0.1:9/x.png" onerror="window.__fixtureOnerrorRan = true" alt="Broken image with an onerror handler">

<div onclick="window.__fixtureClickRan = true">A div with a click handler.</div>

## A block id

This paragraph has a block id at its end, which must not be read. ^abc123

## Heading with a [link](https://example.com/h) and [[Plain note]]

The heading above contains a Markdown link and a wikilink.

## Notes on ***bold italic*** words

The heading above contains bold italic words.

Setext heading of level one
===========================

Setext heading of level two
---------------------------

## Emoji, escapes and typography

Emoji: 🚀 🌱 👍🏽 👨‍👩‍👧 ❤️ 🇬🇧.

Escaped characters: \*not italic\*, \_not italic\_, \# not a heading, \[not a link\](nowhere), 1\. not a list, \`not code\`, \<not a tag\>, \$not maths\$, \=\=not a highlight\=\=.

A very long word: Pneumonoultramicroscopicsilicovolcanoconiosis, and an invented one: Supercalifragilisticgardeningexpialidociousnessandthenevenmorelettersuntilthelinemustwraporoverflowsomewhereontheverynarrowphonescreenwithoutanyspaces.

Typographic quotes and dashes: “double quotes”, ‘single quotes’, it’s, an en dash in 1990–2000, an em dash—like this—and an ellipsis…

The end.
