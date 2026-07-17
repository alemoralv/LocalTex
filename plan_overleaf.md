LocalTex — Full Build Plan (tailored for Fable execution)
On approval, the first action is to copy this file verbatim to the repo root as c:\Users\alexm\localtex\plan_overleaf.md. That file is the artifact Fable executes.

1. Context
The user works daily in Overleaf on a large math thesis (main.tex that \inputs ch1..ch6 plus a shared preamble in pnc/packages.tex + pnc/commands.tex, heavy amsmath / mdframed / tcolorbox / tikz / quiver). They want a local, offline, browser-based Overleaf replacement called "LocalTex" running at http://localhost, with two things Overleaf does poorly:

Per-file / per-chapter rendering. Dedicated buttons to compile a single .tex standalone, a single chapter with correct numbering, or the whole document, without cloud round-trips.
Configurable UI colors. Theme presets plus an adjustable accent color.
Additional confirmed requirements (from the user, this session):

Compile engine: reuse the proven build.ps1 — copy it into localtex and generalize it (rebuild or copy-paste, user's words), rather than depend on latexmk (which is broken on this host).
SyncTeX click-to-sync (editor <-> PDF, both directions) is the flagged must-have feature beyond the render buttons.
Upload + offline: from localhost the user can upload their own .tex (and support files / a .zip project) and compile them on demand, fully offline.
Theme: presets (light / dark / sepia / solarized) + accent color, persisted to disk.
Outcome: a self-contained app in c:\Users\alexm\localtex\ started with one command, opening at http://localhost:3000, that renders the existing thesis and any uploaded project, with the three render buttons, SyncTeX sync, and a theme panel.

2. Locked constraints (verified this session — do not re-litigate)
From local exploration of MT_latex\build.ps1 (the working engine) and the host, plus a 108-agent cited deep-research pass. These are ground truth; build to them.

Host toolchain (all present, on PATH):

MiKTeX 24.1 at C:\Users\alexm\AppData\Local\Programs\MiKTeX\miktex\bin\x64\: pdflatex 4.18, xelatex, lualatex, latexmk 4.88, synctex 1.21, pdftocairo 23.13 (Poppler). Ghostscript only as mgs.exe. mutool absent.
Node v24.13.0, npm 11.14.1.
Host gotchas that MUST be honored in code (each has bitten this machine before):

MiKTeX AutoInstall=2 (prompt mode). An unattended compile that hits a missing package pops a GUI prompt and hangs the server. Fix: pass --enable-installer on every engine invocation, and warm the cache with one online full build before going offline. (Do not silently flip the global MiKTeX config.)
Norton TLS interception. NODE_EXTRA_CA_CERTS=C:\certs\norton-root.pem is already set and is required. Every spawned child process must inherit the parent env (never scrub it) or npm/downloads fail with UNABLE_TO_VERIFY_LEAF_SIGNATURE. Any curl step needs --ssl-no-revoke.
Port 8080 is taken. Bind LocalTex to 127.0.0.1:3000 (free). Vite dev on 5173.
localtex is not its own git repo (it sits inside the big C:\Users\alexm\.git repo that also holds the RAG Pipeline). Run git init inside localtex and add a .gitignore (node_modules, dist, .localtex-build, workspace/*) before installing deps.
Compile-engine facts inherited from the proven build.ps1 (reuse, do not reinvent):

Chapters are flat \input{...}; preamble is split \input{pnc/packages.tex} + \input{pnc/commands.tex}. No \include, no \includeonly, no subfiles. Manual thebibliography (no BibTeX/biber).
Whole build = compile the chosen main file, cwd = project root, output to a build dir, 3 fixed passes, -interaction=nonstopmode (no -halt-on-error).
Single-chapter build = synthesize a temporary wrapper .tex: [preamble up to \begin{document}] + injected \usepackage{comment} if absent + xr block + \begin{document} + \setcounter{chapter}{N-1} (or \appendix for the appendix, nothing for notation) + \input{<the one file>} + bib block (only if the fragment contains \cite) + \end{document}.
Cross-refs in a chapter build = \usepackage{xr}\externaldocument{<filtered aux>}, where the imported .aux is a copy of the last full-build main.aux with the current fragment's own \newlabel / \bibcite / LastPage entries stripped. Use plain xr, NOT xr-hyper (the latter crashes this hyperref/MiKTeX). A full build must have run first to produce main.aux.
Judge success by "the PDF exists", not by exit code (nonstopmode returns nonzero on warnings). Delete the stale <job>.pdf before each run so "exists" reliably means "this run produced it".
The existing build passes no -synctex=1. LocalTex must add it (and read the resulting .synctex.gz).
Verified stack recommendations (deep-research, adversarially confirmed):

Editor: CodeMirror 6 + codemirror-lang-latex@0.4.2 (MIT, Overleaf-derived Lezer grammar: highlighting, command/env autocompletion, folding, hover docs, ref/cite linting). Pin the exact version (low adoption; be ready to fork). Monaco was considered and rejected (heavier, not what Overleaf ships).
Backend pattern: a Node service that shells out to the LaTeX CLI is exactly Overleaf's own production design (CLSI). Enforce a hard compile timeout with child_process.spawn's timeout + killSignal (Windows kills forcefully). CLSI's default is a 60s kill.
Single-chapter: research favored the subfiles package generically, but the project uses \input, so LocalTex uses the proven wrapper+xr approach above (subfiles support is a later optional path if a project adopts it). Cross-ref rule agrees with build.ps1: full compile first to make main.aux, chapter compile reuses it.
SyncTeX: tdurieux/synctex-js (MIT, pure JS, the parser LaTeX Workshop uses) is the cross-platform way. Because this host has native synctex.exe 1.21, LocalTex uses the native binary as primary (synctex view / synctex edit) with synctex-js as fallback.
PDF preview: PDF.js (pdfjs-dist), viewer with inverse-sync overlay (LaTeX Workshop pattern).
Live transport / theming: no verified claim survived (open questions). Decision from first principles: WebSocket (ws / @fastify/websocket) to push compile status + reload; theming via CSS custom properties + presets, persisted to disk. Both are low-risk.
In-browser WASM compile (SwiftLaTeX): AGPL-3.0, and the native MiKTeX backend already exists. Do not reuse; note only as a future fallback.
3. Architecture
Browser (http://localhost:3000)
┌──────────────────────────────────────────────────────────────┐
│  React + Vite SPA                                              │
│  ┌──────────┬───────────────────────────┬──────────────────┐  │
│  │ File tree│  CodeMirror 6 editor       │  PDF.js viewer   │  │
│  │ + upload │  (codemirror-lang-latex)   │  (pdfjs-dist)    │  │
│  │          │  [▶ This file][▶ Chapter]  │  SyncTeX overlay │  │
│  │          │  [▶ Whole] main:[main.tex▾]│  click -> source │  │
│  ├──────────┴───────────────────────────┴──────────────────┤  │
│  │ Log / errors panel (jump-to-line)   Settings (theme)     │  │
│  └──────────────────────────────────────────────────────────┘  │
└───────────────▲───────────────────────────────▲───────────────┘
     REST /api  │            WebSocket /ws       │ (status, reload)
┌───────────────┴───────────────────────────────┴───────────────┐
│  Node + Fastify server (127.0.0.1:3000)                        │
│   /api/projects, /api/tree, /api/file (GET/PUT), /api/upload   │
│   /api/compile  ──► Compile engine ──► spawn powershell.exe    │
│   /api/synctex/{forward,inverse} ──► spawn synctex.exe         │
│   /api/config (theme)  ──► localtex.config.json                │
│  serves built SPA (dist) + PDFs from .localtex-build           │
└───────────────┬───────────────────────────────────────────────┘
                │ child_process.spawn (env inherited: NODE_EXTRA_CA_CERTS)
        ┌───────┴──────────┐        ┌──────────────────┐
        │ localtex-build.ps1│        │ synctex.exe      │
        │ (generalized      │        │ view / edit      │
        │  build.ps1)       │        └──────────────────┘
        │  pdflatex x3      │
        └───────────────────┘
Single origin: Fastify serves both the API and the built SPA, so no CORS. In dev, Vite (5173) proxies /api + /ws to Fastify (3000).

4. Tech stack (pinned)
Backend (localtex/server, ESM, Node 24):

fastify@^5, @fastify/static@^8, @fastify/websocket@^11, @fastify/multipart@^9
chokidar@^4 (file watch for auto-recompile)
adm-zip@^0 (unzip uploaded project archives)
No node-latex — spawn the PowerShell engine directly for full control.
Frontend (localtex/web, Vite + React + TS):

vite@^6, react@^18.3, react-dom@^18.3, typescript@^5
@uiw/react-codemirror@^4 + codemirror-lang-latex@0.4.2 (exact) + peer deps @codemirror/state@^6.6.0, @codemirror/view@^6.41.0, @codemirror/language@^6.12.3, @codemirror/autocomplete@^6, @codemirror/lint@^6, @codemirror/commands@^6
pdfjs-dist@^4.10 (import the worker with Vite's ?url)
No CSS framework required; hand-rolled CSS with design tokens (keeps theming clean).
Engine: PowerShell script spawned via powershell.exe -NoProfile -ExecutionPolicy Bypass -File localtex-build.ps1 ....

Fable may bump patch/minor versions to current stable, but keep codemirror-lang-latex pinned to 0.4.2.

5. Repository layout (after build)
c:\Users\alexm\localtex\
├─ plan_overleaf.md            # this plan (copied from the plan file)
├─ README.md                   # how to run, warm-cache, offline notes
├─ .gitignore                  # node_modules, dist, .localtex-build, workspace runtime
├─ package.json                # root scripts: dev, build, start (workspaces)
├─ localtex.config.json        # persisted theme + settings (created at runtime)
├─ server/
│  ├─ package.json
│  ├─ src/
│  │  ├─ index.js              # Fastify app, static + api + ws, port 3000
│  │  ├─ routes/projects.js    # list/create/open projects in workspace
│  │  ├─ routes/files.js       # tree, read, write, upload (multipart + zip)
│  │  ├─ routes/compile.js     # POST /api/compile {project, target, path}
│  │  ├─ routes/synctex.js     # forward + inverse
│  │  ├─ routes/config.js      # GET/PUT theme config
│  │  ├─ engine/compile.js     # orchestrates the PS engine, timeout/kill, log parse
│  │  ├─ engine/localtex-build.ps1  # generalized copy of MT_latex\build.ps1
│  │  ├─ engine/logparse.js    # small regex .log -> structured diagnostics
│  │  └─ engine/synctex.js     # spawn synctex.exe; parse output
│  └─ workspace/               # projects live here (gitignored); seeded with thesis
│     └─ thesis/               # copied from localtex\thesis on first run
├─ web/
│  ├─ package.json
│  ├─ vite.config.ts           # proxy /api + /ws -> :3000 in dev
│  ├─ index.html
│  └─ src/
│     ├─ main.tsx, App.tsx
│     ├─ components/{FileTree,EditorPane,PdfViewer,Toolbar,LogPanel,SettingsPanel}.tsx
│     ├─ lib/{api.ts, ws.ts, synctex.ts}
│     ├─ theme/{tokens.ts, presets.ts, ThemeProvider.tsx}
│     └─ styles/tokens.css      # :root design-token variables
└─ thesis/                      # existing scaffold (source of the seed project)
6. Compile engine (the core — copy + generalize build.ps1)
Do this first among the hard parts. Copy c:\Users\alexm\MT_latex\build.ps1 to server/src/engine/localtex-build.ps1 and generalize. Keep its proven functions; change only what is listed.

Keep as-is (they already work): Get-MainTexParts (slice preamble at \begin{document}), New-FragmentWrapper, the xr filtered-aux logic, Protect-MissingFiles, the 3-pass Invoke-PdflatexPasses, "success = PDF exists".

Generalize:

Replace hardcoded MT_latex\thesis / chapters\chapter*.tex with parameters: -ProjectRoot, -Main (default main.tex), -Target (whole | file | chapter), -Path (the fragment, relative to project root), -BuildDir (default <ProjectRoot>\.localtex-build), -JobName.
Derive the chapter list + numbering from the actual \input{...} order in the chosen main file (regex the main body), not from a fixed chapters\ glob. A file's chapter index = its position among the main's chapter \inputs. For -Target chapter, emit \setcounter{chapter}{index-1}; appendix -> \appendix; anything else -> nothing.
For -Target file (arbitrary standalone, e.g. an uploaded snippet or a section): wrapper = preamble + \begin{document} + \input{path} + \end{document} (no chapter counter). Still inject the xr block if main.aux exists.
Add to the pdflatex arg array: -synctex=1 and --enable-installer. Final args:
-interaction=nonstopmode -synctex=1 --enable-installer
-output-directory=.localtex-build -jobname=<job> .localtex-build/<job>.tex
cwd = project root (so \input{chapters/..} and \input{pnc/..} resolve). 3 passes.
Emit a small JSON summary to stdout ({ ok, pdf, log, synctex, job }) so the Node layer parses one line instead of scraping.
Auto-detect the main file when not given: the .tex at project root containing \documentclass (prefer main.tex); expose it via /api/projects.
Node wrapper (engine/compile.js):

spawn('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File', engPath, ...args], { cwd: projectRoot, env: process.env, timeout: 120000, killSignal: 'SIGKILL' }). Keep env: process.env so NODE_EXTRA_CA_CERTS and PATH pass through.
On timeout/kill, also taskkill /PID <pid> /T /F as a belt-and-suspenders (kills any pdflatex grandchild).
Read <buildDir>\<job>.log, run logparse.js, return { ok, pdfUrl, diagnostics[] }.
Push status over WS: compile:start, compile:pass, compile:done|error.
logparse.js (small, self-contained; simpler than wrapping the archived CoffeeScript latex-log-parser): scan the .log for ! ... errors, l.<n> line markers, LaTeX Warning: ... on input line <n>, Overfull/Underfull, and MiKTeX ! ... lines; produce { level: 'error'|'warning', file, line, message }[]. Map file+line back to the editor.

Two render depths (small quality win): a quick mode (1 pass) for a single-file preview and the default full (3 passes) for chapters/whole. Expose as a compile option.

7. Backend (Fastify) — endpoints
GET /api/projects -> [{ id, name, mainFile, path }] (scan workspace/).
POST /api/projects -> create empty project { name }.
GET /api/tree?project= -> nested file tree (dirs + .tex/.sty/.bib/img).
GET /api/file?project=&path= -> file text.
PUT /api/file?project=&path= -> save text (guard against path escaping the project root).
POST /api/upload?project= -> multipart: individual files into the tree, or a .zip unpacked (adm-zip) into a new/target project. Enforce a size cap; sanitize entry paths.
POST /api/compile -> { project, target: 'whole'|'file'|'chapter', path, mode } -> runs the engine; returns { ok, pdfUrl, diagnostics }. pdfUrl served from .localtex-build.
GET /api/synctex/forward -> { project, path, line, col } -> synctex view -> { page, x, y, h, v, W, H }.
POST /api/synctex/inverse -> { project, page, x, y } -> synctex edit -> { file, line }.
GET/PUT /api/config -> read/write localtex.config.json (theme + settings).
GET /pdf/* -> static serve of build-dir PDFs. /* -> built SPA (SPA fallback).
GET /ws -> WebSocket: compile lifecycle + reload after a successful compile.
Security: single-user localhost only, bound to 127.0.0.1. Still validate every path stays within its project root (path.resolve + prefix check) to avoid traversal.

First-run seed: if workspace/thesis is missing, copy localtex\thesis into it.

8. Frontend (React + Vite) — layout & the render buttons
Three-pane layout mirroring the Overleaf screenshot: file tree (left), editor (center), PDF viewer (right), with a bottom log/errors panel and a Settings button (top-right).

File tree (FileTree.tsx): project switcher dropdown; tree with icons; click opens a file in the editor; an Upload button + drag-drop zone (files or .zip); "New file" / "New project".

Editor (EditorPane.tsx): @uiw/react-codemirror with latex() from codemirror-lang-latex, line numbers, folding, the CM6 theme derived from the active design tokens. Debounced autosave (PUT /api/file). Cursor position tracked for forward SyncTeX. Diagnostics from the last compile shown as CM6 lint underlines + gutter markers.

Toolbar (Toolbar.tsx) — the critical feature. For the active file, a button row:

▶ This file -> POST /api/compile {target:'file', path:<active>}. Renders the open .tex standalone (preamble + \input{thisfile}). Works for any file, including uploads and sections.
▶ This chapter -> {target:'chapter', path:<active>}. Shown when the active file is one of the main's chapter \inputs; renders it with correct \setcounter{chapter} and cross-refs (via xr + the last main.aux).
▶ Whole (main) -> {target:'whole'}. Compiles the selected main document fully and refreshes main.aux (so subsequent chapter renders resolve cross-references).
A main-file selector (dropdown, default main.tex) next to the buttons.
A Recompile button that repeats the last target (the green-button habit).
A quick/full toggle (1 vs 3 passes).
Guidance surfaced in the UI: if a chapter render shows undefined refs, prompt "Run Whole once to enable cross-references" (mirrors build.ps1's warning).

PDF viewer (PdfViewer.tsx): pdfjs-dist rendering pages to canvas; page nav, zoom, fit-width. After a successful compile the WS reload swaps the PDF (re-render only, keep scroll). Holds an invisible per-page overlay for SyncTeX (see below).

Log panel (LogPanel.tsx): tabs for Errors / Warnings / raw log; each diagnostic is a click that jumps the editor to file:line.

9. SyncTeX click-to-sync (flagged must-have)
Compile always with -synctex=1 (already added to the engine). Use native synctex.exe.

Forward (editor -> PDF): on a keyboard shortcut / gutter click, call /api/synctex/forward with the active file, line, col. Backend runs synctex view -i <line>:<col>:<file> -o <buildDir>\<job>.pdf and parses Page:, x, y, h, v, W, H. Frontend scrolls the PDF to that page and flashes a highlight box at the mapped coordinates (convert TeX pts -> PDF.js viewport).
Inverse (PDF -> editor): on PDF double-click, map the click to PDF page + PDF-space x/y, call /api/synctex/inverse; backend runs synctex edit -o <page>:<x>:<y>:<buildDir>\<job>.pdf and parses Input: + Line:. Frontend focuses the editor, opens the returned file if needed, and moves the cursor to the line.
Fallback: if synctex.exe is unavailable, parse <job>.synctex.gz with synctex-js (vendored). Keep the same /api/synctex/* contract so the frontend does not change.
10. Theming (presets + accent, persisted)
Design tokens (styles/tokens.css, CSS custom properties on :root): --lt-bg, --lt-surface, --lt-surface-2, --lt-text, --lt-muted, --lt-border, --lt-accent, --lt-accent-hover, --lt-editor-bg, --lt-editor-text, --lt-gutter, --lt-selection, --lt-pdf-bg, --lt-error, --lt-warning, --lt-success.

Presets (theme/presets.ts): light, dark, sepia, solarized (light+dark variants), each a full token map. Plus a "system" option that follows prefers-color-scheme.

Accent: a color picker; sets --lt-accent and derives --lt-accent-hover (programmatic darken/lighten). Accent overrides the preset's accent.

Persistence: ThemeProvider loads from localStorage for instant paint, then GET /api/config; on change, PUT /api/config -> writes localtex.config.json on disk (so it survives restarts and works offline). CM6 editor theme and PDF viewer background are derived from the same tokens, so the whole UI (chrome + editor + PDF pane) recolors together.

Settings panel: preset dropdown + accent picker; an "Advanced" disclosure to edit any individual token (covers "fully configurable" without shipping a full theme IDE). A "Reset to preset" button.

11. Upload + offline
Upload flow: drag-drop or button -> /api/upload. Single files land in the current project's tree; a .zip is unpacked into a new project (name from the archive) so a whole Overleaf export works in one drop. Sanitize zip entry paths (no ..), cap total size.
Offline: everything runs locally. The one online dependency is MiKTeX fetching a package it has not installed yet. Mitigation, documented in README: run Whole (main) once while online so --enable-installer fetches every package the thesis needs; after that, compiles are fully offline. For brand-new uploaded projects using exotic packages, the same one-time online warm-up applies.
Optional auto-recompile: a per-project toggle; chokidar watches the project and, when on, debounces (~1.5s) then recompiles the last target and pushes reload. Off by default (the user flagged only SyncTeX as must-have; keep manual compile the default).
12. Milestones for Fable (each ends runnable + verifiable)
Build in this order. After each milestone: start the app, run the acceptance check, commit.

M0 — Scaffold & one-command run. git init in localtex; .gitignore; root package.json with workspaces + scripts (dev runs server+Vite via concurrently; build; start serves built SPA on :3000). Fastify server returns a blank three-pane shell; Vite app renders the empty layout. Acceptance: npm run dev -> http://localhost:5173 shows the 3-pane layout; npm start after npm run build serves it on http://localhost:3000.

M1 — File model + tree + editor. Workspace scan, seed thesis, /api/tree, /api/file GET/PUT. File tree UI; open a file in CM6 with codemirror-lang-latex highlighting; debounced save. Acceptance: open thesis/pnc/commands.tex -> LaTeX highlighting; edit a char, reload, change persisted.

M2 — Compile engine. Copy + generalize build.ps1 -> localtex-build.ps1; engine/compile.js with spawn+timeout+taskkill and logparse.js; /api/compile. Acceptance: with a populated main (use MT_latex\thesis copied in, or paste chapter content), Whole produces a PDF file on disk; This chapter on chapter3 produces a PDF whose heading reads "Chapter 3" (numbering correct); an injected \ref to another chapter resolves after a prior Whole build.

M3 — PDF viewer + render buttons + log panel. PDF.js viewer; Toolbar with the 3 buttons + main selector + Recompile + quick/full; WS reload; LogPanel with jump-to-line. Acceptance: click each button -> PDF updates in the right pane; introduce a \undefinedcmd -> error appears in the panel and clicking it jumps the editor to the right line.

M4 — SyncTeX click-to-sync. /api/synctex/forward|inverse via synctex.exe; PDF overlay; editor shortcut. Acceptance: double-click a paragraph in the PDF -> editor cursor jumps to that source line; trigger forward sync from a line -> PDF scrolls and flashes the matching spot.

M5 — Theming. Tokens, presets (light/dark/sepia/solarized) + accent picker, Settings panel, persist to localtex.config.json + localStorage; CM6 + PDF bg follow tokens. Acceptance: switch preset and change accent -> chrome, editor, and PDF background all recolor; reload the page -> choice persists (served from disk).

M6 — Upload + projects + offline polish. Multipart + zip upload; new/open project; optional auto-recompile toggle; README with the warm-cache/offline note. Acceptance: upload a standalone .tex (and separately a .zip project) -> it appears in the tree -> This file renders it; disconnect network (after one warm-up) -> compile still succeeds.

M7 — Finalize. End-to-end pass of the acceptance script below; polish; README.md; commit; tag v1.

13. End-to-end verification (run at M7)
npm install at root (deps resolve over the Norton proxy — confirms env is intact).
npm run build && npm start -> open http://localhost:3000.
Thesis project is seeded and listed; file tree shows main.tex, ch1..ch6, pnc/.
Whole renders the full PDF; This chapter on a chapter renders with correct numbering; a cross-chapter \ref resolves after Whole.
This file on an arbitrary .tex renders it standalone.
SyncTeX: PDF double-click -> source line; forward sync -> PDF location. Both directions.
Errors panel: an injected error surfaces with a working jump-to-line.
Theme: change preset + accent; reload; persisted.
Upload a .tex and a .zip; render the uploaded file; confirm one compile works with the network off (post warm-up). Use the verify / run skill to drive the browser for steps 3-9 where possible.
14. Gotchas checklist (paste into the engine as comments)
 --enable-installer on every pdflatex call; warm the cache online once (AutoInstall=2 hangs otherwise).
 Spawn children with env: process.env (keep NODE_EXTRA_CA_CERTS); curl steps use --ssl-no-revoke.
 Bind 127.0.0.1:3000 (8080 is taken); Vite dev 5173 with proxy.
 Judge compile success by "PDF exists", not exit code; delete stale <job>.pdf first.
 Plain xr, never xr-hyper (hyperref crash on this MiKTeX).
 Full build before chapter build (produces main.aux for cross-refs).
 Timeout + killSignal:'SIGKILL' + taskkill /T /F to kill pdflatex grandchildren.
 Spawn .ps1 via powershell.exe -NoProfile -ExecutionPolicy Bypass -File ... (not execFile of the .ps1).
 Pin codemirror-lang-latex@0.4.2; vendor fallback if it breaks.
 pdfjs-dist worker via Vite ?url import; set GlobalWorkerOptions.workerSrc.
 Validate every path stays inside its project root (no traversal).
 git init localtex + .gitignore before npm install.
15. How Fable should execute this
Orchestrate, don't do it all in one context. Main Fable agent orchestrates; spawn one fresh subagent per milestone (M0..M7) with an explicit handoff summary carrying the locked constraints (Section 2) and the previous milestone's output notes.
Use Sonnet for the implementation subagents (conserve credits); reserve heavier reasoning for the compile-engine milestone (M2) if a subagent stalls.
Persist handoffs to disk. Each subagent writes a short NOTES-M<n>.md to the scratch dir; pass the path (not the full text) to the next subagent to keep contexts lean.
Verify after every milestone with the run/verify skill (drive the actual app in the browser); do not advance on green tests alone.
Commit per milestone on a feature branch inside the localtex repo (created in M0).
Do not touch anything outside c:\Users\alexm\localtex\ except reading the reference MT_latex\build.ps1 during M2.
Open decisions already resolved (record)
Theme depth: presets + accent (not a full live token IDE; Advanced disclosure covers edge cases).
Engine: copy + generalize build.ps1 into localtex, Node spawns it (native TS port is a later optional refactor).
Must-have beyond render buttons: SyncTeX click-to-sync.
Scope: workspace + upload + offline, seeded with the thesis; open any uploaded project.