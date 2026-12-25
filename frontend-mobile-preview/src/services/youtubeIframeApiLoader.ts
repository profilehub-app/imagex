/**
 * On-demand (lazy) loader for the official YouTube IFrame Player API.
 * Never loads during normal audio playback or offline mode — invoked strictly
 * when official YouTube fallback activates after verified `503 + stream_bot_check`.
 */

export interface YTPlayerInstance {
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  setVolume: (volume: number) => void;
  mute: () => void;
  unMute: () => void;
  isMuted: () => boolean;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  getIframe: () => HTMLIFrameElement;
  destroy: () => void;
}

export interface YTPlayerEvent {
  target: YTPlayerInstance;
  data: number;
}

export interface YTPlayerOptions {
  width?: string | number;
  height?: string | number;
  videoId: string;
  playerVars?: Record<string, string | number>;
  events?: {
    onReady?: (event: YTPlayerEvent) => void;
    onStateChange?: (event: YTPlayerEvent) => void;
    onError?: (event: YTPlayerEvent) => void;
  };
}

export interface YTNamespace {
  Player: new (element: HTMLElement | string, options: YTPlayerOptions) => YTPlayerInstance;
  PlayerState: {
    UNSTARTED: -1;
    ENDED: 0;
    PLAYING: 1;
    PAUSED: 2;
    BUFFERING: 3;
    CUED: 5;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_API_SRC = 'https://www.youtube.com/iframe_api';
const LOAD_TIMEOUT_MS = 8000;

let pendingPromise: Promise<YTNamespace> | null = null;

export function loadYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('youtube_iframe_api_no_dom'));
  }
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (pendingPromise) {
    return pendingPromise;
  }

  pendingPromise = new Promise<YTNamespace>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      fn();
    };

    const timer = window.setTimeout(() => {
      pendingPromise = null;
      finish(() => reject(new Error('youtube_iframe_api_timeout')));
    }, LOAD_TIMEOUT_MS);

    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      try {
        prevReady?.();
      } catch {
        // Ignore third-party callback error
      }
      if (window.YT && typeof window.YT.Player === 'function') {
        finish(() => resolve(window.YT!));
      } else {
        pendingPromise = null;
        finish(() => reject(new Error('youtube_iframe_api_missing_player')));
      }
    };

    const existing = document.querySelector<HTMLScriptElement>(`script[src="${YT_API_SRC}"]`);
    if (!existing) {
      const script = document.createElement('script');
      script.src = YT_API_SRC;
      script.async = true;
      script.onerror = () => {
        pendingPromise = null;
        finish(() => reject(new Error('youtube_iframe_api_script_error')));
      };
      document.head.appendChild(script);
    } else {
      // Script tag already in DOM — poll briefly in case callback already fired
      const poll = window.setInterval(() => {
        if (window.YT && typeof window.YT.Player === 'function') {
          window.clearInterval(poll);
          finish(() => resolve(window.YT!));
        } else if (settled) {
          window.clearInterval(poll);
        }
      }, 100);
    }
  });

  return pendingPromise;
}
