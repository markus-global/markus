/**
 * Windows shell output decoding — one stream, two encodings.
 *
 * Measured 2026-12-30 on a Chinese Windows (CP936) box: cmd.exe built-ins
 * (`dir`, error messages) write the OEM code page, while Node-based programs
 * (the `markus` CLI — i.e. the whole tool gateway) write UTF-8 to the pipe.
 * Decoding the whole stream as OEM turned every gateway result into mojibake
 * (`鈥` / `鍏煎鎬`); the file bytes were correct.
 */
import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import { createOutputDecoder, sniffUtf8 } from '../src/tools/windows-codepage.js';

const CP936 = 'cp936';

describe('Windows output decoder — UTF-8 first, OEM fallback', () => {
  it('decodes Node CLI UTF-8 output on a CP936 console without mojibake', () => {
    const d = createOutputDecoder(CP936);
    const text = '{"description":"本地 — ok"}';
    expect(d.write(Buffer.from(text, 'utf8'))).toBe(text);
  });

  it('keeps a UTF-8 character split across chunks intact', () => {
    const d = createOutputDecoder(CP936);
    const bytes = Buffer.from('中文', 'utf8'); // 6 bytes
    const out = d.write(bytes.subarray(0, 1)) + d.write(bytes.subarray(1, 3)) + d.write(bytes.subarray(3));
    expect(out).toBe('中文');
  });

  it('falls back to the OEM code page for cmd built-in output (CP936 bytes)', () => {
    const d = createOutputDecoder(CP936);
    const gbk = iconv.encode('驱动器 C 中的卷没有标签。', CP936);
    expect(d.write(gbk)).toBe('驱动器 C 中的卷没有标签。');
  });

  it('handles UTF-8 and OEM text arriving in sequence on the same stream', () => {
    const d = createOutputDecoder(CP936);
    const out = d.write(Buffer.from('markus 中文\n', 'utf8')) + d.write(iconv.encode('驱动器 C', CP936));
    expect(out).toBe('markus 中文\n驱动器 C');
  });

  it('passes ASCII through unchanged', () => {
    const d = createOutputDecoder(CP936);
    expect(d.write(Buffer.from('hello world\r\n', 'utf8'))).toBe('hello world\r\n');
  });

  it('sniffUtf8 distinguishes valid / incomplete / invalid', () => {
    expect(sniffUtf8(Buffer.from('abc 中文', 'utf8'))).toEqual({ kind: 'valid' });
    expect(sniffUtf8(Buffer.from('中', 'utf8').subarray(0, 2))).toEqual({ kind: 'incomplete', complete: 0 });
    expect(sniffUtf8(iconv.encode('你好', CP936))).toEqual({ kind: 'invalid' });
  });
});
