import { useState, useRef, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { api, hubApi } from '../api.ts';
import { ConfirmModal } from './ConfirmModal.tsx';
import { planAvatarUpload, prepareAvatarUpload } from '../lib/avatarImage.ts';

/** Prefer local Markus avatar; resolve Hub-relative paths against Hub origin. */
export function resolveUserAvatarSrc(localUrl?: string | null, hubUrl?: string | null): string | null {
  const pick = localUrl || hubUrl || null;
  if (!pick) return null;
  if (pick.startsWith('http') || pick.startsWith('data:') || pick.startsWith('/api/')) return pick;
  if (pick.startsWith('/')) {
    const base = hubApi.getUrl()?.replace(/\/$/, '') || '';
    return base ? `${base}${pick}` : pick;
  }
  return pick;
}

// ─── Display Avatar ──────────────────────────────────────────────────────────

interface AvatarProps {
  name?: string;
  avatarUrl?: string | null;
  size?: number;
  className?: string;
  bgClass?: string;
  /**
   * Fallback when no usable image:
   * - `icon` — person silhouette (account / sidebar user)
   * - `initials` — letter badge (agents, mentions, etc.)
   */
  fallback?: 'icon' | 'initials';
}

/** Soft neutral person silhouette used for account / user chrome. */
function DefaultUserIcon({ size, className = '' }: { size: number; className?: string }) {
  const iconSize = Math.max(12, Math.round(size * 0.55));
  return (
    <div
      className={`rounded-full bg-surface-overlay text-fg-secondary flex items-center justify-center shrink-0 border border-border-default/70 ${className}`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    </div>
  );
}

export function Avatar({
  name,
  avatarUrl,
  size = 28,
  className = '',
  // 默认底色是 brand（mono 下为白）→ 前景色必须由 token 给。把它写在默认值里而不是
  // 下面那句兜底里，是因为 hasExplicitTextColor 只看 bgClass：这样默认值自带
  // text-on-brand 就不会再被追加一个 text-white。传 bg-surface-overlay 之类非重映射
  // 底色的调用点仍走 text-white 兜底，行为不变。
  bgClass = 'bg-brand-600 text-on-brand',
  fallback = 'initials',
}: AvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => { setImgFailed(false); }, [avatarUrl]);
  const showImage = !!avatarUrl && !imgFailed;

  if (showImage) {
    return (
      <img
        src={avatarUrl!}
        alt={name ?? ''}
        className={`rounded-full object-cover shrink-0 ${className}`}
        style={{ width: size, height: size }}
        onError={() => setImgFailed(true)}
      />
    );
  }

  if (fallback === 'icon') {
    return <DefaultUserIcon size={size} className={className} />;
  }

  const initial = name?.[0]?.toUpperCase() ?? '?';
  const fontSize = size <= 20 ? 'text-[8px]' : size <= 28 ? 'text-xs' : size <= 40 ? 'text-sm' : 'text-lg';
  const hasExplicitTextColor = /\btext-(?!white\b)/.test(bgClass);
  return (
    <div
      className={`rounded-full ${bgClass} flex items-center justify-center ${hasExplicitTextColor ? '' : 'text-white'} ${fontSize} font-bold shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      {initial}
    </div>
  );
}

// ─── Avatar Upload ───────────────────────────────────────────────────────────

interface AvatarUploadProps {
  currentUrl?: string | null;
  name?: string;
  size?: number;
  targetType?: 'user' | 'agent';
  targetId?: string;
  /**
   * Silhouette of the upload target. `circle` (default) is the avatar everywhere in the app;
   * `rounded` matches a rounded-rect card, so an image can fill its container exactly instead of
   * floating as a circle inside a rectangle.
   */
  shape?: 'circle' | 'rounded';
  onUploaded?: (url: string) => void;
}

export function AvatarUpload({ currentUrl, name, size = 64, targetType = 'user', targetId, shape = 'circle', onUploaded }: AvatarUploadProps) {
  const { t } = useTranslation('common');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const displayUrl = previewUrl ?? currentUrl;
  useEffect(() => { setImgFailed(false); }, [displayUrl]);
  const showImage = !!displayUrl && !imgFailed;

  const handleFile = useCallback(async (file: File) => {
    // 决策在 `lib/avatarImage.ts`：小图原样传，大图先降采样，只有荒谬的大文件
    // 才拒。原先这里写死 2MB 直接拒 —— 比服务端真实上限（10MB body /
    // UPLOAD_IMAGE_MAX_BYTES）严得多，等于客户端凭空立了一道墙。
    const plan = planAvatarUpload(file);
    if (plan.action === 'reject') {
      setNotice(t(plan.reason === 'not-image' ? 'imageNotSupported' : 'imageTooLarge'));
      return;
    }
    setUploading(true);
    let dataUrl: string | null = null;
    try {
      dataUrl = await prepareAvatarUpload(file);
    } catch {
      dataUrl = null;
    }
    if (!dataUrl) {
      setUploading(false);
      setNotice(t('imageProcessFailed'));
      return;
    }
    setPreviewUrl(dataUrl);
    setImgFailed(false);
    try {
      const { avatarUrl } = await api.auth.uploadAvatar(dataUrl, targetType, targetId);
      onUploaded?.(avatarUrl);
    } catch {
      setPreviewUrl(null);
    } finally {
      setUploading(false);
    }
  }, [targetType, targetId, onUploaded, t]);

  return (
    <div className={`relative inline-block group ${shape === 'rounded' ? 'w-full' : ''}`}>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={e => { const f = e.target.files?.[0]; if (f) void handleFile(f); }}
      />
      <button
        type="button"
        onClick={() => fileRef.current?.click()}
        className={`relative overflow-hidden focus:outline-none focus:ring-2 focus:ring-brand-500/50 ${
          shape === 'rounded' ? 'rounded-xl w-full block' : 'rounded-full'
        }`}
        style={shape === 'rounded' ? { height: size } : { width: size, height: size }}
        title={t('clickToSetAvatar', { defaultValue: 'Click to set avatar' })}
        aria-busy={uploading}
      >
        {showImage ? (
          <img
            src={displayUrl!}
            alt={name ?? ''}
            className="w-full h-full object-cover"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <DefaultUserIcon size={size} />
        )}
        {/*
          上传中必须「常显」转圈，而不是只在 hover 时出现。
          上面那张 <img> 用的是 FileReader 的本地预览，文件一选就换了 ——
          若不强制盖一层遮罩，用户会以为已经传完，而请求其实还在飞。
        */}
        <div
          className={`absolute inset-0 bg-black/45 flex items-center justify-center transition-opacity ${
            uploading ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
        >
          {uploading ? (
            <div className="w-5 h-5 border-2 border-white/60 border-t-white rounded-full animate-spin" />
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          )}
        </div>
      </button>
      {notice && (
        <ConfirmModal
          alertOnly
          variant="danger"
          title={t('errorTitle')}
          message={notice}
          onConfirm={() => setNotice(null)}
          onCancel={() => setNotice(null)}
        />
      )}
    </div>
  );
}
