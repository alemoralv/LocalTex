// Typed fetch helpers for the M1 file APIs (projects, tree, file
// read/write). Single origin: relative URLs work in both dev (proxied by
// Vite to :3000) and prod (served by Fastify itself).

export interface ProjectSummary {
  id: string;
  name: string;
  mainFile: string | null;
  path: string;
}

export interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'dir';
  children?: TreeNode[];
}

export interface FileContent {
  content: string;
}

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') detail = `: ${body.error}`;
    } catch {
      // response body wasn't JSON — ignore, use status only.
    }
    throw new ApiError(res.status, `${res.status} ${res.statusText}${detail}`);
  }
  return (await res.json()) as T;
}

export function fetchProjects(): Promise<ProjectSummary[]> {
  return jsonFetch<ProjectSummary[]>('/api/projects');
}

export function fetchTree(project: string): Promise<TreeNode[]> {
  return jsonFetch<TreeNode[]>(`/api/tree?project=${encodeURIComponent(project)}`);
}

export function fetchFile(project: string, filePath: string): Promise<FileContent> {
  return jsonFetch<FileContent>(
    `/api/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}`,
  );
}

export function saveFile(
  project: string,
  filePath: string,
  content: string,
): Promise<{ ok: boolean }> {
  return jsonFetch<{ ok: boolean }>(
    `/api/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    },
  );
}

export { ApiError };
