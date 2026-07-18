# LocalTex

A local, offline, browser-based Overleaf replacement. Runs entirely on
`127.0.0.1` — no cloud round-trips, no account, no network required after a
one-time warm-up (see below). Built around a real MiKTeX toolchain, a
CodeMirror 6 LaTeX editor, and a PDF.js viewer with two-way SyncTeX sync.

## Requirements

- Windows with MiKTeX installed and on `PATH` (`pdflatex`, `synctex`), MiKTeX
  set to `AutoInstall=2` (prompt mode) is fine — LocalTex always passes
  `--enable-installer` itself, so it never needs the GUI prompt.
- Node.js 24+ / npm 11+.
- PowerShell available at `powershell.exe` (the compile engine is a `.ps1`
  script spawned by the server).

## How to run

From the repo root (`localtex/`):

```powershell
npm install
```

**Development** (hot-reloading frontend, proxied to the API server):

```powershell
npm run dev
```

Opens two processes: the Fastify API/compile server on
`http://127.0.0.1:3000` and the Vite dev server on `http://127.0.0.1:5173`
(which proxies `/api`, `/pdf`, and `/ws` to :3000). Use the `:5173` URL while
developing.

**Production** (single server, single origin):

```powershell
npm run build
npm start
```

Builds the React SPA into `web/dist/` and starts the Fastify server, which
serves both the built frontend and the API from one origin:
**http://127.0.0.1:3000**. This is the URL to use day to day.

On first boot, the server seeds `server/workspace/thesis/` from the
`thesis/` scaffold at the repo root (only if `server/workspace/thesis`
doesn't already exist) — this is the "Thesis" project you'll see in the
project switcher.

## One-time online warm-up (important)

LocalTex's only network dependency is **MiKTeX fetching a LaTeX package it
hasn't installed yet**. Every compile is invoked with `--enable-installer`,
so a missing package is fetched automatically instead of popping a GUI
prompt that would hang the server — but that fetch still needs internet
access the first time.

**Before going offline**, run **▶ Whole (main)** once per project while
connected to the internet. That single full compile pulls down every
package the document's preamble needs (this thesis needs `amsmath`,
`mdframed`, `tcolorbox`, `tikz`/`quiver`, `IEEEtrantools`, `thmtools`, and a
handful of others). After that, MiKTeX's local package cache has everything,
and every subsequent compile — of that project, any chapter or file within
it, or a re-run of Whole — is **fully offline**.

The same rule applies to any **newly uploaded project** (single files or a
`.zip` import): if it uses packages MiKTeX hasn't cached yet, run
**▶ Whole (main)** once online before relying on it offline.

You can sanity-check that the cache is warm without actually cutting the
network: open a project's `.localtex-build/<job>.log` (via the Log panel's
"Raw log" tab, or on disk) after a compile and confirm there are no
`Installing package...` / `Package installation complete` lines — a clean
log with none of those means that compile ran entirely from the local
package cache.

## The three render buttons

Selecting a `.tex` file in the tree enables:

- **▶ This file** — compiles the open file standalone (its own preamble +
  `\input{thisfile}`). Works for any `.tex` file, including uploads and
  loose sections that aren't part of `main.tex`.
- **▶ This chapter** — compiles the open file with the correct chapter
  number injected (`\setcounter{chapter}{N-1}`, or `\appendix` for
  appendix-section files) and with cross-references resolved against the
  last **Whole** build's `main.aux`. Enabled when the open file is one of
  the main document's `\input` targets (chapter, notation, or appendix).
- **▶ Whole (main)** — compiles the full document from the selected main
  file and refreshes `main.aux`, so subsequent chapter/file compiles can
  resolve cross-references to other chapters.

Additional toolbar controls: a **main-file selector** (defaults to
`main.tex`, or whichever root `.tex` file is auto-detected), **⟳ Recompile**
(repeats the last compile target), and a **Quick / Full** toggle (1 pass vs.
the default 3 passes — Quick is meant for a fast preview, Full for a
converged, publication-ready PDF with all cross-references and page
references settled).

If a chapter compile shows undefined references, the toolbar surfaces a
hint: run **▶ Whole (main)** once first (see Troubleshooting below).

## SyncTeX (click-to-sync, both directions)

Every compile runs with `-synctex=1`, so SyncTeX data is always available
for the most recently compiled job.

- **PDF → editor (inverse sync)**: double-click anywhere on a rendered PDF
  page. The editor jumps to and highlights the corresponding source line.
- **Editor → PDF (forward sync)**: press **Ctrl+Alt+J**, or click the
  toolbar's **⇄ Locate in PDF** button, while a `.tex` file is open. The PDF
  scrolls to and briefly flashes the location matching the editor's current
  cursor line.

Both directions run against the **last compiled job** for the current
project — if nothing has been compiled yet, you'll see a small toast
("Compile first — no SyncTeX data for the last build yet.").

## Theming

Click **Settings** in the toolbar to open the theme panel:

- **Presets**: Light, Dark (default), Sepia, Solarized Light, Solarized
  Dark, or **System** (follows the OS light/dark preference live).
- **Accent color**: a color picker that overrides the preset's accent
  (and derives a matching hover shade automatically).
- **Advanced**: an expandable section to override any individual design
  token (background, text, editor colors, PDF background, etc.) by hand.
- **Reset to preset** clears the accent override and all advanced
  overrides, back to the selected preset's defaults.

Theme choices are saved to `localStorage` instantly (for the next reload in
the same browser) and persisted to `localtex.config.json` on disk shortly
after (so they survive across browsers/profiles and a server restart).

## Upload

Use the **Files** pane (left side) to bring in your own content:

- **⬆ Upload** button or **drag-and-drop** onto the file tree:
  - Dropping/choosing one or more **`.tex`/support files** (images, `.sty`,
    `.bib`, etc.) uploads them into the **currently selected project's
    root**.
  - Dropping/choosing a **`.zip`** (an Overleaf "Download project" export,
    or any zip with a LaTeX project inside) instead **creates a brand-new
    project** named after the archive's filename, and unpacks the zip's
    contents into it. If a project with that name already exists, a `-2`,
    `-3`, ... suffix is appended automatically. The project switcher jumps
    to the new project once the import finishes.
  - If a `.zip` is included in a multi-file drop, the zip flow wins — the
    other files in that same drop are ignored (drop them separately if you
    also want a plain upload).
- **+ File** — prompts for a filename and creates an empty file in the
  current project's root, then opens it in the editor.
- **+ Project** — prompts for a name and creates a brand-new empty project
  (starter `main.tex` with a minimal `\documentclass{article}` document).

Upload progress/errors show up as a small toast in the corner (the same
mechanism used for SyncTeX hints).

**Zip import security**: every entry in an uploaded `.zip` is checked before
it's written to disk. Absolute paths and any entry that would resolve
outside the new project's own folder (a "zip-slip" attack) are rejected and
skipped — nothing from a malicious zip can ever land outside its project
directory. Directory entries are created safely (never written as file
content). Uploads are capped at 200MB total and 2000 files per request.

## Auto-recompile (optional, off by default)

The **Auto-recompile** checkbox in the toolbar toggles a per-project
setting: when on, the server watches that project's files (ignoring
`.localtex-build` and dotfiles) and, ~1.5 seconds after any change,
automatically re-runs the **last compile target** you asked for (whichever
of This file / This chapter / Whole you last triggered, with the same
Quick/Full mode) and pushes the usual live-reload to the PDF viewer.

- It only starts working after you've triggered at least one manual compile
  for that project (there's nothing to "repeat" before that).
- If a compile is already running when a change comes in, at most one more
  recompile is queued — rapid saves don't stack up a pile of redundant
  builds.
- The toggle is per-project and persists to `localtex.config.json`, so it
  survives a server restart.

## Port / config facts

- The app is bound to **127.0.0.1:3000** in production (`npm start`).
  Port 8080 is intentionally avoided (taken by something else on the
  reference host). Vite's dev server runs on **127.0.0.1:5173** and proxies
  API/PDF/WebSocket traffic to :3000.
- Persisted settings (theme + auto-recompile toggles) live in
  **`localtex.config.json`** at the repo root — gitignored, created
  automatically on first `GET`/`PUT /api/config` if missing.
- Projects live under **`server/workspace/<projectId>/`** (gitignored,
  runtime-only). The seeded "thesis" project is a copy of `thesis/` from the
  repo root, made once on first boot.
- Compile artifacts (PDF, `.log`, `.synctex.gz`, the synthesized wrapper
  `.tex` for This file/This chapter builds) live in each project's own
  `.localtex-build/` subfolder.

## Troubleshooting

- **A chapter/file compile shows "undefined reference" warnings** — run
  **▶ Whole (main)** once. Chapter/file compiles resolve cross-references
  against the last Whole build's `main.aux`; if that doesn't exist yet (or
  is stale relative to a label you just added elsewhere), references to
  other chapters show up as undefined until you refresh it with a Whole
  build.
- **A compile request returns HTTP 409** — a compile is already running for
  that project. LocalTex allows only one compile at a time per project; wait
  for the in-flight one to finish (the toolbar shows a spinner) and retry,
  or use **⟳ Recompile** once it's done.
- **A compile seems stuck / the server won't respond to a new compile** —
  compiles are hard-timed-out (several minutes) with a `taskkill /T /F`
  belt-and-suspenders that also kills any orphaned `pdflatex.exe`
  grandchild process. If something still seems wedged, check for orphaned
  processes manually and kill them:
  ```powershell
  Get-Process pdflatex -ErrorAction SilentlyContinue | Stop-Process -Force
  ```
- **First compile of a project is slow** — if MiKTeX has to fetch packages
  (see "One-time online warm-up" above), the first Whole build can take a
  few minutes. Subsequent compiles are fast (cached packages, no network).
- **Uploaded a `.zip` and nothing/only some files appear** — check the
  upload's toast message and the `rejected` list in the API response; entries
  with unsafe paths (absolute, or trying to escape the project root) are
  silently skipped rather than written anywhere, by design.
