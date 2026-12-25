import type { DiscordBotRuntimeInfo } from '@gsm/discord-bot';

export type AgentDiscordMode = 'disabled' | 'standby' | 'countdown' | 'starting' | 'online' | 'error';

export interface AgentDiscordStandbyState {
  mode: AgentDiscordMode;
  running: boolean;
  tag?: string;
  error?: string;
  standby: boolean;
  takeoverAtMs?: number;
}

export interface AgentDiscordSyncInput {
  enabled: boolean;
  hasToken: boolean;
  standbyEnabled: boolean;
  connectedClients: number;
  immediate?: boolean;
  forceRestart?: boolean;
}

export interface AgentDiscordStandbyOptions {
  delayMs?: number;
  startBot: () => Promise<DiscordBotRuntimeInfo>;
  stopBot: () => Promise<void>;
  getBotStatus: () => DiscordBotRuntimeInfo | null;
  onStateChange?: (state: AgentDiscordStandbyState) => void;
}

export class AgentDiscordStandbyController {
  private readonly delayMs: number;
  private queue: Promise<void> = Promise.resolve();
  private active = false;
  private lastInput: AgentDiscordSyncInput | null = null;
  private timer: NodeJS.Timeout | null = null;
  private takeoverAtMs: number | undefined = undefined;
  private lastError: string | undefined = undefined;

  constructor(private readonly options: AgentDiscordStandbyOptions) {
    this.delayMs = options.delayMs ?? 15_000;
  }

  sync(input: AgentDiscordSyncInput): Promise<AgentDiscordStandbyState> {
    const run = this.queue.then(() => this.applySync(input));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  stopAll(): Promise<AgentDiscordStandbyState> {
    const run = this.queue.then(async () => {
      this.clearTimer();
      this.lastInput = null;
      this.lastError = undefined;
      if (this.active || this.options.getBotStatus() !== null) {
        await this.options.stopBot();
        this.active = false;
      }
      return this.emitState();
    });
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  notifyBotStatusChange(): void {
    const botStatus = this.options.getBotStatus();
    if (botStatus?.running) {
      this.lastError = undefined;
    } else if (botStatus?.error) {
      this.lastError = botStatus.error;
    }
    this.emitState();
  }

  getState(): AgentDiscordStandbyState {
    const botStatus = this.options.getBotStatus();
    if (botStatus?.running) {
      return {
        mode: 'online',
        running: true,
        tag: botStatus.tag,
        standby: false,
      };
    }
    const err = this.lastError || botStatus?.error;
    if (err) {
      return {
        mode: 'error',
        running: false,
        tag: botStatus?.tag,
        error: err,
        standby: false,
      };
    }
    if (this.active) {
      return {
        mode: 'starting',
        running: false,
        tag: botStatus?.tag,
        standby: false,
      };
    }
    if (this.timer && this.takeoverAtMs !== undefined) {
      return {
        mode: 'countdown',
        running: false,
        standby: true,
        takeoverAtMs: this.takeoverAtMs,
      };
    }
    if (
      this.lastInput?.enabled &&
      this.lastInput?.hasToken &&
      this.lastInput?.standbyEnabled &&
      this.lastInput.connectedClients > 0
    ) {
      return {
        mode: 'standby',
        running: false,
        standby: true,
      };
    }
    return {
      mode: 'disabled',
      running: false,
      standby: false,
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.takeoverAtMs = undefined;
  }

  private emitState(): AgentDiscordStandbyState {
    const state = this.getState();
    this.options.onStateChange?.(state);
    return state;
  }

  private async applySync(input: AgentDiscordSyncInput): Promise<AgentDiscordStandbyState> {
    this.lastInput = input;

    if (input.forceRestart && (this.active || this.options.getBotStatus() !== null)) {
      this.clearTimer();
      await this.options.stopBot();
      this.active = false;
    }

    if (!input.enabled || !input.hasToken) {
      this.clearTimer();
      this.lastError = undefined;
      if (this.active || this.options.getBotStatus() !== null) {
        await this.options.stopBot();
        this.active = false;
      }
      return this.emitState();
    }

    if (input.standbyEnabled && input.connectedClients > 0) {
      this.clearTimer();
      this.lastError = undefined;
      if (this.active || this.options.getBotStatus() !== null) {
        await this.options.stopBot();
        this.active = false;
      }
      return this.emitState();
    }

    if (input.standbyEnabled && input.connectedClients === 0 && !this.active && !input.immediate) {
      if (!this.timer) {
        this.lastError = undefined;
        this.takeoverAtMs = Date.now() + this.delayMs;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.takeoverAtMs = undefined;
          const enqueued = this.queue.then(async () => {
            const cur = this.lastInput;
            if (
              cur &&
              cur.enabled &&
              cur.hasToken &&
              (!cur.standbyEnabled || cur.connectedClients === 0) &&
              !this.active
            ) {
              await this.startNow();
            }
          });
          this.queue = enqueued.then(
            () => undefined,
            () => undefined
          );
        }, this.delayMs);
      }
      return this.emitState();
    }

    this.clearTimer();
    if (!this.active) {
      return this.startNow();
    }
    return this.emitState();
  }

  private async startNow(): Promise<AgentDiscordStandbyState> {
    this.active = true;
    this.lastError = undefined;
    this.emitState();
    try {
      const res = await this.options.startBot();
      if (res.error && !res.running) {
        this.active = false;
        this.lastError = res.error;
        await this.options.stopBot();
      } else if (res.running) {
        this.lastError = undefined;
      }
    } catch (err) {
      this.active = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      await this.options.stopBot().catch(() => undefined);
    }
    return this.emitState();
  }
}
