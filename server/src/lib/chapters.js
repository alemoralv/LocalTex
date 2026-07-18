// Chapter/appendix/notation classification for a main .tex file's \input
// list -- a JS mirror of localtex-build.ps1's Get-InputTargets, used only to
// answer "is this file one of the main's chapter \inputs?" for the M3
// Toolbar's "This chapter" button. Not used by the compile engine itself
// (the PS script does its own classification at compile time); this exists
// purely to drive the UI without a round-trip through PowerShell.
//
// Classification rules (must stay in sync with Get-InputTargets in
// localtex-build.ps1):
//   - An \input{...} occurring after \appendix's position in the document
//     body -> category 'appendix'.
//   - Else, one whose basename matches /notation/i -> category 'notation'.
//   - Else -> category 'chapter', numbered sequentially in \input order
//     among only the 'chapter' category (1-based).

import fs from 'node:fs';
import path from 'node:path';

const INPUT_RE = /\\input\{([^}]+)\}/g;

/**
 * @param {string} mainAbsPath absolute path to the main .tex file
 * @returns {{ path: string, category: 'chapter'|'notation'|'appendix', index: number|null }[]}
 */
export function getInputTargets(mainAbsPath) {
  const content = fs.readFileSync(mainAbsPath, 'utf8');
  const beginIdx = content.indexOf('\\begin{document}');
  const body = beginIdx >= 0 ? content.slice(beginIdx) : content;
  const appendixIdx = body.indexOf('\\appendix');

  const targets = [];
  let chapterCounter = 0;
  let match;
  INPUT_RE.lastIndex = 0;
  while ((match = INPUT_RE.exec(body))) {
    const rawPath = match[1].trim();
    const pos = match.index;
    const basename = path.basename(rawPath, path.extname(rawPath));

    let category = 'chapter';
    if (appendixIdx >= 0 && pos > appendixIdx) {
      category = 'appendix';
    } else if (/notation/i.test(basename)) {
      category = 'notation';
    }

    let index = null;
    if (category === 'chapter') {
      chapterCounter += 1;
      index = chapterCounter;
    }

    targets.push({ path: rawPath.replace(/\\/g, '/'), category, index });
  }

  return targets;
}

/**
 * Normalizes a project-relative .tex path for comparison against \input
 * targets, which may omit the .tex extension (LaTeX \input adds it
 * implicitly): strips a trailing .tex (case-insensitive) and leading './'.
 */
export function normalizeFragmentPath(p) {
  return String(p ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\.tex$/i, '');
}
