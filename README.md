# Folio

A fast, quiet Markdown reader for Windows. It shows `.md` files as clean pages instead of code.

**[Download Folio](../../releases/latest)** · [Get started](#get-started) · [What you can do](#what-you-can-do) · [Shortcuts](#shortcuts)

![Opening files in tabs, scrolling, and switching to night mode](docs/demo.gif)

## Get started

1. **Download one file** from the [latest release](../../releases/latest):

   | File | Best for |
   |---|---|
   | **Folio-Setup.exe** | Most people. Adds Folio to your Start menu and desktop. No admin rights needed. |
   | **Folio-Portable.exe** | Trying it out, or a USB stick. Nothing to install: just open it. |

2. **Open the file.** If Windows shows "Windows protected your PC", that's because the app isn't code-signed. If you trust this copy, choose **More info**, then **Run anyway**.
3. **Choose what Folio may read.** Pick your drives, only certain folders, or nothing at all. C: is left out unless you tick it.

   ![The permission question Folio asks the first time](docs/permission.png)

4. **Click a file** to read it. Your files are listed on the left, and recent changes are on the start page.

   ![The start page, listing recently changed files](docs/start.png)

New to this? Download [Welcome to Folio.md](examples/Welcome%20to%20Folio.md) and open it in the app. It's a practice page with small things to try.

## What you can do

### Read comfortably

Tables, maths, coloured code, diagrams, checklists and footnotes all show as they should. The contents list on the right jumps to any heading.

![A page with a note, a formula and a table](docs/day.png)

### Switch to night mode

Click the moon at the top right. Diagrams go dark too.

![The same app in night mode, showing a diagram and a table](docs/night.png)

### Find anything

Type in the box at the top left. It looks through file names and the text inside your files.

![Searching for the word speed, with matches highlighted](docs/search.png)

### Fix one paragraph

Point at a paragraph, click the pencil beside it, change the words and press **Save**.

![Editing a single paragraph in place](docs/quick-edit.png)

### Edit the whole file

Click **Edit** at the bottom. You type on the left and see the finished page on the right.

![The full editor with a live preview](docs/edit.png)

### Make it yours

Click **Aa** for Light, Sepia or Night, a different font, bigger text or a wider page.

![The panel for colours, font, text size and page width](docs/look.png)

### Save a PDF

Click **Save PDF** at the bottom. The page is saved as A4 or Letter.

### Remove it

If you installed it, open Windows **Settings**, then **Apps**, find Folio and choose **Uninstall**. If you used the portable file, delete it. Your Markdown files are never touched. Both versions keep their settings in `%LOCALAPPDATA%\Folio`, which you can delete too.

## Shortcuts

| Action | Keys |
|---|---|
| Search files and text | Ctrl+P |
| New tab, close tab, next tab | Ctrl+T, Ctrl+W, Ctrl+Tab |
| Bring back a closed tab | Ctrl+Shift+T |
| Night mode | Ctrl+Shift+L |
| Find on this page | Ctrl+F |
| Edit, save | Ctrl+E, Ctrl+S |
| Save as PDF | Ctrl+Shift+S |

## Building it

You need [Rust](https://rustup.rs) with the `x86_64-pc-windows-gnu` toolchain, and [w64devkit](https://github.com/skeeto/w64devkit) on your PATH. w64devkit has no `libgcc_eh.a`; create an empty one next to its `libgcc.a` with `ar rcs libgcc_eh.a`.

```
cargo test --release
cargo build --release
```

The result, `folio.exe`, is the whole app in one file. A copy named `Folio-Setup.exe` offers to install itself. `build.ps1` makes both downloads when the tools are in a local `.tools` folder.

## How it's put together

- `src/` is the Rust side: files, permissions, search, saving, PDF export and the window.
- `ui/` is the interface, drawn by the WebView2 engine built into Windows and packed into the exe.
- `ui/vendor/` holds DOMPurify, highlight.js, KaTeX and Mermaid, under the licences in `ui/vendor/LICENSES.txt`.
