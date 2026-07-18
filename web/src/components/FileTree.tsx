// Left pane: project switcher + collapsible file tree + upload/create
// actions (M6, plan section 11/12).
//
// Projects are fetched by App (so it can pick a default); this component
// fetches the tree for whichever project is active and renders it. M6 adds:
// an Upload button (multiple-file <input>) + drag-drop onto the tree area
// (a dropped/chosen .zip routes through the zip-import flow and creates a
// NEW project; anything else uploads into the CURRENT project's root), a
// "New project" button (name prompt), and a "New file" button (name prompt,
// creates + opens an empty file). Progress/errors surface via the same
// toast App.tsx already built for SyncTeX hints (onToast prop).

import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import {
  createProject,
  fetchTree,
  saveFile,
  uploadFiles,
  ApiError,
  type ProjectSummary,
  type TreeNode,
} from '../lib/api';

interface FileTreeProps {
  projects: ProjectSummary[];
  project: string | null;
  activeFile: string | null;
  onProjectChange: (projectId: string) => void;
  onFileSelect: (filePath: string) => void;
  /** Refetches the project list; when `newProjectId` is given, also
   * switches the active project to it (used after "New project" and after
   * a zip upload creates a project). */
  onProjectsChanged: (newProjectId?: string) => void;
  /** Reuses App.tsx's existing transient-toast mechanism for upload/create
   * progress and errors (plan section 12: "Progress/errors via the
   * existing toast pattern"). */
  onToast: (message: string) => void;
  /** Post-v1 fix: App.tsx drives this pane's width via the tree/editor
   * splitter (inline style overrides the CSS fallback width). */
  style?: React.CSSProperties;
}

const FILE_ICONS: Record<string, string> = {
  '.tex': '📄',
  '.sty': '🧩',
  '.cls': '🧩',
  '.bib': '📚',
  '.bbl': '📚',
  '.png': '🖼️',
  '.jpg': '🖼️',
  '.jpeg': '🖼️',
  '.gif': '🖼️',
  '.svg': '🖼️',
  '.pdf': '📕',
  '.txt': '📝',
  '.md': '📝',
  '.json': '🔧',
  '.yml': '🔧',
  '.yaml': '🔧',
};

function iconFor(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot === -1) return '📄';
  return FILE_ICONS[name.slice(dot).toLowerCase()] ?? '📄';
}

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${fallback}: ${err.message}`;
  if (err instanceof Error) return `${fallback}: ${err.message}`;
  return fallback;
}

export function FileTree({
  projects,
  project,
  activeFile,
  onProjectChange,
  onFileSelect,
  onProjectsChanged,
  onToast,
  style,
}: FileTreeProps) {
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // Bumped after any successful upload/new-file so the tree re-fetches even
  // though `project` itself didn't change.
  const [refreshToken, setRefreshToken] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!project) {
      setTree([]);
      return;
    }
    let cancelled = false;
    fetchTree(project)
      .then((nodes) => {
        if (cancelled) return;
        setTree(nodes);
        setError(null);
        // Auto-expand top-level directories so the tree isn't fully
        // collapsed on first load (e.g. thesis/pnc/).
        setExpanded(new Set(nodes.filter((n) => n.type === 'dir').map((n) => n.path)));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [project, refreshToken]);

  const toggleDir = useCallback((dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  // --- M6: upload (button + drag-drop) --------------------------------

  const handleFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      // A dropped/chosen .zip always wins: the whole selection routes
      // through the zip-import flow (a new project), matching the backend's
      // own "first zip part found wins" rule (server/src/routes/upload.js).
      const zip = files.find((f) => f.name.toLowerCase().endsWith('.zip'));

      setUploading(true);
      try {
        if (zip) {
          const result = await uploadFiles(project, [zip]);
          if (result.kind !== 'zip') throw new Error('unexpected_upload_response');
          const rejectedNote = result.rejected.length > 0 ? ` (${result.rejected.length} entr${result.rejected.length === 1 ? 'y' : 'ies'} rejected)` : '';
          onToast(`Project "${result.project.name}" created from ${zip.name}${rejectedNote}.`);
          onProjectsChanged(result.project.id);
          return;
        }

        if (!project) {
          onToast('Select or create a project first.');
          return;
        }
        const result = await uploadFiles(project, files);
        if (result.kind !== 'files') throw new Error('unexpected_upload_response');
        const rejectedNote = result.rejected.length > 0 ? ` (${result.rejected.length} rejected)` : '';
        onToast(`Uploaded ${result.files.length} file${result.files.length === 1 ? '' : 's'}${rejectedNote}.`);
        setRefreshToken((n) => n + 1);
      } catch (err) {
        onToast(describeError(err, 'Upload failed'));
      } finally {
        setUploading(false);
      }
    },
    [project, onToast, onProjectsChanged],
  );

  const handleUploadClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (files && files.length > 0) void handleFiles(files);
      // Reset so selecting the exact same file(s) again still fires change.
      e.target.value = '';
    },
    [handleFiles],
  );

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
  }, []);

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOver(false);
      if (e.dataTransfer.files.length > 0) void handleFiles(e.dataTransfer.files);
    },
    [handleFiles],
  );

  // --- M6: new project / new file ---------------------------------------

  const handleNewProject = useCallback(() => {
    const name = window.prompt('New project name:');
    if (!name || !name.trim()) return;
    createProject(name.trim())
      .then((created) => {
        onToast(`Project "${created.name}" created.`);
        onProjectsChanged(created.id);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 409) {
          onToast(`A project named "${name.trim()}" already exists.`);
        } else {
          onToast(describeError(err, 'Could not create project'));
        }
      });
  }, [onToast, onProjectsChanged]);

  const handleNewFile = useCallback(() => {
    if (!project) {
      onToast('Select or create a project first.');
      return;
    }
    const name = window.prompt('New file name (e.g. notes.tex):');
    if (!name || !name.trim()) return;
    const filePath = name.trim().replace(/^\/+/, '');
    saveFile(project, filePath, '')
      .then(() => {
        setRefreshToken((n) => n + 1);
        onFileSelect(filePath);
      })
      .catch((err) => {
        onToast(describeError(err, 'Could not create file'));
      });
  }, [project, onToast, onFileSelect]);

  function renderNodes(nodes: TreeNode[], depth: number) {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const isOpen = expanded.has(node.path);
        return (
          <div key={node.path}>
            <div
              className="lt-tree__row lt-tree__row--dir"
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => toggleDir(node.path)}
            >
              <span className="lt-tree__caret">{isOpen ? '▾' : '▸'}</span>
              <span className="lt-tree__icon">📁</span>
              <span className="lt-tree__name">{node.name}</span>
            </div>
            {isOpen && node.children ? renderNodes(node.children, depth + 1) : null}
          </div>
        );
      }
      const isActive = node.path === activeFile;
      return (
        <div
          key={node.path}
          className={
            isActive ? 'lt-tree__row lt-tree__row--file lt-tree__row--active' : 'lt-tree__row lt-tree__row--file'
          }
          style={{ paddingLeft: 8 + depth * 14 + 16 }}
          onClick={() => onFileSelect(node.path)}
        >
          <span className="lt-tree__icon">{iconFor(node.name)}</span>
          <span className="lt-tree__name">{node.name}</span>
        </div>
      );
    });
  }

  return (
    <div
      className={dragOver ? 'lt-pane lt-filetree lt-filetree--dragover' : 'lt-pane lt-filetree'}
      style={style}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="lt-pane__header">Files</div>
      <div className="lt-filetree__switcher">
        <select
          className="lt-select"
          value={project ?? ''}
          onChange={(e) => onProjectChange(e.target.value)}
          disabled={projects.length === 0}
        >
          {projects.length === 0 ? <option value="">No projects</option> : null}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      <div className="lt-filetree__actions">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="lt-filetree__fileinput"
          onChange={handleFileInputChange}
        />
        <button
          type="button"
          className="lt-btn lt-btn--sm"
          onClick={handleUploadClick}
          disabled={uploading}
          title="Upload .tex/support files into this project, or a .zip to create a new project"
        >
          ⬆ Upload
        </button>
        <button
          type="button"
          className="lt-btn lt-btn--sm"
          onClick={handleNewFile}
          disabled={uploading || !project}
          title="Create a new empty file in this project"
        >
          + File
        </button>
        <button
          type="button"
          className="lt-btn lt-btn--sm"
          onClick={handleNewProject}
          disabled={uploading}
          title="Create a new empty project"
        >
          + Project
        </button>
      </div>
      {uploading ? (
        <div className="lt-filetree__uploading">
          <span className="lt-spinner" /> Uploading…
        </div>
      ) : null}

      {error ? <div className="lt-pane__placeholder">{error}</div> : null}
      {!error && project && tree.length === 0 ? (
        <div className="lt-pane__placeholder">Empty project. Drag files/.zip here, or use Upload.</div>
      ) : null}
      {!error && !project ? (
        <div className="lt-pane__placeholder">Drop a .zip here or click + Project to get started.</div>
      ) : null}
      <div className="lt-tree">{renderNodes(tree, 0)}</div>
      {dragOver ? <div className="lt-filetree__dropoverlay">Drop to upload</div> : null}
    </div>
  );
}
