/**
 * W9（RI-5 / RI-6）输入区语义收敛守卫 — CommentInput。
 *
 * 事故背景（review 2026-12-06，findings-4-render-input §2）：
 *  - RI-5：handleRetry 丢 replyToId、成功后不清 reply 态；handleSend/handleRetry 逐行
 *    重复（双写者），失败后「输入框是新文、重试按钮发的是旧文」却无任何说明。
 *  - RI-6：发送中 textarea 未禁用，onSubmit await 窗口内的新输入被成功后 setText('') 整体抹掉。
 *
 * 契约（与 review-report.md W9 行一一对应）：
 *  1. submit(snapshot?) 是唯一发送写者；重试重放失败快照（含 replyToId），成功同样调
 *     onCancelReply（回复引用是发送事实的一部分，两条路径同口径）。
 *  2. 成功后只清「仍与快照一致」的草稿字段（条件清空）；await 窗口内键入的文本保留。
 *  3. error 条仅在存在失败快照时显示「重试将重发上次内容」提示 + 重试按钮——
 *     两个事实（可编辑草稿 vs 将重放的快照）并存时必须明示，不得静默。
 *
 * t() mock 返回键名本身：守卫断言键名；字典存在性/三语齐备由 src/i18n/keys.test.ts 守。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor as waitForBase } from '@testing-library/react';
import { CommentInput, type ReplyQuote } from './CommentInput.tsx';

// waitFor ceiling: RTL default 1s budget starves under 160+ file parallel load
// (T5/W8 settle() lesson class). 5s ceiling + 50ms polling keeps the guards honest.
const waitFor = (callback: () => void, timeout = 5000) =>
  waitForBase(callback, { timeout, interval: 50 });

const onSubmit = vi.fn();
const onCancelReply = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const REPLY: ReplyQuote = { id: 'msg-1', authorName: 'Alice', content: 'hi' };

function renderInput(replyTo: ReplyQuote | null = null) {
  return render(
    <CommentInput
      agents={[]}
      onSubmit={onSubmit}
      onCancelReply={onCancelReply}
      placeholder="test-ph"
      replyTo={replyTo}
    />,
  );
}

const getTextArea = () => screen.getByPlaceholderText('test-ph') as HTMLTextAreaElement;
const getSendButton = () => screen.getByRole('button', { name: 'commentInput.submit' });
const getRetryButton = () => screen.getByRole('button', { name: 'commentInput.retry' });

/** 首次 throw、后续 resolve 的 onSubmit（制造「失败→重试成功」序列）。 */
function mockFailThenSucceed() {
  let calls = 0;
  onSubmit.mockImplementation(async () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
  });
}

async function clickAndFlush(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

beforeEach(() => {
  onSubmit.mockReset();
  onCancelReply.mockReset();
});

describe('RI-5 — 重试重放失败快照', () => {
  it('重试发送携带 replyToId（回复引用进入快照）', async () => {
    mockFailThenSucceed();
    renderInput(REPLY);
    fireEvent.change(getTextArea(), { target: { value: 'hello' } });
    await clickAndFlush(getSendButton());
    await waitFor(() => expect(getRetryButton()).toBeTruthy());
    await clickAndFlush(getRetryButton());
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]?.[3]).toBe('msg-1');
  });

  it('重试成功后清失败快照并调 onCancelReply（与 fresh 同口径）', async () => {
    mockFailThenSucceed();
    renderInput(REPLY);
    fireEvent.change(getTextArea(), { target: { value: 'hello' } });
    await clickAndFlush(getSendButton());
    await waitFor(() => expect(getRetryButton()).toBeTruthy());
    await clickAndFlush(getRetryButton());
    expect(onCancelReply).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText('boom')).toBeNull());
  });

  it('失败后 error 条明示「重试将重发上次内容」', async () => {
    onSubmit.mockRejectedValue(new Error('boom'));
    renderInput();
    fireEvent.change(getTextArea(), { target: { value: 'hello' } });
    await clickAndFlush(getSendButton());
    await waitFor(() => expect(screen.getByText('commentInput.retryWillResend')).toBeTruthy());
    expect(getRetryButton()).toBeTruthy();
  });

  it('fresh 成功：清空未变草稿、传 replyToId、调 onCancelReply（回归锚）', async () => {
    onSubmit.mockResolvedValue(undefined);
    renderInput(REPLY);
    fireEvent.change(getTextArea(), { target: { value: 'yo' } });
    await clickAndFlush(getSendButton());
    await waitFor(() => expect(getTextArea().value).toBe(''));
    expect(onSubmit).toHaveBeenCalledWith('yo', [], [], 'msg-1');
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });
});

describe('RI-6 — 发送中条件清空', () => {
  it('await 窗口内键入的文本在成功后保留', async () => {
    let resolveSubmit: (() => void) | undefined;
    onSubmit.mockImplementation(
      () => new Promise<void>(res => { resolveSubmit = res; }),
    );
    renderInput();
    fireEvent.change(getTextArea(), { target: { value: 'first' } });
    await clickAndFlush(getSendButton());
    // 发送挂起期间继续输入（旧代码会在成功后把它整体抹掉）
    fireEvent.change(getTextArea(), { target: { value: 'first more' } });
    await act(async () => { resolveSubmit?.(); });
    await waitFor(() => expect(getSendButton()).toBeTruthy());
    expect(getTextArea().value).toBe('first more');
  });

  it('发送中重复触发（Enter 路径）不会二次提交', async () => {
    let resolveSubmit: (() => void) | undefined;
    onSubmit.mockImplementation(
      () => new Promise<void>(res => { resolveSubmit = res; }),
    );
    renderInput();
    fireEvent.change(getTextArea(), { target: { value: 'once' } });
    await clickAndFlush(getSendButton());
    // sending 期间再按 Enter：按钮已禁用，键盘路径必须同样被挡
    await act(async () => {
      fireEvent.keyDown(getTextArea(), { key: 'Enter' });
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => { resolveSubmit?.(); });
    await waitFor(() => expect(getSendButton()).toBeTruthy());
  });
});

// ── RI-7 guards: attachment rejections must be visible ────────────────────────
// happy-dom does not fire dataURL onload → shim FileReader/Image; compressImage then
// takes its ≤maxDim early-resolve path (no canvas needed).

class FakeFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(_file: File) {
    Promise.resolve().then(() => {
      this.result = 'data:image/png;base64,AAAA';
      this.onload?.();
    });
  }
}

class FakeImage {
  width = 10;
  height = 10;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_value: string) {
    Promise.resolve().then(() => this.onload?.());
  }
}

/** Drop onto the component root (onDrop lives on the root div; container dispatch misses it). */
function dropFiles(container: HTMLElement, files: File[]) {
  fireEvent.drop(container, { dataTransfer: { files } as unknown as DataTransfer });
}

const OVERSIZE = { name: 'big.png', type: 'image/png', size: 11 * 1024 * 1024 } as unknown as File;

describe('RI-7 — 附件拒绝可见化', () => {
  beforeEach(() => {
    vi.stubGlobal('FileReader', FakeFileReader);
    vi.stubGlobal('Image', FakeImage);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('超限文件不再静默丢弃：error 条解释，且不出现重试按钮', async () => {
    const { container } = renderInput();
    await act(async () => { dropFiles(container.firstChild as HTMLElement, [OVERSIZE]); });
    await waitFor(() => expect(screen.getByText('commentInput.attachTooLarge')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'commentInput.retry' })).toBeNull();
  });

  it('非图片文件得到明示', async () => {
    const { container } = renderInput();
    await act(async () => {
      dropFiles(container.firstChild as HTMLElement, [new File(['hi'], 'note.txt', { type: 'text/plain' })]);
    });
    await waitFor(() => expect(screen.getByText('commentInput.attachNotImage')).toBeTruthy());
  });

  it('满员时多余的图片得到解释', async () => {
    const { container } = renderInput();
    const imgs = Array.from({ length: 6 }, (_, i) => new File(['x'], `p${i}.png`, { type: 'image/png' }));
    await act(async () => { dropFiles(container.firstChild as HTMLElement, imgs); });
    await waitFor(() => expect(screen.getByText('commentInput.attachTooMany')).toBeTruthy());
  });

  it('并发批次不超员：第二批超额被解释（inFlight 准入）', async () => {
    const { container } = renderInput();
    const root = container.firstChild as HTMLElement;
    const batch = (prefix: string) =>
      Array.from({ length: 5 }, (_, i) => new File(['x'], `${prefix}${i}.png`, { type: 'image/png' }));
    await act(async () => {
      dropFiles(root, batch('a')); // admits 5, inFlight=5
      dropFiles(root, batch('b')); // capacity=0 → 5 张超额
    });
    await waitFor(() => expect(screen.getByText('commentInput.attachTooMany')).toBeTruthy());
  });

  it('混合批次：合法的入列、被拒的获解释（多原因合并）', async () => {
    const { container } = renderInput();
    const files = [
      new File(['x'], 'ok.png', { type: 'image/png' }),
      OVERSIZE,
      new File(['hi'], 'note.txt', { type: 'text/plain' }),
    ];
    await act(async () => { dropFiles(container.firstChild as HTMLElement, files); });
    await waitFor(() => expect(
      screen.getByText('commentInput.attachTooLarge; commentInput.attachNotImage'),
    ).toBeTruthy());
    await waitFor(() => expect(screen.getByAltText('ok.png')).toBeTruthy());
  });

  it('粘贴非图片文件：获解释而非沉默', async () => {
    renderInput();
    await act(async () => {
      fireEvent.paste(getTextArea(), {
        clipboardData: {
          files: [new File(['hi'], 'note.txt', { type: 'text/plain' })],
          items: [],
          types: ['Files'],
        } as unknown as DataTransfer,
      });
    });
    await waitFor(() => expect(screen.getByText('commentInput.attachNotImage')).toBeTruthy());
  });

  it('合法图片仍入列（回归锚）', async () => {
    const { container } = renderInput();
    await act(async () => {
      dropFiles(container.firstChild as HTMLElement, [new File(['x'], 'photo.png', { type: 'image/png' })]);
    });
    await waitFor(() => expect(screen.getByAltText('photo.png')).toBeTruthy());
  });
});