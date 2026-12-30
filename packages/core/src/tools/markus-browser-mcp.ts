/**
 * In-process MCP-compatible tool provider that forwards tool calls
 * to the Chrome extension via the WebSocket bridge.
 *
 * When the extension is connected, this replaces chrome-devtools-mcp entirely,
 * avoiding the "Allow debugging?" dialog and npx startup overhead.
 *
 * The tool list mirrors chrome-devtools-mcp's tools so that BrowserSessionManager
 * and agents work identically regardless of which backend is used.
 */

import { createLogger } from '@markus/shared';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { MarkusBrowserBridge } from './markus-browser-bridge.js';
import type { MCPToolDescriptor } from './mcp-client.js';
import type { AgentToolHandler, ToolHandlerResult } from '../agent.js';
import { imageMimeForPath } from '../image-attachment.js';

const log = createLogger('browser-mcp');

/**
 * Tool descriptors matching chrome-devtools-mcp's tool interface.
 * These are registered when the extension is connected.
 */
const TOOL_DESCRIPTORS: MCPToolDescriptor[] = [
  // Navigation tools
  {
    name: 'new_page',
    description: 'Create a new browser page/tab in your session and optionally navigate to a URL (built-in browser: runs in background, never opens the user\'s right panel)',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'URL to navigate to (default: about:blank)' }, background: { type: 'boolean', description: 'Open in background' }, timeout: { type: 'number', description: 'Timeout in ms (default: 60000)' } } },
  },
  {
    name: 'open_page',
    description: 'Open a new browser page/tab and navigate to a URL',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'URL to navigate to' }, background: { type: 'boolean', description: 'Open in background' }, timeout: { type: 'number', description: 'Timeout in ms (default: 60000)' } } },
  },
  {
    name: 'close_page',
    description: 'Close one of your pages (call it as soon as the page is no longer needed). A page you created is destroyed; a user-opened tab you claimed with select_page is only released — the user\'s tab stays open.',
    inputSchema: { type: 'object', properties: { pageId: { type: 'number', description: 'Page ID to close' } }, required: ['pageId'] },
  },
  {
    name: 'list_pages',
    description: 'List the open browser pages with an ownership label: YOUR TAB (yours), SHARED TAB (select_page to claim) for a user-opened tab, OTHER SESSION TAB for another session\'s (not operable). [selected] marks this session\'s current page.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_page',
    description: 'Select one of your pages as your session\'s current page. Selecting a SHARED TAB (a user-opened tab) claims it for this session — it is still the user\'s tab, so close_page only releases it.',
    inputSchema: { type: 'object', properties: { pageId: { type: 'number', description: 'Page ID to select' } }, required: ['pageId'] },
  },
  {
    name: 'navigate_page',
    description: 'Navigate your current page to a URL or go back/forward/reload. Replaces the page content — on a SHARED TAB you claimed with select_page this navigates the user tab too (claiming is consent to operate, and navigation is an operation); call new_page if that page must stay as it is.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'URL to navigate to' }, action: { type: 'string', enum: ['back', 'forward', 'reload'] }, timeout: { type: 'number', description: 'Timeout in ms' } } },
  },
  {
    name: 'wait_for',
    description: 'Wait for text to appear on your current page',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Text to wait for' }, timeout: { type: 'number', description: 'Timeout in ms (default: 30000)' } }, required: ['text'] },
  },
  // Input tools
  {
    name: 'click',
    description: 'Click an element identified by its accessibility snapshot uid',
    inputSchema: { type: 'object', properties: { uid: { type: 'string', description: 'Element uid from snapshot' } }, required: ['uid'] },
  },
  {
    name: 'fill',
    description: 'Fill an input element with text (replaces existing content)',
    inputSchema: { type: 'object', properties: { uid: { type: 'string', description: 'Element uid from snapshot' }, value: { type: 'string', description: 'Text to fill' } }, required: ['uid', 'value'] },
  },
  {
    name: 'fill_form',
    description: 'Fill multiple form fields at once',
    inputSchema: { type: 'object', properties: { fields: { type: 'array', items: { type: 'object', properties: { uid: { type: 'string' }, value: { type: 'string' } }, required: ['uid', 'value'] } } }, required: ['fields'] },
  },
  {
    name: 'type_text',
    description: 'Type text into the currently focused element',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Text to type' } }, required: ['text'] },
  },
  {
    name: 'press_key',
    description: 'Press a keyboard key or key combination (e.g. Enter, Ctrl+A)',
    inputSchema: { type: 'object', properties: { key: { type: 'string', description: 'Key or combination (e.g. Enter, Ctrl+A)' } }, required: ['key'] },
  },
  {
    name: 'hover',
    description: 'Hover over an element identified by its accessibility snapshot uid',
    inputSchema: { type: 'object', properties: { uid: { type: 'string', description: 'Element uid from snapshot' } }, required: ['uid'] },
  },
  {
    name: 'drag',
    description: 'Drag from one element to another',
    inputSchema: { type: 'object', properties: { from_uid: { type: 'string' }, to_uid: { type: 'string' } }, required: ['from_uid', 'to_uid'] },
  },
  {
    name: 'handle_dialog',
    description: 'Accept or dismiss a JavaScript dialog (alert, confirm, prompt)',
    inputSchema: { type: 'object', properties: { accept: { type: 'boolean', description: 'Accept (true) or dismiss (false)' }, promptText: { type: 'string', description: 'Text for prompt dialog' } } },
  },
  {
    name: 'upload_file',
    description: 'Upload a file to a file input element',
    inputSchema: { type: 'object', properties: { uid: { type: 'string', description: 'File input element uid' }, filePath: { type: 'string', description: 'Path to file to upload' } }, required: ['uid', 'filePath'] },
  },
  // Inspection tools
  {
    name: 'take_screenshot',
    description: 'Take a screenshot of your current page, save it to a local image file, and return the absolute file path. When your active model supports image input the screenshot is attached inline to your context automatically — you can see it directly, do NOT call describe_image for it. The returned absolute path can still be passed to view_image (to re-view it later) or describe_image / upload_reference.',
    inputSchema: { type: 'object', properties: { format: { type: 'string', description: 'Image format (png or jpg)' }, quality: { type: 'number', description: 'Quality 0-100 for jpg' }, fullPage: { type: 'boolean', description: 'Capture full page' } } },
  },
  {
    name: 'take_snapshot',
    description: 'Take an accessibility tree snapshot of your current page',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'evaluate_script',
    description: 'Evaluate JavaScript in your current page',
    inputSchema: { type: 'object', properties: { expression: { type: 'string', description: 'JavaScript expression to evaluate' } }, required: ['expression'] },
  },
  {
    name: 'get_console_message',
    description: 'Get a specific console message by ID',
    inputSchema: { type: 'object', properties: { msgid: { type: 'number', description: 'Message ID' } }, required: ['msgid'] },
  },
  {
    name: 'list_console_messages',
    description: 'List all console messages from your current page',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lighthouse_audit',
    description: 'Run an accessibility audit on your current page',
    inputSchema: { type: 'object', properties: { categories: { type: 'array', items: { type: 'string' } } } },
  },
  // Network tools
  {
    name: 'list_network_requests',
    description: 'List captured network requests from your current page',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_network_request',
    description: 'Get details of a specific network request',
    inputSchema: { type: 'object', properties: { reqid: { type: 'string', description: 'Request ID' } }, required: ['reqid'] },
  },
  // Emulation tools
  {
    name: 'emulate',
    description: 'Set device emulation (viewport, user agent, geolocation, color scheme)',
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' }, deviceScaleFactor: { type: 'number' }, mobile: { type: 'boolean' }, userAgent: { type: 'string' }, geolocation: { type: 'object', properties: { latitude: { type: 'number' }, longitude: { type: 'number' } } }, colorScheme: { type: 'string' } } },
  },
  {
    name: 'resize_page',
    description: 'Resize the browser window',
    inputSchema: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } }, required: ['width', 'height'] },
  },
  // Presentation (non-blocking): ask the user to show a page in their viewer.
  {
    name: 'present_page',
    description: 'Ask the user to show one of your pages in their browser viewer. Non-blocking: the user decides whether to look and may never look — it does NOT mean the page has been shown to the user, and it never opens, focuses or replaces anything on their screen by itself. Only supported by the Markus desktop app\'s built-in browser. Omit pageId to present your session\'s current page. Do not repeat it for the same page unless something new is worth looking at — a dismissed invite is an answer.',
    inputSchema: { type: 'object', properties: { pageId: { type: 'number', description: 'Page ID to present. Omit to present your session\'s current page (the runtime-injected _pageId).' }, reason: { type: 'string', description: 'Short reason shown to the user' } } },
  },
];

/**
 * 通道 A：把 take_screenshot 的结果变成 `{ content, images }`。
 *
 * 后端有两种形态：
 *  - 嵌入式浏览器 / npx chrome-devtools-mcp：content 是本地绝对路径
 *  - Chrome 扩展：content 是 `data:image/png;base64,...`（持久化成临时文件，拿到 path）
 * content 本身保持不变。不是截图结果时原样返回 content。
 */
export function screenshotToolResult(content: string, maxBytes = 4 * 1024 * 1024): ToolHandlerResult {
  const trimmed = content.trim();
  if (!trimmed) return content;
  const m = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(trimmed);
  if (m) {
    try {
      const buf = Buffer.from(m[2]!, 'base64');
      if (buf.length === 0 || buf.length > maxBytes) return content;
      const ext = m[1]!.toLowerCase() === 'jpeg' ? 'jpg' : m[1]!.toLowerCase();
      const dir = join(tmpdir(), 'markus-screenshots');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `screenshot-${Date.now()}.${ext}`);
      writeFileSync(file, buf);
      return { content, images: [{ path: file, label: 'screenshot' }] };
    } catch {
      return content;
    }
  }
  if (!trimmed.includes('\n') && imageMimeForPath(trimmed) && existsSync(trimmed)) {
    return { content, images: [{ path: trimmed, label: 'screenshot' }] };
  }
  return content;
}

/**
 * Creates tool handlers that forward calls through the browser bridge.
 * These handlers have the same interface as MCPClientManager's tool handlers,
 * so they can be used with BrowserSessionManager.wrapToolHandlers().
 */
export function createBridgeToolHandlers(
  bridge: MarkusBrowserBridge,
  serverName: string,
): AgentToolHandler[] {
  return TOOL_DESCRIPTORS.map((tool) => ({
    name: `${serverName}__${tool.name}`,
    description: `[MCP:${serverName}] ${tool.description}`,
    inputSchema: tool.inputSchema,
    execute: async (args: Record<string, unknown>) => {
      const result = await bridge.callTool(tool.name, args);
      if (result.error) {
        return `Error: ${result.error}`;
      }
      return tool.name === 'take_screenshot' ? screenshotToolResult(result.content) : result.content;
    },
  }));
}

/**
 * Get the static tool descriptors (useful for lazy registration when
 * the extension is connected but we don't need to spawn chrome-devtools-mcp).
 */
export function getBridgeToolDescriptors(): MCPToolDescriptor[] {
  return TOOL_DESCRIPTORS;
}

/**
 * Tools that ONLY the Markus desktop embedded browser implements.
 *
 * `TOOL_DESCRIPTORS` is one shared advertisement list: the same list feeds the
 * extension bridge, the embedded host AND npx chrome-devtools-mcp
 * (`mcpManager.registerLazyScoped`), and `browser-test.ts` reads it too. So an
 * embedded-only tool IS advertised on every backend. The "not supported here"
 * answer must therefore be decided ONCE, in core (`chooseChromeDevtoolsBackend`)
 * — never by each backend's own error text (desktop / extension / npx would each
 * word it differently; three drifting strings is an R1 variant).
 */
export const EMBEDDED_ONLY_TOOLS: ReadonlySet<string> = new Set(['present_page']);

/** The single "this backend cannot do it" text for embedded-only tools. */
export function embeddedOnlyUnsupportedMessage(toolName: string): string {
  return `${toolName} is only supported by the Markus desktop app's built-in browser. `
    + 'The current browser backend (Chrome extension / npx chrome-devtools-mcp) cannot show a page in the user\'s viewer '
    + '— use take_screenshot (or describe the page) instead.';
}

export type ChromeDevtoolsBackendChoice =
  | { kind: 'embedded' }
  | { kind: 'bridge' }
  | { kind: 'npx' }
  | { kind: 'unavailable'; message: string };

/**
 * Call-time backend selection for chrome-devtools tools (single decision point).
 *
 * Order: embedded-only gate → (system-chrome: extension only) → embedded →
 * extension bridge → npx. Pure function so tests exercise the real routing
 * instead of a hand-written simulation of it.
 *
 * NOTE on the embedded-only gate: it keys on **usable**, not on advertised
 * availability. The desktop host's `available()` is a constant `true`
 * (`embedded-browser-backend.ts`), and `main.ts` installs it at boot — so with
 * the desktop app open `embeddedAvailable` is ALWAYS true, even in
 * `system-chrome` mode (`setBrowserMode` is reachable from Settings / config).
 * Checking availability alone would let `system-chrome + extension connected`
 * route `present_page` to the extension, which reports the extension's own
 * error text — the exact three-string drift this gate exists to prevent.
 */
export function chooseChromeDevtoolsBackend(
  toolName: string,
  ctx: { browserMode: 'embedded' | 'system-chrome'; embeddedAvailable: boolean; bridgeConnected: boolean },
): ChromeDevtoolsBackendChoice {
  const embeddedUsable = ctx.browserMode !== 'system-chrome' && ctx.embeddedAvailable;
  if (EMBEDDED_ONLY_TOOLS.has(toolName) && !embeddedUsable) {
    return { kind: 'unavailable', message: embeddedOnlyUnsupportedMessage(toolName) };
  }
  if (ctx.browserMode === 'system-chrome') {
    return ctx.bridgeConnected
      ? { kind: 'bridge' }
      : {
          kind: 'unavailable',
          message: `Browser backend unavailable: browser.mode is set to "system-chrome" but the Chrome extension is not connected. Open Settings → Browser Automation → switch to "内置浏览器", or install & connect the Chrome extension (tool: ${toolName}).`,
        };
  }
  if (embeddedUsable) return { kind: 'embedded' };
  if (ctx.bridgeConnected) return { kind: 'bridge' };
  return { kind: 'npx' };
}
