import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TextShimmer } from './TextShimmer.tsx';

describe('TextShimmer', () => {
  it('renders the real text once and adds a decorative copy only while active', () => {
    const active = renderToStaticMarkup(<TextShimmer active>思考中</TextShimmer>);
    expect(active).toContain('text-shimmer-active');
    expect(active.match(/思考中/g)).toHaveLength(2);
    expect(active).toContain('aria-hidden="true"');

    const idle = renderToStaticMarkup(<TextShimmer>思考中</TextShimmer>);
    expect(idle).not.toContain('text-shimmer-active');
    expect(idle.match(/思考中/g)).toHaveLength(1);
    expect(idle).not.toContain('text-shimmer-decoration');
  });

  it('uses the shared tick variable, not an always-on CSS animation', () => {
    const html = renderToStaticMarkup(<TextShimmer active>思考中</TextShimmer>);
    // The class the animationBudget tick stamps; CSS owns the actual animation.
    expect(html).toContain('class="text-shimmer text-shimmer-active"');
  });
});
