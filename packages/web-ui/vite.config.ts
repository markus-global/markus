import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';

const rootPkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8'));

const configPath = join(homedir(), '.markus', 'markus.json');
let apiPort = 8056;
let webPort = 8057;
if (existsSync(configPath)) {
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
    if (cfg.server?.apiPort) apiPort = cfg.server.apiPort;
    if (cfg.server?.webPort) webPort = cfg.server.webPort;
  } catch { /* use defaults */ }
// Dev override: run several worktrees side by side (each with its own API port)
// without editing the shared ~/.markus/markus.json.
if (process.env['WEB_UI_API_PORT']) apiPort = Number(process.env['WEB_UI_API_PORT']);
}

const apiTarget = `http://localhost:${apiPort}`;

/**
 * MB-5 / W11：首屏重量的拆包规则。
 *
 * 之前没有 manualChunks：入口 index 675KB gzip、Team 439KB gzip，单个 lazy chunk
 * 把 markdown/katex/mermaid/xterm 全部背在身上 —— 每次冷启动全量拉一遍，且任何
 * 一处改动会让整块缓存失效。
 *
 * 这里按「**加载时机**」而不是按「包名好看」分组：只在某个家族真的进入静态依赖图时
 * 才产出对应 chunk。刻意**不设 catch-all**——把所有 node_modules 塞进一个 vendor
 * 会把只被 lazy 页用到的 xlsx/pdfjs/codemirror 提到首屏，反而变重。
 */
const CHUNK_FAMILIES: Array<[string, RegExp]> = [
  ['vendor-react', /^(react|react-dom|scheduler|i18next|react-i18next|i18next-browser-languagedetector)$/],
  [
    'vendor-markdown',
    /^(react-markdown|remark-.+|rehype-.+|katex|highlight\.js|lowlight|micromark.*|mdast-.+|hast-.+|unist-.+|vfile.*|unified|bail|trough|devlop|is-plain-obj|extend|ccount|markdown-table|github-slugger|longest-streak|zwitch|character-entities.*|decode-named-character-reference|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|html-void-elements|trim-lines|stringify-entities|parse-entities|style-to-object|inline-style-parser)$/,
  ],
  ['vendor-terminal', /^@xterm\/.+$/],
  ['vendor-editor', /^(@codemirror\/.+|@uiw\/.+|@lezer\/.+|crelt|w3c-keyname|style-mod)$/],
  // W11 复核教训（实测，勿再加回来）：**不要给 diagram 族（mermaid/d3/dagre/cytoscape/
  // dompurify/khroma…）建 manualChunks**。该族里存在被首屏静态图直接引用的成员，
  // 一旦整族被命名成一个 chunk，Rollup 就必须让入口静态 import 它，Vite 随即在
  // index.html 发 <link rel="modulepreload">——2.88MB raw / 782KB gzip 的 mermaid
  // 全家被焊进首屏（复核实测首屏必付 gzip 675→1511KB，+112%）。
  // 交给 Rollup 按**动态 import 边界**自拆：mermaid 只在 MermaidBlock 的
  // import('mermaid') 处才被拉取，天然不进首屏。
];

function manualChunks(id: string): string | undefined {
  const marker = 'node_modules/';
  const at = id.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = id.slice(at + marker.length);
  // scoped 包保留 @scope/name，其余只取包名（丢掉包内路径）。
  const pkg = rest.startsWith('@') ? rest.split('/').slice(0, 2).join('/') : rest.split('/')[0];
  for (const [chunk, pattern] of CHUNK_FAMILIES) {
    if (pattern.test(pkg)) return chunk;
  }
  return undefined;
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  build: {
    rollupOptions: {
      output: { manualChunks },
    },
  },
  plugins: [react(), tailwindcss()],
  server: {
    // Dev server only. Loopback by default, like the API: starting `pnpm dev`
    // should not turn a laptop into a network service.
    host: process.env['WEB_UI_HOST'] ?? '127.0.0.1',
    port: webPort,
    proxy: {
      '/api': {
        target: apiTarget,
        timeout: 0,
        proxyTimeout: 0,
      },
      '/ws': {
        target: apiTarget.replace('http', 'ws'),
        ws: true,
        rewriteWsOrigin: true,
        configure: (proxy) => {
          proxy.on('error', () => {});
          proxy.on('proxyReqWs', (_proxyReq, _req, socket) => {
            socket.on('error', () => {});
          });
        },
      },
    },
  },
});
