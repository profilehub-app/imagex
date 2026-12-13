import type { LastPlayerSessionRecord, MusicQueueEntry } from '../types/musicHub';

// Maximum queue entries per array in one IDB record; bounds structured-clone work per segment.
export const PLAYER_QUEUE_SEGMENT_SIZE = 128;

export interface PlayerQueueSegment {
  session_key: string;
  generation?: string;
  index?: number;
  userQueue: MusicQueueEntry[];
  contextQueue: MusicQueueEntry[];
  contextBaseOrder: MusicQueueEntry[];
}

const queues = ['userQueue', 'contextQueue', 'contextBaseOrder'] as const;
export type SegmentedPlayerSession = LastPlayerSessionRecord & {
  segment_keys?: string[];
  segment_format?: 1;
  segment_generation?: string;
  segment_lengths?: Record<typeof queues[number], number>;
};

export function validatedSegmentKeys(header?: SegmentedPlayerSession): string[] {
  if (!header) return [];
  const keys = header.segment_keys;
  const fail = () => { throw new Error('player_session_segment_invalid'); };
  if (header.segment_format !== undefined) {
    const lengths = header.segment_lengths;
    if (header.segment_format !== 1 || !header.segment_generation || !lengths ||
      queues.some(q => !Number.isSafeInteger(lengths[q]) || lengths[q] < 0) ||
      keys?.length !== Math.ceil(Math.max(...queues.map(q => lengths[q])) / PLAYER_QUEUE_SEGMENT_SIZE)) fail();
  } else if (header.segment_lengths !== undefined || header.segment_generation !== undefined) fail();
  if (keys === undefined) return [];
  if (!Array.isArray(keys)) fail();
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== `queue_segment:${i}`) fail();
  }
  return keys;
}

export function splitPlayerSession(session: LastPlayerSessionRecord): {
  header: SegmentedPlayerSession;
  segments: PlayerQueueSegment[];
} {
  const base = session.contextBaseOrder ?? session.contextQueue;
  const generation = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const count = Math.ceil(Math.max(session.userQueue.length, session.contextQueue.length, base.length) / PLAYER_QUEUE_SEGMENT_SIZE);
  const segments = Array.from({ length: count }, (_, index) => {
    const start = index * PLAYER_QUEUE_SEGMENT_SIZE;
    const end = start + PLAYER_QUEUE_SEGMENT_SIZE;
    return {
      session_key: `queue_segment:${index}`,
      generation, index,
      userQueue: session.userQueue.slice(start, end),
      contextQueue: session.contextQueue.slice(start, end),
      contextBaseOrder: base.slice(start, end),
    };
  });
  return {
    header: { ...session, userQueue: [], contextQueue: [], contextBaseOrder: [],
      segment_format: 1, segment_generation: generation,
      segment_lengths: { userQueue: session.userQueue.length, contextQueue: session.contextQueue.length,
        contextBaseOrder: base.length },
      segment_keys: segments.map(segment => segment.session_key) },
    segments,
  };
}

export function joinPlayerSession(
  header: SegmentedPlayerSession,
  segments: readonly (PlayerQueueSegment | undefined)[],
): LastPlayerSessionRecord {
  const keys = validatedSegmentKeys(header);
  if (header.segment_keys === undefined) return header;
  if (segments.length !== keys.length) throw new Error('player_session_segment_missing');
  for (let i = 0; i < keys.length; i++) {
    const segment = segments[i];
    if (!segment || segment.session_key !== keys[i]) throw new Error('player_session_segment_missing');
    if (segment.generation !== header.segment_generation ||
        (header.segment_format && segment.index !== i)) throw new Error('player_session_segment_generation');
    for (const q of queues) {
      const values = segment[q];
      const remaining = (header.segment_lengths?.[q] ?? 0) - i * PLAYER_QUEUE_SEGMENT_SIZE;
      if (!Array.isArray(values) || values.length > PLAYER_QUEUE_SEGMENT_SIZE ||
          (header.segment_lengths && values.length !== Math.max(0, Math.min(PLAYER_QUEUE_SEGMENT_SIZE, remaining)))) {
        throw new Error('player_session_segment_length');
      }
    }
  }
  const { segment_keys: _keys, segment_format: _format, segment_generation: _generation,
    segment_lengths: _lengths, ...session } = header;
  return {
    ...session,
    userQueue: segments.flatMap(segment => segment!.userQueue),
    contextQueue: segments.flatMap(segment => segment!.contextQueue),
    contextBaseOrder: segments.flatMap(segment => segment!.contextBaseOrder),
  };
}
