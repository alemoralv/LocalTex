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

// --- M3: compile API types ------------------------------------------------

export type CompileTarget = 'whole' | 'file' | 'chapter';
export type CompileMode = 'quick' | 'full';

export interface Diagnostic {
  level: 'error' | 'warning';
  file: string | null;
  line: number | null;
  message: string;
}

export interface CompileRequest {
  project: string;
  target: CompileTarget;
  path?: string;
  main?: string;
  mode?: CompileMode;
}

export interface CompileResult {
  ok: boolean;
  pdfUrl: string | null;
  job: string;
  diagnostics: Diagnostic[];
  durationMs: number;
  error: string | null;
}

export type ChapterCategory = 'chapter' | 'notation' | 'appendix';

export interface ChapterTarget {
  path: string;
  category: ChapterCategory;
  index: number | null;
}

export interface ChaptersResponse {
  main: string;
  targets: ChapterTarget[];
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

export function compile(req: CompileRequest): Promise<CompileResult> {
  return jsonFetch<CompileResult>('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
}

export function fetchChapters(project: string, main?: string): Promise<ChaptersResponse> {
  const params = new URLSearchParams({ project });
  if (main) params.set('main', main);
  return jsonFetch<ChaptersResponse>(`/api/chapters?${params.toString()}`);
}

/** GET /api/log?project=&job= -- raw pdflatex .log text (not JSON). */
export async function fetchLog(project: string, job: string): Promise<string> {
  const params = new URLSearchParams({ project, job });
  const res = await fetch(`/api/log?${params.toString()}`);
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
  return res.text();
}

// --- M5: theme config API -------------------------------------------------

/** Loose DTO shape for the persisted theme config — deliberately not typed
 * against theme/tokens.ts's stricter PresetId/TokenKey unions here (this
 * file has no business knowing about theme/presets.ts's specific preset
 * list); theme/ThemeProvider.tsx re-validates/narrows every field it reads
 * off this shape before trusting it. */
export interface ThemeConfigDTO {
  preset: string;
  accent: string | null;
  overrides: Record<string, string>;
}

export interface AppConfig {
  theme: ThemeConfigDTO;
}

export function fetchConfig(): Promise<AppConfig> {
  return jsonFetch<AppConfig>('/api/config');
}

export function saveConfig(config: AppConfig): Promise<AppConfig> {
  return jsonFetch<AppConfig>('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
}

export { ApiError };
