// Left pane: project switcher + collapsible file tree.
// Projects are fetched by App (so it can pick a default); this component
// fetches the tree for whichever project is active and renders it.

import { useCallback, useEffect, useState } from 'react';
import { fetchTree, type ProjectSummary, type TreeNode } from '../lib/api';

interface FileTreeProps {
  projects: ProjectSummary[];
  project: string | null;
  activeFile: string | null;
  onProjectChange: (projectId: string) => void;
  onFileSelect: (filePath: string) => void;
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

export function FileTree({
  projects,
  project,
  activeFile,
  onProjectChange,
  onFileSelect,
}: FileTreeProps) {
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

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
  }, [project]);

  const toggleDir = useCallback((dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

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
    <div className="lt-pane lt-filetree">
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
      {error ? <div className="lt-pane__placeholder">{error}</div> : null}
      {!error && project && tree.length === 0 ? (
        <div className="lt-pane__placeholder">Empty project.</div>
      ) : null}
      <div className="lt-tree">{renderNodes(tree, 0)}</div>
    </div>
  );
}
