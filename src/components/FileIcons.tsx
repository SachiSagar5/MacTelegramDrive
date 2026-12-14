import {
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  File as FileGeneric,
} from 'lucide-react';
import type { DriveItem } from '../types/drive';
import { getFileExtension } from '../utils/format';

export function MacFolderIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true">
      <path
        d="M3 8.5C3 6.84315 4.34315 5.5 6 5.5H11.6C12.3956 5.5 13.1587 5.81607 13.7213 6.37868L15.3426 8H26C27.6569 8 29 9.34315 29 11V24.5C29 26.1569 27.6569 27.5 26 27.5H6C4.34315 27.5 3 26.1569 3 24.5V8.5Z"
        fill="#3B9DF8"
      />
      <path
        d="M3 11.5C3 10.3954 3.89543 9.5 5 9.5H27C28.1046 9.5 29 10.3954 29 11.5V24.5C29 26.1569 27.6569 27.5 26 27.5H6C4.34315 27.5 3 26.1569 3 24.5V11.5Z"
        fill="url(#macFolderGrad)"
      />
      <defs>
        <linearGradient id="macFolderGrad" x1="16" y1="9.5" x2="16" y2="27.5" gradientUnits="userSpaceOnUse">
          <stop stopColor="#65B8FF" />
          <stop offset="1" stopColor="#2684E8" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function DriveItemIcon({ item, size = 'sm' }: { item: DriveItem; size?: 'sm' | 'lg' }) {
  if (item.type === 'folder') {
    return <MacFolderIcon className={size === 'lg' ? 'w-12 h-12' : 'w-5 h-5 shrink-0'} />;
  }

  const cls = size === 'lg' ? 'w-9 h-9 stroke-[1.6]' : 'w-4 h-4 shrink-0 stroke-[1.75]';
  const ext = getFileExtension(item.name);

  if (item.mimeType.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) {
    return <FileImage className={`${cls} text-[#0284C7] dark:text-[#38BDF8]`} />;
  }
  if (item.mimeType.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv'].includes(ext)) {
    return <FileVideo className={`${cls} text-[#7C3AED] dark:text-[#A78BFA]`} />;
  }
  if (item.mimeType.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'flac'].includes(ext)) {
    return <FileAudio className={`${cls} text-[#DB2777] dark:text-[#F472B6]`} />;
  }
  if (['csv', 'tsv', 'xls', 'xlsx'].includes(ext)) {
    return <FileSpreadsheet className={`${cls} text-[#16A34A] dark:text-[#4ADE80]`} />;
  }
  if (['zip', 'tar', 'gz', 'rar', '7z', 'dmg'].includes(ext)) {
    return <FileArchive className={`${cls} text-[#D97706] dark:text-[#FBBF24]`} />;
  }
  if (
    ['ts', 'tsx', 'js', 'jsx', 'json', 'py', 'swift', 'sh', 'command', 'html', 'css', 'sql', 'yaml', 'yml', 'go', 'rs'].includes(
      ext
    )
  ) {
    return <FileCode2 className={`${cls} text-[#2563EB] dark:text-[#60A5FA]`} />;
  }
  if (['md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'rtf'].includes(ext) || item.mimeType.startsWith('text/')) {
    return <FileText className={`${cls} text-[#4B5563] dark:text-[#9CA3AF]`} />;
  }

  return <FileGeneric className={`${cls} text-[#6B7280] dark:text-[#9CA3AF]`} />;
}

export function TeleMountMark({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
      <rect width="28" height="28" rx="7" fill="#007AFF" />
      <path
        d="M6.5 14.3L20.8 8.7L18.1 20.1L13.1 16.4L10.6 18.8V15.4L17.9 10.7L9.6 14.9L6.5 14.3Z"
        fill="white"
      />
    </svg>
  );
}
