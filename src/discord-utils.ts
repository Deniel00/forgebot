export const DISCORD_MESSAGE_LIMIT = 1950;

const FENCE_LINE_RE = /^\s*(```+)(.*)$/;

function fenceStateAfter(text: string, initial: string | null): string | null {
  let open: string | null = initial;
  for (const line of text.split('\n')) {
    const m = line.match(FENCE_LINE_RE);
    if (!m) continue;
    if (open) {
      open = null;
    } else {
      const info = m[2].trim();
      open = info ? `${m[1]}${info}` : m[1];
    }
  }
  return open;
}

function findBreakIndex(slice: string): number {
  if (slice.length === 0) return 0;
  // Prefer splitting at paragraph boundaries, then line boundaries, then spaces.
  const minIdx = Math.floor(slice.length / 2);
  for (const delim of ['\n\n', '\n', ' ']) {
    const idx = slice.lastIndexOf(delim);
    if (idx >= minIdx) return idx + delim.length;
  }
  return slice.length;
}

function splitRaw(text: string, budget: number): string[] {
  if (budget < 10) throw new Error(`splitDiscordMessage budget too small: ${budget}`);
  const chunks: string[] = [];
  let pos = 0;
  let openFence: string | null = null;

  while (pos < text.length) {
    const prefix = openFence ? `${openFence}\n` : '';
    const maxContent = budget - prefix.length;
    if (maxContent <= 0) throw new Error(`splitDiscordMessage budget too small for fence prefix: ${budget}`);

    const remaining = text.slice(pos);
    const remainingEndState = fenceStateAfter(remaining, openFence);
    const remainingClose = remainingEndState ? '\n```' : '';
    if (remaining.length + remainingClose.length <= maxContent) {
      chunks.push(prefix + remaining + remainingClose);
      break;
    }

    // Reserve space for a possible closing fence appended to this chunk.
    const reserve = maxContent > 8 ? 4 : 0;
    let take = Math.min(maxContent - reserve, remaining.length);
    const breakLen = findBreakIndex(remaining.slice(0, take));
    if (breakLen > 0) take = breakLen;
    if (take <= 0) take = Math.min(maxContent, remaining.length);

    let piece = remaining.slice(0, take);
    const endState = fenceStateAfter(piece, openFence);
    const closeSuffix = endState ? '\n```' : '';
    // Guard against exceeding budget if boundary selection pushed us over.
    if (piece.length + closeSuffix.length > maxContent) {
      const lowered = Math.max(1, maxContent - closeSuffix.length);
      piece = remaining.slice(0, lowered);
    }
    const finalEndState = fenceStateAfter(piece, openFence);
    const finalClose = finalEndState ? '\n```' : '';
    chunks.push(prefix + piece + finalClose);
    pos += piece.length;
    openFence = finalEndState;
  }

  return chunks.length > 0 ? chunks : [''];
}

/**
 * Splits text into Discord-safe message chunks (max `limit` chars each).
 * Prefers paragraph/line/word boundaries, keeps code fences intact by closing
 * and reopening them across chunks, and prefixes multi-part messages with a
 * trailing `(i/n)` counter.
 */
export function splitDiscordMessage(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const normalized = (text ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [''];
  if (normalized.length <= limit) return [normalized];

  let chunks = splitRaw(normalized, Math.max(10, limit - 12));
  for (let i = 0; i < 5; i++) {
    const suffixLen = `\n\n(${chunks.length}/${chunks.length})`.length;
    const budget = Math.max(10, limit - suffixLen);
    const next = splitRaw(normalized, budget);
    if (next.length === chunks.length) {
      chunks = next;
      break;
    }
    chunks = next;
  }

  const total = chunks.length;
  if (total === 1) return chunks;
  return chunks.map((chunk, idx) => `${chunk}\n\n(${idx + 1}/${total})`);
}
