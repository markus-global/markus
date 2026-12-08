import { describe, expect, it } from 'vitest';
import { shouldPaintStreamingBubble } from './streamLiveness.ts';

describe('shouldPaintStreamingBubble — 「还在输出」的边框只由权威活流决定', () => {
  it('paints while the view has a live stream and the bubble is streaming', () => {
    expect(shouldPaintStreamingBubble({
      msgIsStreaming: true, liveStreamForView: true,
    })).toBe(true);
  });

  it('does NOT paint from a persisted isStreaming copy alone (the stale-tail bug)', () => {
    // 回归守卫：服务端会把「传输断开时的中途快照」连同 metadata.isStreaming 一起持久化。
    // 切到该会话时 DB 回填把这条带回来 → 只有边框、没有内容的空气泡。
    expect(shouldPaintStreamingBubble({
      msgIsStreaming: true, liveStreamForView: false,
    })).toBe(false);
  });

  it('does NOT paint from a transiently stale local sending flag (the mid-switch frame)', () => {
    // 实测：切会话那一拍 `sending` 还残留着上一个视图的值。若把它当所有权证据，
    // 新 tab 的最后一条消息会在这一帧被画上边框、150ms 后才被权威内容替换。
    expect(shouldPaintStreamingBubble({
      msgIsStreaming: true, liveStreamForView: false,
    })).toBe(false);
  });

  it('never paints for a non-streaming message', () => {
    expect(shouldPaintStreamingBubble({
      msgIsStreaming: false, liveStreamForView: true,
    })).toBe(false);
    expect(shouldPaintStreamingBubble({
      msgIsStreaming: false, liveStreamForView: false,
    })).toBe(false);
  });
});
