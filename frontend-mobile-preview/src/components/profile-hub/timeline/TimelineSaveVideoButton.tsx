import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Save } from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import {
  readTimelineSavedVideo,
  saveTimelineVideo,
  timelineVideoIdentity,
} from '../../../services/timelineVideoSave';
import { isWatchPageOnlyUrl, unwrapProxiedVideoUrl } from './timelineModel';
import { isReducedMotionPreferred } from '../../video-player/engine/playerMotion';
import { playTimelineUiSound } from './timelineLivingMotion';
import './timeline-save-feedback.css';

export interface TimelineSaveVideoButtonProps {
  videoUrl?: string | null;
  videoId: string;
  title?: string | null;
  profileUrl?: string | null;
  profileName?: string | null;
  thumbnailUrl?: string | null;
  streamUrl?: string | null;
  variant?: 'watch' | 'library';
  className?: string;
}

const normalizeHttpsSaveUrl = (raw?: string | null): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const { innerUrl } = unwrapProxiedVideoUrl(trimmed);
  const candidate = (innerUrl || trimmed).trim();
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (parsed.port && parsed.port !== '443')
    ) {
      return null;
    }
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
};

export const TimelineSaveVideoButton: React.FC<TimelineSaveVideoButtonProps> = ({
  videoUrl,
  videoId,
  title,
  profileUrl,
  profileName,
  thumbnailUrl,
  streamUrl,
  variant = 'library',
  className = '',
}) => {
  const isEn = useAppStore((state) => state.settings.language === 'en-US');
  const disableMotion = useAppStore((state) => state.settings.disableAllAnimations);
  const addNotification = useAppStore((state) => state.addNotification);

  const cleanVideoUrl = normalizeHttpsSaveUrl(videoUrl);
  const videoIdentityKey = cleanVideoUrl ? timelineVideoIdentity(cleanVideoUrl) : null;

  const [savedVideo, setSavedVideo] = useState<{ id: string; folder: string } | null>(null);
  const [isSavingVideo, setIsSavingVideo] = useState(false);
  const [saveConfirmedMotion, setSaveConfirmedMotion] = useState(false);

  const savedStatusVersion = useRef(0);
  const activeVideoIdentity = useRef<string | null>(videoIdentityKey);
  activeVideoIdentity.current = videoIdentityKey;

  useEffect(() => {
    const version = ++savedStatusVersion.current;
    setSavedVideo(null);
    setSaveConfirmedMotion(false);
    if (!cleanVideoUrl || !videoIdentityKey) return;
    let cancelled = false;
    void readTimelineSavedVideo(cleanVideoUrl).then((status) => {
      if (cancelled || savedStatusVersion.current !== version) return;
      if (status && status.id && status.folder) {
        setSavedVideo(status);
      } else {
        setSavedVideo(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cleanVideoUrl, videoIdentityKey]);

  const handleSaveVideo = useCallback(async () => {
    if (isSavingVideo) return;
    playTimelineUiSound('save', true);

    if (savedVideo) {
      addNotification({
        type: 'info',
        title: isEn ? 'Already in video gallery' : 'Já está na galeria de vídeos',
        message: isEn ? `Folder: ${savedVideo.folder}.` : `Pasta: ${savedVideo.folder}.`,
      });
      return;
    }

    let effectiveProfileUrl = normalizeHttpsSaveUrl(profileUrl);
    if (!effectiveProfileUrl && cleanVideoUrl) {
      try {
        const videoOrigin = new URL(cleanVideoUrl).origin;
        const fallbackSlug = encodeURIComponent(
          (profileName || videoId || 'creator').replace(/^@+/, '') || 'creator',
        );
        effectiveProfileUrl = `${videoOrigin}/@${fallbackSlug}`;
      } catch {
        effectiveProfileUrl = null;
      }
    }

    if (!effectiveProfileUrl || !cleanVideoUrl || !videoIdentityKey) {
      addNotification({
        type: 'error',
        title: isEn ? 'Could not save video' : 'Não foi possível salvar o vídeo',
        message: isEn
          ? 'The original video or profile address is unavailable.'
          : 'O endereço original do vídeo ou do perfil não está disponível.',
      });
      return;
    }

    const rawStreamCandidate =
      streamUrl && !isWatchPageOnlyUrl(streamUrl) ? streamUrl : undefined;
    const unwrappedStream = normalizeHttpsSaveUrl(rawStreamCandidate);
    const fallbackStreamUrl =
      unwrappedStream &&
      timelineVideoIdentity(unwrappedStream) &&
      unwrappedStream !== cleanVideoUrl
        ? unwrappedStream
        : undefined;
    const cleanThumbnailUrl = normalizeHttpsSaveUrl(thumbnailUrl);

    savedStatusVersion.current++;
    setIsSavingVideo(true);
    try {
      const result = await saveTimelineVideo({
        profile_url: effectiveProfileUrl,
        profile_name: (profileName || '').trim() || 'Creator',
        video_url: cleanVideoUrl,
        video_id: videoId,
        title: (title || '').trim(),
        ...(cleanThumbnailUrl ? { thumbnail_url: cleanThumbnailUrl } : {}),
        ...(fallbackStreamUrl ? { stream_url: fallbackStreamUrl } : {}),
      });
      if (activeVideoIdentity.current === videoIdentityKey) {
        setSavedVideo({ id: result.id, folder: result.folder });
        if (!result.already_saved && !disableMotion && !isReducedMotionPreferred()) {
          setSaveConfirmedMotion(true);
        }
      }
      void useAppStore.getState().syncVideos();
      addNotification({
        type: 'success',
        title: result.already_saved
          ? isEn
            ? 'Already in video gallery'
            : 'Já está na galeria de vídeos'
          : isEn
            ? 'Saved to video gallery'
            : 'Salvo na galeria de vídeos',
        message: isEn
          ? `Folder: ${result.folder}. Available as a web stream.`
          : `Pasta: ${result.folder}. Disponível como Web Stream.`,
      });
    } catch (error) {
      const unsupported =
        error instanceof Error &&
        ['unsupported_execution_source', 'unsupported_media_route'].includes(error.message);
      const unresolved = error instanceof Error && error.message === 'video_stream_unresolved';
      addNotification({
        type: 'error',
        title: isEn ? 'Could not save video' : 'Não foi possível salvar o vídeo',
        message: unsupported
          ? isEn
            ? 'Saving from this source is not supported yet.'
            : 'Ainda não é possível salvar desta fonte.'
          : unresolved
            ? isEn
              ? 'A video stream with audio could not be resolved.'
              : 'Não foi possível obter uma transmissão de vídeo com áudio.'
            : isEn
              ? 'Check the connection and try again. The video may not have been saved.'
              : 'Verifique a conexão e tente novamente. O vídeo pode não ter sido salvo.',
      });
    } finally {
      setIsSavingVideo(false);
    }
  }, [
    addNotification,
    cleanVideoUrl,
    disableMotion,
    isEn,
    isSavingVideo,
    profileName,
    profileUrl,
    savedVideo,
    streamUrl,
    thumbnailUrl,
    title,
    videoId,
    videoIdentityKey,
  ]);

  if (!cleanVideoUrl || !videoIdentityKey) return null;

  const label = isSavingVideo
    ? isEn
      ? 'Saving video…'
      : 'Salvando vídeo…'
    : savedVideo
      ? isEn
        ? `Saved in ${savedVideo.folder}`
        : `Salvo em ${savedVideo.folder}`
      : isEn
        ? 'Save to video gallery'
        : 'Salvar na galeria de vídeos';

  const variantClass =
    variant === 'watch'
      ? `relative w-[38px] h-[38px] inline-flex items-center justify-center rounded-full border smooth-transition shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tl-accent-hover)] ${
          disableMotion ? '' : 'cute-icon-btn '
        }${
          savedVideo
            ? 'bg-blue-500/15 border-blue-400/50 text-blue-400'
            : 'bg-[var(--tl-surface)] border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-blue-400 hover:border-blue-400/50'
        }`
      : `p-1.5 rounded-lg inline-flex items-center justify-center transition-colors ${
          savedVideo
            ? 'text-blue-400 bg-blue-500/10'
            : 'text-[var(--tl-text-muted)] hover:text-blue-400 hover:bg-blue-500/10'
        }`;

  return (
    <button
      type="button"
      data-save-video-gallery="true"
      onClick={(e) => {
        e.stopPropagation();
        void handleSaveVideo();
      }}
      disabled={isSavingVideo}
      aria-busy={isSavingVideo}
      aria-label={label}
      title={label}
      className={`${variantClass} disabled:opacity-60 cursor-pointer ${className}`.trim()}
    >
      <span
        className="timeline-save-icon"
        data-saved={Boolean(savedVideo)}
        data-animate={saveConfirmedMotion && !disableMotion}
      >
        <Save aria-hidden="true" className="timeline-save-disk w-4 h-4" />
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          onAnimationEnd={() => setSaveConfirmedMotion(false)}
          className={`timeline-save-happy w-4 h-4 ${
            saveConfirmedMotion && !disableMotion ? 'bookmark-boing' : ''
          }`}
        >
          <path d="M3 6.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          <path d="M8 12.5h.01M15 12.5h.01M8.5 16c.9 1.4 4.1 1.4 5 0M16.5 9.5l1 1 2-2" />
        </svg>
      </span>
    </button>
  );
};
