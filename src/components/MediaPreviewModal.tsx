import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Music2,
  RotateCw,
  SkipBack,
  SkipForward,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { DriveItem } from '../types/drive';
import {
  formatBytes,
  getFileKindLabel,
  isPreviewableAudio,
  isPreviewableImage,
  isPreviewablePdf,
  isPreviewableVideo,
} from '../utils/format';
import { DriveItemIcon } from './FileIcons';

interface MediaPreviewModalProps {
  item: DriveItem;
  playlist: DriveItem[];
  getDirectStreamUrl: (item: DriveItem) => string | null;
  loadFileBlob: (item: DriveItem) => Promise<Blob>;
  onSelectItem: (item: DriveItem) => void;
  onDownload: (item: DriveItem) => void;
  onClose: () => void;
}

export function MediaPreviewModal({
  item,
  playlist,
  getDirectStreamUrl,
  loadFileBlob,
  onSelectItem,
  onDownload,
  onClose,
}: MediaPreviewModalProps) {
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const isImage = isPreviewableImage(item);
  const isVideo = isPreviewableVideo(item);
  const isAudio = isPreviewableAudio(item);
  const isPdf = isPreviewablePdf(item);

  const currentIndex = playlist.findIndex((entry) => entry.id === item.id);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < playlist.length - 1;

  function goPrev() {
    if (hasPrev) onSelectItem(playlist[currentIndex - 1]);
  }

  function goNext() {
    if (hasNext) onSelectItem(playlist[currentIndex + 1]);
  }

  // Resolve direct Telegram stream URL immediately (zero full-file download), or local object URL for local Mac folder mode
  useEffect(() => {
    let active = true;
    let localObjectUrl: string | null = null;
    setError(null);
    setZoom(1);
    setRotation(0);

    const directUrl = getDirectStreamUrl(item);
    if (directUrl) {
      const urlWithRetry = retryNonce > 0 ? `${directUrl}${directUrl.includes('?') ? '&' : '?'}r=${retryNonce}` : directUrl;
      setMediaUrl(urlWithRetry);
      setLoading(isImage);
      return () => {
        active = false;
      };
    }

    // Local Mac Folder fallback: read directly from local disk handle
    setMediaUrl(null);
    setLoading(true);
    loadFileBlob(item)
      .then((blob) => {
        if (!active) return;
        localObjectUrl = URL.createObjectURL(blob);
        setMediaUrl(localObjectUrl);
        if (!isImage) setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to open media file.');
        setLoading(false);
      });

    return () => {
      active = false;
      if (localObjectUrl) URL.revokeObjectURL(localObjectUrl);
    };
  }, [item.id, item.revision, item.updatedAt, retryNonce]);

  // Keyboard navigation & QuickLook controls
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowLeft' && hasPrev) {
        e.preventDefault();
        onSelectItem(playlist[currentIndex - 1]);
        return;
      }
      if (e.key === 'ArrowRight' && hasNext) {
        e.preventDefault();
        onSelectItem(playlist[currentIndex + 1]);
        return;
      }
      if (isImage) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
        } else if (e.key === '-') {
          e.preventDefault();
          setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
        } else if (e.key === '0') {
          e.preventDefault();
          setZoom(1);
          setRotation(0);
        } else if (e.key === ' ') {
          e.preventDefault();
          onClose();
        }
      } else if (isPdf && e.key === ' ') {
        e.preventDefault();
        onClose();
      } else if ((isVideo || isAudio) && e.key === ' ') {
        const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
        if (activeTag !== 'VIDEO' && activeTag !== 'AUDIO' && activeTag !== 'BUTTON') {
          e.preventDefault();
          const el = isVideo ? videoRef.current : audioRef.current;
          if (el) {
            if (el.paused) {
              void el.play().catch(() => undefined);
            } else {
              el.pause();
            }
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentIndex, hasPrev, hasNext, isImage, isPdf, isVideo, isAudio, playlist, onClose, onSelectItem]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${item.name}`}
      className="fixed inset-0 z-50 flex flex-col bg-[#0B0C0F]/92 backdrop-blur-md text-white select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top QuickLook Bar */}
      <header className="h-14 px-4 sm:px-6 flex items-center justify-between gap-4 border-b border-white/10 bg-[#12141A]/85 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <DriveItemIcon item={item} size="sm" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-white truncate">{item.name}</h2>
            <p className="text-[11px] text-white/60 font-mono tabular-nums truncate">
              {getFileKindLabel(item)} · {formatBytes(item.size)}
              {playlist.length > 1 && currentIndex >= 0 ? ` · ${currentIndex + 1} of ${playlist.length}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isImage && (
            <div className="hidden sm:inline-flex items-center gap-0.5 mr-2 px-1 py-0.5 rounded-md bg-white/8 border border-white/10">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
                title="Zoom out (-)"
                aria-label="Zoom out"
                className="p-1.5 rounded hover:bg-white/10 text-white/80 hover:text-white transition-colors"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setZoom(1);
                  setRotation(0);
                }}
                title="Reset zoom (0)"
                className="px-2 py-1 text-[11px] font-mono tabular-nums text-white/80 hover:text-white rounded hover:bg-white/10 transition-colors"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                title="Zoom in (+)"
                aria-label="Zoom in"
                className="p-1.5 rounded hover:bg-white/10 text-white/80 hover:text-white transition-colors"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                title="Rotate 90°"
                aria-label="Rotate image"
                className="p-1.5 rounded hover:bg-white/10 text-white/80 hover:text-white transition-colors"
              >
                <RotateCw className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => onDownload(item)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-white/10 hover:bg-white/18 border border-white/12 text-white transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Download</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            title="Close (Esc)"
            className="p-1.5 rounded-md text-white/75 hover:text-white hover:bg-white/12 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Media Stage */}
      <div
        className="flex-1 relative flex items-center justify-center p-4 sm:p-8 min-h-0 overflow-hidden"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {hasPrev && (
          <button
            type="button"
            onClick={goPrev}
            aria-label="Previous media"
            title="Previous (←)"
            className="absolute left-3 sm:left-5 top-1/2 -translate-y-1/2 z-20 p-2.5 rounded-full bg-black/55 hover:bg-black/80 border border-white/15 text-white/90 hover:text-white transition-colors"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}

        {hasNext && (
          <button
            type="button"
            onClick={goNext}
            aria-label="Next media"
            title="Next (→)"
            className="absolute right-3 sm:right-5 top-1/2 -translate-y-1/2 z-20 p-2.5 rounded-full bg-black/55 hover:bg-black/80 border border-white/15 text-white/90 hover:text-white transition-colors"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}

        {error ? (
          <div className="max-w-md w-full rounded-xl border border-white/12 bg-[#16181F] p-6 text-center space-y-3">
            <div className="mx-auto w-12 h-12 rounded-xl bg-white/8 flex items-center justify-center">
              <DriveItemIcon item={item} size="lg" />
            </div>
            <p className="text-sm font-medium text-white">{error}</p>
            <p className="text-xs text-white/60">
              If your browser does not support this media codec natively, you can save a local copy to play in QuickTime or VLC.
            </p>
            <div className="pt-2 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setRetryNonce((n) => n + 1)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-md bg-white/10 hover:bg-white/18 text-white transition-colors"
              >
                Retry Stream
              </button>
              <button
                type="button"
                onClick={() => onDownload(item)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-md bg-[#007AFF] hover:bg-[#0066D6] text-white transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download File</span>
              </button>
            </div>
          </div>
        ) : !mediaUrl ? (
          <div className="flex flex-col items-center gap-3 text-white/70">
            <Loader2 className="w-6 h-6 animate-spin text-[#007AFF]" />
            <span className="text-xs">Opening stream...</span>
          </div>
        ) : isImage ? (
          <div className="relative w-full h-full flex items-center justify-center overflow-auto">
            {loading && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <Loader2 className="w-6 h-6 animate-spin text-[#007AFF]" />
              </div>
            )}
            <img
              key={mediaUrl}
              src={mediaUrl}
              alt={item.name}
              onLoad={() => setLoading(false)}
              onError={() => {
                setLoading(false);
                setError('Unable to display this image format directly in the browser.');
              }}
              style={{
                transform: `scale(${zoom}) rotate(${rotation}deg)`,
              }}
              className="max-h-full max-w-full object-contain rounded-md shadow-2xl transition-transform duration-150"
            />
          </div>
        ) : isVideo ? (
          <div className="w-full h-full flex items-center justify-center">
            <video
              ref={videoRef}
              key={mediaUrl}
              src={mediaUrl}
              controls
              autoPlay
              playsInline
              preload="metadata"
              onError={() =>
                setError('Unable to play this video stream directly in this browser.')
              }
              className="max-h-full max-w-full rounded-lg bg-black shadow-2xl outline-none"
            />
          </div>
        ) : isAudio ? (
          <div className="w-full max-w-md rounded-2xl border border-white/12 bg-[#16181F]/95 shadow-2xl p-6 sm:p-7 flex flex-col items-center text-center gap-5">
            <div className="w-24 h-24 rounded-2xl bg-gradient-to-br from-[#007AFF]/25 via-[#5856D6]/20 to-white/5 border border-white/12 flex items-center justify-center shadow-inner">
              <Music2 className="w-11 h-11 text-[#60A5FA]" />
            </div>

            <div className="w-full space-y-1">
              <h3 className="text-base font-semibold text-white truncate">{item.name}</h3>
              <p className="text-xs text-white/55 font-mono tabular-nums">
                {getFileKindLabel(item)} · {formatBytes(item.size)}
              </p>
            </div>

            <audio
              ref={audioRef}
              key={mediaUrl}
              src={mediaUrl}
              controls
              autoPlay
              preload="metadata"
              onEnded={() => {
                if (hasNext && isPreviewableAudio(playlist[currentIndex + 1])) {
                  goNext();
                }
              }}
              onError={() =>
                setError('Unable to play this audio stream directly in this browser.')
              }
              className="w-full"
            />

            {playlist.length > 1 && (
              <div className="flex items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={goPrev}
                  disabled={!hasPrev}
                  aria-label="Previous track"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-white/8 hover:bg-white/14 disabled:opacity-35 disabled:cursor-not-allowed text-white transition-colors"
                >
                  <SkipBack className="w-3.5 h-3.5" />
                  <span>Previous</span>
                </button>
                <button
                  type="button"
                  onClick={goNext}
                  disabled={!hasNext}
                  aria-label="Next track"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-white/8 hover:bg-white/14 disabled:opacity-35 disabled:cursor-not-allowed text-white transition-colors"
                >
                  <span>Next</span>
                  <SkipForward className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        ) : isPdf ? (
          <iframe
            key={mediaUrl}
            src={mediaUrl}
            title={item.name}
            className="w-full h-full max-w-5xl rounded-lg border border-white/12 bg-white shadow-2xl"
          />
        ) : null}
      </div>
    </div>
  );
}
