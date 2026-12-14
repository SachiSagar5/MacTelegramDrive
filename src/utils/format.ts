import type { DriveItem } from '../types/drive';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 100 || exp === 0 ? Math.round(val) : val.toFixed(1)} ${units[exp]}`;
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return `Today, ${date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  }

  return date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
}

export function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

export function getFileKindLabel(item: DriveItem): string {
  if (item.type === 'folder') return 'Folder';
  const ext = getFileExtension(item.name);
  const map: Record<string, string> = {
    md: 'Markdown',
    txt: 'Plain Text',
    json: 'JSON Data',
    ts: 'TypeScript',
    tsx: 'TSX Component',
    js: 'JavaScript',
    jsx: 'JSX Component',
    css: 'Stylesheet',
    html: 'HTML Document',
    py: 'Python Script',
    swift: 'Swift Source',
    sh: 'Shell Script',
    command: 'macOS Command',
    csv: 'CSV Spreadsheet',
    yaml: 'YAML Config',
    yml: 'YAML Config',
    sql: 'SQL Script',
    pdf: 'PDF Document',
    png: 'PNG Image',
    jpg: 'JPEG Image',
    jpeg: 'JPEG Image',
    webp: 'WebP Image',
    gif: 'GIF Image',
    bmp: 'Bitmap Image',
    avif: 'AVIF Image',
    heic: 'HEIC Image',
    heif: 'HEIF Image',
    svg: 'SVG Vector',
    mp4: 'MP4 Video',
    m4v: 'M4V Video',
    mov: 'QuickTime Movie',
    webm: 'WebM Video',
    mkv: 'MKV Video',
    ogv: 'OGG Video',
    avi: 'AVI Video',
    mp3: 'MP3 Audio',
    m4a: 'M4A Audio',
    wav: 'WAV Audio',
    flac: 'FLAC Audio',
    ogg: 'OGG Audio',
    oga: 'OGG Audio',
    opus: 'Opus Audio',
    aac: 'AAC Audio',
    weba: 'WebM Audio',
    zip: 'ZIP Archive',
  };
  if (map[ext]) return map[ext];
  if (item.mimeType.startsWith('image/')) return 'Image';
  if (item.mimeType.startsWith('video/')) return 'Video';
  if (item.mimeType.startsWith('audio/')) return 'Audio';
  if (item.mimeType.startsWith('text/')) return 'Text Document';
  return ext ? `${ext.toUpperCase()} File` : 'Document';
}

const EDITABLE_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'js',
  'mjs',
  'jsx',
  'ts',
  'tsx',
  'css',
  'scss',
  'html',
  'xml',
  'svg',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'csv',
  'tsv',
  'py',
  'rb',
  'go',
  'rs',
  'swift',
  'sh',
  'zsh',
  'bash',
  'command',
  'sql',
  'log',
]);

export function isEditableTextFile(item: DriveItem): boolean {
  if (item.type !== 'file') return false;
  if (item.size > 2 * 1024 * 1024) return false; // 2 MB inline editor guard
  if (item.mimeType.startsWith('text/')) return true;
  if (
    item.mimeType === 'application/json' ||
    item.mimeType === 'application/xml' ||
    item.mimeType === 'application/javascript'
  ) {
    return true;
  }
  return EDITABLE_EXTENSIONS.has(getFileExtension(item.name));
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'ico']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'oga', 'opus', 'flac', 'aac', 'weba']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', '3gp']);

export function isPreviewableImage(item: DriveItem): boolean {
  if (item.type !== 'file') return false;
  if (item.mimeType.startsWith('image/') && !item.mimeType.includes('svg')) return true;
  return IMAGE_EXTENSIONS.has(getFileExtension(item.name));
}

export function isPreviewableAudio(item: DriveItem): boolean {
  if (item.type !== 'file') return false;
  if (item.mimeType.startsWith('audio/')) return true;
  return AUDIO_EXTENSIONS.has(getFileExtension(item.name));
}

export function isPreviewableVideo(item: DriveItem): boolean {
  if (item.type !== 'file') return false;
  if (item.mimeType.startsWith('video/')) return true;
  return VIDEO_EXTENSIONS.has(getFileExtension(item.name));
}

export function isPreviewablePdf(item: DriveItem): boolean {
  return item.type === 'file' && (item.mimeType === 'application/pdf' || getFileExtension(item.name) === 'pdf');
}

export function isPreviewableMedia(item: DriveItem): boolean {
  return (
    isPreviewableImage(item) ||
    isPreviewableAudio(item) ||
    isPreviewableVideo(item) ||
    isPreviewablePdf(item)
  );
}

export function getTelegramStreamUrl(item: DriveItem): string {
  const params = new URLSearchParams();
  if (typeof item.revision === 'number') {
    params.set('rev', String(item.revision));
  }
  if (item.updatedAt) {
    params.set('t', item.updatedAt);
  }
  const qs = params.toString();
  return `/api/drive/file/${encodeURIComponent(item.id)}/content${qs ? `?${qs}` : ''}`;
}

export function buildBreadcrumbs(items: DriveItem[], currentFolderId: string | null): DriveItem[] {
  const trail: DriveItem[] = [];
  const visited = new Set<string>();
  let cursor = currentFolderId;
  while (cursor) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const folder = items.find((item) => item.id === cursor && item.type === 'folder');
    if (!folder) break;
    trail.unshift(folder);
    cursor = folder.parentId;
  }
  return trail;
}

export function getItemPathString(items: DriveItem[], item: DriveItem): string {
  const parents = buildBreadcrumbs(items, item.parentId);
  return `/Telegram Drive/${[...parents.map((p) => p.name), item.name].join('/')}`;
}

export function getFolderPathSegments(items: DriveItem[], folderId: string | null): string[] {
  return buildBreadcrumbs(items, folderId).map((f) => f.name);
}

export function getDescendantIds(items: DriveItem[], folderId: string): Set<string> {
  const result = new Set<string>([folderId]);
  let added = true;
  while (added) {
    added = false;
    for (const item of items) {
      if (item.parentId && result.has(item.parentId) && !result.has(item.id)) {
        result.add(item.id);
        added = true;
      }
    }
  }
  return result;
}
