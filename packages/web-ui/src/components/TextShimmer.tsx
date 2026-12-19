import { createContext, memo, useContext, type ReactNode } from 'react';

/**
 * Text activity animation (ported from DeepSeek Harness' TextShimmer, MIT).
 *
 * Keeps the real text selectable/accessible and paints one moving highlight
 * over it using a decorative copy clipped by a mask. Markus' animation budget
 * drives the sweep from the existing 4 Hz tick (`--anim-shimmer`) instead of
 * starting another always-on CSS animation.
 */
export interface TextShimmerProps {
  children: ReactNode;
  active?: boolean;
  className?: string;
  contentClassName?: string;
}

const DecorativeCopy = createContext<boolean | undefined>(undefined);

function TextContent({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={className ? `text-shimmer-content ${className}` : 'text-shimmer-content'}>{children}</span>;
}

export const TextShimmer = memo(function TextShimmer({
  children,
  active = false,
  className = '',
  contentClassName = '',
}: TextShimmerProps) {
  const decorative = useContext(DecorativeCopy);
  if (decorative !== undefined) {
    return <TextContent className={contentClassName}>{children}</TextContent>;
  }

  const rootClass = ['text-shimmer', active ? 'text-shimmer-active' : '', className].filter(Boolean).join(' ');
  // Complex children would be duplicated in the DOM below; the highlight is
  // only painted for plain text. All current call sites pass strings.
  const canHighlight = active && typeof children === 'string';

  return (
    <span className={rootClass} data-shimmer={active || undefined}>
      <TextContent className={contentClassName}>{children}</TextContent>
      {canHighlight && (
        <span className="text-shimmer-decoration" aria-hidden="true">
          <DecorativeCopy.Provider value={false}>
            <TextContent className={contentClassName}>{children}</TextContent>
          </DecorativeCopy.Provider>
        </span>
      )}
    </span>
  );
});
