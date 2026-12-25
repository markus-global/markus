import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpResultToToolResult } from '../src/tools/mcp-result.js';

/** Minimal 1x1 PNG. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let imageDir: string;

beforeEach(() => {
  imageDir = mkdtempSync(join(tmpdir(), 'markus-mcp-result-'));
});

afterEach(() => {
  rmSync(imageDir, { recursive: true, force: true });
});

describe('mcpResultToToolResult', () => {
  it('joins every text block in order (not only content[0])', () => {
    const result = mcpResultToToolResult({
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
        { type: 'text', text: 'third' },
      ],
    });
    expect(result).toBe('first\nsecond\nthird');
  });

  it('persists MCP image blocks to temp files and returns { content, images }', () => {
    const base64 = PNG_1X1.toString('base64');
    const result = mcpResultToToolResult(
      {
        content: [
          { type: 'text', text: 'took a screenshot' },
          { type: 'image', data: base64, mimeType: 'image/png' },
        ],
      },
      { toolName: 'cua__cua_run_code', imageDir },
    );

    expect(typeof result).toBe('object');
    if (typeof result === 'string') throw new Error('expected structured result');
    expect(result.content).toBe('took a screenshot');
    expect(result.content).not.toContain(base64);
    expect(result.images).toHaveLength(1);
    const file = result.images![0]!.path;
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file)).toEqual(PNG_1X1);
    expect(file.endsWith('.png')).toBe(true);
    expect(result.images![0]!.label).toContain('cua__cua_run_code');
  });

  it('keeps text and the image attachment when there are several images', () => {
    const result = mcpResultToToolResult({
      content: [
        { type: 'image', data: PNG_1X1.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: 'between' },
        { type: 'image', data: PNG_1X1.toString('base64'), mimeType: 'image/jpeg' },
      ],
    }, { imageDir });
    expect(typeof result).toBe('object');
    if (typeof result === 'string') throw new Error('expected structured result');
    expect(result.content).toBe('between');
    expect(result.images).toHaveLength(2);
    expect(result.images![0]!.path.endsWith('.png')).toBe(true);
    expect(result.images![1]!.path.endsWith('.jpg')).toBe(true);
  });

  it('does not inline an oversized image and leaves only a textual placeholder', () => {
    const base64 = PNG_1X1.toString('base64');
    const result = mcpResultToToolResult(
      { content: [{ type: 'image', data: base64, mimeType: 'image/png' }] },
      { imageDir, maxImageBytes: 10 },
    );
    expect(typeof result).toBe('string');
    expect(result as string).toContain('omitted');
    expect(result as string).toContain('inline limit');
    expect(result as string).not.toContain(base64);
  });

  it('surfaces resource text and names unsupported blocks', () => {
    const result = mcpResultToToolResult({
      content: [
        { type: 'resource', resource: { uri: 'file:///a.txt', text: 'resource body' } },
        { type: 'audio', data: 'AA==', mimeType: 'audio/wav' },
      ],
    });
    expect(result).toBe('resource body\n[MCP audio content omitted]');
  });

  it('preserves the legacy JSON fallback for opaque results', () => {
    const opaque = { content: [{ type: 'image' }] };
    const result = mcpResultToToolResult(opaque);
    expect(JSON.parse(result as string)).toEqual(opaque);
  });

  it('accepts a data: URL inside an image block', () => {
    const result = mcpResultToToolResult({
      content: [{
        type: 'image',
        data: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
      }],
    }, { imageDir });
    expect(typeof result).toBe('object');
    if (typeof result === 'string') throw new Error('expected structured result');
    expect(result.images).toHaveLength(1);
  });

  // 飞书 MCP -32602 三段式漏一段时，服务器把整坨 zod issue JSON 塞进一行文本。
  // 网关侧必须精简成「一行指明缺什么/该传什么」，而不是吐大坨 schema。
  it('condenses a -32602 validation error (zod issues JSON) into one line', () => {
    const issues = [
      { expected: 'string', code: 'invalid_type', path: ['path', 'table_id'], message: 'Invalid input: expected string, received undefined' },
    ];
    const raw = `MCP error -32602: Input validation error: Invalid arguments for tool bitable_v1_appTableField_list: ${JSON.stringify(issues, null, 2)}`;
    const result = mcpResultToToolResult({ isError: true, content: [{ type: 'text', text: raw }] });
    expect(result).toBe(
      'MCP error -32602: Input validation error: Invalid arguments for tool bitable_v1_appTableField_list — path.table_id: Invalid input: expected string, received undefined',
    );
    expect(String(result).length).toBeLessThan(200);
  });

  it('condenses every issue of a multi-issue -32602 error on one line', () => {
    const issues = [
      { path: ['path', 'table_id'], message: 'Invalid input: expected string, received undefined' },
      { path: ['data', 'records'], expected: 'array', received: null },
    ];
    const raw = `MCP error -32602: Invalid arguments for tool X: ${JSON.stringify(issues)}`;
    const result = mcpResultToToolResult({ isError: true, content: [{ type: 'text', text: raw }] });
    expect(result).toBe(
      'MCP error -32602: Invalid arguments for tool X — path.table_id: Invalid input: expected string, received undefined; data.records: expected array, received null',
    );
  });

  it('leaves a -32602 error untouched when the trailing payload is not an issue array', () => {
    const raw = 'MCP error -32602: Something went wrong: not-json';
    expect(mcpResultToToolResult({ content: [{ type: 'text', text: raw }] })).toBe(raw);
  });
});
