#Requires -Version 5.1
<#
  localtex-build.ps1 -- LocalTex compile engine (M2)

  Generalized copy of MT_latex\build.ps1. Reuses its proven functions
  (preamble/body slicing, fragment wrapper synthesis, the filtered-aux xr
  trick, "PDF exists" success judging, 3-pass pdflatex) but replaces the
  hardcoded MT_latex\thesis paths and chapterN.tex glob with parameters and
  \input-order-derived chapter numbering, so it works for any project that
  follows the same \input{...} / manual-bibliography conventions.

  Usage (called by server/src/engine/compile.js via
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ...`):

    .\localtex-build.ps1 -ProjectRoot <dir> -Target whole
    .\localtex-build.ps1 -ProjectRoot <dir> -Target chapter -Path chapters/chapter3.tex
    .\localtex-build.ps1 -ProjectRoot <dir> -Target file    -Path chapters/notation.tex -Mode quick

  Always emits exactly one JSON object as the LAST line of stdout:
    { "ok": bool, "pdf": <abs path|null>, "log": <abs path|null>,
      "synctex": <abs path|null>, "job": <string>, "error"?: <string> }
  Everything else printed before that line is human-readable progress/diagnostic
  chatter (Write-Host) and MUST be ignored by callers other than for debugging.

  ---------------------------------------------------------------------------
  GOTCHAS CHECKLIST (plan_overleaf.md section 14) -- keep these true here:
  - --enable-installer on every pdflatex call; warm the cache online once
    (MiKTeX AutoInstall=2 prompt-mode hangs an unattended compile otherwise).
  - Spawn children with env: process.env (keep NODE_EXTRA_CA_CERTS); curl
    steps use --ssl-no-revoke. (Node-side responsibility; this script just
    inherits whatever environment powershell.exe was given.)
  - Bind 127.0.0.1:3000 (8080 is taken); Vite dev 5173 with proxy. (N/A here.)
  - Judge compile success by "PDF exists", not exit code; delete stale
    <job>.pdf first (nonstopmode returns nonzero on warnings/pre-existing
    source errors even when a usable PDF was produced).
  - Plain xr, never xr-hyper (hyperref crash on this MiKTeX).
  - Full build before chapter build (produces main.aux for cross-refs).
  - Timeout + killSignal:'SIGKILL' + taskkill /T /F to kill pdflatex
    grandchildren. (Node-side responsibility -- see engine/compile.js.)
  - Spawn .ps1 via `powershell.exe -NoProfile -ExecutionPolicy Bypass -File
    ...` (not execFile of the .ps1 directly).
  - Validate every path stays inside its project root (no traversal) -- this
    script re-validates -Path defensively even though the Node layer
    (server/src/lib/workspace.js resolveSafePath) already checked it.
  ---------------------------------------------------------------------------
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$ProjectRoot,

    [string]$Main = 'main.tex',

    [Parameter(Mandatory = $true)]
    [ValidateSet('whole', 'file', 'chapter')]
    [string]$Target,

    [string]$Path = '',

    [string]$BuildDir = '',

    [string]$JobName = '',

    [ValidateSet('quick', 'full')]
    [string]$Mode = 'full'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Small IO helpers (verbatim from build.ps1)
# ---------------------------------------------------------------------------

function Write-Utf8NoBom {
    param([string]$FilePath, [string]$Content)
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($FilePath, $Content, $enc)
}

function Read-Utf8 {
    param([string]$FilePath)
    [System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)
}

function Initialize-Dir {
    param([string]$Dir)
    if (-not (Test-Path -LiteralPath $Dir)) {
        New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    }
}

function Sanitize-JobName {
    param([string]$Name)
    return ($Name -replace '[^A-Za-z0-9_-]', '_')
}

# Defense-in-depth path-traversal guard (Node already validates -Path via
# server/src/lib/workspace.js resolveSafePath before spawning us).
function Assert-PathInsideRoot {
    param([string]$Root, [string]$RelPath)
    $candidate = Join-Path $Root ($RelPath -replace '/', '\')
    $full = [System.IO.Path]::GetFullPath($candidate)
    $rootWithSep = if ($Root.EndsWith('\')) { $Root } else { "$Root\" }
    if ($full -ne $Root -and -not $full.StartsWith($rootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Path escapes project root: $RelPath"
    }
    return $full
}

# ---------------------------------------------------------------------------
# main.tex parsing (Get-MainTexParts, kept from build.ps1, generalized to a
# -MainTexPath parameter instead of a closed-over global; bibliography is
# now optional so this also tolerates BibTeX-based / bib-less projects)
# ---------------------------------------------------------------------------

function Get-MainTexParts {
    param([string]$MainTexPath)
    $content = Read-Utf8 $MainTexPath

    $beginDocIdx = $content.IndexOf('\begin{document}')
    if ($beginDocIdx -lt 0) {
        throw "Cannot locate \begin{document} in $MainTexPath"
    }
    $preamble = $content.Substring(0, $beginDocIdx)
    $body = $content.Substring($beginDocIdx)

    $bibBegin = $content.IndexOf('\begin{thebibliography}')
    $bibEndMarker = '\end{thebibliography}'
    $bibEnd = $content.IndexOf($bibEndMarker)
    $bibliography = ''
    if ($bibBegin -ge 0 -and $bibEnd -ge 0) {
        $bibliography = $content.Substring($bibBegin, $bibEnd - $bibBegin + $bibEndMarker.Length)
    }

    return @{
        Preamble     = $preamble
        Body         = $body
        Bibliography = $bibliography
        FullContent  = $content
    }
}

# Reads the content of every \input{...} target found directly in the
# preamble (e.g. pnc/packages.tex, pnc/commands.tex), so Get-InjectedPackages
# can see packages loaded indirectly, without hardcoding those filenames.
function Get-PreambleInputTexts {
    param([string]$ProjectRoot, [string]$Preamble)
    $texts = New-Object System.Collections.Generic.List[string]
    $inputPattern = New-Object System.Text.RegularExpressions.Regex('\\input\{([^}]+)\}')
    foreach ($m in $inputPattern.Matches($Preamble)) {
        $rel = $m.Groups[1].Value.Trim()
        $abs1 = Join-Path $ProjectRoot ($rel -replace '/', '\')
        $abs2 = "$abs1.tex"
        $abs = $null
        if (Test-Path -LiteralPath $abs1) { $abs = $abs1 }
        elseif (Test-Path -LiteralPath $abs2) { $abs = $abs2 }
        if ($abs) { $texts.Add((Read-Utf8 $abs)) }
    }
    return ($texts -join "`n")
}

# Packages the wrapper may need that nothing in the project's own preamble
# loads (e.g. some notation/appendix fragments use \begin{comment}). Sources
# are read-only, so we inject into the generated wrapper instead.
function Get-InjectedPackages {
    param([string[]]$SourceTexts)
    $allSrc = (($SourceTexts | Where-Object { $_ })) -join "`n"
    $inject = ''
    if ($allSrc -notmatch '\\usepackage(\[[^\]]*\])?\{[^}]*comment[^}]*\}') {
        $inject += "% Injected by localtex-build.ps1: provides \begin{comment}, in case a fragment uses it`n\usepackage{comment}`n"
    }
    return $inject
}

# ---------------------------------------------------------------------------
# Chapter/appendix/notation classification, derived from the actual
# \input{...} order in the main file's body -- NOT from a chapterN.tex glob,
# so this generalizes beyond the thesis's own naming convention.
# ---------------------------------------------------------------------------

function Get-InputTargets {
    param([string]$Body)
    $appendixIdx = $Body.IndexOf('\appendix')
    $inputPattern = New-Object System.Text.RegularExpressions.Regex('\\input\{([^}]+)\}')
    $targets = New-Object System.Collections.Generic.List[object]
    $chapterCounter = 0
    foreach ($m in $inputPattern.Matches($Body)) {
        $rawPath = $m.Groups[1].Value.Trim()
        $pos = $m.Index
        $basename = [System.IO.Path]::GetFileNameWithoutExtension($rawPath)

        # An \input after \appendix is the appendix fragment; one whose
        # filename mentions "notation" gets no counter; everything else
        # occurring before \appendix is a numbered chapter, in \input order.
        $category = 'chapter'
        if ($appendixIdx -ge 0 -and $pos -gt $appendixIdx) {
            $category = 'appendix'
        } elseif ($basename -match '(?i)notation') {
            $category = 'notation'
        }

        $chapterIndex = $null
        if ($category -eq 'chapter') {
            $chapterCounter++
            $chapterIndex = $chapterCounter
        }

        $targets.Add([PSCustomObject]@{
            RawPath      = $rawPath
            Category     = $category
            ChapterIndex = $chapterIndex
        })
    }
    return $targets
}

# Looks up the PreInput (\setcounter{chapter}{N-1} / \appendix / '') for a
# requested fragment path by matching it against the main's \input targets
# (tolerant of a missing .tex extension on either side).
function Get-FragmentPreInput {
    param([object[]]$Targets, [string]$RequestedPath)
    $reqNorm = ($RequestedPath -replace '\\', '/')
    $reqWithExt = if ($reqNorm -match '\.tex$') { $reqNorm } else { "$reqNorm.tex" }
    foreach ($t in $Targets) {
        $tNorm = ($t.RawPath -replace '\\', '/')
        $tWithExt = if ($tNorm -match '\.tex$') { $tNorm } else { "$tNorm.tex" }
        if ($tWithExt -eq $reqWithExt) {
            switch ($t.Category) {
                'chapter'  { return @{ PreInput = "\setcounter{chapter}{$($t.ChapterIndex - 1)}"; Category = 'chapter'; Index = $t.ChapterIndex } }
                'appendix' { return @{ PreInput = '\appendix'; Category = 'appendix' } }
                'notation' { return @{ PreInput = ''; Category = 'notation' } }
            }
        }
    }
    return $null
}

# ---------------------------------------------------------------------------
# Wrap missing \input{} / \includegraphics{} targets with \IfFileExists
# (verbatim from build.ps1, generalized to -ProjectRoot). Only applied to
# the whole-document wrapper, matching build.ps1's New-ThesisWrapper.
# ---------------------------------------------------------------------------

function Protect-MissingFiles {
    param([string]$Content, [string]$ProjectRoot)

    $inputPattern = New-Object System.Text.RegularExpressions.Regex('\\input\{([^}]+)\}')
    $matches1 = $inputPattern.Matches($Content)
    $replacements = @{}
    foreach ($m in $matches1) {
        $p = $m.Groups[1].Value
        $abs1 = Join-Path $ProjectRoot $p
        $abs2 = Join-Path $ProjectRoot ($p + '.tex')
        if (-not ((Test-Path -LiteralPath $abs1) -or (Test-Path -LiteralPath $abs2))) {
            $safe = $p -replace '\\', '/'
            $original = $m.Value
            $replacement = '\IfFileExists{' + $safe + '}{\input{' + $safe + '}}{\typeout{BUILD-SKIP: ' + $safe + '}}'
            if (-not $replacements.ContainsKey($original)) {
                $replacements[$original] = $replacement
            }
        }
    }
    $result = $Content
    foreach ($key in $replacements.Keys) {
        $result = $result.Replace($key, $replacements[$key])
    }

    $imgPattern = New-Object System.Text.RegularExpressions.Regex('\\includegraphics(\[[^\]]*\])?\{([^}]+)\}')
    $matches2 = $imgPattern.Matches($result)
    $replacements2 = @{}
    foreach ($m in $matches2) {
        $opts = $m.Groups[1].Value
        $p = $m.Groups[2].Value
        $abs = Join-Path $ProjectRoot $p
        $exists = (Test-Path -LiteralPath $abs) -or `
                  (Test-Path -LiteralPath ($abs + '.png')) -or `
                  (Test-Path -LiteralPath ($abs + '.pdf')) -or `
                  (Test-Path -LiteralPath ($abs + '.jpg')) -or `
                  (Test-Path -LiteralPath ($abs + '.eps'))
        if (-not $exists) {
            $safe = $p -replace '\\', '/'
            $original = $m.Value
            if ($opts) {
                $replacement = '\IfFileExists{' + $safe + '}{\includegraphics' + $opts + '{' + $safe + '}}{\typeout{BUILD-SKIP-IMG: ' + $safe + '}}'
            } else {
                $replacement = '\IfFileExists{' + $safe + '}{\includegraphics{' + $safe + '}}{\typeout{BUILD-SKIP-IMG: ' + $safe + '}}'
            }
            if (-not $replacements2.ContainsKey($original)) {
                $replacements2[$original] = $replacement
            }
        }
    }
    foreach ($key in $replacements2.Keys) {
        $result = $result.Replace($key, $replacements2[$key])
    }

    return $result
}

# ---------------------------------------------------------------------------
# pdflatex driver -- 3 (full) or 1 (quick) passes; success = "PDF exists".
# Delete stale <job>.pdf first so "exists" reliably means "this run produced
# it" (nonstopmode exits nonzero even on pre-existing source errors that
# still yield a usable PDF).
# ---------------------------------------------------------------------------

function Invoke-PdflatexPasses {
    param(
        [string]$JobName,
        [string]$BuildDir,
        [string]$ProjectRoot,
        [int]$Passes
    )

    $logPath = Join-Path $BuildDir "$JobName.log"
    $pdfInBuild = Join-Path $BuildDir "$JobName.pdf"

    if (Test-Path -LiteralPath $pdfInBuild) {
        Remove-Item -Path $pdfInBuild -Force
    }

    $pdfArgs = @(
        '-interaction=nonstopmode',
        '-synctex=1',
        '--enable-installer',
        "-output-directory=$BuildDir",
        "-jobname=$JobName",
        (Join-Path $BuildDir "$JobName.tex")
    )

    Write-Host ""
    Write-Host "  pdflatex $($pdfArgs -join ' ')" -ForegroundColor Cyan
    Write-Host "  (cwd: $ProjectRoot, $Passes pass(es))" -ForegroundColor DarkGray
    Write-Host ""

    $exitCode = 0
    Push-Location $ProjectRoot
    try {
        for ($pass = 1; $pass -le $Passes; $pass++) {
            Write-Host "  Pass $pass/$Passes..." -ForegroundColor DarkGray
            # IMPORTANT: when this script's own stdout is redirected (e.g. spawned by
            # Node's child_process with piped stdio -- which is always the case in
            # production), PowerShell has no real console to hand the native process's
            # stdout to, so it instead folds every line pdflatex prints into *this
            # function's own return pipeline* as plain strings. That silently turns
            # $runResult from a hashtable into a mixed array and breaks $runResult.Ok
            # downstream. Redirect all pdflatex streams to $null here -- the .log file
            # already has everything (Node reads it via logparse.js), so nothing is lost.
            & pdflatex.exe @pdfArgs *> $null
            $exitCode = $LASTEXITCODE
            $pdfNow = Test-Path -LiteralPath $pdfInBuild
            if ($exitCode -ne 0 -and -not $pdfNow) {
                Write-Host "  Pass $pass failed with exit $exitCode and no PDF -- stopping." -ForegroundColor Red
                break
            }
        }
    } finally {
        Pop-Location
    }

    $pdfExists = Test-Path -LiteralPath $pdfInBuild
    if ($pdfExists -and $exitCode -ne 0) {
        Write-Host "  pdflatex exit $exitCode but PDF was produced -- treating as success." -ForegroundColor Yellow
    }

    return @{
        Ok       = $pdfExists
        ExitCode = $exitCode
        Pdf      = $(if ($pdfExists) { $pdfInBuild } else { $null })
        Log      = $(if (Test-Path -LiteralPath $logPath) { $logPath } else { $null })
    }
}

# ---------------------------------------------------------------------------
# Main dispatch
# ---------------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $ProjectRoot)) {
    $err = [ordered]@{ ok = $false; pdf = $null; log = $null; synctex = $null; job = ''; error = "ProjectRoot not found: $ProjectRoot" }
    Write-Output ($err | ConvertTo-Json -Compress)
    exit 1
}
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).ProviderPath

if (-not $BuildDir) { $BuildDir = Join-Path $ProjectRoot '.localtex-build' }

$script:ResolvedJobName = ''

try {
    Initialize-Dir $BuildDir

    $MainTexPath = Join-Path $ProjectRoot $Main
    if (-not (Test-Path -LiteralPath $MainTexPath)) {
        throw "Main file not found: $MainTexPath"
    }

    $parts = Get-MainTexParts -MainTexPath $MainTexPath
    $mainBaseNoExt = [System.IO.Path]::GetFileNameWithoutExtension($Main)
    $FullJobName = Sanitize-JobName $mainBaseNoExt   # the "last full build" job name used for xr

    $passes = if ($Mode -eq 'quick') { 1 } else { 3 }

    if ($Target -eq 'whole') {
        if (-not $JobName) { $JobName = $FullJobName }
        $JobName = Sanitize-JobName $JobName
        $script:ResolvedJobName = $JobName

        Write-Host "=== Whole build ($Main) -> job '$JobName' ===" -ForegroundColor White

        $wrapped = Protect-MissingFiles -Content $parts.FullContent -ProjectRoot $ProjectRoot
        $preambleInputTexts = Get-PreambleInputTexts -ProjectRoot $ProjectRoot -Preamble $parts.Preamble
        $inject = Get-InjectedPackages -SourceTexts @($parts.FullContent, $preambleInputTexts)
        if ($inject) {
            $idx = $wrapped.IndexOf('\begin{document}')
            $wrapped = $wrapped.Substring(0, $idx) + $inject + $wrapped.Substring($idx)
        }
        $wrapperPath = Join-Path $BuildDir "$JobName.tex"
        Write-Utf8NoBom -FilePath $wrapperPath -Content $wrapped
        Write-Host "  Generated: $wrapperPath" -ForegroundColor Cyan

    } else {
        # Target is 'file' or 'chapter'
        if (-not $Path) { throw "-Path is required for -Target $Target" }
        $fragmentRel = ($Path -replace '\\', '/')
        $fragmentAbs = Assert-PathInsideRoot -Root $ProjectRoot -RelPath $fragmentRel
        if (-not (Test-Path -LiteralPath $fragmentAbs)) {
            throw "Fragment file not found: $fragmentAbs"
        }
        $fragmentText = Read-Utf8 $fragmentAbs

        $preInput = ''
        if ($Target -eq 'chapter') {
            $targets = Get-InputTargets -Body $parts.Body
            $found = Get-FragmentPreInput -Targets $targets -RequestedPath $fragmentRel
            if ($found) {
                $preInput = $found.PreInput
                Write-Host "  Chapter classification: $($found.Category) (PreInput: '$preInput')" -ForegroundColor Cyan
            } else {
                Write-Host "  WARNING: '$fragmentRel' not found among ${Main}'s \input targets -- no chapter counter injected." -ForegroundColor Yellow
            }
        }

        if (-not $JobName) {
            $baseName = Sanitize-JobName ([System.IO.Path]::GetFileNameWithoutExtension($fragmentRel))
            $JobName = "${Target}_${baseName}"
        }
        $JobName = Sanitize-JobName $JobName
        $script:ResolvedJobName = $JobName

        Write-Host "=== $Target build ($fragmentRel) -> job '$JobName' ===" -ForegroundColor White

        # Bibliography block only if the fragment actually cites something.
        $bibBlock = ''
        if ($parts.Bibliography -and ($fragmentText -match '\\cite')) {
            $bibBlock = "`n`n" + $parts.Bibliography
        }

        # Cross-refs: xr against a filtered copy of the last full build's
        # .aux (own \newlabel/\bibcite/LastPage entries stripped so external
        # refs resolve unprefixed without "multiply defined" warnings).
        # PLAIN xr -- xr-hyper crashes this hyperref/MiKTeX combo.
        $thesisAux = Join-Path $BuildDir "$FullJobName.aux"
        $xrBlock = ''
        if (Test-Path -LiteralPath $thesisAux) {
            $ownLabels = @{}
            foreach ($m in [regex]::Matches($fragmentText, '\\label\{([^}]+)\}')) { $ownLabels[$m.Groups[1].Value] = $true }
            foreach ($m in [regex]::Matches($parts.Bibliography, '\\bibitem\{([^}]+)\}')) { $ownLabels[$m.Groups[1].Value] = $true }
            $ownLabels['LastPage'] = $true

            $auxLines = [System.IO.File]::ReadAllLines($thesisAux, [System.Text.Encoding]::UTF8)
            $filtered = New-Object System.Collections.Generic.List[string]
            foreach ($line in $auxLines) {
                $keep = $true
                $lm = [regex]::Match($line, '^\\(?:newlabel|bibcite)\{([^}@]+)(@cref)?\}')
                if ($lm.Success -and $ownLabels.ContainsKey($lm.Groups[1].Value)) { $keep = $false }
                if ($keep) { $filtered.Add($line) }
            }
            $xrAuxName = "xr_${JobName}"
            $xrAuxPath = Join-Path $BuildDir "$xrAuxName.aux"
            [System.IO.File]::WriteAllLines($xrAuxPath, $filtered, (New-Object System.Text.UTF8Encoding($false)))
            $xrBlock = "`n% Cross-references from last full build`n\usepackage{xr}`n\externaldocument{.localtex-build/$xrAuxName}`n"
            Write-Host "  Cross-refs: $FullJobName.aux found -- injecting xr (filtered aux)." -ForegroundColor Cyan
        } else {
            Write-Host "  NOTICE: $FullJobName.aux not found. Run a Whole build once to enable cross-references." -ForegroundColor Yellow
        }

        $preambleInputTexts = Get-PreambleInputTexts -ProjectRoot $ProjectRoot -Preamble $parts.Preamble
        $inject = Get-InjectedPackages -SourceTexts @($parts.FullContent, $preambleInputTexts, $fragmentText)

        $preInputBlock = ''
        if ($preInput) { $preInputBlock = $preInput + "`n" }

        $wrapper = $parts.Preamble + $inject + $xrBlock + "`n\begin{document}`n" + $preInputBlock + "\input{$fragmentRel}" + $bibBlock + "`n`n\end{document}`n"
        $wrapperPath = Join-Path $BuildDir "$JobName.tex"
        Write-Utf8NoBom -FilePath $wrapperPath -Content $wrapper
        Write-Host "  Generated: $wrapperPath" -ForegroundColor Cyan
    }

    $runResult = Invoke-PdflatexPasses -JobName $JobName -BuildDir $BuildDir -ProjectRoot $ProjectRoot -Passes $passes

    $synctexPath = Join-Path $BuildDir "$JobName.synctex.gz"
    if (-not (Test-Path -LiteralPath $synctexPath)) { $synctexPath = $null }

    $result = [ordered]@{
        ok      = $runResult.Ok
        pdf     = $runResult.Pdf
        log     = $runResult.Log
        synctex = $synctexPath
        job     = $JobName
    }
    Write-Output ($result | ConvertTo-Json -Compress)
    if (-not $runResult.Ok) { exit 1 }
    exit 0

} catch {
    $errLog = $null
    if ($script:ResolvedJobName) {
        $candidateLog = Join-Path $BuildDir "$($script:ResolvedJobName).log"
        if (Test-Path -LiteralPath $candidateLog) { $errLog = $candidateLog }
    }
    $errResult = [ordered]@{
        ok      = $false
        pdf     = $null
        log     = $errLog
        synctex = $null
        job     = $script:ResolvedJobName
        error   = $_.Exception.Message
    }
    Write-Output ($errResult | ConvertTo-Json -Compress)
    exit 1
}
