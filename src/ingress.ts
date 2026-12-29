import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client, EmbedBuilder, GatewayIntentBits, type GuildMember, type Message } from 'discord.js';
import type { BotConfig, JobMode, ProfileConfig } from './types.js';
import { appendEvent, openDb } from './db.js';

const VER = '0.4.3';
const DEBUG_MSG = process.env.FORGEBOT_DEBUG_MESSAGES === '1';

type ThreadJobRow = {
  id: string;
  mode: JobMode;
  prompt: string;
  status: string;
  branch_name: string | null;
  pr_url: string | null;
  ori_session_id: string | null;
  plan_summary: string | null;
};

function buildPlanToPrPrompt(planJob: ThreadJobRow, extra: string): string {
  const lines = [
    'Az alábbi terv alapján valósítsd meg a változtatásokat, futtasd az ellenőrzéseket, majd készíts commitot és nyiss PR-t.',
    '',
    `Eredeti feladat (${planJob.id}): ${planJob.prompt}`,
  ];
  const planText = (planJob.plan_summary ?? '').trim();
  if (planText) {
    lines.push('', 'Terv:', planText);
  }
  if (extra.trim()) {
    lines.push('', `Kiegészítő instrukció: ${extra.trim()}`);
  }
  return lines.join('\n');
}

function hasColumn(db: ReturnType<typeof openDb>, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function resolveProfile(
  config: BotConfig,
  guildId: string,
  channelId: string,
  parentId?: string | null
): [string, ProfileConfig] | null {
  for (const [name, prof] of Object.entries(config.profiles)) {
    if (prof.discord.guild_id !== guildId) continue;
    if (prof.discord.channel_ids.includes(channelId)) return [name, prof];
    if (parentId && prof.discord.channel_ids.includes(parentId)) return [name, prof];
  }
  return null;
}

function hasAnyRole(member: GuildMember | null, roles?: string[]): boolean {
  if (!roles || roles.length === 0) return true;
  if (!member) return false;
  return roles.some((r) => member.roles.cache.has(r));
}

function parseCommand(content: string): { mode: JobMode; prompt: string } | null {
  const match = content.trim().match(/^!(ask|plan|pr)\s+([\s\S]+)$/i);
  if (!match) return null;
  return {
    mode: match[1].toLowerCase() as JobMode,
    prompt: match[2].trim(),
  };
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  if (cfgIdx === -1) throw new Error('Használat: node dist/ingress.js --config <path>');

  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('Hiányzó DISCORD_BOT_TOKEN');

  const cfgPath = args[cfgIdx + 1];
  const config = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as BotConfig;
  const db = openDb(path.join(config.data_dir, 'forgebot.sqlite'), path.join(process.cwd(), 'schema.sql'));
  const supportsParentJob = hasColumn(db, 'jobs', 'parent_job_id');
  const supportsContextBranch = hasColumn(db, 'jobs', 'context_branch');
  const supportsOriSession = hasColumn(db, 'jobs', 'ori_session_id');
  const supportsPlanSummary = hasColumn(db, 'jobs', 'plan_summary');
  const cooldowns = new Map<string, number>();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  });

  client.once('ready', (c) => {
    const profiles = Object.keys(config.profiles);
    console.log(
      `[ingress v${VER}] ready as ${c.user.tag} (${c.user.id}) profiles=[${profiles.join(', ')}] parentJob=${supportsParentJob} contextBranch=${supportsContextBranch}`
    );
  });

  client.on('warn', (info) => console.warn(`[ingress v${VER}] warn:`, info));
  client.on('error', (err) => console.error(`[ingress v${VER}] client error:`, err));

  client.on('messageCreate', async (msg: Message) => {
    if (msg.author.bot || !msg.guildId) return;

    const isThread = msg.channel.isThread();
    const parentId = isThread ? msg.channel.parentId : null;
    const matched = resolveProfile(config, msg.guildId, msg.channelId, parentId);
    if (!matched) {
      if (DEBUG_MSG && msg.content.trim().startsWith('!')) {
        console.log(`[ingress v${VER}] unmatched channel guild=${msg.guildId} ch=${msg.channelId} parent=${parentId ?? 'none'}`);
      }
      return;
    }
    const [profileName, profile] = matched;

    const trimmed = msg.content.trim();
    const parsed = parseCommand(trimmed);
    const sessionCol = supportsOriSession ? 'ori_session_id' : 'NULL AS ori_session_id';
    const planCol = supportsPlanSummary ? 'plan_summary' : 'NULL AS plan_summary';
    const selectThreadJob = () =>
      db
        .prepare(`
          SELECT id, mode, prompt, status, branch_name, pr_url, ${sessionCol}, ${planCol}
          FROM jobs
          WHERE profile = ? AND thread_id = ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(profileName, msg.channelId) as ThreadJobRow | undefined;

    // 1a. Plan threadből PR task indítása új threadben
    if (isThread) {
      const prMatch = trimmed.match(/^!pr(?:\s+([\s\S]*))?$/i);
      if (prMatch) {
        const latestJob = selectThreadJob();
        if (latestJob?.mode === 'plan') {
          const extra = (prMatch[1] ?? '').trim();
          if (latestJob.status !== 'completed') {
            await msg.reply(
              `A terv még nem készült el (státusz: \`${latestJob.status}\`), PR csak lezárt tervből nyitható.`
            );
            return;
          }

          if (!hasAnyRole(msg.member, profile.discord.pr_roles)) {
            console.log(`[ingress v${VER}] denied plan->pr role profile=${profileName} user=${msg.author.id}`);
            await msg.reply('Nincs jogosultságod ehhez a módhoz ezen a profilon.');
            return;
          }

          const cdSec = profile.discord.cooldown_sec ?? 15;
          const cdKey = `${profileName}:${msg.author.id}`;
          const now = Math.floor(Date.now() / 1000);
          const prevCd = cooldowns.get(cdKey) ?? 0;
          if (now - prevCd < cdSec) {
            const rem = cdSec - (now - prevCd);
            await msg.reply(`Cooldown aktív, próbáld újra ${rem}s múlva.`);
            return;
          }
          cooldowns.set(cdKey, now);

          if (profile.discord.daily_pr_limit) {
            const since = now - 86400;
            const row = db
              .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE profile = ? AND mode = 'pr' AND created_at >= ?")
              .get(profileName, since) as { cnt: number };
            if (row.cnt >= profile.discord.daily_pr_limit) {
              console.log(`[ingress v${VER}] daily pr limit profile=${profileName} user=${msg.author.id}`);
              await msg.reply('Elérted a napi PR limitet ezen a profilon.');
              return;
            }
          }

          const runnerCfg = profile.runners.pr;
          if (!runnerCfg) {
            await msg.reply('Hiányzó runner konfiguráció: `pr`.');
            return;
          }

          try {
            const parentChannel =
              msg.channel.parent ??
              (parentId ? await client.channels.fetch(parentId).catch(() => null) : null);
            if (!parentChannel || !parentChannel.isSendable()) {
              await msg.reply('A szülő csatorna nem írható, nem sikerült új threadet nyitni.');
              return;
            }

            const jobId = `job_${crypto.randomBytes(4).toString('hex')}`;
            const prompt = buildPlanToPrPrompt(latestJob, extra);

            const starterEmbed = new EmbedBuilder()
              .setColor(0x5865f2)
              .setTitle(`📌 ${jobId} — !pr (tervből)`)
              .setDescription(prompt.slice(0, 3500))
              .addFields(
                { name: 'Profil', value: `\`${profileName}\``, inline: true },
                { name: 'Mód', value: '`!pr`', inline: true },
                { name: 'Modell', value: `\`${runnerCfg.model}\``, inline: true },
                { name: 'Kérte', value: `<@${msg.author.id}>`, inline: true },
                { name: 'Terv alapja', value: `\`${latestJob.id}\``, inline: true }
              )
              .setFooter({ text: `forgebot v${VER}` })
              .setTimestamp();

            const starterMsg = await parentChannel.send({ embeds: [starterEmbed] });
            const createdThread = await starterMsg.startThread({
              name: `[${profileName}] !pr ${jobId}`.slice(0, 95),
              autoArchiveDuration: 1440,
            });

            await msg.delete().catch((err) => {
              console.warn(
                `[ingress v${VER}] could not delete plan !pr message (missing ManageMessages?):`,
                err instanceof Error ? err.message : String(err)
              );
            });

            const statusEmbed = new EmbedBuilder()
              .setColor(0x95a5a6)
              .setTitle(`⏳ Várakozik — ${jobId}`)
              .setDescription('```text\nSorban áll, várakozás a workerre...\n```')
              .addFields(
                { name: 'Profil', value: `\`${profileName}\``, inline: true },
                { name: 'Mód', value: '`!pr`', inline: true },
                { name: 'Modell', value: `\`${runnerCfg.model}\``, inline: true },
                { name: 'Státusz / Fázis', value: '`queued` / `queued`', inline: true },
                { name: 'Kérte', value: `<@${msg.author.id}>`, inline: true },
                { name: 'Terv alapja', value: `\`${latestJob.id}\``, inline: true }
              )
              .setFooter({ text: `forgebot v${VER}` })
              .setTimestamp();

            const statusMsg = await createdThread.send({ embeds: [statusEmbed] });

            const cols = [
              'id', 'idempotency_key', 'profile', 'mode', 'guild_id', 'channel_id', 'thread_id',
              'status_message_id', 'requester_id', 'prompt', 'phase', 'status', 'runner', 'model', 'created_at',
            ];
            const vals: unknown[] = [
              jobId,
              `discord:${msg.id}`,
              profileName,
              'pr',
              msg.guildId,
              parentId ?? msg.channelId,
              createdThread.id,
              statusMsg.id,
              msg.author.id,
              prompt,
              'queued',
              'queued',
              runnerCfg.adapter,
              runnerCfg.model,
              now,
            ];
            if (supportsParentJob) {
              cols.push('parent_job_id');
              vals.push(latestJob.id);
            }

            const placeholders = cols.map(() => '?').join(', ');
            db.prepare(`INSERT OR IGNORE INTO jobs (${cols.join(', ')}) VALUES (${placeholders})`).run(...vals);
            appendEvent(db, jobId, 'plan_to_pr_queued', {
              requesterId: msg.author.id,
              planJobId: latestJob.id,
              extra: extra || null,
              mode: 'pr',
            });

            console.log(
              `[ingress v${VER}] plan->pr job=${jobId} plan=${latestJob.id} thread=${createdThread.id} user=${msg.author.id}`
            );
          } catch (err) {
            console.error(`[ingress v${VER}] failed plan->pr enqueue profile=${profileName}:`, err);
          }
          return;
        }

        if (!(prMatch[1] ?? '').trim()) {
          await msg.reply(
            'A `!pr` parancshoz add meg a feladatot, vagy használd egy befejezett plan threadben a tervből való PR nyitáshoz.'
          );
          return;
        }
      }
    }

    // 1. Thread-alapú folytatás / retry kezelés
    if (isThread && !parsed) {
      if (!trimmed || trimmed.startsWith('!')) return;

      const prevJob = selectThreadJob();

      if (!prevJob) return;

      const isRetry = /^(retry|újra)$/i.test(trimmed);
      const nextMode: JobMode = isRetry
        ? prevJob.mode
        : prevJob.status === 'pr_opened' || prevJob.mode === 'pr'
        ? 'pr'
        : prevJob.mode;

      const roleList = nextMode === 'pr' ? profile.discord.pr_roles : profile.discord.ask_roles;
      if (!hasAnyRole(msg.member, roleList)) {
        console.log(`[ingress v${VER}] denied thread role profile=${profileName} mode=!${nextMode} user=${msg.author.id}`);
        await msg.reply('Nincs jogosultságod ehhez a módhoz ezen a profilon.');
        return;
      }

      const cdSec = profile.discord.cooldown_sec ?? 15;
      const cdKey = `${profileName}:${msg.author.id}`;
      const now = Math.floor(Date.now() / 1000);
      const prevCd = cooldowns.get(cdKey) ?? 0;
      if (now - prevCd < cdSec) {
        const rem = cdSec - (now - prevCd);
        await msg.reply(`Cooldown aktív, próbáld újra ${rem}s múlva.`);
        return;
      }
      cooldowns.set(cdKey, now);

      const runnerCfg = profile.runners[nextMode];
      if (!runnerCfg) {
        await msg.reply(`Hiányzó runner konfiguráció: \`${nextMode}\`.`);
        return;
      }

      const nextPrompt = isRetry
        ? prevJob.prompt
        : prevJob.branch_name
        ? [
            `Folytasd az előző PR munkát (${prevJob.pr_url ?? prevJob.id}, branch: ${prevJob.branch_name}).`,
            `Előző feladat: ${prevJob.prompt}`,
            `Új instrukció: ${trimmed}`,
          ].join('\n')
        : [
            `Előző feladat (${prevJob.id}): ${prevJob.prompt}`,
            `Új instrukció: ${trimmed}`,
          ].join('\n');

      const jobId = `job_${crypto.randomBytes(4).toString('hex')}`;
      const contextBranch = prevJob.branch_name;

      try {
        const statusMsg = await msg.reply(
          [
            `**Job:** \`${jobId}\` (${isRetry ? 'retry' : 'folytatás'} ← \`${prevJob.id}\`) | **Profil:** \`${profileName}\` | **Mód:** \`!${nextMode}\``,
            `**Modell:** \`${runnerCfg.model}\` | **Státusz:** \`queued\` | **Fázis:** \`queued\``,
            contextBranch ? `**Branch:** \`${contextBranch}\`` : null,
            `**Kérte:** <@${msg.author.id}>`,
          ]
            .filter(Boolean)
            .join('\n')
        );

        const cols = [
          'id', 'idempotency_key', 'profile', 'mode', 'guild_id', 'channel_id', 'thread_id', 'status_message_id',
          'requester_id', 'prompt', 'phase', 'status', 'runner', 'model', 'created_at',
        ];
        const vals: unknown[] = [
          jobId,
          `discord:${msg.id}`,
          profileName,
          nextMode,
          msg.guildId,
          parentId ?? msg.channelId,
          msg.channelId,
          statusMsg.id,
          msg.author.id,
          nextPrompt,
          'queued',
          'queued',
          runnerCfg.adapter,
          runnerCfg.model,
          now,
        ];

        if (supportsParentJob) {
          cols.push('parent_job_id');
          vals.push(prevJob.id);
        }
        if (supportsContextBranch) {
          cols.push('context_branch');
          vals.push(contextBranch);
        }
        if (supportsOriSession && prevJob.ori_session_id) {
          cols.push('ori_session_id');
          vals.push(prevJob.ori_session_id);
        }

        const placeholders = cols.map(() => '?').join(', ');
        db.prepare(`INSERT OR IGNORE INTO jobs (${cols.join(', ')}) VALUES (${placeholders})`).run(...vals);
        appendEvent(db, jobId, isRetry ? 'retry_queued' : 'followup_queued', {
          requesterId: msg.author.id,
          parentJobId: prevJob.id,
          contextBranch,
          mode: nextMode,
        });

        console.log(
          `[ingress v${VER}] ${isRetry ? 'retry' : 'followup'} job=${jobId} parent=${prevJob.id} thread=${msg.channelId} branch=${contextBranch ?? 'none'}`
        );
      } catch (err) {
        console.error(`[ingress v${VER}] failed thread enqueue profile=${profileName}:`, err);
      }
      return;
    }

    // 2. Normál !ask / !plan / !pr parancs
    if (!parsed) {
      if (DEBUG_MSG && trimmed.startsWith('!')) {
        console.log(`[ingress v${VER}] ignored non-command guild=${msg.guildId} ch=${msg.channelId} user=${msg.author.id}`);
      }
      return;
    }

    const roleList = parsed.mode === 'pr' ? profile.discord.pr_roles : profile.discord.ask_roles;
    if (!hasAnyRole(msg.member, roleList)) {
      console.log(`[ingress v${VER}] denied role profile=${profileName} mode=!${parsed.mode} user=${msg.author.id}`);
      await msg.reply('Nincs jogosultságod ehhez a módhoz ezen a profilon.');
      return;
    }

    const cdSec = profile.discord.cooldown_sec ?? 15;
    const cdKey = `${profileName}:${msg.author.id}`;
    const now = Math.floor(Date.now() / 1000);
    const prev = cooldowns.get(cdKey) ?? 0;
    if (now - prev < cdSec) {
      const rem = cdSec - (now - prev);
      console.log(`[ingress v${VER}] cooldown profile=${profileName} user=${msg.author.id} rem=${rem}s`);
      await msg.reply(`Cooldown aktív, próbáld újra ${rem}s múlva.`);
      return;
    }
    cooldowns.set(cdKey, now);

    if (parsed.mode === 'pr' && profile.discord.daily_pr_limit) {
      const since = now - 86400;
      const row = db
        .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE profile = ? AND mode = 'pr' AND created_at >= ?")
        .get(profileName, since) as { cnt: number };
      if (row.cnt >= profile.discord.daily_pr_limit) {
        console.log(`[ingress v${VER}] daily pr limit profile=${profileName} user=${msg.author.id}`);
        await msg.reply('Elérted a napi PR limitet ezen a profilon.');
        return;
      }
    }

    const jobId = `job_${crypto.randomBytes(4).toString('hex')}`;
    const runnerCfg = profile.runners[parsed.mode];
    if (!runnerCfg) {
      console.error(`[ingress v${VER}] missing runner config profile=${profileName} mode=${parsed.mode}`);
      await msg.reply(`Hiányzó runner konfiguráció: \`${parsed.mode}\`.`);
      return;
    }

    try {
      const targetChannelId = parentId ?? msg.channelId;
      const thread = msg.channel.isThread()
        ? msg.channel
        : await (async () => {
            if (!msg.channel.isSendable()) {
              throw new Error('A csatorna nem írható.');
            }
            const starterEmbed = new EmbedBuilder()
              .setColor(0x5865f2)
              .setTitle(`📌 ${jobId} — !${parsed.mode}`)
              .setDescription(parsed.prompt.slice(0, 3500))
              .addFields(
                { name: 'Profil', value: `\`${profileName}\``, inline: true },
                { name: 'Mód', value: `\`!${parsed.mode}\``, inline: true },
                { name: 'Modell', value: `\`${runnerCfg.model}\``, inline: true },
                { name: 'Kérte', value: `<@${msg.author.id}>`, inline: true }
              )
              .setFooter({ text: `forgebot v${VER}` })
              .setTimestamp();

            const starterMsg = await msg.channel.send({ embeds: [starterEmbed] });
            const createdThread = await starterMsg.startThread({
              name: `[${profileName}] !${parsed.mode} ${jobId}`.slice(0, 95),
              autoArchiveDuration: 1440,
            });

            await msg.delete().catch((err) => {
              console.warn(
                `[ingress v${VER}] could not delete user message (missing ManageMessages?):`,
                err instanceof Error ? err.message : String(err)
              );
            });

            return createdThread;
          })();

      const statusEmbed = new EmbedBuilder()
        .setColor(0x95a5a6)
        .setTitle(`⏳ Várakozik — ${jobId}`)
        .setDescription('```text\nSorban áll, várakozás a workerre...\n```')
        .addFields(
          { name: 'Profil', value: `\`${profileName}\``, inline: true },
          { name: 'Mód', value: `\`!${parsed.mode}\``, inline: true },
          { name: 'Modell', value: `\`${runnerCfg.model}\``, inline: true },
          { name: 'Státusz / Fázis', value: '`queued` / `queued`', inline: true },
          { name: 'Kérte', value: `<@${msg.author.id}>`, inline: true }
        )
        .setFooter({ text: `forgebot v${VER}` })
        .setTimestamp();

      const statusMsg = await thread.send({ embeds: [statusEmbed] });

      db.prepare(`
        INSERT OR IGNORE INTO jobs (
          id, idempotency_key, profile, mode, guild_id, channel_id, thread_id, status_message_id,
          requester_id, prompt, phase, status, runner, model, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, ?, ?)
      `).run(
        jobId,
        `discord:${msg.id}`,
        profileName,
        parsed.mode,
        msg.guildId,
        targetChannelId,
        thread.id,
        statusMsg.id,
        msg.author.id,
        parsed.prompt,
        runnerCfg.adapter,
        runnerCfg.model,
        now
      );
      appendEvent(db, jobId, 'queued', { requesterId: msg.author.id, mode: parsed.mode });

      console.log(
        `[ingress v${VER}] queued job=${jobId} profile=${profileName} mode=!${parsed.mode} adapter=${runnerCfg.adapter} model=${runnerCfg.model} user=${msg.author.id}`
      );
    } catch (err) {
      console.error(`[ingress v${VER}] failed to enqueue mode=!${parsed.mode} profile=${profileName}:`, err);
    }
  });

  await client.login(token);
}

main().catch((e) => {
  console.error(`[ingress v${VER}] fatal:`, e);
  process.exit(1);
});