/**
 * Windows shell I/O encoding.
 *
 * Node's pipes are UTF-8. cmd.exe (and the console programs it starts) read
 * and write in the OEM code page (`GetOEMCP`: CP936 on a Chinese Windows,
 * CP437 on an en-US one). `chcp 65001` does NOT fix this: cmd's redirected /
 * piped output ignores the console code page and stays OEM (measured
 * 2026-12-30, windows-latest CI: `chcp 65001>nul & echo 你好` still printed
 * `??`; the session said `\uFFFD…`).
 *
 * So decode stdout with the OEM code page and encode stdin commands with it.
 * The code page is read once from the registry and cached; non-Windows (or an
 * unknown CP) is plain UTF-8, exactly as before.
 */
import { spawnSync } from 'node:child_process';
import iconv from 'iconv-lite';

let cachedOem: string | null | undefined;

/** iconv-lite code-page name (e.g. 'cp936') for the OEM CP, or null when unknown. */
export function windowsOemEncoding(): string | null {
  if (cachedOem !== undefined) return cachedOem;
  cachedOem = null;
  if (process.platform !== 'win32') return cachedOem;
  try {
    const out = spawnSync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    const m = /OEMCP\s+REG_SZ\s+(\d+)/i.exec(String(out.stdout ?? ''));
    if (m) cachedOem = `cp${m[1]}`;
  } catch {
    /* unknown CP → callers fall back to UTF-8 */
  }
  return cachedOem;
}

/** Test seam — forget the cached code page lookup. */
export function resetWindowsOemEncodingCache(): void {
  cachedOem = undefined;
}

/** Encode a command line for the Windows OEM code page (UTF-8 elsewhere). */
export function encodeShellInput(text: string): Buffer {
  const enc = process.platform === 'win32' ? windowsOemEncoding() : null;
  return enc ? iconv.encode(text, enc) : Buffer.from(text, 'utf8');
}

/** Outcome of checking a byte run for UTF-8 validity. */
export type Utf8Sniff =
  | { kind: 'valid' }
  | { kind: 'incomplete'; complete: number }
  | { kind: 'invalid' };

/**
 * Validate a byte run as UTF-8 without decoding it.
 *
 * `incomplete` means the run is a valid prefix that ends mid-character (the
 * caller must hold `buf[complete..]` back for the next chunk); `invalid`
 * means it cannot be UTF-8 at all.
 */
export function sniffUtf8(buf: Uint8Array): Utf8Sniff {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b < 0x80) { i++; continue; }
    let n: number;
    if (b >= 0xc2 && b <= 0xdf) n = 2;
    else if (b >= 0xe0 && b <= 0xef) n = 3;
    else if (b >= 0xf0 && b <= 0xf4) n = 4;
    else return { kind: 'invalid' };
    const have = buf.length - i;
    if (have < n) {
      // Every continuation byte that IS present must be a continuation byte;
      // otherwise this is not a truncated character but garbage.
      for (let k = 1; k < have; k++) {
        if ((buf[i + k]! & 0xc0) !== 0x80) return { kind: 'invalid' };
      }
      return { kind: 'incomplete', complete: i };
    }
    for (let k = 1; k < n; k++) {
      if ((buf[i + k]! & 0xc0) !== 0x80) return { kind: 'invalid' };
    }
    // Reject overlong encodings and UTF-16 surrogates — not valid UTF-8 text.
    if (n === 3 && b === 0xe0 && buf[i + 1]! < 0xa0) return { kind: 'invalid' };
    if (n === 3 && b === 0xed && buf[i + 1]! >= 0xa0) return { kind: 'invalid' };
    if (n === 4 && b === 0xf0 && buf[i + 1]! < 0x90) return { kind: 'invalid' };
    if (n === 4 && b === 0xf4 && buf[i + 1]! >= 0x90) return { kind: 'invalid' };
    i += n;
  }
  return { kind: 'valid' };
}

/**
 * Streaming decoder for one output stream.
 *
 * A Windows console stream carries TWO encodings: cmd.exe built-ins write the
 * OEM code page (`dir`, error messages), while Node-based programs — the
 * `markus` CLI, i.e. the whole tool gateway — write UTF-8 to the pipe.
 * Decoding everything with the OEM code page turned every gateway result into
 * mojibake (measured 2026-12-31 on a CP936 box: `—` → `鈥`, `兼容` → `鍏煎`);
 * the bytes on disk were correct. So sniff per chunk: valid UTF-8 wins, anything
 * invalid falls back to the OEM decoder. Incomplete UTF-8 tails are held back so
 * a character split across chunks stays intact.
 *
 * `oemEncoding` is injectable for tests (off-Windows it resolves to null →
 * plain UTF-8, exactly as before).
 */
export function createOutputDecoder(oemEncoding?: string | null): { write(chunk: Buffer): string } {
  const enc = oemEncoding !== undefined
    ? oemEncoding
    : (process.platform === 'win32' ? windowsOemEncoding() : null);
  if (!enc) return { write: (chunk) => chunk.toString() };
  const oem = iconv.getDecoder(enc);
  let utf8Tail: Buffer = Buffer.alloc(0);
  return {
    write(chunk: Buffer): string {
      const buf = utf8Tail.length > 0 ? Buffer.concat([utf8Tail, chunk]) : chunk;
      utf8Tail = Buffer.alloc(0);
      const verdict = sniffUtf8(buf);
      if (verdict.kind === 'invalid') return oem.write(buf);
      if (verdict.kind === 'incomplete') {
        utf8Tail = Buffer.from(buf.subarray(verdict.complete));
        return verdict.complete > 0 ? buf.subarray(0, verdict.complete).toString('utf8') : '';
      }
      return buf.toString('utf8');
    },
  };
}
