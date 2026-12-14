import React, { useState } from 'react';
import { Folder, HardDrive, X } from 'lucide-react';
import type { DriveItem } from '../types/drive';
import { getDescendantIds } from '../utils/format';

interface NewFolderModalProps {
  onConfirm: (name: string) => Promise<void>;
  onClose: () => void;
}

export function NewFolderModal({ onConfirm, onClose }: NewFolderModalProps) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onConfirm(name.trim());
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#111827] dark:text-[#F9FAFB]">New Folder</h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="folder-name" className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]">
            Folder Name
          </label>
          <input
            id="folder-name"
            type="text"
            autoFocus
            required
            placeholder="Project Assets"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full px-3.5 py-2 text-sm rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="px-4 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-lg"
          >
            {busy ? 'Creating...' : 'Create Folder'}
          </button>
        </div>
      </form>
    </div>
  );
}

interface NewDocumentModalProps {
  onConfirm: (name: string, content: string) => Promise<void>;
  onClose: () => void;
}

const DOC_TEMPLATES: Record<string, { ext: string; body: string }> = {
  markdown: { ext: '.md', body: '# Untitled Note\n\nWrite your notes here.\n' },
  text: { ext: '.txt', body: '' },
  json: { ext: '.json', body: '{\n  "name": "config",\n  "version": 1\n}\n' },
  script: { ext: '.sh', body: '#!/bin/bash\nset -e\n\necho "Hello from TeleMount"\n' },
};

export function NewDocumentModal({ onConfirm, onClose }: NewDocumentModalProps) {
  const [name, setName] = useState('notes.md');
  const [templateKey, setTemplateKey] = useState<string>('markdown');
  const [content, setContent] = useState(DOC_TEMPLATES.markdown.body);
  const [busy, setBusy] = useState(false);

  function selectTemplate(key: string) {
    setTemplateKey(key);
    const tpl = DOC_TEMPLATES[key];
    setContent(tpl.body);
    const stem = name.replace(/\.[^.]+$/, '') || 'untitled';
    setName(`${stem}${tpl.ext}`);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onConfirm(name.trim(), content);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#111827] dark:text-[#F9FAFB]">New Document</h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#F3F4F6] dark:bg-[#141518] rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32]">
          {[
            { key: 'markdown', label: 'Markdown' },
            { key: 'text', label: 'Plain Text' },
            { key: 'json', label: 'JSON' },
            { key: 'script', label: 'Shell Script' },
          ].map((tpl) => (
            <button
              key={tpl.key}
              type="button"
              onClick={() => selectTemplate(tpl.key)}
              className={`flex-1 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                templateKey === tpl.key
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF]'
              }`}
            >
              {tpl.label}
            </button>
          ))}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="doc-name" className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]">
            File Name
          </label>
          <input
            id="doc-name"
            type="text"
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full px-3.5 py-2 text-sm font-mono rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="doc-body" className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]">
            Initial Content
          </label>
          <textarea
            id="doc-body"
            rows={7}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className="w-full p-3 text-xs font-mono leading-relaxed rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF] resize-none"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="px-4 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-lg"
          >
            {busy ? 'Creating & Syncing...' : 'Create & Sync'}
          </button>
        </div>
      </form>
    </div>
  );
}

interface RenameModalProps {
  item: DriveItem;
  onConfirm: (newName: string) => Promise<void>;
  onClose: () => void;
}

export function RenameModal({ item, onConfirm, onClose }: RenameModalProps) {
  const [name, setName] = useState(item.name);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || name.trim() === item.name) return;
    setBusy(true);
    try {
      await onConfirm(name.trim());
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#111827] dark:text-[#F9FAFB]">
            Rename {item.type === 'folder' ? 'Folder' : 'File'}
          </h2>
          <button type="button" onClick={onClose} className="p-1 rounded text-[#6B7280]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <input
          type="text"
          autoFocus
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full px-3.5 py-2 text-sm rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
        />

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim() || name.trim() === item.name}
            className="px-4 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-lg"
          >
            {busy ? 'Saving...' : 'Rename'}
          </button>
        </div>
      </form>
    </div>
  );
}

interface MoveModalProps {
  item: DriveItem;
  allItems: DriveItem[];
  onConfirm: (targetFolderId: string | null) => Promise<void>;
  onClose: () => void;
}

export function MoveModal({ item, allItems, onConfirm, onClose }: MoveModalProps) {
  const [selectedParentId, setSelectedParentId] = useState<string | null>(item.parentId);
  const [busy, setBusy] = useState(false);

  const blockedIds = item.type === 'folder' ? getDescendantIds(allItems, item.id) : new Set<string>();
  const folders = allItems
    .filter((entry) => entry.type === 'folder' && !entry.trashed && !blockedIds.has(entry.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  async function handleConfirm() {
    setBusy(true);
    try {
      await onConfirm(selectedParentId);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#111827] dark:text-[#F9FAFB] truncate pr-4">
            Move “{item.name}”
          </h2>
          <button type="button" onClick={onClose} className="p-1 rounded text-[#6B7280]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-64 overflow-y-auto rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] divide-y divide-[#F3F4F6] dark:divide-[#24262C]">
          <button
            type="button"
            onClick={() => setSelectedParentId(null)}
            className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-xs text-left transition-colors ${
              selectedParentId === null
                ? 'bg-[#007AFF]/12 text-[#007AFF] font-medium'
                : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B]'
            }`}
          >
            <HardDrive className="w-4 h-4 shrink-0" />
            <span>Telegram Drive (Root)</span>
          </button>

          {folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              onClick={() => setSelectedParentId(folder.id)}
              className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-xs text-left transition-colors ${
                selectedParentId === folder.id
                  ? 'bg-[#007AFF]/12 text-[#007AFF] font-medium'
                  : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B]'
              }`}
            >
              <Folder className="w-4 h-4 text-[#3B9DF8] shrink-0" />
              <span className="truncate">{folder.name}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || selectedParentId === item.parentId}
            onClick={handleConfirm}
            className="px-4 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-lg"
          >
            {busy ? 'Moving...' : 'Move Here'}
          </button>
        </div>
      </div>
    </div>
  );
}
