import type { FileStat, JobMode, JobStatus, StepItem, StepStatus } from './types.js';
import { splitDiscordMessage } from './discord-utils.js';

export const VER = '0.4.3';

export interface NotifyState {
  jobId: string;
  profile: string;
  mode: JobMode;
  model: string;
  status: JobStatus;
  phase: string;
  detail?: string;
  trace?: string[];
  steps?: StepItem[];
  agentSteps?: StepItem[];
  plan?: string;
  files?: FileStat[];
  startedAt: number;
}

function stepIcon(status: StepStatus): string {
  if (status === 'done') return '✅';
  if (status === 'in_progress') return '🔄';
  if (status === 'failed') return '❌';
  return '⬜';
}

function formatSteps(steps: StepItem[], maxItems = 8): string {
  return steps
    .slice(0, maxItems)
    .map((s) => `${stepIcon(s.status)} ${s.status === 'in_progress' ? `**${s.title}**` : s.title}`)
    .join('\n')
    .slice(0, 950);
}

function formatAgentStepFields(
  steps: StepItem[],
  maxItems = 8
): Array<{ name: string; value: string; inline: boolean }> {
  return steps.slice(0, maxItems).map((s) => {
    const sep = s.title.indexOf(':');
    const tool = (sep >= 0 ? s.title.slice(0, sep) : s.title).trim() || 'tool';
    const rest = sep >= 0 ? s.title.slice(sep + 1).trim() : '';
    const icon = stepIcon(s.status);
    return {
      name: `> ${tool}`.slice(0, 256),
      value: (rest ? `${icon} ${rest}` : icon).slice(0, 1024),
      inline: false,
    };
  });
}

const PHASE_META: Record<string, { label: string; color: number }> = {
  queued: { label: '⏳ Várakozik', color: 0x95a5a6 },
  starting: { label: '🚀 Indulás', color: 0x3498db },
  thinking: { label: '🧠 Gondolkodik', color: 0x9b59b6 },
  reading: { label: '📖 Fájlokat olvas', color: 0x1abc9c },
  editing: { label: '✏️ Kódot szerkeszt', color: 0xf1c40f },
  running: { label: '⚙️ Parancsot futtat', color: 0xe67e22 },
  completed: { label: '✅ Kész', color: 0x2ecc71 },
  done: { label: '✅ Kész', color: 0x2ecc71 },
  failed: { label: '❌ Hiba', color: 0xe74c3c },
  cancelled: { label: '🛑 Megszakítva', color: 0xe67e22 },
};

function sanitizeCodeBlock(text: string, maxLen: number): string {
  return text.replace(/```/g, "'''").trim().slice(0, maxLen);
}

export class DiscordRestNotifier {
  private lastEdit = 0;
  private pendingTimer: NodeJS.Timeout | null = null;
  private pendingState: NotifyState | null = null;
  private trace: string[] = [];

  constructor(
    private readonly token: string | undefined,
    private readonly threadId: string | null | undefined,
    private readonly statusMessageId: string | null | undefined,
    private readonly minIntervalMs = 3500
  ) {}

  pushTrace(line: string): void {
    const compact = line.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!compact) return;
    if (this.trace[this.trace.length - 1] !== compact) {
      this.trace = [...this.trace.slice(-4), compact];
    }
  }

  async updateStatus(state: NotifyState, force = false): Promise<void> {
    if (!this.token || !this.threadId || !this.statusMessageId) return;

    if (state.trace && state.trace.length > 0) {
      this.trace = state.trace.slice(-5);
    } else if (state.detail) {
      this.pushTrace(state.detail);
    }

    const merged: NotifyState = { ...state, trace: this.trace };
    const now = Date.now();
    const wait = this.minIntervalMs - (now - this.lastEdit);

    if (!force && wait > 0) {
      this.pendingState = merged;
      if (!this.pendingTimer) {
        this.pendingTimer = setTimeout(() => {
          this.pendingTimer = null;
          const next = this.pendingState;
          this.pendingState = null;
          if (next) void this.flushEmbed(next);
        }, wait);
      }
      return;
    }

    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingState = null;
    await this.flushEmbed(merged);
  }

  private buildEmbed(state: NotifyState) {
    const key =
      state.status === 'failed'
        ? 'failed'
        : state.status === 'cancelled'
        ? 'cancelled'
        : state.status === 'completed'
        ? 'completed'
        : state.phase.toLowerCase();

    const meta = PHASE_META[key] ?? { label: `🔄 ${state.phase}`, color: 0x5865f2 };
    const elapsedSec = Math.max(0, Math.floor(Date.now() / 1000) - state.startedAt);

    const detailText = state.detail
      ? sanitizeCodeBlock(state.detail, 350)
      : state.plan
      ? sanitizeCodeBlock(state.plan, 350)
      : 'Várakozás a kimenetre...';

    const fields: Array<{ name: string; value: string; inline: boolean }> = [
      { name: 'Profil', value: `\`${state.profile}\``, inline: true },
      { name: 'Mód', value: `\`!${state.mode}\``, inline: true },
      { name: 'Eltelt idő', value: `${elapsedSec}s`, inline: true },
      { name: 'Státusz / Fázis', value: `\`${state.status}\` / \`${state.phase}\``, inline: true },
      { name: 'Modell', value: `\`${state.model}\``, inline: true },
    ];

    if (state.steps && state.steps.length > 0) {
      fields.push({
        name: 'Folyamat',
        value: formatSteps(state.steps, 6) || '-',
        inline: false,
      });
    }

    if (state.agentSteps && state.agentSteps.length > 0) {
      fields.push(...formatAgentStepFields(state.agentSteps, 8));
    }

    if (state.plan) {
      fields.push({
        name: 'Terv',
        value: sanitizeCodeBlock(state.plan, 500) || '-',
        inline: false,
      });
    }

    if (state.files && state.files.length > 0) {
      const top = state.files
        .slice(0, 12)
        .map((f) => `- \`${f.file_path}\` (+${f.additions} / -${f.deletions})`)
        .join('\n')
        .slice(0, 950);
      fields.push({ name: 'Módosított fájlok', value: top, inline: false });
    }

    return {
      title: `${meta.label} — ${state.jobId}`,
      color: meta.color,
      description: `\`\`\`text\n${detailText}\n\`\`\``,
      fields,
      footer: { text: `forgebot v${VER}` },
      timestamp: new Date().toISOString(),
    };
  }

  private async flushEmbed(state: NotifyState): Promise<void> {
    if (!this.token || !this.threadId || !this.statusMessageId) return;
    this.lastEdit = Date.now();

    const embed = this.buildEmbed(state);
    const res = await fetch(
      `https://discord.com/api/v10/channels/${this.threadId}/messages/${this.statusMessageId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: '',
          embeds: [embed],
        }),
      }
    ).catch((err) => {
      console.error(`[discord-notifier v${VER}] flushEmbed error:`, err);
      return null;
    });
    if (res && !res.ok) {
      console.error(`[discord-notifier v${VER}] flushEmbed HTTP ${res.status}: ${await res.text().catch(() => '')}`);
    }
  }

  async sendFinal(text: string): Promise<void> {
    if (!this.token || !this.threadId) return;
    if (!text.trim()) return;
    const chunks = splitDiscordMessage(text);
    for (const chunk of chunks) {
      const res = await fetch(`https://discord.com/api/v10/channels/${this.threadId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: chunk }),
      }).catch((err) => {
        console.error(`[discord-notifier v${VER}] sendFinal error:`, err);
        return null;
      });
      if (res && !res.ok) {
        console.error(`[discord-notifier v${VER}] sendFinal HTTP ${res.status}: ${await res.text().catch(() => '')}`);
      }
    }
  }
}