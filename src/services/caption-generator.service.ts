/**
 * Builds timed captions from scene beats and exports SubRip (SRT).
 * Cues are 1–2 lines, ≤6 words per line; timing spans exactly `audioDurationSec`.
 * Scene text should match the video pipeline language (hi / hinglish / en) from script generation.
 */

export interface CaptionCue {
  index: number;
  startSec: number;
  endSec: number;
  lines: string[];
}

const MAX_WORDS_PER_LINE = 6;
const MIN_CUE_DURATION_SEC = 0.35;

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

function pad3(n: number): string {
  return n.toString().padStart(3, '0');
}

/** SRT timestamp: HH:MM:SS,mmm */
export function formatSrtTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

function tokenizeWords(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+/gu, '').replace(/[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w.length > 0);
}

function cueWordCount(lines: string[]): number {
  let n = 0;
  for (const line of lines) {
    n += tokenizeWords(line).length;
  }
  return Math.max(n, 1);
}

/**
 * Pack words into cues: first line up to 6 words, optional second line up to 6 words (max 12 words/cue).
 */
export function packWordsIntoCues(words: string[]): string[][] {
  const cues: string[][] = [];
  let i = 0;
  while (i < words.length) {
    const line1Words = words.slice(i, i + MAX_WORDS_PER_LINE);
    i += line1Words.length;
    if (line1Words.length === 0) break;

    if (i >= words.length) {
      cues.push([line1Words.join(' ')]);
      break;
    }

    const line2Words = words.slice(i, i + MAX_WORDS_PER_LINE);
    i += line2Words.length;
    cues.push([line1Words.join(' '), line2Words.join(' ')]);
  }
  return cues;
}

export function scenesToCueLines(scenes: string[]): string[][] {
  const cues: string[][] = [];
  for (const scene of scenes) {
    const words = tokenizeWords(scene);
    if (words.length === 0) continue;
    cues.push(...packWordsIntoCues(words));
  }
  return cues;
}

function allocateCueDurations(wordCounts: number[], totalSec: number): number[] {
  const n = wordCounts.length;
  if (n === 0) return [];
  if (totalSec <= 0) {
    throw new Error('audioDurationSec must be positive');
  }

  const weights = wordCounts.map((w) => Math.max(w, 1));
  const sumW = weights.reduce((a, b) => a + b, 0);

  let durations = weights.map((w) => (totalSec * w) / sumW);

  const minBudget = Math.min(MIN_CUE_DURATION_SEC * n, totalSec * 0.95);
  const floorEach = minBudget / n;
  durations = durations.map((d) => Math.max(d, floorEach));

  const scale = totalSec / durations.reduce((a, b) => a + b, 0);
  durations = durations.map((d) => d * scale);

  const drift = totalSec - durations.reduce((a, b) => a + b, 0);
  durations[n - 1]! += drift;

  return durations.map((d) => Math.max(MIN_CUE_DURATION_SEC * 0.25, d));
}

/**
 * Builds caption cues with start/end times aligned to `audioDurationSec`
 * (proportional to words per cue, normalized to exact total duration).
 */
export function generateCaptionCues(scenes: string[], audioDurationSec: number): CaptionCue[] {
  const cueLines = scenesToCueLines(scenes);
  if (cueLines.length === 0) {
    return [];
  }

  const wordCounts = cueLines.map((cue) => cueWordCount(cue));
  const durations = allocateCueDurations(wordCounts, audioDurationSec);

  let t = 0;
  const out: CaptionCue[] = [];
  for (let i = 0; i < cueLines.length; i++) {
    const dur = durations[i]!;
    const startSec = t;
    const endSec = t + dur;
    out.push({
      index: i + 1,
      startSec,
      endSec,
      lines: cueLines[i]!,
    });
    t = endSec;
  }

  const drift = audioDurationSec - t;
  if (out.length > 0 && Math.abs(drift) > 1e-4) {
    const last = out[out.length - 1]!;
    last.endSec += drift;
  }

  return out;
}

function escapeSrtText(line: string): string {
  return line.replace(/\r?\n/g, ' ').trim();
}

/**
 * Full SRT document from pre-built cues.
 */
export function generateSrtFromCues(cues: CaptionCue[]): string {
  const blocks: string[] = [];

  for (const cue of cues) {
    const body = cue.lines.map((l) => escapeSrtText(l)).join('\n');
    blocks.push(
      `${cue.index}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${body}\n`,
    );
  }

  return blocks.join('\n');
}

/**
 * Full SRT document for the given scenes and narration length.
 */
export function generateSrt(scenes: string[], audioDurationSec: number): string {
  const cues = generateCaptionCues(scenes, audioDurationSec);
  return cues.length === 0 ? '' : generateSrtFromCues(cues);
}

/** Structured cues plus joined SRT string (empty if no text). */
export function generateCaptionPayload(
  scenes: string[],
  audioDurationSec: number,
): {
  cues: CaptionCue[];
  srt: string;
} {
  const cues = generateCaptionCues(scenes, audioDurationSec);
  const srt = cues.length === 0 ? '' : generateSrtFromCues(cues);
  return { cues, srt };
}
