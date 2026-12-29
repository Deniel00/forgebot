import type { ThreadChannel, Message } from 'discord.js';
import type { FileStat, JobMode, JobStatus } from './types.js';
import { splitDiscordMessage } from './discord-utils.js';

export interface ThreadState {
  jobId: string;
  profile: string;
  mode: JobMode;
  model: string;
  status: JobStatus;
  phase: string;
  plan?: string;
  files: FileStat[];
  prUrl?: string;
  summary?: string;
  startedAt: number;
}

export class ThreadReporter {
  private lastFlush = 0;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(
    private readonly thread: ThreadChannel,
    private statusMsg: Message,
    private state: ThreadState,
    private readonly minIntervalMs = 4000
  ) {}

  update(patch: Partial<ThreadState>): void {
    Object.assign(this.state, patch);
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    const now = Date.now();
    const elapsed = now - this.lastFlush;
    if (elapsed >= this.minIntervalMs && !this.timer) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, Math.max(250, this.minIntervalMs - elapsed));
    }
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.lastFlush = Date.now();

    const elapsedSec = Math.max(0, Math.floor(Date.now() / 1000) - this.state.startedAt);
    const lines: string[] = [
      `**Job:** \`${this.state.jobId}\` | **Profil:** \`${this.state.profile}\` | **Mód:** \`!${this.state.mode}\``,
      `**Modell:** \`${this.state.model}\` | **Státusz:** \`${this.state.status}\` | **Fázis:** \`${this.state.phase}\` (${elapsedSec}s)`,
    ];

    if (this.state.plan) {
      lines.push(`**Terv:**\n${this.state.plan.slice(0, 500)}`);
    }

    if (this.state.files.length > 0) {
      const top = this.state.files
        .slice(0, 12)
        .map((f) => `- \`${f.file_path}\` (+${f.additions} / -${f.deletions})`)
        .join('\n');
      lines.push(`**Módosított fájlok:**\n${top}`);
    }

    const content = lines.join('\n').slice(0, 1950);
    await this.statusMsg.edit(content);
  }

  async finish(finalText: string, attachFiles?: string[]): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.dirty = false;
    await this.flush();
    const chunks = splitDiscordMessage(finalText);
    for (let i = 0; i < chunks.length; i++) {
      if (!chunks[i].trim()) continue;
      await this.thread.send({
        content: chunks[i],
        files: i === 0 ? attachFiles ?? [] : [],
      });
    }
  }
}
