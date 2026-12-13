import { EventEmitter } from 'node:events';
import type { BackupRecord, ServerLifecycleState, ServerSnapshot } from '../types/server.js';

export type LogLevel = 'info' | 'warn' | 'error' | 'system';

export interface ConsoleLogEvent {
  profileId: string;
  timestamp: string;
  level: LogLevel;
  line: string;
}

export interface StateChangedEvent {
  profileId: string;
  previousState: ServerLifecycleState;
  currentState: ServerLifecycleState;
  snapshot: ServerSnapshot;
}

export interface ServerCrashedEvent {
  profileId: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  crashLogPath?: string;
  occurredAt: string;
}

export interface SchedulerTaskEvent {
  profileId: string;
  task: 'auto-save' | 'backup' | 'restart' | 'broadcast';
  detail?: string;
  occurredAt: string;
}

export interface ServerAlertEvent {
  profileId: string;
  profileName: string;
  kind: 'memory' | 'latency' | 'disk' | 'crash-restart' | 'crash-limit' | 'idle-shutdown';
  severity: 'info' | 'warn' | 'error';
  message: string;
  occurredAt: string;
}

export interface GsmEventMap {
  'server:stateChanged': StateChangedEvent;
  'server:snapshotUpdated': ServerSnapshot;
  'server:consoleLog': ConsoleLogEvent;
  'server:crashed': ServerCrashedEvent;
  'server:alert': ServerAlertEvent;
  'backup:completed': BackupRecord;
  'backup:failed': { profileId: string; error: string; occurredAt: string };
  'scheduler:taskExecuted': SchedulerTaskEvent;
  'scheduler:taskFailed': SchedulerTaskEvent & { error: string };
}

/**
 * 強型別核心事件匯流排：串接 Core <-> Desktop IPC <-> Agent Protocol <-> Discord Bot
 * 未來任何外掛（如 WebHook、外部監控整合等）皆可透過訂閱此匯流排零侵入接入。
 */
export class TypedEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  on<K extends keyof GsmEventMap>(event: K, listener: (payload: GsmEventMap[K]) => void): () => void {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  once<K extends keyof GsmEventMap>(event: K, listener: (payload: GsmEventMap[K]) => void): () => void {
    this.emitter.once(event, listener);
    return () => this.emitter.off(event, listener);
  }

  emit<K extends keyof GsmEventMap>(event: K, payload: GsmEventMap[K]): boolean {
    const listeners = this.emitter.rawListeners(event);
    if (listeners.length === 0) return false;
    for (const fn of listeners) {
      try {
        (fn as (payload: GsmEventMap[K]) => void)(payload);
      } catch (err) {
        console.error(`[EventBus] Listener error on "${String(event)}":`, err);
      }
    }
    return true;
  }
}
