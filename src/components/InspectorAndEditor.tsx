import React, { useEffect, useState } from 'react';
import {
  Download,
  Edit3,
  Eye,
  FolderInput,
  Maximize2,
  Play,
  RotateCcw,
  Save,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { DriveItem } from '../types/drive';
import {
  formatBytes,
  formatDateTime,
  getFileKindLabel,
  getItemPathString,
  isEditableTextFile,
  isPreviewableAudio,
  isPreviewableImage,
  isPreviewableMedia,
  isPreviewablePdf,
  isPreviewableVideo,
} from '../utils/format';
import { DriveItemIcon } from './FileIcons';

interface InspectorPanelProps {
  item: DriveItem | null;
  allItems: DriveItem[];
  getDirectStreamUrl: (item: DriveItem) => string | null;
  loadFileBlob: (item: DriveItem) => Promise<Blob>;
  onOpenEditor: (item: DriveItem) => void;
  onOpenPreview: (item: DriveItem) => void;
  onDownload: (item: DriveItem) => void;
  onRename: (item: DriveItem) => void;
  onMove: (item: DriveItem) => void;
  onToggleStar: (item: DriveItem) => void;
  onTrash: (item: DriveItem) => void;
  onRestore?: (item: DriveItem) => void;
  onPermanentDelete?: (item: DriveItem) => void;
  onClose: () => void;
}

export function InspectorPanel({
  item,
  allItems,
  getDirectStreamUrl,
  loadFileBlob,
  onOpenEditor,
  onOpenPreview,
  onDownload,
  onRename,
  onMove,
  onToggleStar,
  onTrash,
  onRestore,
  onPermanentDelete,
  onClose,
}: InspectorPanelProps) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setPreviewUrl(null);
    setTextPreview(null);
    setPreviewError(null);
    setLoadingPreview(false);

    if (!item || item.type !== 'file') return;

    const shouldLoadText = isEditableTextFile(item);
    const shouldLoadMedia = isPreviewableMedia(item);

    if (!shouldLoadText && !shouldLoadMedia) return;

    // Stream images, audio, video, and PDFs directly from Telegram via HTTP Range requests (never download whole file!)
    if (shouldLoadMedia && !shouldLoadText) {
      const directUrl = getDirectStreamUrl(item);
      if (directUrl) {
        setPreviewUrl(directUrl);
        return () => {
          active = false;
        };
      }
    }

    setLoadingPreview(true);
    loadFileBlob(item)
      .then(async (blob) => {
        if (!active) return;
        if (shouldLoadText) {
          const text = await blob.text();
          if (active) setTextPreview(text.slice(0, 6000));
        } else {
          objectUrl = URL.createObjectURL(blob);
          if (active) setPreviewUrl(objectUrl);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setPreviewError(err instanceof Error ? err.message : 'Preview unavailable');
        }
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item?.id, item?.updatedAt, item?.revision]);

  if (!item) {
    return (
      <aside className="w-80 shrink-0 hidden xl:flex flex-col bg-[#FAFAFB] dark:bg-[#17181C] border-l border-[#E5E7EB] dark:border-[#2A2C32] p-6 items-center justify-center text-center">
        <p className="text-xs font-medium text-[#4B5563] dark:text-[#9CA3AF]">No item selected</p>
        <p className="text-xs text-[#9CA3AF] mt-1">
          Select a file or folder to view details, preview content, or edit inline.
        </p>
      </aside>
    );
  }

  const editable = isEditableTextFile(item);
  const previewableMedia = isPreviewableMedia(item);
  const isPlayableStream = isPreviewableVideo(item) || isPreviewableAudio(item);

  return (
    <aside className="w-80 shrink-0 flex flex-col bg-[#FAFAFB] dark:bg-[#17181C] border-l border-[#E5E7EB] dark:border-[#2A2C32] overflow-y-auto">
      <div className="h-12 px-4 flex items-center justify-between border-b border-[#E5E7EB] dark:border-[#2A2C32] shrink-0">
        <span className="text-xs font-semibold text-[#374151] dark:text-[#D1D5DB]">Inspector</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inspector"
          className="p-1 rounded text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 space-y-5">
        {/* Direct-streaming preview container */}
        <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] overflow-hidden">
          {loadingPreview ? (
            <div className="h-44 flex items-center justify-center text-xs text-[#6B7280] dark:text-[#9CA3AF]">
              Loading preview...
            </div>
          ) : previewError ? (
            <div className="h-36 p-4 flex flex-col items-center justify-center text-center gap-2">
              <DriveItemIcon item={item} size="lg" />
              <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">{previewError}</p>
            </div>
          ) : previewUrl && isPreviewableImage(item) ? (
            <div className="relative group">
              <img
                key={previewUrl}
                src={previewUrl}
                alt={item.name}
                loading="lazy"
                onClick={() => onOpenPreview(item)}
                onError={() => setPreviewError('Image preview unavailable')}
                className="w-full max-h-52 object-contain bg-[#F3F4F6] dark:bg-[#141518] cursor-pointer"
              />
              <button
                type="button"
                onClick={() => onOpenPreview(item)}
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-black/65 text-white opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <Maximize2 className="w-3 h-3" />
                <span>QuickLook</span>
              </button>
            </div>
          ) : previewUrl && isPreviewableVideo(item) ? (
            <div className="relative group bg-black">
              <video
                key={previewUrl}
                src={previewUrl}
                controls
                playsInline
                preload="metadata"
                className="w-full max-h-52 bg-black"
              />
              <button
                type="button"
                onClick={() => onOpenPreview(item)}
                title="Open in full player"
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-black/70 text-white opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <Maximize2 className="w-3 h-3" />
                <span>Expand</span>
              </button>
            </div>
          ) : previewUrl && isPreviewableAudio(item) ? (
            <div className="p-4 flex flex-col items-center gap-3">
              <DriveItemIcon item={item} size="lg" />
              <audio key={previewUrl} src={previewUrl} controls preload="metadata" className="w-full" />
            </div>
          ) : previewUrl && isPreviewablePdf(item) ? (
            <div className="relative group">
              <iframe
                key={previewUrl}
                src={previewUrl}
                title={item.name}
                className="w-full h-52 border-0 bg-white"
              />
              <button
                type="button"
                onClick={() => onOpenPreview(item)}
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-white/95 dark:bg-[#1C1D21]/95 border border-[#E5E7EB] dark:border-[#2A2C32] text-[#111827] dark:text-[#F3F4F6] hover:border-[#007AFF]"
              >
                <Maximize2 className="w-3 h-3" />
                <span>Open</span>
              </button>
            </div>
          ) : textPreview !== null ? (
            <div className="relative">
              <pre className="p-3 text-[11px] leading-relaxed font-mono text-[#374151] dark:text-[#D1D5DB] max-h-52 overflow-auto whitespace-pre-wrap break-words">
                {textPreview || '(Empty file)'}
              </pre>
              <button
                type="button"
                onClick={() => onOpenEditor(item)}
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-white/90 dark:bg-[#1C1D21]/90 border border-[#E5E7EB] dark:border-[#2A2C32] text-[#111827] dark:text-[#F3F4F6] hover:border-[#007AFF]"
              >
                <Maximize2 className="w-3 h-3" />
                <span>Edit</span>
              </button>
            </div>
          ) : (
            <div className="h-36 flex flex-col items-center justify-center gap-2">
              <DriveItemIcon item={item} size="lg" />
              <span className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">{getFileKindLabel(item)}</span>
            </div>
          )}
        </div>

        {/* Title and primary actions */}
        <div>
          <h3 className="text-sm font-semibold text-[#111827] dark:text-[#F9FAFB] break-words">
            {item.name}
          </h3>
          <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
            {getFileKindLabel(item)}
            {item.type === 'file' ? ` · ${formatBytes(item.size)}` : ''}
          </p>

          {!item.trashed && (
            <div className="mt-3 flex flex-wrap gap-2">
              {editable && (
                <button
                  type="button"
                  onClick={() => onOpenEditor(item)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Edit File</span>
                </button>
              )}
              {!editable && previewableMedia && (
                <button
                  type="button"
                  onClick={() => onOpenPreview(item)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
                >
                  {isPlayableStream ? <Play className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  <span>{isPlayableStream ? 'Play Stream' : 'QuickLook'}</span>
                </button>
              )}
              {item.type === 'file' && (
                <button
                  type="button"
                  onClick={() => onDownload(item)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Unboxed tabular metadata table */}
        <div className="border-t border-[#E5E7EB] dark:border-[#2A2C32] pt-4 space-y-2.5 text-xs">
          <div className="flex items-start justify-between gap-3">
            <span className="text-[#6B7280] dark:text-[#9CA3AF] shrink-0">Location</span>
            <span className="text-right font-mono text-[11px] text-[#374151] dark:text-[#D1D5DB] break-all">
              {getItemPathString(allItems, item)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[#6B7280] dark:text-[#9CA3AF]">Modified</span>
            <span className="font-mono tabular-nums text-[#374151] dark:text-[#D1D5DB]">
              {formatDateTime(item.updatedAt)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[#6B7280] dark:text-[#9CA3AF]">Created</span>
            <span className="font-mono tabular-nums text-[#374151] dark:text-[#D1D5DB]">
              {formatDateTime(item.createdAt)}
            </span>
          </div>
          {item.type === 'file' && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[#6B7280] dark:text-[#9CA3AF]">Size</span>
              <span className="font-mono tabular-nums text-[#374151] dark:text-[#D1D5DB]">
                {formatBytes(item.size)}
              </span>
            </div>
          )}
          {typeof item.telegramMessageId === 'number' && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[#6B7280] dark:text-[#9CA3AF]">Telegram Ref</span>
              <span className="font-mono tabular-nums text-[#374151] dark:text-[#D1D5DB]">
                #{item.telegramMessageId}
                {item.revision ? ` · rev ${item.revision}` : ''}
              </span>
            </div>
          )}
        </div>

        {/* Secondary actions */}
        {item.trashed ? (
          <div className="border-t border-[#E5E7EB] dark:border-[#2A2C32] pt-3 space-y-1 text-xs">
            {onRestore && (
              <button
                type="button"
                onClick={() => onRestore(item)}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#007AFF] hover:bg-[#007AFF]/10"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Restore from Trash</span>
              </button>
            )}
            {onPermanentDelete && (
              <button
                type="button"
                onClick={() => onPermanentDelete(item)}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Permanently</span>
              </button>
            )}
          </div>
        ) : (
          <div className="border-t border-[#E5E7EB] dark:border-[#2A2C32] pt-3 space-y-1 text-xs">
            <button
              type="button"
              onClick={() => onRename(item)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]"
            >
              <Edit3 className="w-3.5 h-3.5 text-[#6B7280]" />
              <span>Rename</span>
            </button>
            <button
              type="button"
              onClick={() => onMove(item)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]"
            >
              <FolderInput className="w-3.5 h-3.5 text-[#6B7280]" />
              <span>Move to Folder</span>
            </button>
            <button
              type="button"
              onClick={() => onToggleStar(item)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]"
            >
              <Star className={`w-3.5 h-3.5 ${item.starred ? 'fill-[#F59E0B] text-[#F59E0B]' : 'text-[#6B7280]'}`} />
              <span>{item.starred ? 'Remove from Starred' : 'Add to Starred'}</span>
            </button>
            <button
              type="button"
              onClick={() => onTrash(item)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Move to Trash</span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

interface FileEditorModalProps {
  item: DriveItem;
  loadFileBlob: (item: DriveItem) => Promise<Blob>;
  onSave: (item: DriveItem, newContent: string) => Promise<void>;
  onClose: () => void;
}

export function FileEditorModal({ item, loadFileBlob, onSave, onClose }: FileEditorModalProps) {
  const [content, setContent] = useState('');
  const [initialContent, setInitialContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    loadFileBlob(item)
      .then((blob) => blob.text())
      .then((text) => {
        if (!active) return;
        setContent(text);
        setInitialContent(text);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to open file.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [item.id]);

  const isDirty = content !== initialContent;
  const lineCount = content.split('\n').length;

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      await onSave(item, content);
      setInitialContent(content);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save file.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-4xl h-[82vh] flex flex-col bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl overflow-hidden">
        <div className="h-13 px-5 flex items-center justify-between gap-4 border-b border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#17181C]">
          <div className="flex items-center gap-2.5 min-w-0">
            <DriveItemIcon item={item} size="sm" />
            <span className="text-sm font-semibold text-[#111827] dark:text-[#F9FAFB] truncate">
              {item.name}
            </span>
            {isDirty && (
              <span className="text-xs text-[#D97706] dark:text-[#FBBF24] whitespace-nowrap">
                · Unsaved changes
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || loading || !isDirty}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-45 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving & Syncing...' : 'Save & Sync'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]"
              aria-label="Close editor"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {error && (
          <div className="px-5 py-2.5 bg-[#FEF2F2] dark:bg-[#2A1718] border-b border-[#DC2626]/20 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
            {error}
          </div>
        )}

        <div className="flex-1 flex flex-col min-h-0">
          {loading ? (
            <div className="flex-1 flex items-center justify-center text-sm text-[#6B7280] dark:text-[#9CA3AF]">
              Downloading latest revision...
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (isDirty && !saving) handleSave();
                }
              }}
              className="flex-1 w-full p-5 font-mono text-[13px] leading-6 bg-white dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6] resize-none focus:outline-none"
            />
          )}
        </div>

        <div className="h-9 px-5 flex items-center justify-between border-t border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#17181C] text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF]">
          <span>
            {getFileKindLabel(item)} · {lineCount} lines · {formatBytes(new Blob([content]).size)}
          </span>
          <span>Cmd+S to save and sync to drive</span>
        </div>
      </div>
    </div>
  );
}
