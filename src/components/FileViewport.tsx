import React, { useState } from 'react';
import {
  ChevronRight,
  Download,
  Edit3,
  Eye,
  FolderInput,
  FolderPlus,
  FilePlus2,
  Play,
  RotateCcw,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DriveItem, SidebarSection, ViewMode } from '../types/drive';
import {
  formatBytes,
  formatDateTime,
  getFileKindLabel,
  isEditableTextFile,
  isPreviewableAudio,
  isPreviewableImage,
  isPreviewableMedia,
  isPreviewableVideo,
} from '../utils/format';
import { DriveItemIcon } from './FileIcons';

interface FileViewportProps {
  allItems: DriveItem[];
  visibleItems: DriveItem[];
  viewMode: ViewMode;
  activeSection: SidebarSection;
  currentFolderId: string | null;
  selectedItemId: string | null;
  loading: boolean;
  onSelectItem: (item: DriveItem | null) => void;
  onOpenFolder: (folderId: string) => void;
  onOpenFile: (item: DriveItem) => void;
  onDownloadFile: (item: DriveItem) => void;
  onRenameItem: (item: DriveItem) => void;
  onMoveItem: (item: DriveItem) => void;
  onToggleStar: (item: DriveItem) => void;
  onTrashItem: (item: DriveItem) => void;
  onRestoreItem: (item: DriveItem) => void;
  onPermanentDelete: (item: DriveItem) => void;
  onEmptyTrash?: () => void;
  onDropFiles: (files: FileList) => void;
  onNewFolder: () => void;
  onNewDocument: () => void;
  onUploadClick: () => void;
  getDirectStreamUrl?: (item: DriveItem) => string | null;
}

export function FileViewport({
  allItems,
  visibleItems,
  viewMode,
  activeSection,
  currentFolderId,
  selectedItemId,
  loading,
  onSelectItem,
  onOpenFolder,
  onOpenFile,
  onDownloadFile,
  onRenameItem,
  onMoveItem,
  onToggleStar,
  onTrashItem,
  onRestoreItem,
  onPermanentDelete,
  onEmptyTrash,
  onDropFiles,
  onNewFolder,
  onNewDocument,
  onUploadClick,
  getDirectStreamUrl,
}: FileViewportProps) {
  const [dragActive, setDragActive] = useState(false);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (activeSection !== 'trash') {
      setDragActive(true);
    }
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget === e.target) {
      setDragActive(false);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (activeSection === 'trash') return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onDropFiles(e.dataTransfer.files);
    }
  }

  function handleItemDoubleClick(item: DriveItem) {
    if (item.trashed) return;
    if (item.type === 'folder') {
      onOpenFolder(item.id);
    } else {
      onOpenFile(item);
    }
  }

  // Miller Column View (macOS Finder classic nested folder browsing)
  function renderColumnView() {
    const activeNonTrashed = allItems.filter((item) => !item.trashed);

    // Build column chain from root -> currentFolderId
    const folderChain: Array<string | null> = [null];
    if (currentFolderId) {
      const ancestors: string[] = [];
      let cursor: string | null = currentFolderId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        ancestors.unshift(cursor);
        const found = activeNonTrashed.find((i) => i.id === cursor);
        cursor = found ? found.parentId : null;
      }
      folderChain.push(...ancestors);
    }

    return (
      <div className="flex-1 flex overflow-x-auto h-full divide-x divide-[#E5E7EB] dark:divide-[#2A2C32]">
        {folderChain.map((parentId, colIdx) => {
          const colItems = activeNonTrashed
            .filter((item) => item.parentId === parentId)
            .sort((a, b) => {
              if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
              return a.name.localeCompare(b.name);
            });
          const nextFolderInChain = folderChain[colIdx + 1] ?? null;

          return (
            <div key={parentId ?? 'root'} className="w-64 shrink-0 overflow-y-auto py-2 px-1.5 space-y-0.5">
              {colItems.length === 0 ? (
                <p className="px-3 py-6 text-xs text-center text-[#9CA3AF]">Empty folder</p>
              ) : (
                colItems.map((item) => {
                  const isActive = item.id === selectedItemId || item.id === nextFolderInChain;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectItem(item);
                        if (item.type === 'folder') {
                          onOpenFolder(item.id);
                        }
                      }}
                      onDoubleClick={() => handleItemDoubleClick(item)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] text-left transition-colors ${
                        isActive
                          ? 'bg-[#007AFF] text-white'
                          : 'text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B]'
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <DriveItemIcon item={item} size="sm" />
                        <span className="truncate">{item.name}</span>
                      </span>
                      {item.type === 'folder' && (
                        <ChevronRight
                          className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-white/80' : 'text-[#9CA3AF]'}`}
                        />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className="flex-1 relative flex flex-col min-w-0 bg-white dark:bg-[#1C1D21] overflow-hidden"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onSelectItem(null);
        }
      }}
    >
      {/* Drag-and-drop overlay */}
      {dragActive && (
        <div className="absolute inset-3 z-30 rounded-xl border-2 border-dashed border-[#007AFF] bg-[#007AFF]/8 dark:bg-[#007AFF]/15 flex flex-col items-center justify-center gap-2 pointer-events-none">
          <Upload className="w-8 h-8 text-[#007AFF]" />
          <p className="text-sm font-semibold text-[#007AFF]">Drop files from your Mac to upload</p>
          <p className="text-xs text-[#4B5563] dark:text-[#D1D5DB]">
            Files will sync directly to this folder
          </p>
        </div>
      )}

      {/* Trash section utility header */}
      {activeSection === 'trash' && visibleItems.length > 0 && (
        <div className="px-4 py-2.5 flex items-center justify-between gap-3 border-b border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#17181C] shrink-0">
          <span className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
            {visibleItems.length} {visibleItems.length === 1 ? 'item' : 'items'} in Trash — restore anytime or delete permanently.
          </span>
          {onEmptyTrash && (
            <button
              type="button"
              onClick={onEmptyTrash}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border border-[#DC2626]/30 text-[#DC2626] dark:text-[#FCA5A5] hover:bg-[#FEE2E2]/70 dark:hover:bg-[#3B191B] transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Empty Trash</span>
            </button>
          )}
        </div>
      )}

      {/* Loading skeleton */}
      {loading ? (
        <div className="p-4 space-y-2">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="h-10 rounded-md bg-[#F3F4F6] dark:bg-[#25272D] animate-pulse"
            />
          ))}
        </div>
      ) : viewMode === 'columns' && activeSection === 'drive' ? (
        renderColumnView()
      ) : visibleItems.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center px-6 py-16 text-center">
          <p className="text-sm font-medium text-[#111827] dark:text-[#F3F4F6]">
            {activeSection === 'trash'
              ? 'Trash is empty'
              : activeSection === 'starred'
                ? 'No starred items'
                : activeSection === 'recent'
                  ? 'No recent files yet'
                  : 'This folder is empty'}
          </p>
          <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF] mt-1 max-w-sm">
            {activeSection === 'trash'
              ? 'Items you move to Trash appear here before permanent deletion.'
              : 'Drag files here from macOS Finder, create a folder, or start a new document.'}
          </p>
          {activeSection === 'drive' && (
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={onUploadClick}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-lg transition-colors whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload Files</span>
              </button>
              <button
                type="button"
                onClick={onNewFolder}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>New Folder</span>
              </button>
              <button
                type="button"
                onClick={onNewDocument}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap"
              >
                <FilePlus2 className="w-3.5 h-3.5" />
                <span>New Document</span>
              </button>
            </div>
          )}
        </div>
      ) : viewMode === 'grid' ? (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3">
            {visibleItems.map((item) => {
              const selected = item.id === selectedItemId;
              const thumbUrl =
                !item.trashed && isPreviewableImage(item) && !failedThumbIds[item.id]
                  ? getDirectStreamUrl?.(item) ?? null
                  : null;
              const isPlayable = !item.trashed && (isPreviewableVideo(item) || isPreviewableAudio(item));
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectItem(item)}
                  onDoubleClick={() => handleItemDoubleClick(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleItemDoubleClick(item);
                  }}
                  className={`group rounded-lg border p-3.5 flex flex-col items-center text-center cursor-pointer transition-colors ${
                    selected
                      ? 'border-[#007AFF] bg-[#007AFF]/8 dark:bg-[#007AFF]/15'
                      : 'border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B]'
                  }`}
                >
                  <div className="w-full flex items-center justify-between h-5">
                    <div>
                      {item.starred && !item.trashed && (
                        <Star className="w-3.5 h-3.5 fill-[#F59E0B] text-[#F59E0B]" />
                      )}
                    </div>
                    <div
                      className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {item.trashed ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onRestoreItem(item)}
                            title="Restore item"
                            className="p-1 rounded text-[#6B7280] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onPermanentDelete(item)}
                            title="Delete permanently"
                            className="p-1 rounded text-[#6B7280] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onTrashItem(item)}
                          title="Move to Trash"
                          className="p-1 rounded text-[#6B7280] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="my-2 relative flex items-center justify-center w-full h-16">
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={item.name}
                        loading="lazy"
                        onError={() => setFailedThumbIds((prev) => ({ ...prev, [item.id]: true }))}
                        className="max-h-16 max-w-full rounded object-cover border border-[#E5E7EB]/70 dark:border-[#2A2C32]"
                      />
                    ) : (
                      <DriveItemIcon item={item} size="lg" />
                    )}
                    {isPlayable && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenFile(item);
                        }}
                        title="Play stream"
                        aria-label={`Play ${item.name}`}
                        className="absolute bottom-0 right-1 p-1.5 rounded-full bg-[#007AFF] text-white shadow-sm opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        <Play className="w-3 h-3 fill-current" />
                      </button>
                    )}
                  </div>
                  <p className="w-full text-[13px] font-medium text-[#111827] dark:text-[#F3F4F6] truncate mt-1">
                    {item.name}
                  </p>
                  <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] font-mono tabular-nums mt-0.5">
                    {item.type === 'folder' ? 'Folder' : formatBytes(item.size)}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* High-density macOS Finder List View */
        <div className="flex-1 overflow-y-auto">
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 bg-[#FAFAFB] dark:bg-[#18191D] border-b border-[#E5E7EB] dark:border-[#2A2C32]">
              <tr className="text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF]">
                <th className="py-2 pl-4 pr-3 font-medium">Name</th>
                <th className="py-2 px-3 font-medium hidden md:table-cell w-36">Kind</th>
                <th className="py-2 px-3 font-medium text-right w-24">Size</th>
                <th className="py-2 px-3 font-medium text-right hidden sm:table-cell w-36">Modified</th>
                <th className="py-2 pl-2 pr-4 font-medium text-right w-36">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F3F4F6] dark:divide-[#24262C]">
              {visibleItems.map((item) => {
                const selected = item.id === selectedItemId;
                return (
                  <tr
                    key={item.id}
                    onClick={() => onSelectItem(item)}
                    onDoubleClick={() => handleItemDoubleClick(item)}
                    className={`group h-10 cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#007AFF]/10 dark:bg-[#007AFF]/18'
                        : 'hover:bg-[#F9FAFB] dark:hover:bg-[#23252B]/80'
                    }`}
                  >
                    <td className="py-2 pl-4 pr-3 max-w-[320px]">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <DriveItemIcon item={item} size="sm" />
                        <span className="text-[13px] font-medium text-[#111827] dark:text-[#F3F4F6] truncate">
                          {item.name}
                        </span>
                        {item.starred && !item.trashed && (
                          <Star className="w-3.5 h-3.5 fill-[#F59E0B] text-[#F59E0B] shrink-0" />
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-3 text-xs text-[#6B7280] dark:text-[#9CA3AF] hidden md:table-cell whitespace-nowrap">
                      {getFileKindLabel(item)}
                    </td>
                    <td className="py-2 px-3 text-xs font-mono tabular-nums text-right text-[#6B7280] dark:text-[#9CA3AF] whitespace-nowrap">
                      {item.type === 'folder' ? '—' : formatBytes(item.size)}
                    </td>
                    <td className="py-2 px-3 text-xs font-mono tabular-nums text-right text-[#6B7280] dark:text-[#9CA3AF] hidden sm:table-cell whitespace-nowrap">
                      {formatDateTime(item.updatedAt)}
                    </td>
                    <td
                      className="py-2 pl-2 pr-4 text-right whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {item.trashed ? (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onRestoreItem(item)}
                            title="Restore item"
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onPermanentDelete(item)}
                            title="Delete permanently"
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-0.5 opacity-70 group-hover:opacity-100 transition-opacity">
                          {item.type === 'file' && isPreviewableMedia(item) && !isEditableTextFile(item) && (
                            <button
                              type="button"
                              onClick={() => onOpenFile(item)}
                              title={isPreviewableVideo(item) || isPreviewableAudio(item) ? 'Play stream' : 'QuickLook preview'}
                              className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                            >
                              {isPreviewableVideo(item) || isPreviewableAudio(item) ? (
                                <Play className="w-3.5 h-3.5" />
                              ) : (
                                <Eye className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          {item.type === 'file' && isEditableTextFile(item) && (
                            <button
                              type="button"
                              onClick={() => onOpenFile(item)}
                              title="Edit file"
                              className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {item.type === 'file' && (
                            <button
                              type="button"
                              onClick={() => onDownloadFile(item)}
                              title="Download file"
                              className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onToggleStar(item)}
                            title={item.starred ? 'Remove star' : 'Star item'}
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#F59E0B] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <Star
                              className={`w-3.5 h-3.5 ${item.starred ? 'fill-[#F59E0B] text-[#F59E0B]' : ''}`}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => onMoveItem(item)}
                            title="Move to folder"
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#007AFF] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <FolderInput className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onRenameItem(item)}
                            title="Rename"
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <span className="text-[11px] font-medium px-0.5">Aa</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onTrashItem(item)}
                            title="Move to Trash"
                            className="p-1.5 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
