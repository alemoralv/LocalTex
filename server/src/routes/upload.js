// POST /api/upload?project=&dir= -- multipart upload (plan section 11/12).
// Non-zip files land in the target project's tree at dir/ (default project
// root). A .zip file (detected by extension or magic bytes) is instead
// unpacked into a NEW project named from the archive's filename (deduped if
// the name is taken, e.g. name-2) using adm-zip.
//
// ZIP SECURITY (locked, plan section 12): every zip entry path is
// sanitized -- absolute paths and any entry resolving outside the target
// project root (zip-slip) are rejected/skipped and never written; directory
// entries are created (never written as file content); a total
// uncompressed-size cap and a per-request entry-count cap are enforced
// (server/src/lib/uploadLimits.js -- the same caps @fastify/multipart's own
// `limits` option in index.js applies to the raw upload).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { getProjectDir, resolveSafePath, PathTraversalError } from '../lib/workspace.js';
import { detectMainFile, sanitizeProjectName, dedupeProjectName } from './projects.js';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES } from '../lib/uploadLimits.js';

class UploadError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const STATUS_FOR_CODE = {
  invalid_project: 400,
  project_not_found: 404,
  missing_files: 400,
  too_many_files: 400,
  payload_too_large: 400,
  empty_zip: 400,
};

/** True if this upload should be treated as an Overleaf-style zip-project
 * import: detected by extension first (cheap, covers the common case), then
 * by the zip local-file-header magic bytes ("PK\x03\x04"/"PK\x05\x06"
 * empty-archive/"PK\x07\x08" spanned) so a differently-named zip still
 * routes correctly. */
function isZipUpload(filename, buffer) {
  if (typeof filename === 'string' && filename.toLowerCase().endsWith('.zip')) return true;
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07)
  );
}

/** Defense-in-depth check ahead of resolveSafePath: an entry name that is
 * already obviously absolute, drive-rooted, or contains a literal '..' path
 * segment is rejected outright -- even though resolveSafePath's
 * resolve-then-prefix-check independently catches every one of these on
 * this Windows host too (see NOTES-M1.md's verified path.resolve behavior).
 * Belt and suspenders for the one check the plan explicitly locks. */
function looksUnsafeEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) return true;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return true;
  if (/^[A-Za-z]:/.test(normalized)) return true;
  if (normalized.split('/').includes('..')) return true;
  if (normalized.includes('\0')) return true;
  return false;
}

function isValidProjectId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..');
}

/**
 * Extracts a validated zip buffer into a fresh project dir. Returns
 * { written: string[], rejected: string[] }. Every entry is independently
 * sanitized and path-checked; directory entries are created, never written
 * as file content; nothing is ever written outside `projectDir`.
 */
function extractZipSafely(buffer, projectDir) {
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();

  if (entries.length > MAX_UPLOAD_FILES) {
    throw new UploadError('too_many_files');
  }

  let totalUncompressed = 0;
  for (const entry of entries) {
    totalUncompressed += entry.header.size;
  }
  if (totalUncompressed > MAX_UPLOAD_BYTES) {
    throw new UploadError('payload_too_large');
  }

  const written = [];
  const rejected = [];

  for (const entry of entries) {
    const rawName = entry.entryName;
    if (looksUnsafeEntryName(rawName)) {
      rejected.push(rawName);
      continue;
    }

    let destPath;
    try {
      destPath = resolveSafePath(projectDir, rawName);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        rejected.push(rawName);
        continue;
      }
      throw err;
    }

    if (entry.isDirectory) {
      fs.mkdirSync(destPath, { recursive: true });
      continue;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, entry.getData());
    written.push(rawName.replace(/\\/g, '/'));
  }

  return { written, rejected };
}

export default async function uploadRoutes(fastify) {
  fastify.post('/api/upload', async (request, reply) => {
    const projectQuery = typeof request.query?.project === 'string' ? request.query.project : '';
    const dirQuery = typeof request.query?.dir === 'string' ? request.query.dir : '';

    let zipPart = null;
    const fileParts = [];
    let totalBytes = 0;
    let partCount = 0;

    try {
      for await (const part of request.parts()) {
        if (part.type !== 'file') continue;
        partCount += 1;
        if (partCount > MAX_UPLOAD_FILES) {
          part.file.resume();
          throw new UploadError('too_many_files');
        }
        const buffer = await part.toBuffer();
        totalBytes += buffer.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          throw new UploadError('payload_too_large');
        }
        if (!zipPart && isZipUpload(part.filename, buffer)) {
          zipPart = { filename: part.filename, buffer };
        } else {
          fileParts.push({ filename: part.filename, buffer });
        }
      }
    } catch (err) {
      if (err instanceof UploadError) {
        reply.code(STATUS_FOR_CODE[err.code] ?? 400).send({ ok: false, error: err.code });
        return;
      }
      throw err;
    }

    // --- Zip flow: unpack into a brand-new project -----------------------
    if (zipPart) {
      if (zipPart.buffer.length === 0) {
        reply.code(400).send({ ok: false, error: 'empty_zip' });
        return;
      }

      const base = sanitizeProjectName(
        zipPart.filename ? zipPart.filename.replace(/\.zip$/i, '') : 'project',
      );
      const newProjectId = dedupeProjectName(base);
      const projectDir = getProjectDir(newProjectId);
      await fsp.mkdir(projectDir, { recursive: true });

      let written;
      let rejected;
      try {
        ({ written, rejected } = extractZipSafely(zipPart.buffer, projectDir));
      } catch (err) {
        if (err instanceof UploadError) {
          reply.code(STATUS_FOR_CODE[err.code] ?? 400).send({ ok: false, error: err.code });
          return;
        }
        throw err;
      }

      const mainFile = detectMainFile(projectDir);
      return {
        ok: true,
        kind: 'zip',
        project: { id: newProjectId, name: newProjectId, mainFile },
        files: written,
        rejected,
      };
    }

    // --- Plain-files flow: land into an existing project's tree ----------
    if (fileParts.length === 0) {
      reply.code(400).send({ ok: false, error: 'missing_files' });
      return;
    }
    if (!isValidProjectId(projectQuery)) {
      reply.code(400).send({ ok: false, error: 'invalid_project' });
      return;
    }
    const projectDir = getProjectDir(projectQuery);
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      reply.code(404).send({ ok: false, error: 'project_not_found' });
      return;
    }

    const dirPrefix = dirQuery.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const written = [];
    const rejected = [];
    for (const { filename, buffer } of fileParts) {
      // Defense in depth: strip any directory components a client might
      // have smuggled into the filename field itself, so `dir` (the query
      // param, already path-checked below) is the only thing that can place
      // a file in a subdirectory.
      const safeFilename = path.basename(String(filename ?? '').replace(/\\/g, '/'));
      if (!safeFilename) {
        rejected.push(String(filename ?? ''));
        continue;
      }
      const relPath = dirPrefix ? `${dirPrefix}/${safeFilename}` : safeFilename;
      let destPath;
      try {
        destPath = resolveSafePath(projectDir, relPath);
      } catch (err) {
        if (err instanceof PathTraversalError) {
          rejected.push(relPath);
          continue;
        }
        throw err;
      }
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.writeFile(destPath, buffer);
      written.push(relPath);
    }

    return { ok: true, kind: 'files', project: projectQuery, dir: dirPrefix, files: written, rejected };
  });
}
