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

/** Streaming decoder for one output stream (multibyte chars split across chunks stay intact). */
export function createOutputDecoder(): { write(chunk: Buffer): string } {
  const enc = process.platform === 'win32' ? windowsOemEncoding() : null;
  if (!enc) return { write: (chunk) => chunk.toString() };
  const decoder = iconv.getDecoder(enc);
  return { write: (chunk) => decoder.write(chunk) };
}
