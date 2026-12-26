import React, { useState } from 'react';
import { Eye, EyeOff, Heart, ThumbsDown, ThumbsUp } from 'lucide-react';
import type {
  OfflineCommentsStatus,
  OfflineSavedComment,
} from '../../../services/offlineWatchMetaDb';
import { translations } from '../../../i18n/translations';

export interface OfflineCommentsPanelProps {
  comments: OfflineSavedComment[];
  status: OfflineCommentsStatus;
  reportedTotal?: number | null;
  complete?: boolean;
  repliesTruncated?: boolean;
  isEn: boolean;
  disableMotion?: boolean;
}

function renderCommentReactions(comment: OfflineSavedComment, isEn: boolean): React.ReactNode {
  const r = comment.reactions;
  if (r && r.kind) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--tl-text-muted)]">
        {(r.kind === 'like' || r.kind === 'like_dislike') && r.like_count != null && (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <ThumbsUp className="w-3 h-3" aria-hidden="true" />
            <span>{r.like_count}</span>
          </span>
        )}
        {r.kind === 'like_dislike' && r.dislike_count != null && (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <ThumbsDown className="w-3 h-3" aria-hidden="true" />
            <span>{r.dislike_count}</span>
          </span>
        )}
        {r.kind === 'heart' && r.heart_count != null && (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Heart className="w-3 h-3" aria-hidden="true" />
            <span>{r.heart_count}</span>
          </span>
        )}
        {r.kind === 'score' && r.vote_score != null && (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <ThumbsUp className="w-3 h-3" aria-hidden="true" />
            <span>{r.vote_score}</span>
          </span>
        )}
        {r.creator_hearted && (
          <span
            className="inline-flex items-center gap-1 text-rose-400 font-medium"
            title={isEn ? 'Liked by creator' : 'Curtido pelo criador'}
          >
            <Heart className="w-3 h-3 fill-current" aria-hidden="true" />
            <span>{isEn ? 'Creator' : 'Criador'}</span>
          </span>
        )}
      </div>
    );
  }
  if (comment.likes) {
    return (
      <p className="inline-flex items-center gap-1 text-[11px] text-[var(--tl-text-muted)] tabular-nums">
        <ThumbsUp className="w-3 h-3" aria-hidden="true" />
        <span>{comment.likes}</span>
      </p>
    );
  }
  return null;
}

export const OfflineCommentsPanel: React.FC<OfflineCommentsPanelProps> = ({
  comments,
  status,
  reportedTotal = null,
  complete = false,
  repliesTruncated = false,
  isEn,
  disableMotion = false,
}) => {
  const [revealedHidden, setRevealedHidden] = useState<Set<string>>(() => new Set());
  const t = translations[isEn ? 'en-US' : 'pt-BR'].profileHubLibrary;

  const toggleHidden = (id: string) => {
    setRevealedHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (comments.length === 0) {
    if (status === 'empty') {
      return (
        <p role="status" data-offline-comments-status="empty" className="text-xs text-[var(--tl-text-muted)]">
          {t.offlineCommentsEmpty}
        </p>
      );
    }
    if (status === 'disabled') {
      return (
        <p role="status" data-offline-comments-status="disabled" className="text-xs text-[var(--tl-text-muted)]">
          {t.offlineCommentsDisabled}
        </p>
      );
    }
    if (status === 'unsupported') {
      return (
        <p role="status" data-offline-comments-status="unsupported" className="text-xs text-[var(--tl-text-muted)]">
          {t.offlineCommentsUnsupported}
        </p>
      );
    }
    return (
      <p role="status" data-offline-comments-status="missing" className="text-xs text-[var(--tl-text-muted)]">
        {t.offlineCommentsNotSaved}
      </p>
    );
  }

  const displayTotal = reportedTotal != null ? reportedTotal : comments.length;

  return (
    <div className="space-y-3" data-offline-comments-list>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold text-[var(--tl-text-primary)]">
          {isEn ? 'Comments' : 'Comentários'} ({displayTotal})
        </h3>
        <span className="px-2 py-0.5 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[10px] font-semibold text-emerald-300">
          {isEn ? 'Saved offline' : 'Salvo offline'}
        </span>
      </div>

      <ul className="space-y-3">
        {comments.map((comment, idx) => {
          const itemKey = comment.id || `offline-comment-${idx}`;
          const isHidden = Boolean(comment.hidden);
          const isRevealed = !isHidden || revealedHidden.has(itemKey);
          const replies = Array.isArray(comment.replies) ? comment.replies : [];
          const hasPartialReplies =
            comment.reply_count != null && comment.reply_count > replies.length;

          return (
            <li
              key={itemKey}
              className="space-y-2 border-b border-[var(--tl-border)] pb-3 last:border-b-0 last:pb-0"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-[var(--tl-text-primary)] truncate">
                    {comment.author || (isEn ? 'User' : 'Usuário')}
                  </span>
                  {comment.time && (
                    <span className="text-[11px] text-[var(--tl-text-muted)] shrink-0">
                      {comment.time}
                    </span>
                  )}
                </div>

                {isHidden && !isRevealed ? (
                  <button
                    type="button"
                    data-offline-reveal-hidden={itemKey}
                    onClick={() => toggleHidden(itemKey)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[11px] font-medium text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] hover:border-[var(--tl-accent-border)]${disableMotion ? '' : ' cute-press'}`}
                  >
                    <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t.offlineShowHiddenComment}</span>
                  </button>
                ) : (
                  <>
                    <p className="text-xs text-[var(--tl-text-secondary)] whitespace-pre-wrap break-words leading-relaxed">
                      {comment.text}
                    </p>
                    {isHidden && (
                      <button
                        type="button"
                        onClick={() => toggleHidden(itemKey)}
                        className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]"
                      >
                        <EyeOff className="w-3 h-3" aria-hidden="true" />
                        <span>{t.offlineHideHiddenComment}</span>
                      </button>
                    )}
                    {renderCommentReactions(comment, isEn)}
                  </>
                )}
              </div>

              {replies.length > 0 && (
                <ul className="ml-4 pl-3 border-l border-[var(--tl-border)] space-y-2">
                  {replies.map((reply, rIdx) => {
                    const replyKey = reply.id || `offline-reply-${idx}-${rIdx}`;
                    const replyHidden = Boolean(reply.hidden);
                    const replyRevealed = !replyHidden || revealedHidden.has(replyKey);
                    return (
                      <li key={replyKey} className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-semibold text-[var(--tl-text-primary)] truncate">
                            {reply.author || (isEn ? 'User' : 'Usuário')}
                          </span>
                          {reply.time && (
                            <span className="text-[10px] text-[var(--tl-text-muted)] shrink-0">
                              {reply.time}
                            </span>
                          )}
                        </div>
                        {replyHidden && !replyRevealed ? (
                          <button
                            type="button"
                            onClick={() => toggleHidden(replyKey)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[10px] text-[var(--tl-text-secondary)]"
                          >
                            <Eye className="w-3 h-3" aria-hidden="true" />
                            <span>{t.offlineShowHiddenComment}</span>
                          </button>
                        ) : (
                          <>
                            <p className="text-xs text-[var(--tl-text-secondary)] whitespace-pre-wrap break-words leading-relaxed">
                              {reply.text}
                            </p>
                            {renderCommentReactions(reply, isEn)}
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {hasPartialReplies && (
                <p className="ml-4 text-[10px] text-[var(--tl-text-muted)]">
                  {t.offlineRepliesPartial
                    .replace('{shown}', String(replies.length))
                    .replace('{total}', String(comment.reply_count))}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {(!complete || repliesTruncated) && (
        <p className="text-[10px] text-[var(--tl-text-muted)]">
          {isEn
            ? 'Showing comments saved offline; more may be available online.'
            : 'Exibindo comentários salvos offline; pode haver mais quando estiver online.'}
        </p>
      )}
    </div>
  );
};
