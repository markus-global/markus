import { useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkBreaks from 'remark-breaks';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import { api, hubApi, kebab, toPackageSlug, type AuthUser, type HubVisibility, type HubModerationStatus, type HubOrg } from '../api.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { isElectron, openExternal } from '../hooks/useElectron.ts';
import { assetGlyphPath, ASSET_TYPE_META, normalizeAssetType } from '../lib/assetIdentity.ts';
import { ConfirmModal } from '../components/ConfirmModal.tsx';
import { PAGE, hashPath } from '../routes.ts';
import { rehypeSlugifyHeadings } from '../components/markdown-links.ts';
import { transformOutsideCode, protectCurrencyDollarSigns, autolinkBareUrls } from '../components/markdown-utils.ts';
import { useMarkdownComponents } from '../components/MarkdownComponents.tsx';

interface ArtifactDetailProps {
  type: string;
  name: string;
  onBack: () => void;
  authUser?: AuthUser;
  /** When true, disable all editing and hide share/save/upload controls */
  readOnly?: boolean;
  /** Pre-loaded manifest data; skips the API fetch when provided */
  initialManifest?: ManifestData;
  /** Custom action buttons rendered in the top bar (e.g. Hire Agent, Deploy Team) */
  actionSlot?: React.ReactNode;
  /** Extra content rendered in the main content area below the hero (for readOnly templates without files) */
  contentSlot?: React.ReactNode;
}

interface ManifestData {
  type: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  author: string;
  category: string;
  tags: string[];
  icon?: string;
  thumbnail?: string;
  screenshots?: string[];
  agent?: { roleName?: string; agentRole: string; llmProvider?: string; llmModel?: string; temperature?: number };
  team?: { members: Array<{ name: string; role: string; roleName?: string; count: number; skills?: string[] }> };
  skill?: { skillFile: string; requiredPermissions?: string[]; mcpServers?: Record<string, unknown>; alwaysOn?: boolean };
  dependencies?: { skills?: string[]; env?: string[] };
  source?: { type: string; url?: string; hubItemId?: string };
  files?: Record<string, string>;
}

const TYPE_STYLES: Record<string, { icon: string; label: string; color: string; gradient: string; bg: string; ring: string }> = {
  agent: { icon: '✦', label: 'Agent', color: 'text-brand-500', gradient: 'from-brand-500 to-purple-600', bg: 'bg-brand-500/10', ring: 'ring-brand-500/30' },
  team:  { icon: '◈', label: 'Team',  color: 'text-blue-600',  gradient: 'from-blue-500 to-blue-600',    bg: 'bg-blue-500/10',  ring: 'ring-blue-500/30' },
  skill: { icon: '⬡', label: 'Skill', color: 'text-green-600', gradient: 'from-green-500 to-green-600',  bg: 'bg-green-500/10', ring: 'ring-green-500/30' },
};

const CATEGORIES: string[] = ['development', 'devops', 'management', 'productivity', 'browser', 'custom', 'general'];

const EMOJI_GROUPS: { label: string; emojis: string[] }[] = [
  { label: 'Tech', emojis: ['✦', '◈', '⬡', '⚡', '🤖', '🧠', '💡', '🎯', '🔧', '📦', '🚀', '💻', '🛠️', '⭐', '🔥', '💎', '⚙️', '🧩', '🔌', '💾', '🖥️', '📡', '🔬', '🧪', '🏗️', '📱', '🎮', '🕹️', '📟', '💽', '🖨️', '⌨️'] },
  { label: 'People', emojis: ['👤', '👥', '🧑‍💻', '👨‍💼', '👩‍🔬', '🧙', '🦸', '🤝', '💪', '🎓', '👷', '🕵️', '🧑‍🎨', '🧑‍🏫', '👨‍🚀', '🥷', '🧑‍🏭', '🧑‍⚕️', '🧑‍🔧', '🧑‍🍳', '👨‍🎤', '🦹', '🧝', '🧞', '🧑‍✈️', '💂', '🤴', '👸', '🧛', '🧟', '🧜', '🧚'] },
  { label: 'Objects', emojis: ['📝', '📊', '🗂️', '📁', '🔍', '🔑', '🌐', '💬', '🔒', '🎨', '📐', '🗃️', '📋', '✏️', '🖊️', '📌', '📎', '🧲', '🪝', '🧰', '🪜', '🧬', '🔭', '💊', '🩺', '📕', '📗', '📘', '📙', '📓', '🗒️', '📰'] },
  { label: 'Symbols', emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '♠️', '♥️', '♦️', '♣️', '🎵', '🎶', '💯', '✅', '❌', '⭕', '🔴', '🟠', '🟡', '🟢', '🔵', '🟣', '⚫', '⚪', '🟤', '🔶', '🔷', '▶️', '⏸️', '⏹️'] },
  { label: 'Nature', emojis: ['🌟', '🌈', '🌊', '🌿', '🍀', '🔮', '💫', '✨', '🌙', '☀️', '🦋', '🐉', '🦊', '🐺', '🦅', '🐙', '🦁', '🐯', '🦄', '🐲', '🌸', '🌺', '🍄', '🌵', '🎄', '🌴', '🍁', '🌻', '🐝', '🦎', '🐍', '🦈'] },
  { label: 'Activity', emojis: ['🎯', '🏆', '🥇', '🎖️', '🏅', '🎪', '🎭', '🎬', '🎤', '🎧', '🎼', '🎹', '🥁', '🎸', '🎺', '🎻', '⚽', '🏀', '🎾', '🏐', '🎲', '🧸', '🪁', '🎰', '🎳', '🏹', '🥊', '🤺', '⛷️', '🏄', '🚴', '🧗'] },
];

const PERMISSION_ICONS: Record<string, { icon: string; color: string }> = {
  shell:   { icon: '>', color: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
  file:    { icon: '◫', color: 'bg-blue-500/15 text-blue-400 border-blue-500/30' },
  network: { icon: '◎', color: 'bg-purple-500/15 text-purple-400 border-purple-500/30' },
  browser: { icon: '◉', color: 'bg-brand-500/15 text-brand-400 border-brand-500/30' },
};

// ---------------------------------------------------------------------------
// InlineEditable: Notion-style click-to-edit
// ---------------------------------------------------------------------------
function InlineEditable({ value, onChange, renderAs = 'span', className, editClassName, placeholder, multiline, readOnly }: {
  value: string;
  onChange: (v: string) => void;
  renderAs?: 'h1' | 'p' | 'span' | 'badge';
  className?: string;
  editClassName?: string;
  placeholder?: string;
  multiline?: boolean;
  readOnly?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);

  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);

  // 【为什么放在 hooks 之后】hooks 必须无条件、每次渲染按同一顺序调用。原先 readOnly
  // 的早退写在 hooks 之前：只要 readOnly 在同一个实例生命周期内发生变化（只读 ↔ 可编辑），
  // hook 调用数量就会变，React 会直接抛 "Rendered fewer hooks than expected" 崩掉。
  // 详见 eslint 规则 react-hooks/rules-of-hooks。
  if (readOnly) {
    const display = value || placeholder;
    const isEmpty = !value;
    const cls = `${className ?? ''} ${isEmpty ? 'text-fg-muted italic' : ''}`;
    if (renderAs === 'h1') return <h1 className={cls}>{display}</h1>;
    if (renderAs === 'p') return <p className={cls}>{display}</p>;
    return <span className={cls}>{display}</span>;
  }

  const commit = () => {
    setEditing(false);
    if (draft !== value) onChange(draft);
  };
  const cancel = () => { setDraft(value); setEditing(false); };
  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') cancel();
    if (e.key === 'Enter' && !multiline) commit();
  };

  if (editing) {
    const cls = `bg-transparent outline-none w-full ${editClassName ?? className ?? ''} ring-1 ring-brand-500/50 rounded px-1 -mx-1`;
    if (multiline) {
      return <textarea ref={inputRef as React.RefObject<HTMLTextAreaElement>} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={handleKey} className={`${cls} resize-y min-h-[60px]`} placeholder={placeholder} />;
    }
    return <input ref={inputRef as React.RefObject<HTMLInputElement>} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={handleKey} className={cls} placeholder={placeholder} />;
  }

  const display = value || placeholder;
  const isEmpty = !value;
  const hoverCls = 'cursor-text hover:ring-1 hover:ring-border-default rounded px-1 -mx-1 transition-all';

  if (renderAs === 'h1') return <h1 onClick={() => setEditing(true)} className={`${className ?? ''} ${hoverCls} ${isEmpty ? 'text-fg-muted italic' : ''}`}>{display}</h1>;
  if (renderAs === 'p') return <p onClick={() => setEditing(true)} className={`${className ?? ''} ${hoverCls} ${isEmpty ? 'text-fg-muted italic' : ''}`}>{display}</p>;
  if (renderAs === 'badge') return <span onClick={() => setEditing(true)} className={`${className ?? ''} ${hoverCls} ${isEmpty ? 'text-fg-muted italic' : ''}`}>{display}</span>;
  return <span onClick={() => setEditing(true)} className={`${className ?? ''} ${hoverCls} ${isEmpty ? 'text-fg-muted italic' : ''}`}>{display}</span>;
}

// ---------------------------------------------------------------------------
// InlineSelect – combobox that allows both selecting from options and typing custom values
// ---------------------------------------------------------------------------
function InlineSelect({ value, options, onChange, className, readOnly }: {
  value: string; options: string[]; onChange: (v: string) => void; className?: string; readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (open) { setInput(value); setTimeout(() => inputRef.current?.focus(), 0); } }, [open, value]);

  // 早退必须在 hooks 之后 —— 理由同 InlineText：否则 readOnly 变化会改变 hook 数量。
  if (readOnly) return <span className={className}>{value}</span>;

  const filtered = options.filter(o => o.toLowerCase().includes(input.toLowerCase()));

  const commit = (v: string) => {
    const trimmed = v.trim();
    if (trimmed && trimmed !== value) onChange(trimmed);
    setOpen(false);
  };

  if (open) {
    return (
      <div ref={containerRef} className="relative inline-block">
        <input ref={inputRef} value={input} onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(input); } else if (e.key === 'Escape') setOpen(false); }}
          onBlur={e => { if (!containerRef.current?.contains(e.relatedTarget as Node)) commit(input); }}
          className={`${className ?? ''} bg-transparent outline-none ring-1 ring-brand-500/50 rounded w-28`}
        />
        {filtered.length > 0 && (
          <div className="absolute top-full left-0 mt-1 z-50 bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 min-w-[120px] max-h-40 overflow-y-auto">
            {filtered.map(o => (
              <button key={o} onMouseDown={e => { e.preventDefault(); commit(o); }}
                className={`block w-full text-left px-3 py-1.5 text-xs hover:bg-surface-secondary/80 transition-colors ${o === value ? 'text-brand-400 font-medium' : 'text-fg-secondary'}`}>
                {o}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
  return <span onClick={() => setOpen(true)} className={`${className ?? ''} cursor-pointer hover:ring-1 hover:ring-border-default rounded px-1 -mx-1 transition-all`}>{value}</span>;
}

// ---------------------------------------------------------------------------
// InlineTags
// ---------------------------------------------------------------------------
function InlineTags({ tags, onChange, readOnly }: { tags: string[]; onChange: (tags: string[]) => void; readOnly?: boolean }) {
  const { t } = useTranslation(['builder']);
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);

  // 早退必须在 hooks 之后 —— 理由同 InlineText：否则 readOnly 变化会改变 hook 数量。
  if (readOnly) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 min-h-[24px]">
        {tags.map(tag => (
          <span key={tag} className="text-[10px] px-2 py-0.5 bg-surface-elevated text-fg-muted rounded-full border border-border-default">{tag}</span>
        ))}
      </div>
    );
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.key === 'Enter' || e.key === ',') && input.trim()) {
      e.preventDefault();
      const tag = input.trim().toLowerCase();
      if (!tags.includes(tag)) onChange([...tags, tag]);
      setInput('');
    } else if (e.key === 'Backspace' && !input && tags.length > 0) {
      onChange(tags.slice(0, -1));
    } else if (e.key === 'Escape') {
      setEditing(false);
      setInput('');
    }
  };

  if (!editing) {
    return (
      <div onClick={() => setEditing(true)} className="flex flex-wrap items-center gap-1.5 cursor-text hover:ring-1 hover:ring-border-default rounded px-1 -mx-1 py-0.5 transition-all min-h-[24px]">
        {tags.length > 0 ? tags.map(tag => (
          <span key={tag} className="text-[10px] px-2 py-0.5 bg-surface-elevated text-fg-muted rounded-full border border-border-default">{tag}</span>
        )) : <span className="text-[10px] text-fg-muted italic">{t('detail.typeTagAndEnter')}</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 ring-1 ring-brand-500/50 rounded px-2 py-1 -mx-1 min-h-[32px]">
      {tags.map(tag => (
        <span key={tag} className="inline-flex items-center gap-1 text-[10px] bg-surface-elevated text-fg-secondary rounded-full px-2 py-0.5 border border-border-default">
          {tag}
          <button onClick={() => onChange(tags.filter(t => t !== tag))} className="text-fg-muted hover:text-red-500">&times;</button>
        </span>
      ))}
      <input ref={inputRef} value={input} onChange={e => setInput(e.target.value)} onKeyDown={handleKeyDown}
        onBlur={() => { if (!input) setEditing(false); }}
        className="flex-1 min-w-[80px] bg-transparent text-xs text-fg-primary placeholder:text-fg-muted focus:outline-none"
        placeholder={t('detail.typeTagAndEnter')}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// RenderedMarkdown
// ---------------------------------------------------------------------------
function RenderedMarkdown({ content }: { content: string }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const remarkPlugins: any[] = [remarkGfm, remarkMath, remarkBreaks];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rehypePlugins: any[] = [
    rehypeSlugifyHeadings,
    [rehypeKatex, { strict: 'ignore' }],
    [rehypeHighlight, { detect: true, ignoreMissing: true }],
  ];

  const components = useMarkdownComponents({});

  const processed = useMemo(
    () => {
      // Escape currency/price $ (e.g. $90) before rendering so remark-math
      // does not misparse prices as inline math.
      let t = transformOutsideCode(content, protectCurrencyDollarSigns);
      t = transformOutsideCode(t, autolinkBareUrls);
      return t;
    },
    [content],
  );

  return (
    <div className="prose prose-invert prose-sm max-w-none
      prose-headings:text-fg-primary prose-headings:font-semibold
      prose-p:text-fg-secondary prose-p:leading-relaxed
      prose-a:text-brand-400 prose-a:no-underline hover:prose-a:underline
      prose-code:text-brand-300 prose-code:bg-surface-elevated prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded prose-code:text-xs prose-code:before:content-none prose-code:after:content-none
      prose-pre:bg-surface-elevated prose-pre:border prose-pre:border-border-default prose-pre:rounded-lg
      prose-strong:text-fg-primary
      prose-li:text-fg-secondary
      prose-hr:border-border-default
      prose-blockquote:border-brand-500/40 prose-blockquote:text-fg-secondary">
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>{processed}</ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// FileSection: renders file content with toggle-to-edit
// ---------------------------------------------------------------------------
function FileSection({ filename, content, onSave, embedded, readOnly }: {
  filename: string; content: string; onSave: (content: string) => void; embedded?: boolean; readOnly?: boolean;
}) {
  const { t } = useTranslation(['builder', 'common']);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);
  const [saving, setSaving] = useState(false);
  const isMd = /\.(md|mdx|markdown)$/i.test(filename);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { setDraft(content); }, [content]);

  useEffect(() => {
    if (editing && textareaRef.current) {
      const el = textareaRef.current;
      el.style.height = 'auto';
      el.style.height = Math.max(200, el.scrollHeight) + 'px';
    }
  }, [editing, draft]);

  const handleSave = async () => {
    setSaving(true);
    await onSave(draft);
    setSaving(false);
    setEditing(false);
  };

  const editButtons = readOnly ? null : (
    <div className="flex items-center gap-2">
      {editing ? (
        <>
          <button onClick={() => { setDraft(content); setEditing(false); }} className="text-[10px] px-2.5 py-1 rounded-md text-fg-tertiary hover:text-fg-secondary border border-border-default transition-colors">{t('common:cancel')}</button>
          <button onClick={handleSave} disabled={saving} className="text-[10px] px-2.5 py-1 rounded-md bg-brand-600 hover:bg-brand-500 text-on-brand transition-colors disabled:opacity-50">{saving ? t('common:saving') : t('common:save')}</button>
        </>
      ) : (
        <button onClick={() => setEditing(true)} className="text-[10px] px-2.5 py-1 rounded-md text-fg-tertiary hover:text-fg-secondary border border-border-default transition-colors inline-flex items-center gap-1">
          <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>
          {t('detail.edit')}
        </button>
      )}
    </div>
  );

  if (embedded) {
    return (
      <div>
        <div className="flex items-center justify-end px-4 py-2 border-b border-border-default bg-surface-elevated/20">
          {editButtons}
        </div>
        {editing ? (
          <textarea ref={textareaRef} value={draft} onChange={e => setDraft(e.target.value)}
            className="w-full bg-surface-elevated/20 text-sm text-fg-primary font-mono p-4 focus:outline-none resize-y min-h-[200px] leading-relaxed"
            spellCheck={false}
          />
        ) : (
          <div className="p-4">
            {isMd ? <RenderedMarkdown content={content} /> : (
              <pre className="text-xs leading-relaxed text-fg-secondary whitespace-pre-wrap font-mono">{content}</pre>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border-default bg-surface-secondary/40 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border-default bg-surface-elevated/30">
        <span className="text-xs font-medium text-fg-secondary font-mono">{filename}</span>
        {editButtons}
      </div>
      {editing ? (
        <textarea ref={textareaRef} value={draft} onChange={e => setDraft(e.target.value)}
          className="w-full bg-surface-elevated/20 text-sm text-fg-primary font-mono p-4 focus:outline-none resize-y min-h-[200px] leading-relaxed"
          spellCheck={false}
        />
      ) : (
        <div className="p-4">
          {isMd ? <RenderedMarkdown content={content} /> : (
            <pre className="text-xs leading-relaxed text-fg-secondary whitespace-pre-wrap font-mono">{content}</pre>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// sortFiles: canonical ordering — README > ROLE > HEARTBEAT > POLICIES > CONTEXT > rest
// ---------------------------------------------------------------------------
const FILE_PRIORITY: Record<string, number> = {
  'README.md': 0, 'ROLE.md': 1, 'HEARTBEAT.md': 2, 'POLICIES.md': 3, 'CONTEXT.md': 4,
  'ANNOUNCEMENT.md': 0, 'NORMS.md': 1,
};
function sortFiles(files: [string, string][]): [string, string][] {
  return [...files].sort(([a], [b]) => {
    const pa = FILE_PRIORITY[a] ?? 99;
    const pb = FILE_PRIORITY[b] ?? 99;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

// ---------------------------------------------------------------------------
// TabbedFiles: show multiple files via tab switching
// ---------------------------------------------------------------------------
function TabbedFiles({ files: rawFiles, onSave, noHeader, readOnly }: { files: [string, string][]; onSave: (filename: string, content: string) => void; noHeader?: boolean; readOnly?: boolean }) {
  const { t } = useTranslation(['builder', 'common']);
  const files = useMemo(() => sortFiles(rawFiles), [rawFiles]);
  const [activeTab, setActiveTab] = useState(0);

  if (files.length === 1) {
    if (noHeader) return <FileSection filename={files[0]![0]} content={files[0]![1]} onSave={c => onSave(files[0]![0], c)} readOnly={readOnly} />;
    return (
      <div className="mb-8">
        <h2 className="text-sm font-semibold text-fg-primary mb-4 uppercase tracking-wider">{t('detail.files')}</h2>
        <FileSection filename={files[0]![0]} content={files[0]![1]} onSave={c => onSave(files[0]![0], c)} readOnly={readOnly} />
      </div>
    );
  }

  const [currentFile, currentContent] = files[activeTab] ?? files[0]!;
  const inner = (
    <div className="rounded-xl border border-border-default bg-surface-secondary/40 overflow-hidden">
      <div className="flex items-center gap-0 overflow-x-auto bg-surface-elevated/30">
        {files.map(([fname], i) => (
          <button key={fname} onClick={() => setActiveTab(i)}
            className={`px-4 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 transition-colors ${i === activeTab ? 'border-brand-500 text-brand-400 bg-surface-secondary/50' : 'border-transparent text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated/50'}`}>
            {fname}
          </button>
        ))}
      </div>
      <FileSection key={currentFile} filename={currentFile} content={currentContent} onSave={c => onSave(currentFile, c)} embedded readOnly={readOnly} />
    </div>
  );

  if (noHeader) return inner;
  return (
    <div className="mb-8">
      <h2 className="text-sm font-semibold text-fg-primary mb-4 uppercase tracking-wider">{t('detail.files')}</h2>
      {inner}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ImageGallery: inline image management
// ---------------------------------------------------------------------------
function ImageGallery({ images, artifactType, artifactName, onUpload, onRemove, readOnly, cacheBust }: {
  images: string[]; artifactType: string; artifactName: string;
  onUpload: (file: File) => void; onRemove: (filename: string) => void;
  readOnly?: boolean;
  cacheBust?: number;
}) {
  const { t } = useTranslation(['builder']);
  const fileInputRef = useRef<HTMLInputElement>(null);
  if (images.length === 0) {
    if (readOnly) return null;
    return (
      <div className="border-2 border-dashed border-border-default rounded-xl p-6 text-center text-fg-muted text-sm cursor-pointer hover:border-brand-500/30 transition-colors"
        onClick={() => fileInputRef.current?.click()}
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f?.type.startsWith('image/')) onUpload(f); }}>
        <svg className="w-8 h-8 mx-auto mb-2 text-fg-muted/50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" /></svg>
        <span className="block">{t('images.dropOrClick')}</span>
        <span className="block text-xs text-fg-muted/60 mt-1">{t('images.hint')}</span>
        <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) onUpload(f); e.target.value = ''; }} />
      </div>
    );
  }
  return (
    <div>
      <div className="flex gap-3 overflow-x-auto pb-2">
        {images.map(img => {
          const filename = img.split('/').pop() ?? img;
          return (
            <div key={img} className="relative group shrink-0 rounded-lg border border-border-default overflow-hidden bg-surface-elevated">
              <img src={`/api/builder/artifacts/${artifactType}s/${encodeURIComponent(artifactName)}/images/${encodeURIComponent(filename)}${cacheBust != null ? `?v=${cacheBust}` : ''}`} alt={filename} className="h-32 w-auto object-cover" />
              {!readOnly && <button onClick={() => onRemove(filename)} className="absolute top-1.5 right-1.5 w-5 h-5 rounded-full bg-red-600/80 text-white flex items-center justify-center text-[10px] opacity-0 group-hover:opacity-100 transition-opacity">&times;</button>}
            </div>
          );
        })}
        {!readOnly && (
          <button onClick={() => fileInputRef.current?.click()} className="shrink-0 h-32 w-24 rounded-lg border-2 border-dashed border-border-default flex items-center justify-center text-fg-muted hover:border-brand-500/30 hover:text-brand-400 transition-colors">
            <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          </button>
        )}
      </div>
      {!readOnly && <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) onUpload(f); e.target.value = ''; }} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// TeamTabs: Overview tab + one tab per member, each with nested file tabs
// ---------------------------------------------------------------------------
function TeamTabs({ members, teamTopFiles, files, artifactName, onFileSave, readOnly }: {
  members: Array<{ name: string; role: string; roleName?: string; count: number; skills?: string[] }>;
  teamTopFiles: [string, string][];
  files: Record<string, string>;
  artifactName: string;
  onFileSave: (filename: string, content: string) => void;
  readOnly?: boolean;
}) {
  const { t } = useTranslation(['builder']);
  const [activeTab, setActiveTab] = useState(0);

  const memberDirs = useMemo(() => {
    const dirs = new Set<string>();
    for (const k of Object.keys(files)) {
      const match = k.match(/^members\/([^/]+)\//);
      if (match) dirs.add(match[1]!);
    }
    return [...dirs];
  }, [files]);

  // Build a stable member-index → directory mapping upfront using multiple
  // matching strategies.  This avoids the broken index-based fallback that
  // assumes memberDirs order matches the manifest's members order.
  const memberDirMap = useMemo(() => {
    const map = new Map<number, string>();
    const usedDirs = new Set<string>();

    // Pass 0: explicit slug in manifest → direct match (most reliable)
    for (let i = 0; i < members.length; i++) {
      const m = members[i]! as any;
      const explicitSlug: string | undefined = m.slug;
      if (explicitSlug && memberDirs.includes(explicitSlug) && !usedDirs.has(explicitSlug)) {
        map.set(i, explicitSlug);
        usedDirs.add(explicitSlug);
      }
    }

    // Pass 1: exact slug match on member name
    for (let i = 0; i < members.length; i++) {
      if (map.has(i)) continue;
      const slug = kebab(members[i]!.name);
      if (slug && memberDirs.includes(slug) && !usedDirs.has(slug)) {
        map.set(i, slug);
        usedDirs.add(slug);
      }
    }

    // Pass 2: slug match on roleName (directory may be named after the role)
    for (let i = 0; i < members.length; i++) {
      if (map.has(i)) continue;
      const rn = members[i]!.roleName;
      if (rn) {
        const roleSlug = kebab(rn);
        if (memberDirs.includes(roleSlug) && !usedDirs.has(roleSlug)) {
          map.set(i, roleSlug);
          usedDirs.add(roleSlug);
        }
      }
    }

    // Pass 3: scan ROLE.md titles in remaining directories
    for (let i = 0; i < members.length; i++) {
      if (map.has(i)) continue;
      const name = members[i]!.name;
      for (const dir of memberDirs) {
        if (usedDirs.has(dir)) continue;
        const roleContent = files[`members/${dir}/ROLE.md`];
        if (!roleContent) continue;
        const title = roleContent.match(/^#\s+(.+)$/m)?.[1]?.trim();
        if (title && (title.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(title.toLowerCase()))) {
          map.set(i, dir);
          usedDirs.add(dir);
          break;
        }
      }
    }

    // Pass 4: assign remaining unmatched members to remaining dirs in order
    const remainingDirs = memberDirs.filter(d => !usedDirs.has(d));
    let ri = 0;
    for (let i = 0; i < members.length; i++) {
      if (map.has(i)) continue;
      if (ri < remainingDirs.length) {
        map.set(i, remainingDirs[ri]!);
        ri++;
      }
    }

    return map;
  }, [members, memberDirs, files]);

  const getMemberFiles = useCallback((_name: string, idx: number): [string, string][] => {
    const dirName = memberDirMap.get(idx);
    if (dirName) {
      return Object.entries(files).filter(([k]) => k.startsWith(`members/${dirName}/`));
    }
    return [];
  }, [files, memberDirMap]);

  const tabs = useMemo(() => {
    const list: { label: string; role?: string }[] = [{ label: t('detail.overview') }];
    for (const m of members) list.push({ label: m.name, role: m.role });
    return list;
  }, [members, t]);

  const activeMember = activeTab > 0 ? members[activeTab - 1] : null;
  const activeMemberIdx = activeTab - 1;

  return (
    <div className="rounded-xl border border-border-default bg-surface-secondary/40 overflow-hidden">
      {/* Top-level tab bar */}
      <div className="flex items-center gap-0 overflow-x-auto bg-surface-elevated/30 border-b border-border-default">
        {tabs.map((tab, i) => {
          const isActive = i === activeTab;
          const isManager = tab.role === 'manager';
          const colorClass = i === 0
            ? (isActive ? 'border-brand-500 text-brand-400' : 'border-transparent text-fg-tertiary hover:text-fg-secondary')
            : isManager
              ? (isActive ? 'border-amber-500 text-amber-400' : 'border-transparent text-fg-tertiary hover:text-fg-secondary')
              : (isActive ? 'border-blue-500 text-blue-400' : 'border-transparent text-fg-tertiary hover:text-fg-secondary');
          return (
            <button key={i} onClick={() => setActiveTab(i)}
              className={`px-4 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 transition-colors flex items-center gap-1.5 ${colorClass} ${isActive ? 'bg-surface-secondary/50' : 'hover:bg-surface-elevated/50'}`}>
              {i === 0 && <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>}
              {i > 0 && (
                (() => {
                  const memberIdx = i - 1;
                  const memberDir = memberDirMap.get(memberIdx);
                  const avatarSrc = memberDir
                    ? `/api/builder/artifacts/teams/${encodeURIComponent(artifactName)}/members/${encodeURIComponent(memberDir)}/images/avatar.jpg`
                    : null;
                  return avatarSrc ? (
                    <img
                      src={avatarSrc}
                      alt={tab.label}
                      className={`w-5 h-5 rounded-full object-cover shrink-0 ring-1 ${isManager ? 'ring-amber-500/40' : 'ring-blue-500/40'}`}
                      onError={(e) => {
                        // Fallback to first-letter circle if image fails to load
                        (e.target as HTMLImageElement).style.display = 'none';
                        (e.target as HTMLImageElement).nextElementSibling?.classList.remove('hidden');
                      }}
                    />
                  ) : null;
                })(),
                <span className={`w-5 h-5 rounded-full text-[9px] font-bold flex items-center justify-center shrink-0 ${isManager ? 'bg-amber-500/20 text-amber-400' : 'bg-blue-500/20 text-blue-400'} ${(() => { const memberIdx = i - 1; const memberDir = memberDirMap.get(memberIdx); return memberDir ? 'hidden' : ''; })()}`}>
                  {(tab.label[0] ?? '?').toUpperCase()}
                </span>
              )}
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab content */}
      <div className="p-5">
        {activeTab === 0 ? (
          /* Overview: team-level docs + member summary */
          <div className="space-y-6">
            {teamTopFiles.length > 0 && (
              <TabbedFiles noHeader files={teamTopFiles} onSave={handleOverviewFileSave} readOnly={readOnly} />
            )}
            <div>
              <div className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider mb-3">{t('sidebar.composition')}</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {members.map((m, i) => {
                  const isManager = m.role === 'manager';
                  return (
                    <button key={i} onClick={() => setActiveTab(i + 1)}
                      className="text-left rounded-lg border border-border-default bg-surface-elevated/30 px-4 py-3 flex gap-3 items-center hover:border-gray-600 transition-colors cursor-pointer">
                      {(() => {
                        const memberDir = memberDirMap.get(i);
                        const avatarSrc = memberDir
                          ? `/api/builder/artifacts/teams/${encodeURIComponent(artifactName)}/members/${encodeURIComponent(memberDir)}/images/avatar.jpg`
                          : null;
                        return avatarSrc ? (
                          <img src={avatarSrc} alt={m.name}
                            className={`w-8 h-8 rounded-full object-cover shrink-0 ring-1 ${isManager ? 'ring-amber-500/30' : 'ring-blue-500/30'}`}
                            onError={(e) => {
                              (e.target as HTMLImageElement).style.display = 'none';
                              (e.target as HTMLImageElement).nextElementSibling?.classList.remove('hidden');
                            }}
                          />
                        ) : null;
                      })()}
                      <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${isManager ? 'bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/30' : 'bg-blue-500/15 text-blue-400 ring-1 ring-blue-500/30'} ${(() => { const memberDir = memberDirMap.get(i); return memberDir ? 'hidden' : ''; })()}`}>
                        {(m.name[0] ?? '?').toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-medium text-fg-primary truncate">{m.name}</span>
                          <span className={`text-[9px] px-1.5 py-0.5 rounded-full font-medium ${isManager ? 'bg-amber-500/15 text-amber-400' : 'bg-blue-500/15 text-blue-400'}`}>{m.role}</span>
                          {m.count > 1 && <span className="text-[9px] text-fg-muted">&times;{m.count}</span>}
                        </div>
                        {m.skills && m.skills.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {m.skills.slice(0, 3).map(s => <span key={s} className="text-[9px] px-1.5 py-0.5 bg-surface-elevated text-fg-muted rounded border border-border-default">{s}</span>)}
                            {m.skills.length > 3 && <span className="text-[9px] text-fg-muted">+{m.skills.length - 3}</span>}
                          </div>
                        )}
                      </div>
                      <svg className="w-3.5 h-3.5 text-fg-muted shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ) : activeMember ? (
          /* Member detail: profile header + file tabs */
          <div className="space-y-4">
            <div className="flex items-center gap-4">
              {(() => {
                const memberDir = memberDirMap.get(activeMemberIdx);
                const avatarSrc = memberDir
                  ? `/api/builder/artifacts/teams/${encodeURIComponent(artifactName)}/members/${encodeURIComponent(memberDir)}/images/avatar.jpg`
                  : null;
                return avatarSrc ? (
                  <img src={avatarSrc} alt={activeMember.name}
                    className={`w-12 h-12 rounded-full object-cover shrink-0 ring-2 ${activeMember.role === 'manager' ? 'ring-amber-500/30' : 'ring-blue-500/30'}`}
                    onError={(e) => {
                      (e.target as HTMLImageElement).style.display = 'none';
                      (e.target as HTMLImageElement).nextElementSibling?.classList.remove('hidden');
                    }}
                  />
                ) : null;
              })()}
              <div className={`w-12 h-12 rounded-full flex items-center justify-center text-lg font-bold shrink-0 ${activeMember.role === 'manager' ? 'bg-amber-500/15 text-amber-400 ring-2 ring-amber-500/30' : 'bg-blue-500/15 text-blue-400 ring-2 ring-blue-500/30'} ${(() => { const memberDir = memberDirMap.get(activeMemberIdx); return memberDir ? 'hidden' : ''; })()}`}>
                {(activeMember.name[0] ?? '?').toUpperCase()}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-fg-primary">{activeMember.name}</span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${activeMember.role === 'manager' ? 'bg-amber-500/15 text-amber-400' : 'bg-blue-500/15 text-blue-400'}`}>{activeMember.role}</span>
                  {activeMember.count > 1 && <span className="text-[10px] text-fg-muted">&times;{activeMember.count}</span>}
                </div>
                {activeMember.roleName && <div className="text-xs text-fg-tertiary mt-0.5 italic">{activeMember.roleName}</div>}
              </div>
            </div>
            {activeMember.skills && activeMember.skills.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {activeMember.skills.map(s => <span key={s} className="text-[10px] px-2.5 py-1 bg-surface-elevated text-fg-muted rounded-full border border-border-default">{s}</span>)}
              </div>
            )}
            {(() => {
              const mf = getMemberFiles(activeMember.name, activeMemberIdx);
              if (mf.length === 0) return <p className="text-xs text-fg-muted italic">{t('artifact.noFilesForMember')}</p>;
              return (
                <TabbedFiles
                  noHeader
                  readOnly={readOnly}
                  files={mf.map(([fname, content]) => [fname.replace(/^members\/[^/]+\//, ''), content] as [string, string])}
                  onSave={(shortName, content) => {
                    const original = mf.find(([f]) => f.endsWith(`/${shortName}`));
                    if (original) onFileSave(original[0], content);
                  }}
                />
              );
            })()}
          </div>
        ) : null}
      </div>
    </div>
  );

  function handleOverviewFileSave(filename: string, content: string) {
    onFileSave(filename, content);
  }
}


// ===========================================================================
// Main Component
// ===========================================================================
export function ArtifactDetail({ type, name, onBack, authUser: _authUser, readOnly, initialManifest, actionSlot, contentSlot }: ArtifactDetailProps) {
  const { t } = useTranslation(['builder', 'common']);
  const isMobile = useIsMobile();
  const [loading, setLoading] = useState(true);
  /** Folder / package slug — may diverge from `name` prop after auto-conversion. */
  const [folderName, setFolderName] = useState(name);
  const [files, setFiles] = useState<Record<string, string>>({});
  const [manifest, setManifest] = useState<ManifestData | null>(null);
  const [artPath, setArtPath] = useState('');
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [hubStatus, setHubStatus] = useState<{ shared: boolean; id?: string; slug?: string; version?: string; visibility?: HubVisibility; moderationStatus?: HubModerationStatus; moderationNote?: string; pendingReview?: boolean }>({ shared: false });
  const [shareInProgress, setShareInProgress] = useState(false);
  const [contentDirty, setContentDirty] = useState(false);
  const [showVersionBump, setShowVersionBump] = useState(false);
  const [showShareMode, setShowShareMode] = useState(false);
  const [showVisibility, setShowVisibility] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [notice, setNotice] = useState<{ title: string; message: string; variant?: 'primary' | 'danger' } | null>(null);
  const [imageCacheBust, setImageCacheBust] = useState(0); // bumped on upload/remove to bust browser img cache

  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editVersion, setEditVersion] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editIcon, setEditIcon] = useState('');

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const initialManifestRef = useRef(initialManifest);
  initialManifestRef.current = initialManifest;

  useEffect(() => { setFolderName(name); }, [name]);

  const load = useCallback(async () => {
    const im = initialManifestRef.current;
    if (im) {
      setManifest(im);
      setEditName(im.displayName || im.name || name);
      setEditDesc(im.description || '');
      setEditVersion(im.version || '1.0.0');
      setEditCategory(im.category || 'general');
      setEditTags(im.tags || []);
      setEditIcon(im.icon || '');
      setFiles(im.files ?? {});
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      // Auto-convert legacy Chinese / invalid package slugs when opening.
      let workingName = name;
      try {
        const ensured = await api.builder.artifacts.ensureSlugSafe(type, name);
        workingName = ensured.name;
        setFolderName(workingName);
        if (ensured.converted) {
          history.replaceState(null, '', hashPath(PAGE.BUILDER, `${type}/${encodeURIComponent(workingName)}`));
          window.dispatchEvent(new CustomEvent('markus:data-changed'));
        }
      } catch {
        setFolderName(name);
      }

      const data = await api.builder.artifacts.get(type, workingName);
      setFiles(data.files ?? {});
      setArtPath(data.path ?? '');
      const manifestFile = data.files[`${type}.json`] ?? data.files['agent.json'] ?? data.files['team.json'] ?? data.files['skill.json'];
      if (manifestFile) {
        const parsed = JSON.parse(manifestFile) as ManifestData;
        setManifest(parsed);
        setEditName(parsed.displayName || parsed.name || name);
        setEditDesc(parsed.description || '');
        setEditVersion(parsed.version || '1.0.0');
        setEditCategory(parsed.category || 'general');
        setEditTags(parsed.tags || []);
        setEditIcon(parsed.icon || '');
      }
    } catch (err) {
      console.error('Failed to load artifact:', err);
    } finally {
      setLoading(false);
    }
  }, [type, name]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (initialManifest?.files) {
      setFiles(initialManifest.files);
    }
  }, [initialManifest?.files]);

  useEffect(() => {
    if (readOnly) return;
    // Restore from local cache first for instant display
    try {
      const raw = localStorage.getItem('markus_builder_shared_map');
      if (raw) {
        const cached = JSON.parse(raw) as Record<string, { id: string; slug: string; version: string; visibility?: string }>;
        const key = `${type}/${name}`;
        if (cached[key]) {
          setHubStatus({ shared: true, id: cached[key].id, slug: cached[key].slug, version: cached[key].version, visibility: (cached[key].visibility as HubVisibility) ?? 'public' });
        }
      }
    } catch { /* ignore */ }
    // Then refresh from Hub API
    hubApi.myItems().then(data => {
      const items = data?.items ?? [];
      const typeDir = type === 'agent' ? 'agent' : type === 'team' ? 'team' : 'skill';
      for (const hi of items) {
        if (hi.itemType === typeDir && (hi.slug === name || hi.name === name)) {
          setHubStatus({ shared: true, id: hi.id, slug: hi.slug, version: hi.version, visibility: hi.visibility ?? 'public', moderationStatus: hi.moderationStatus, moderationNote: hi.moderationNote, pendingReview: hi.pendingReview });
          return;
        }
      }
    }).catch(() => {});
  }, [type, name, readOnly]);

  const doSave = useCallback(async (updates: Partial<ManifestData>) => {
    if (!manifest || readOnly) return;
    setSaveStatus('saving');
    try {
      const updated = { ...manifest, ...updates };
      await api.builder.artifacts.save(type as 'agent' | 'team' | 'skill', updated);
      setManifest(updated);
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus(s => s === 'saved' ? 'idle' : s), 2000);
    } catch {
      setSaveStatus('error');
      setTimeout(() => setSaveStatus('idle'), 3000);
    }
  }, [manifest, type]);

  const scheduleSave = useCallback((updates: Partial<ManifestData>) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => doSave(updates), 800);
  }, [doSave]);

  const handleFieldChange = useCallback((field: string, value: string | string[] | undefined) => {
    const updates: Partial<ManifestData> = {};
    if (field === 'displayName') { setEditName(value as string); updates.displayName = value as string; setContentDirty(true); }
    else if (field === 'description') { setEditDesc(value as string); updates.description = value as string; setContentDirty(true); }
    else if (field === 'version') {
      setEditVersion(value as string); updates.version = value as string;
      setContentDirty(false);
      setShowVersionBump(false);
    }
    else if (field === 'category') { setEditCategory(value as string); updates.category = value as string; setContentDirty(true); }
    else if (field === 'tags') { setEditTags(value as string[]); updates.tags = value as string[]; setContentDirty(true); }
    else if (field === 'icon') { setEditIcon(value as string); updates.icon = (value as string) || undefined; setContentDirty(true); }
    scheduleSave({ ...manifest, ...updates });
  }, [manifest, scheduleSave]);

  const handleFileSave = useCallback(async (filename: string, content: string) => {
    try {
      const updatedFiles = { ...files, [filename]: content };
      setFiles(updatedFiles);
      const artifactWithFiles = { ...manifest!, files: updatedFiles };
      await api.builder.artifacts.save(type as 'agent' | 'team' | 'skill', artifactWithFiles);
      setSaveStatus('saved');
      setContentDirty(true);
      setTimeout(() => setSaveStatus(s => s === 'saved' ? 'idle' : s), 2000);
    } catch {
      setSaveStatus('error');
    }
  }, [files, type, manifest]);

  const handleShareToHub = useCallback(async (opts?: { priceCents?: number; donationsEnabled?: boolean; visibility?: HubVisibility; orgId?: string }) => {
    if (!manifest) return;
    setShareInProgress(true);
    try {
      await hubApi.ensureAuth();
      // Legacy Chinese / invalid folder names → auto-convert before publish.
      // Skip the server call when the folder name is already a valid slug.
      const ensured = await api.builder.artifacts.ensureSlugSafe(
        type,
        folderName,
        manifest.displayName || manifest.name || folderName,
      );
      const workingName = ensured.name;
      const slug = ensured.slug || toPackageSlug(workingName);
      if (!slug) {
        throw new Error('Invalid package slug: use English kebab-case for the artifact name (e.g. qwen-multimodal). Chinese-only names cannot be shared — rename the package slug and put the Chinese title in displayName.');
      }
      const displayTitle = ensured.displayName || manifest.displayName || manifest.name || folderName;
      if (ensured.converted) {
        setFolderName(workingName);
        setManifest(m => m ? { ...m, name: slug, displayName: displayTitle } : m);
        history.replaceState(null, '', hashPath(PAGE.BUILDER, `${type}/${encodeURIComponent(workingName)}`));
        window.dispatchEvent(new CustomEvent('markus:data-changed'));
      }

      const publishManifest = {
        ...manifest,
        name: slug,
        displayName: displayTitle,
      };
      const description = publishManifest.description || '';
      const category = publishManifest.category || 'general';
      const tags = publishManifest.tags ?? [];
      let icon: string | undefined = publishManifest.icon || undefined;
      const version = publishManifest.version || '1.0.0';

      // If icon is a local image path, upload it to Hub
      if (icon && !icon.startsWith('http') && /\.(png|jpe?g|gif|webp|svg)$/i.test(icon)) {
        const iconFilename = icon.split('/').pop() ?? icon;
        try {
          // cache: 'no-store' prevents stale (pre-compression) cached images from being sent to Hub
          const iconResp = await fetch(`/api/builder/artifacts/${type}s/${encodeURIComponent(workingName)}/images/${encodeURIComponent(iconFilename)}`, { cache: 'no-store' });
          if (iconResp.ok) {
            const blob = await iconResp.blob();
            const file = new File([blob], iconFilename, { type: blob.type });
            const uploaded = await hubApi.uploadImage(file);
            if (uploaded?.url) icon = uploaded.url;
          }
        } catch { /* keep original icon */ }
      }

      let thumbnailUrl: string | undefined;
      const hubImages: Array<{ url: string; alt: string; order: number }> = [];
      const screenshots = publishManifest.screenshots ?? [];
      for (let i = 0; i < screenshots.length; i++) {
        const imgPath = screenshots[i]!;
        const filename = imgPath.split('/').pop() ?? imgPath;
        try {
          const imgResp = await fetch(`/api/builder/artifacts/${type}s/${encodeURIComponent(workingName)}/images/${encodeURIComponent(filename)}`, { cache: 'no-store' });
          if (imgResp.ok) {
            const blob = await imgResp.blob();
            const file = new File([blob], filename, { type: blob.type });
            const uploaded = await hubApi.uploadImage(file);
            if (uploaded?.url) {
              hubImages.push({ url: uploaded.url, alt: filename, order: i });
              if (i === 0) thumbnailUrl = uploaded.url;
            }
          }
        } catch { /* skip */ }
      }

      const result = await hubApi.publishViaProxy({
        itemType: type === 'team' ? 'team' : type === 'skill' ? 'skill' : 'agent',
        name: displayTitle,
        slug,
        description,
        category,
        tags,
        icon,
        version,
        config: publishManifest,
        files: Object.keys(files).length > 0 ? files : undefined,
        thumbnailUrl,
        images: hubImages.length > 0 ? hubImages : undefined,
        priceCents: opts?.priceCents,
        donationsEnabled: opts?.donationsEnabled,
        visibility: opts?.visibility,
        orgId: opts?.orgId,
      });
      if (result.id) {
        setHubStatus({ shared: true, id: result.id, slug: result.slug ?? slug, version, visibility: result.visibility ?? opts?.visibility ?? 'public', moderationStatus: result.moderationStatus, pendingReview: result.pendingReview });
        setContentDirty(false);
        const vis = result.visibility ?? opts?.visibility ?? 'public';
        if (vis !== 'org') {
          setNotice({
            title: t('common:share'),
            message: ensured.converted
              ? t('share.convertedAndSubmitted', { previous: name, slug })
              : (result.updated ? t('share.updateSubmitted') : t('share.submittedForReview')),
            variant: 'primary',
          });
        } else if (ensured.converted) {
          setNotice({
            title: t('common:share'),
            message: t('share.convertedSlug', { previous: name, slug }),
            variant: 'primary',
          });
        }
      }
    } catch (err) {
      console.error('Share to Hub failed:', err);
      setNotice({
        title: t('common:share'),
        message: err instanceof Error ? err.message : String(err),
        variant: 'danger',
      });
    } finally {
      setShareInProgress(false);
    }
  }, [manifest, files, type, name, folderName, t]);

  const handleImageUpload = async (file: File) => {
    const formData = new FormData();
    formData.append('image', file);
    try {
      await fetch(`/api/builder/artifacts/${type}s/${encodeURIComponent(folderName)}/images`, { method: 'POST', body: formData, credentials: 'include' });
      await load();
      setContentDirty(true);
      setImageCacheBust(v => v + 1);
    } catch (err) { console.error('Image upload failed:', err); }
  };

  const handleImageRemove = async (filename: string) => {
    try {
      await fetch(`/api/builder/artifacts/${type}s/${encodeURIComponent(folderName)}/images/${encodeURIComponent(filename)}`, { method: 'DELETE', credentials: 'include' });
      await load();
      setContentDirty(true);
      setImageCacheBust(v => v + 1);
    } catch (err) { console.error('Image remove failed:', err); }
  };

  const style = TYPE_STYLES[type] ?? TYPE_STYLES.agent!;
  const imageFiles = manifest?.screenshots ?? [];
  const skillFile = manifest?.skill?.skillFile ? files[manifest.skill.skillFile] : (files['SKILL.md'] ?? files['README.md']);

  const agentFiles = useMemo(() => {
    if (type !== 'agent') return [];
    return Object.entries(files).filter(([f]) =>
      !f.endsWith('.json') && !f.startsWith('images/') && !f.startsWith('members/')
    );
  }, [files, type]);

  const teamTopFiles = useMemo(() => {
    if (type !== 'team') return [];
    return Object.entries(files).filter(([f]) =>
      !f.endsWith('.json') && !f.startsWith('images/') && !f.startsWith('members/')
    );
  }, [files, type]);

  const nonManifestFiles = useMemo(() => {
    if (type === 'agent' || type === 'team') return [];
    const shownFiles = new Set<string>();
    if (type === 'skill') {
      const sf = manifest?.skill?.skillFile;
      if (sf && files[sf]) shownFiles.add(sf);
      if (!sf && files['SKILL.md']) shownFiles.add('SKILL.md');
      if (!sf && !files['SKILL.md'] && files['README.md']) shownFiles.add('README.md');
    }
    return Object.entries(files).filter(([f]) =>
      !f.endsWith('.json') && !f.startsWith('images/') && !f.startsWith('members/') && !shownFiles.has(f)
    );
  }, [files, type, manifest?.skill?.skillFile]);

  if (loading) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="px-6 py-8">
          <button onClick={onBack} className="text-xs text-brand-400 hover:text-brand-300 mb-4 inline-flex items-center gap-1">
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            {t('detail.backToBuilder')}
          </button>
          <div className="text-fg-tertiary text-sm animate-pulse py-20 text-center">{t('common:loading')}</div>
        </div>
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="px-6 py-8">
          <button onClick={onBack} className="text-xs text-brand-400 hover:text-brand-300 mb-4 inline-flex items-center gap-1">
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            {t('detail.backToBuilder')}
          </button>
          <div className="text-fg-tertiary text-sm py-20 text-center">{t('detail.notFound')}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`${isMobile ? 'px-4 py-5' : 'px-6 py-8'}`}>
        {/* Top bar */}
        <div className="flex items-center justify-between mb-6">
          <button onClick={onBack} className="text-xs text-brand-400 hover:text-brand-300 inline-flex items-center gap-1">
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
            {readOnly ? t('common:back') : t('detail.backToBuilder')}
          </button>
          <div className="flex items-center gap-2">
            {!readOnly && saveStatus === 'saving' && <span className="text-[10px] text-fg-muted animate-pulse">{t('detail.saving')}</span>}
            {!readOnly && saveStatus === 'saved' && <span className="text-[10px] text-green-500 inline-flex items-center gap-1"><svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>{t('detail.saved')}</span>}
            {!readOnly && saveStatus === 'error' && <span className="text-[10px] text-red-500">{t('detail.saveFailed')}</span>}
            {actionSlot}
            {!readOnly && hubStatus.shared && (() => {
              const hubUser = hubApi.getUser();
              const link = hubUser && hubStatus.slug ? `${hubApi.getUrl()}/@${encodeURIComponent(hubUser.username)}/${encodeURIComponent(hubStatus.slug)}` : null;
              const localVersion = editVersion || manifest?.version || '1.0.0';
              const hasNewVersion = hubStatus.version !== localVersion;
              return (
                <>
                  {hubStatus.moderationStatus === 'rejected' && (
                    <>
                      <button
                        onClick={() => {
                          setNotice({
                            title: t('share.rejectedDetailTitle'),
                            variant: 'danger',
                            message: `${t('share.rejectedReasonLabel')}${hubStatus.moderationNote ? hubStatus.moderationNote : t('share.rejectedNoReason')}\n\n${t('share.rejectedEncourage')}`,
                          });
                        }}
                        className="text-xs px-2 py-1.5 rounded-lg border border-red-500/30 text-red-400 hover:bg-red-500/10 transition-colors inline-flex items-center gap-1 cursor-pointer"
                        title={t('share.rejectedTip')}
                      >
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
                        {t('share.rejected')}
                      </button>
                      <button onClick={() => void handleShareToHub({ visibility: hubStatus.visibility })} disabled={shareInProgress}
                        className="text-xs px-3 py-1.5 rounded-lg border border-brand-500/40 text-brand-400 hover:bg-brand-500/10 hover:border-brand-500/60 transition-colors disabled:opacity-50 inline-flex items-center gap-1">
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
                        {shareInProgress ? t('share.updating') : t('share.resubmit')}
                      </button>
                    </>
                  )}
                  {!hubStatus.moderationStatus && hubStatus.pendingReview && (
                    <span className="text-xs px-2 py-1.5 rounded-lg border border-amber-500/30 text-amber-400 inline-flex items-center gap-1" title={t('share.updateUnderReviewTip')}>
                      <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                      {t('share.updateUnderReview')}
                    </span>
                  )}
                  {/* Desktop: open the Hub page in the system browser (not an in-app
                      window) so the user can copy the URL. href stays for web + copy-link. */}
                  {link && (
                    <a href={link} target="_blank" rel="noopener noreferrer"
                      onClick={(e) => { if (isElectron()) { e.preventDefault(); openExternal(link); } }}
                      className={`text-xs px-3 py-1.5 rounded-lg border transition-colors inline-flex items-center gap-1.5 ${
                        hubStatus.visibility === 'org' ? 'border-blue-500/30 text-blue-500 hover:text-blue-400 hover:border-blue-400/50'
                        : hubStatus.visibility === 'unlisted' ? 'border-gray-500/30 text-fg-tertiary hover:text-fg-secondary hover:border-gray-400/50'
                        : 'border-green-600/30 text-green-600 hover:text-green-500 hover:border-green-500/50'
                      }`}>
                      {hubStatus.visibility === 'org' ? (
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 21h18"/><path d="M9 8h1"/><path d="M9 12h1"/><path d="M9 16h1"/><path d="M14 8h1"/><path d="M14 12h1"/><path d="M14 16h1"/><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"/></svg>
                      ) : hubStatus.visibility === 'unlisted' ? (
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                      ) : (
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                      )}
                      {hubStatus.visibility === 'org' ? t('visibility.sharedOrg') : hubStatus.visibility === 'unlisted' ? t('visibility.sharedUnlisted') : t('share.viewOnHub')}
                    </a>
                  )}
                  {hasNewVersion && (
                    <button onClick={() => void handleShareToHub({ visibility: hubStatus.visibility })} disabled={shareInProgress}
                      className="text-xs px-3 py-1.5 rounded-lg border border-amber-500/30 text-amber-400 hover:bg-amber-500/10 hover:border-amber-500/50 transition-colors disabled:opacity-50">
                      {shareInProgress ? t('share.updating') : t('share.updateVersion', { version: localVersion })}
                    </button>
                  )}
                </>
              );
            })()}
            {!readOnly && !hubStatus.shared && (
              <button onClick={() => setShowVisibility(true)} disabled={shareInProgress}
                className="text-xs px-3 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-500 text-on-brand transition-colors disabled:opacity-50">
                {shareInProgress ? t('share.sharing') : t('share.toHub')}
              </button>
            )}
          </div>
        </div>

        {/* Version bump notification */}
        {!readOnly && contentDirty && !showVersionBump && (
          <div className="mb-4 px-4 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-300 dark:border-amber-500/20 flex items-center justify-between">
            <span className="text-xs text-amber-800 dark:text-amber-300">{t('versionBump.contentModified')}</span>
            <button onClick={() => setShowVersionBump(true)} className="text-xs px-3 py-1 rounded bg-amber-200 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 hover:bg-amber-300 dark:hover:bg-amber-500/30 transition-colors">
              {t('versionBump.bumpVersion')}
            </button>
          </div>
        )}
        {!readOnly && showVersionBump && (
          <div className="mb-4 px-4 py-3 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-300 dark:border-amber-500/20">
            <div className="flex items-center gap-3">
              <span className="text-xs text-amber-800 dark:text-amber-300">{t('versionBump.newVersion')}</span>
              <input
                type="text"
                defaultValue={(() => {
                  const parts = (editVersion || '1.0.0').split('.');
                  parts[2] = String(Number(parts[2] ?? 0) + 1);
                  return parts.join('.');
                })()}
                className="text-xs px-2 py-1 rounded bg-surface-elevated border border-border-default text-fg-primary w-24 font-mono"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleFieldChange('version', (e.target as HTMLInputElement).value);
                  }
                }}
              />
              <button onClick={(e) => {
                const input = (e.target as HTMLElement).parentElement?.querySelector('input');
                if (input) handleFieldChange('version', input.value);
              }} className="text-xs px-3 py-1 rounded bg-amber-200 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 hover:bg-amber-300 dark:hover:bg-amber-500/30 transition-colors">
                {t('common:confirm')}
              </button>
              <button onClick={() => setShowVersionBump(false)} className="text-xs text-fg-tertiary hover:text-fg-secondary">
                {t('common:cancel')}
              </button>
            </div>
            {hubStatus.shared && <p className="text-[10px] text-fg-tertiary mt-2">{t('detail.shareAfterVersionBump')}</p>}
          </div>
        )}

        {/* Two-column layout */}
        <div className={`flex gap-8 ${isMobile ? 'flex-col' : ''}`}>
          {/* Left column: main content */}
          <div className={`${isMobile ? 'w-full' : 'flex-1 min-w-0'}`}>
            {/* Hero: icon + title + desc (all inline editable) */}
            <div className="flex items-start gap-4 mb-6">
              <div className="relative">
                <div onClick={() => !readOnly && setShowIconPicker(!showIconPicker)}
                  className={`w-16 h-16 rounded-xl ${style.bg} flex items-center justify-center text-3xl shrink-0 ${readOnly ? '' : 'cursor-pointer hover:ring-2'} ${style.ring} transition-all overflow-hidden`}>
                  {editIcon && editIcon.startsWith('images/')
                    ? <img src={`/api/builder/artifacts/${type}s/${encodeURIComponent(folderName)}/images/${encodeURIComponent(editIcon.replace('images/', ''))}?v=${imageCacheBust}`} alt="" className="w-full h-full object-cover" />
                    : editIcon && (editIcon.startsWith('http') || editIcon.startsWith('/'))
                      ? <img src={editIcon} alt="" className="w-full h-full object-cover" />
                      : (() => {
                          const icon = editIcon || '';
                          const isEmoji = icon && [...icon].length <= 2 && /\p{Emoji}/u.test(icon);
                          if (isEmoji) return icon;
                          const glyphColor = ASSET_TYPE_META[normalizeAssetType(type)].accent;
                          return (
                            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" aria-hidden>
                              <path d={assetGlyphPath(editName || name || type)} fill={glyphColor} />
                            </svg>
                          );
                        })()}
                </div>
                {!readOnly && showIconPicker && (
                  <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowIconPicker(false)} />
                  <div className="absolute top-full left-0 mt-2 z-50 bg-surface-secondary border border-border-default rounded-xl p-3 shadow-xl w-80">
                    <div className="flex items-center gap-2 mb-3">
                      <input
                        type="text" placeholder={t('detail.pasteEmojiOrUrl')}
                        className="flex-1 text-sm px-2 py-1.5 rounded-lg bg-surface-elevated border border-border-default text-fg-primary placeholder:text-fg-muted"
                        defaultValue={editIcon}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            handleFieldChange('icon', (e.target as HTMLInputElement).value);
                            setShowIconPicker(false);
                          }
                        }}
                      />
                      <label className="text-[10px] text-brand-400 hover:text-brand-300 cursor-pointer px-1.5 py-1 border border-brand-500/30 rounded-lg">
                        {t('detail.upload')}
                        <input type="file" accept="image/*" className="hidden" onChange={async (e) => {
                          const file = e.target.files?.[0];
                          if (!file) return;
                          const formData = new FormData();
                          formData.append('image', file);
                          try {
                            const resp = await fetch(`/api/builder/artifacts/${type}s/${encodeURIComponent(folderName)}/images`, { method: 'POST', body: formData, credentials: 'include' });
                            if (resp.ok) {
                              const data = await resp.json() as { filename: string; path: string };
                              const iconPath = data.path;
                              setEditIcon(iconPath);
                              setShowIconPicker(false);
                              if (manifest) {
                                const updated = { ...manifest, icon: iconPath };
                                setManifest(updated);
                                await api.builder.artifacts.save(type as 'agent' | 'team' | 'skill', updated);
                              }
                              setContentDirty(true);
                            }
                          } catch { /* skip */ }
                        }} />
                      </label>
                      {editIcon && <button onClick={() => { handleFieldChange('icon', ''); setShowIconPicker(false); }}
                        className="text-[10px] text-fg-tertiary hover:text-red-400 px-1">✕</button>}
                    </div>
                    <div className="max-h-64 overflow-y-auto">
                      {EMOJI_GROUPS.map(g => (
                        <div key={g.label} className="mb-2.5">
                          <div className="text-[10px] text-fg-tertiary mb-1 sticky top-0 bg-surface-secondary py-0.5">{g.label}</div>
                          <div className="flex flex-wrap gap-0.5">
                            {g.emojis.map(e => (
                              <button key={e} onClick={() => { handleFieldChange('icon', e); setShowIconPicker(false); }}
                                className={`w-7 h-7 rounded flex items-center justify-center text-base hover:bg-surface-elevated transition-colors ${editIcon === e ? 'ring-1.5 ring-brand-500 bg-brand-500/10' : ''}`}>
                                {e}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  </>
                )}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <InlineEditable value={editName} onChange={v => handleFieldChange('displayName', v)} renderAs="h1" className="text-xl font-bold text-fg-primary" placeholder={t('detail.untitled')} readOnly={readOnly} />
                  <span className={`text-[10px] font-medium uppercase tracking-wider px-2 py-0.5 rounded-full ${style.bg} ${style.color}`}>{style.label}</span>
                  <InlineEditable value={editVersion} onChange={v => handleFieldChange('version', v)} renderAs="badge"
                    className="text-[10px] px-2 py-0.5 rounded-full bg-surface-elevated text-fg-tertiary border border-border-default font-mono" placeholder="1.0.0" readOnly={readOnly} />
                </div>
                <InlineEditable value={editDesc} onChange={v => handleFieldChange('description', v)} renderAs="p"
                  className="text-sm text-fg-secondary mt-1.5 leading-relaxed" placeholder={t('detail.addDescription')} multiline readOnly={readOnly} />
                <div className="flex items-center gap-2 mt-2 flex-wrap">
                  <InlineSelect value={editCategory} options={CATEGORIES} onChange={v => handleFieldChange('category', v)}
                    className="text-xs px-2 py-0.5 rounded bg-surface-elevated text-fg-tertiary" readOnly={readOnly} />
                  <InlineTags tags={editTags} onChange={v => handleFieldChange('tags', v)} readOnly={readOnly} />
                </div>
              </div>
            </div>

            {/* Image gallery */}
            <div className="mb-8">
              <ImageGallery images={imageFiles} artifactType={type} artifactName={name} onUpload={handleImageUpload} onRemove={handleImageRemove} readOnly={readOnly} cacheBust={imageCacheBust} />
            </div>

            {/* Extra content slot (for readOnly built-in template details) */}
            {contentSlot && <div className="mb-8">{contentSlot}</div>}

            {/* Type-specific sections */}
            {type === 'team' && manifest.team && (
              <div className="mb-8">
                <TeamTabs members={manifest.team.members} teamTopFiles={teamTopFiles} files={files} artifactName={folderName} onFileSave={handleFileSave} readOnly={readOnly} />
              </div>
            )}

            {type === 'agent' && agentFiles.length > 0 && (
              <div className="mb-8">
                <h2 className="text-sm font-semibold text-fg-primary mb-4 uppercase tracking-wider">{t('artifact.aboutThisAgent')}</h2>
                <TabbedFiles noHeader files={agentFiles} onSave={handleFileSave} readOnly={readOnly} />
              </div>
            )}

            {type === 'skill' && (
              <div className="mb-8">
                {manifest.skill?.requiredPermissions && manifest.skill.requiredPermissions.length > 0 && (
                  <div className="mb-6">
                    <h2 className="text-sm font-semibold text-fg-primary mb-3 uppercase tracking-wider">{t('sidebar.permissions')}</h2>
                    <div className="flex flex-wrap gap-2">
                      {manifest.skill.requiredPermissions.map(p => {
                        const pi = PERMISSION_ICONS[p];
                        return (
                          <span key={p} className={`inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border font-medium ${pi?.color ?? 'bg-surface-elevated text-fg-secondary border-border-default'}`}>
                            <span className="font-mono text-[10px]">{pi?.icon ?? '?'}</span> {p}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}

                {manifest.skill?.mcpServers && Object.keys(manifest.skill.mcpServers).length > 0 && (
                  <div className="mb-6">
                    <h2 className="text-sm font-semibold text-fg-primary mb-3 uppercase tracking-wider">{t('artifact.integrations')}</h2>
                    <div className="grid gap-2">
                      {Object.entries(manifest.skill.mcpServers).map(([sname, config]) => (
                        <div key={sname} className="rounded-lg border border-border-default bg-surface-secondary/40 px-4 py-3 flex items-center gap-3">
                          <span className="w-8 h-8 rounded-lg bg-purple-500/15 flex items-center justify-center text-purple-400 text-sm shrink-0">◎</span>
                          <div>
                            <div className="text-xs font-medium text-fg-primary">{sname}</div>
                            <div className="text-[10px] text-fg-muted font-mono truncate">{typeof config === 'object' ? JSON.stringify(config).slice(0, 80) : String(config)}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {skillFile && (
                  <div>
                    <h2 className="text-sm font-semibold text-fg-primary mb-3 uppercase tracking-wider">{t('artifact.instructions')}</h2>
                    <div className="rounded-xl border border-border-default bg-surface-secondary/40 p-5">
                      <RenderedMarkdown content={skillFile} />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Files section (tabbed) */}
            {nonManifestFiles.length > 0 && (
              <TabbedFiles files={nonManifestFiles} onSave={handleFileSave} readOnly={readOnly} />
            )}
          </div>

          {/* Right column: sticky sidebar */}
          <div className={`${isMobile ? 'w-full' : 'w-72 shrink-0'}`}>
            <div className={`${isMobile ? '' : 'sticky top-6'} space-y-4`}>
              {/* Quick info card */}
              <div className="rounded-xl border border-border-default bg-surface-secondary/60 p-4 space-y-3">
                <div className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('sidebar.info')}</div>
                <div className="space-y-2 text-xs">
                  <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.type')}</span><span className={`font-medium ${style.color}`}>{style.label}</span></div>
                  <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.category')}</span><span className="text-fg-secondary">{editCategory}</span></div>
                  <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.version')}</span><span className="text-fg-secondary font-mono">{editVersion}</span></div>
                  {manifest.author && <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.author')}</span><span className="text-fg-secondary">{typeof manifest.author === 'string' ? manifest.author : (manifest.author as unknown as Record<string, string>)?.name ?? ''}</span></div>}
                </div>
              </div>

              {/* Agent specs */}
              {type === 'agent' && manifest.agent && (
                <div className="rounded-xl border border-border-default bg-surface-secondary/60 p-4 space-y-3">
                  <div className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('sidebar.agentSpecs')}</div>
                  <div className="space-y-2 text-xs">
                    {manifest.agent.roleName && <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.role')}</span><span className="text-fg-secondary">{manifest.agent.roleName}</span></div>}
                    {manifest.agent.llmProvider && <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.provider')}</span><span className="text-fg-secondary">{manifest.agent.llmProvider}</span></div>}
                    {manifest.agent.llmModel && <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.model')}</span><span className="text-fg-secondary font-mono">{manifest.agent.llmModel}</span></div>}
                    {manifest.agent.temperature !== undefined && <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.temperature')}</span><span className="text-fg-secondary">{manifest.agent.temperature}</span></div>}
                  </div>
                </div>
              )}

              {/* Team composition */}
              {type === 'team' && manifest.team && (
                <div className="rounded-xl border border-border-default bg-surface-secondary/60 p-4 space-y-3">
                  <div className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('sidebar.composition')}</div>
                  <div className="space-y-2 text-xs">
                    <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.totalMembers')}</span><span className="text-fg-secondary">{manifest.team.members.reduce((s, m) => s + m.count, 0)}</span></div>
                    <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.managers')}</span><span className="text-amber-400">{manifest.team.members.filter(m => m.role === 'manager').reduce((s, m) => s + m.count, 0)}</span></div>
                    <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.workers')}</span><span className="text-blue-400">{manifest.team.members.filter(m => m.role !== 'manager').reduce((s, m) => s + m.count, 0)}</span></div>
                  </div>
                </div>
              )}

              {/* Skill info */}
              {type === 'skill' && manifest.skill && (
                <div className="rounded-xl border border-border-default bg-surface-secondary/60 p-4 space-y-3">
                  <div className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('sidebar.skillInfo')}</div>
                  <div className="space-y-2 text-xs">
                    {manifest.skill.alwaysOn !== undefined && (
                      <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.alwaysOn')}</span>
                        <span className={manifest.skill.alwaysOn ? 'text-green-400' : 'text-fg-secondary'}>{manifest.skill.alwaysOn ? t('sidebar.yes') : t('sidebar.no')}</span>
                      </div>
                    )}
                    <div className="flex justify-between"><span className="text-fg-muted">{t('sidebar.skillFile')}</span><span className="text-fg-secondary font-mono truncate ml-2">{manifest.skill.skillFile}</span></div>
                    {manifest.skill.requiredPermissions && manifest.skill.requiredPermissions.length > 0 && (
                      <div><span className="text-fg-muted">{t('sidebar.permissions')}</span>
                        <div className="flex flex-wrap gap-1 mt-1">
                          {manifest.skill.requiredPermissions.map(p => (
                            <span key={p} className="text-[10px] px-1.5 py-0.5 bg-surface-elevated text-fg-muted rounded border border-border-default">{p}</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Dependencies */}
              {manifest.dependencies && (manifest.dependencies.skills?.length || manifest.dependencies.env?.length) ? (
                <div className="rounded-xl border border-border-default bg-surface-secondary/60 p-4 space-y-3">
                  <div className="text-xs font-medium text-fg-tertiary uppercase tracking-wider">{t('sidebar.dependencies')}</div>
                  {manifest.dependencies.skills?.length ? (
                    <div>
                      <div className="text-[10px] text-fg-muted mb-1">{t('sidebar.skills')}</div>
                      <div className="flex flex-wrap gap-1">
                        {manifest.dependencies.skills.map(s => <span key={s} className="text-[10px] px-2 py-0.5 bg-surface-elevated text-fg-secondary rounded border border-border-default">{s}</span>)}
                      </div>
                    </div>
                  ) : null}
                  {manifest.dependencies.env?.length ? (
                    <div>
                      <div className="text-[10px] text-fg-muted mb-1">{t('sidebar.environment')}</div>
                      <div className="flex flex-wrap gap-1">
                        {manifest.dependencies.env.map(e => <span key={e} className="text-[10px] px-2 py-0.5 bg-surface-elevated text-fg-secondary rounded font-mono border border-border-default">{e}</span>)}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}


              {/* Path */}
              {!readOnly && artPath && (
                <button onClick={() => api.system.openPath(artPath).catch(() => {})}
                  className="w-full text-left rounded-xl border border-border-default bg-surface-secondary/60 px-4 py-3 text-[10px] text-fg-muted hover:text-fg-secondary hover:border-gray-600 transition-colors truncate"
                  title={artPath}>
                  <span className="text-fg-tertiary block mb-0.5">{t('sidebar.openInFinder')}</span>
                  {artPath.replace(/.*\.markus\//, '~/.markus/')}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {!readOnly && showShareMode && (
        <ShareModeDialog
          onClose={() => setShowShareMode(false)}
          onConfirm={(mode, priceCents) => {
            setShowShareMode(false);
            void handleShareToHub({
              donationsEnabled: false,
              priceCents: mode === 'paid' ? priceCents : undefined,
            });
          }}
          isUpdate={hubStatus.shared}
        />
      )}
      {!readOnly && showVisibility && (
        <VisibilityDialog
          onClose={() => setShowVisibility(false)}
          onConfirm={(visibility, orgId, priceCents, donationsEnabled) => {
            setShowVisibility(false);
            void handleShareToHub({ visibility, orgId, priceCents, donationsEnabled });
          }}
        />
      )}
      {notice && (
        <ConfirmModal
          alertOnly
          variant={notice.variant ?? 'primary'}
          title={notice.title}
          message={notice.message}
          onConfirm={() => setNotice(null)}
          onCancel={() => setNotice(null)}
        />
      )}
    </div>
  );
}

function VisibilityDialog({ onClose, onConfirm }: {
  onClose: () => void;
  onConfirm: (visibility: HubVisibility, orgId?: string, priceCents?: number, donationsEnabled?: boolean) => void;
}) {
  const { t } = useTranslation(['builder', 'common']);
  const [selected, setSelected] = useState<HubVisibility>('public');
  const [orgs, setOrgs] = useState<HubOrg[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');
  const [loadingOrgs, setLoadingOrgs] = useState(false);
  const [priceCents, setPriceCents] = useState(0);
  const [donationsEnabled, setDonationsEnabled] = useState(false);

  useEffect(() => {
    if (selected === 'org' && orgs.length === 0) {
      setLoadingOrgs(true);
      hubApi.myOrgs().then(d => {
        setOrgs(d.memberships);
        if (d.memberships.length > 0) setSelectedOrgId(d.memberships[0]!.id);
      }).catch(() => {}).finally(() => setLoadingOrgs(false));
    }
  }, [selected, orgs.length]);

  const isPublicLike = selected === 'public' || selected === 'unlisted';

  const options: Array<{ value: HubVisibility; iconNode: ReactNode; label: string; desc: string }> = [
    {
      value: 'public',
      iconNode: <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>,
      label: t('visibility.public'),
      desc: t('visibility.publicDesc'),
    },
    {
      value: 'org',
      iconNode: <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 21h18"/><path d="M9 8h1"/><path d="M9 12h1"/><path d="M9 16h1"/><path d="M14 8h1"/><path d="M14 12h1"/><path d="M14 16h1"/><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"/></svg>,
      label: t('visibility.org'),
      desc: t('visibility.orgDesc'),
    },
    {
      value: 'unlisted',
      iconNode: <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>,
      label: t('visibility.unlisted'),
      desc: t('visibility.unlistedDesc'),
    },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-surface-secondary border border-border-default rounded-xl max-w-sm w-full mx-4 p-6 shadow-2xl" onClick={e => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-fg-primary mb-1">{t('visibility.label')}</h3>
        <p className="text-[11px] text-fg-tertiary mb-4 leading-relaxed">{t('visibility.subtitle')}</p>
        <div className="text-[10px] uppercase tracking-wider text-fg-tertiary font-semibold mb-2">1 · {t('visibility.public')} / {t('visibility.org')}</div>
        <div className="space-y-2 mb-5">
          {options.map(opt => (
            <label key={opt.value} className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${selected === opt.value ? 'border-brand-500 bg-brand-500/10' : 'border-border-default hover:border-gray-600'}`}>
              <input type="radio" name="visibility" checked={selected === opt.value} onChange={() => setSelected(opt.value)} className="accent-brand-500" />
              <div className="flex items-center gap-2 text-fg-secondary">{opt.iconNode}</div>
              <div>
                <div className="text-sm font-medium text-fg-primary">{opt.label}</div>
                <div className="text-[11px] text-fg-tertiary">{opt.desc}</div>
              </div>
            </label>
          ))}
        </div>
        {selected === 'org' && (
          <div className="mb-5">
            <label className="text-xs text-fg-secondary block mb-1.5">{t('visibility.orgSelect')}</label>
            {loadingOrgs ? (
              <div className="text-xs text-fg-tertiary py-2">{t('common:loading')}</div>
            ) : orgs.length === 0 ? (
              <div className="text-xs text-fg-tertiary py-2">{t('visibility.orgNone')}</div>
            ) : (
              <select value={selectedOrgId} onChange={e => setSelectedOrgId(e.target.value)}
                className="w-full text-sm px-3 py-2 rounded-lg bg-surface-elevated border border-border-default text-fg-primary">
                {orgs.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
              </select>
            )}
          </div>
        )}
        {isPublicLike && (
          <div className="mb-5">
            <div className="text-[10px] uppercase tracking-wider text-fg-tertiary font-semibold mb-2">2 · {t('pricing.label')}</div>
            <label className="text-xs text-fg-secondary block mb-1.5">{t('pricing.label')}</label>
            <div className="grid grid-cols-4 gap-2 mb-3">
              {ARTIFACT_PRICE_OPTIONS.map(opt => (
                <button key={opt.cents} type="button"
                  onClick={() => setPriceCents(opt.cents)}
                  className={`text-sm px-2 py-2 rounded-lg border transition-colors ${priceCents === opt.cents ? 'border-brand-500 bg-brand-500/10 text-fg-primary' : 'border-border-default text-fg-secondary hover:border-gray-600'}`}>
                  {opt.label}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={donationsEnabled} onChange={e => setDonationsEnabled(e.target.checked)} className="accent-brand-500" />
              <span className="text-xs text-fg-secondary">{t('pricing.enableTips')}</span>
            </label>
          </div>
        )}
        {isPublicLike && (
          <div className="mb-4 text-[11px] text-fg-tertiary rounded-lg border border-border-default px-3 py-2">
            {t('pricing.reviewNote')}
          </div>
        )}
        <div className="flex gap-3">
          <button onClick={onClose} className="flex-1 text-sm px-4 py-2 rounded-lg border border-border-default text-fg-secondary hover:text-fg-primary hover:border-gray-600 transition-colors">
            {t('common:cancel')}
          </button>
          <button onClick={() => onConfirm(selected, selected === 'org' ? selectedOrgId : undefined, isPublicLike && priceCents > 0 ? priceCents : undefined, isPublicLike ? donationsEnabled : undefined)}
            disabled={selected === 'org' && !selectedOrgId}
            className="flex-1 text-sm px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-500 text-on-brand transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
            {t('shareMode.share')}
          </button>
        </div>
      </div>
    </div>
  );
}

const ARTIFACT_PRICE_OPTIONS = [
  { cents: 0, label: 'Free' },
  { cents: 100, label: '$1' },
  { cents: 500, label: '$5' },
  { cents: 1000, label: '$10' },
] as const;

function ShareModeDialog({ onClose, onConfirm, isUpdate }: {
  onClose: () => void;
  onConfirm: (mode: 'free' | 'paid', priceCents: number) => void;
  isUpdate: boolean;
}) {
  const { t } = useTranslation(['builder', 'common']);
  const [selectedPrice, setSelectedPrice] = useState(0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-surface-secondary border border-border-default rounded-xl max-w-sm w-full mx-4 p-6 shadow-2xl" onClick={e => e.stopPropagation()}>
        <h3 className="text-base font-semibold text-fg-primary mb-4">
          {isUpdate ? t('shareMode.titleUpdate') : t('share.toHub')}
        </h3>

        <div className="space-y-2 mb-5">
          {ARTIFACT_PRICE_OPTIONS.map(opt => (
            <label key={opt.cents} className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${selectedPrice === opt.cents ? 'border-brand-500 bg-brand-500/10' : 'border-border-default hover:border-gray-600'}`}>
              <input type="radio" name="sharePrice" checked={selectedPrice === opt.cents} onChange={() => setSelectedPrice(opt.cents)} className="accent-brand-500" />
              <div>
                <div className="text-sm font-medium text-fg-primary">{opt.label}</div>
                <div className="text-[11px] text-fg-tertiary">
                  {opt.cents === 0 ? t('shareMode.freeDesc') : t('shareMode.paidDesc')}
                </div>
              </div>
            </label>
          ))}
        </div>

        <div className="flex gap-3">
          <button onClick={onClose}
            className="flex-1 text-sm px-4 py-2 rounded-lg border border-border-default text-fg-secondary hover:text-fg-primary hover:border-gray-600 transition-colors">
            {t('common:cancel')}
          </button>
          <button onClick={() => onConfirm(selectedPrice > 0 ? 'paid' : 'free', selectedPrice)}
            className="flex-1 text-sm px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-500 text-on-brand transition-colors">
            {isUpdate ? t('shareMode.update') : t('shareMode.share')}
          </button>
        </div>
      </div>
    </div>
  );
}
