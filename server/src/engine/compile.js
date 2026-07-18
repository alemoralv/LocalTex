// Orchestrates localtex-build.ps1 via child_process.spawn: builds the arg
// array, enforces a hard timeout with a taskkill belt-and-suspenders (Windows
// doesn't reliably cascade-kill a PowerShell child's own pdflatex.exe
// grandchild on a plain SIGKILL of the top PID), parses the engine's final
// JSON stdout line, and runs the resulting .log through logparse.js.

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLog } from './logparse.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ENGINE_SCRIPT = path.join(__dirname, 'localtex-build.ps1');

// The plan's spec default is 120s; this thesis is heavy (amsmath/tikz/
// mdframed, 150+ pages), so M2 explicitly overrides to 5 minutes per the
// task brief -- a cold whole-build with MiKTeX package installs can take a
// few minutes on first run.
export const COMPILE_TIMEOUT_MS = 300000;

/**
 * Scans stdout for the LAST line that parses as JSON (the engine always
 * ends with exactly one JSON object, but may have printed Write-Host
 * progress chatter before it).
 */
function parseFinalJsonLine(stdout) {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // keep scanning backward -- Write-Host lines aren't JSON
    }
  }
  return null;
}

/**
 * Runs the compile engine once and returns a normalized result.
 *
 * @param {object} opts
 * @param {string} opts.projectRoot absolute path to the project dir
 * @param {string} opts.main main .tex file, relative to projectRoot
 * @param {'whole'|'file'|'chapter'} opts.target
 * @param {string|null} opts.path fragment path, relative to projectRoot (required for file/chapter)
 * @param {string} opts.jobName
 * @param {'quick'|'full'} opts.mode
 */
export async function runCompile(opts) {
  const { projectRoot, main, target, path: fragPath, jobName, mode } = opts;

  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    ENGINE_SCRIPT,
    '-ProjectRoot',
    projectRoot,
    '-Main',
    main,
    '-Target',
    target,
    '-JobName',
    jobName,
    '-Mode',
    mode === 'quick' ? 'quick' : 'full',
  ];
  if (target !== 'whole') {
    args.push('-Path', fragPath);
  }

  const startedAt = Date.now();

  const spawnResult = await new Promise((resolve) => {
    // Spawn the .ps1 via powershell.exe -File (never execFile the script
    // directly) and NEVER scrub env -- NODE_EXTRA_CA_CERTS must survive
    // for any MiKTeX package fetch under --enable-installer.
    const child = spawn('powershell.exe', args, {
      cwd: projectRoot,
      env: process.env,
      timeout: COMPILE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    // Belt-and-suspenders: Node's own `timeout` option only signals the
    // immediate child (powershell.exe); it does not reliably cascade to
    // pdflatex.exe grandchildren on Windows. Force a process-tree kill at
    // the same deadline regardless of whether the built-in kill landed.
    const killTimer = setTimeout(() => {
      if (child.pid) {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
      }
    }, COMPILE_TIMEOUT_MS);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve({ spawnError: err, stdout, stderr, code: null, signal: null });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve({ spawnError: null, stdout, stderr, code, signal });
    });
  });

  const durationMs = Date.now() - startedAt;
  const timedOut = spawnResult.signal === 'SIGTERM' || spawnResult.signal === 'SIGKILL';

  const engineResult = parseFinalJsonLine(spawnResult.stdout);

  let diagnostics = [];
  let logPath = engineResult?.log ?? null;
  if (logPath) {
    try {
      const logText = await fs.readFile(logPath, 'utf8');
      diagnostics = parseLog(logText, {
        projectRoot,
        fallbackFile: fragPath || main,
      });
    } catch {
      // Log unreadable/missing -- diagnostics stay empty, ok reflects the
      // engine's own verdict.
    }
  }

  let ok = false;
  let error = null;

  if (spawnResult.spawnError) {
    error = `Failed to launch compile engine: ${spawnResult.spawnError.message}`;
  } else if (timedOut) {
    error = `Compile timed out after ${COMPILE_TIMEOUT_MS}ms`;
  } else if (!engineResult) {
    error = 'Compile engine produced no parseable JSON output';
    if (spawnResult.stderr) {
      error += `; stderr: ${spawnResult.stderr.slice(0, 500)}`;
    }
  } else {
    ok = Boolean(engineResult.ok);
    if (!ok && engineResult.error) {
      error = engineResult.error;
    }
  }

  return {
    ok,
    job: engineResult?.job ?? jobName,
    pdfPath: engineResult?.pdf ?? null,
    logPath,
    synctexPath: engineResult?.synctex ?? null,
    diagnostics,
    durationMs,
    error,
    exitCode: spawnResult.code,
    timedOut,
  };
}
