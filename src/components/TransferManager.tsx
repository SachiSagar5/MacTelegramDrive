import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Pause,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import type { TransferTask } from '../types/drive';
import { formatBytes } from '../utils/format';

interface TransferManagerProps {
  tasks: TransferTask[];
  onPause: (taskId: string) => void;
  onResume: (taskId: string) => void;
  onCancel: (taskId: string) => void;
  onClearFinished: () => void;
}

export function TransferManager({
  tasks,
  onPause,
  onResume,
  onCancel,
  onClearFinished,
}: TransferManagerProps) {
  const [collapsed, setCollapsed] = useState(false);

  if (tasks.length === 0) return null;

  const activeCount = tasks.filter(
    (t) => t.state === 'active' || t.state === 'queued' || t.state === 'syncing_telegram'
  ).length;
  const pausedCount = tasks.filter((t) => t.state === 'paused').length;
  const hasFinished = tasks.some(
    (t) => t.state === 'completed' || t.state === 'canceled' || t.state === 'error'
  );

  function computePercent(task: TransferTask): number {
    if (task.state === 'completed') return 100;
    if (task.direction === 'upload') {
      const stage1 = task.totalBytes > 0 ? Math.min(1, task.transferredBytes / task.totalBytes) : 1;
      const stage2 = task.telegramProgress ?? 0;
      return Math.round((stage1 * 0.55 + stage2 * 0.45) * 100);
    }
    if (task.totalBytes <= 0) return 0;
    return Math.min(100, Math.round((task.transferredBytes / task.totalBytes) * 100));
  }

  return (
    <div className="fixed bottom-4 right-4 z-40 w-[380px] max-w-[calc(100vw-2rem)] bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl overflow-hidden">
      {/* Header */}
      <div className="h-11 px-4 flex items-center justify-between bg-[#FAFAFB] dark:bg-[#17181C] border-b border-[#E5E7EB] dark:border-[#2A2C32]">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="flex items-center gap-2 text-xs font-semibold text-[#111827] dark:text-[#F9FAFB]"
        >
          <span>Transfers</span>
          <span className="font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF] font-normal">
            {activeCount > 0
              ? `${activeCount} active`
              : pausedCount > 0
                ? `${pausedCount} paused`
                : `${tasks.length} ${tasks.length === 1 ? 'item' : 'items'}`}
          </span>
          {collapsed ? <ChevronUp className="w-3.5 h-3.5 text-[#6B7280]" /> : <ChevronDown className="w-3.5 h-3.5 text-[#6B7280]" />}
        </button>

        {hasFinished && (
          <button
            type="button"
            onClick={onClearFinished}
            className="text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
          >
            Clear finished
          </button>
        )}
      </div>

      {/* Task rows */}
      {!collapsed && (
        <div className="max-h-80 overflow-y-auto divide-y divide-[#F3F4F6] dark:divide-[#24262C]">
          {tasks.map((task) => {
            const pct = computePercent(task);
            const canPause = task.state === 'active';
            const canResume = task.state === 'paused' || task.state === 'error';
            const canCancel = task.state !== 'completed' && task.state !== 'canceled';

            return (
              <div key={task.id} className="px-4 py-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {task.direction === 'upload' ? (
                      <ArrowUpFromLine className="w-3.5 h-3.5 text-[#007AFF] shrink-0" />
                    ) : (
                      <ArrowDownToLine className="w-3.5 h-3.5 text-[#007AFF] shrink-0" />
                    )}
                    <span className="text-xs font-medium text-[#111827] dark:text-[#F3F4F6] truncate">
                      {task.fileName}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {canPause && (
                      <button
                        type="button"
                        onClick={() => onPause(task.id)}
                        title="Pause transfer"
                        aria-label={`Pause ${task.fileName}`}
                        className="p-1 rounded text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        <Pause className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {canResume && (
                      <button
                        type="button"
                        onClick={() => onResume(task.id)}
                        title={task.state === 'error' ? 'Retry / Resume transfer' : 'Resume transfer'}
                        aria-label={`Resume ${task.fileName}`}
                        className="p-1 rounded text-[#007AFF] hover:bg-[#007AFF]/10"
                      >
                        {task.state === 'error' ? <RotateCcw className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                      </button>
                    )}
                    {canCancel && (
                      <button
                        type="button"
                        onClick={() => onCancel(task.id)}
                        title="Cancel transfer"
                        aria-label={`Cancel ${task.fileName}`}
                        className="p-1 rounded text-[#6B7280] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B]"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {task.state === 'completed' && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#16A34A]" />
                    )}
                    {task.state === 'error' && (
                      <AlertCircle className="w-3.5 h-3.5 text-[#DC2626]" />
                    )}
                  </div>
                </div>

                {/* Progress bar */}
                <div className="h-1.5 w-full rounded-full bg-[#EAECEF] dark:bg-[#2A2C32] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-150 ${
                      task.state === 'error'
                        ? 'bg-[#DC2626]'
                        : task.state === 'paused'
                          ? 'bg-[#D97706]'
                          : task.state === 'completed'
                            ? 'bg-[#16A34A]'
                            : 'bg-[#007AFF]'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                {/* Status line */}
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF]">
                  <span className="truncate">
                    {task.state === 'completed'
                      ? `${formatBytes(task.totalBytes)} · Done`
                      : task.state === 'paused'
                        ? `Paused · ${formatBytes(task.transferredBytes)} / ${formatBytes(task.totalBytes)}`
                        : task.state === 'syncing_telegram'
                          ? `Syncing to Telegram · ${Math.round((task.telegramProgress ?? 0) * 100)}%`
                          : task.state === 'error'
                            ? task.error || 'Transfer interrupted — click resume'
                            : task.state === 'canceled'
                              ? 'Canceled'
                              : `${formatBytes(task.transferredBytes)} / ${formatBytes(task.totalBytes)}${
                                  task.speedBytesPerSec > 0 ? ` · ${formatBytes(task.speedBytesPerSec)}/s` : ''
                                }${task.resumed ? ' · Resumed' : ''}`}
                  </span>
                  <span className="shrink-0">{pct}%</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
