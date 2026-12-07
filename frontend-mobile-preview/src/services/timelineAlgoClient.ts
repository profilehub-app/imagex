/** Client helpers for persistent Timeline recommendation telemetry and For You ranking. */

import type { TimelinePost } from '../components/profile-hub/timeline/timelineModel';

export type TimelineAlgoReason = NonNullable<TimelinePost['algoReason']>;

export interface TimelineAlgoEventPayload {
  eventType:
    | 'watch_complete'
    | 'watch_progress'
    | 'replay'
    | 'like'
    | 'favorite'
    | 'playlist_add'
    | 'follow'
    | 'save'
    | 'search'
    | 'profile_open'
    | 'tag_click'
    | 'quick_skip'
    | 'unlike'
    | 'not_interested'
    | 'less_creator'
    | 'mute_source';
  itemId?: string;
  creatorId?: string;
  sourceId?: string;
  title?: string;
  tags?: string[];
  mediaKind?: string;
  durationSec?: number;
  dwellMs?: number;
  completionRatio?: number;
  queryText?: string;
  contentRating?: 'sfw' | 'nsfw';
  relatedItems?: Array<Record<string, unknown>>;
}

export interface TimelineAlgoFeedbackPayload {
  kind: 'not_interested' | 'less_creator' | 'mute_source' | 'dislike_topic';
  itemId?: string;
  creatorId?: string;
  sourceId?: string;
  topic?: string;
  title?: string;
  tags?: string[];
  contentRating?: 'sfw' | 'nsfw';
}

export async function sendTimelineAlgoEvent(payload: TimelineAlgoEventPayload): Promise<void> {
  if (typeof fetch !== 'function') return;
  try {
    await fetch('/api/profile-hub/timeline/algo/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking telemetry
  }
}

export async function sendTimelineAlgoFeedback(payload: TimelineAlgoFeedbackPayload): Promise<boolean> {
  if (typeof fetch !== 'function') return false;
  try {
    const res = await fetch('/api/profile-hub/timeline/algo/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchForYouRanking(
  candidates: TimelinePost[],
  limit = 80,
): Promise<{
  items: TimelinePost[];
  overrides: Record<string, { algoScore: number; algoReason?: TimelineAlgoReason }>;
} | null> {
  if (typeof fetch !== 'function' || candidates.length === 0) return null;
  try {
    const compact = candidates.slice(0, Math.max(20, limit)).map((post) => ({
      id: post.id,
      creatorId: post.creatorId,
      creatorName: post.creatorName,
      creatorAttribution: post.creatorAttribution,
      source: post.source,
      type: post.type,
      title: post.title,
      caption: post.caption,
      tags: post.tags || [],
      originalUrl: post.originalUrl,
      date: post.date,
      likes: post.likes,
    }));
    const res = await fetch('/api/profile-hub/timeline/for-you', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidates: compact, limit }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      items?: Array<{ id?: string; algoScore?: number; algoReason?: TimelineAlgoReason }>;
    };
    if (!data?.ok || !Array.isArray(data.items)) return null;
    const overrides: Record<string, { algoScore: number; algoReason?: TimelineAlgoReason }> = {};
    for (const row of data.items) {
      if (row?.id && typeof row.algoScore === 'number') {
        overrides[row.id] = {
          algoScore: row.algoScore,
          algoReason: row.algoReason,
        };
      }
    }
    return { items: data.items as TimelinePost[], overrides };
  } catch {
    return null;
  }
}

export async function resetTimelineAlgoProfile(): Promise<boolean> {
  if (typeof fetch !== 'function') return false;
  try {
    const res = await fetch('/api/profile-hub/timeline/algo/reset', { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}
