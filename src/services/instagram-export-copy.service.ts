import { deriveTagsFromHook } from './youtube-upload.service';

const MAX_CAPTION_LEN = 2200;
const MAX_BODY_FROM_SCRIPT = 1600;

/** Instagram allows roughly 30 hashtags; stay slightly under for caption budget */
const MAX_HASHTAGS = 28;

const GENERIC_HASHTAGS = [
  'reels',
  'reelinstagram',
  'instareels',
  'viralreels',
  'explorepage',
  'contentcreator',
  'video',
  'shortvideo',
];

export interface InstagramExportCopy {
  /** Hook + script excerpt (no hashtag block) */
  caption: string;
  /** Tags without # prefix */
  hashtags: string[];
  /** Ready to paste: caption + hashtags with # */
  captionWithHashtags: string;
}

function normalizeHashtag(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/#/g, '')
    .replace(/[^\p{L}\p{N}_]/gu, '');
  return s.slice(0, 60);
}

function extractBody(script: string): string {
  const t = script.trim();
  if (!t) return '';
  const para = t.split(/\n\n+/)[0] ?? t;
  return para.replace(/\s+/g, ' ').trim().slice(0, MAX_BODY_FROM_SCRIPT);
}

function buildHashtagList(topic: string, script: string): string[] {
  const fromTopic = deriveTagsFromHook(topic).map(normalizeHashtag).filter(Boolean);
  const fromScript = deriveTagsFromHook(extractBody(script)).map(normalizeHashtag).filter(Boolean);
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of [fromTopic, fromScript, GENERIC_HASHTAGS.map(normalizeHashtag)]) {
    for (const h of list) {
      if (!h || seen.has(h)) continue;
      seen.add(h);
      merged.push(h);
      if (merged.length >= MAX_HASHTAGS) return merged;
    }
  }
  return merged;
}

/**
 * Copy pack for Instagram Reels manual posting (no Graph API).
 * Caption stays within typical IG limits; hashtags are normalized (no # in `hashtags` array).
 */
export function buildInstagramExportCopy(topic: string, script: string): InstagramExportCopy {
  const hook = topic.trim().slice(0, 200);
  const body = extractBody(script);
  const caption = body ? `${hook}\n\n${body}` : hook;

  const hashtags = buildHashtagList(topic, script);
  const hashtagLine = hashtags.map((h) => `#${h}`).join(' ');

  let captionWithHashtags = `${caption}\n\n${hashtagLine}`.trim();
  if (captionWithHashtags.length > MAX_CAPTION_LEN) {
    const budget = MAX_CAPTION_LEN - hashtagLine.length - 4;
    const trimmedCaption = caption.slice(0, Math.max(0, budget)).trim();
    captionWithHashtags = `${trimmedCaption}\n\n${hashtagLine}`.slice(0, MAX_CAPTION_LEN);
  }

  return {
    caption: caption.slice(0, MAX_CAPTION_LEN),
    hashtags,
    captionWithHashtags,
  };
}
