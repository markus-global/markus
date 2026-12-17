/**
 * `view_image(path)` — 通道 B：agent 显式把一张本地图片放进自己的上下文。
 *
 * 与通道 A（工具结果图片附件）走**同一个队列、同一个 flush 路径**：
 * `modelSeesImages()` 为真 → 入队 `pendingImageAttachments`，下一条 user 消息
 * 里以 image_url 出现；为假 → 返回 error 并指引 describe_image。
 *
 * 注册在 agent-manager 的两条建 Agent 路径上（createMultiModalTools 的调用点），
 * 用闭包拿到当前 session / 入队函数 / 视觉判定——`createMultiModalTools` 的
 * ctx 拿不到 session。
 */
import { isAbsolute } from 'node:path';
import type { AgentToolHandler } from '../agent.js';
import { toolErr, toolOk } from './result.js';
import { inspectImageFile, type ToolImageAttachment } from '../image-attachment.js';

export interface ViewImageToolDeps {
  /** 唯一判定：这一轮实际路由模型能不能看图（Agent.modelSeesImages）。 */
  modelSeesImages: () => boolean;
  /** 本回合所属 memory session（Agent.getCurrentSessionId）。 */
  getCurrentSessionId: () => string | null;
  /** 入队同一队列（Agent.enqueueImageAttachments）。 */
  enqueueImageAttachment: (sessionId: string, image: ToolImageAttachment, toolName: string) => void;
  /** provider/model 标签，用于不支持视觉时的错误文案。 */
  getRouteLabel?: () => string;
}

export function createViewImageTool(deps: ViewImageToolDeps): AgentToolHandler {
  return {
    name: 'view_image',
    description:
      'Attach a local image file to your context so you can SEE it directly (when your active model supports image input). ' +
      'Pass an absolute local path (png/jpg/jpeg/gif/webp/bmp/svg/avif, ≤ 4 MiB). ' +
      'Use this to re-view an image whose path you know (e.g. after a screenshot, after compaction dropped the inline image, or any local image file). ' +
      'The image is attached inline to your next message — do NOT call describe_image for it. ' +
      'If your model does not accept image input, this tool errors; use describe_image instead.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute local path to the image file (e.g. "/Users/you/.markus/generated/images/img-123.png").',
        },
      },
      required: ['path'],
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      const rawPath = args.path ?? args.image_path ?? args.file;
      const path = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!path) {
        return toolErr('Missing required argument "path" (absolute local path to an image file).', {
          example: { path: '/Users/you/.markus/generated/images/img-123.png' },
        });
      }
      if (!isAbsolute(path)) {
        return toolErr(`view_image requires an absolute path, got: ${path}`);
      }
      const check = inspectImageFile(path);
      if (!check.ok) {
        return toolErr(`Cannot attach image ${path}: ${check.reason}`, {
          hint: 'Fix the path/size, or use describe_image with the same path.',
        });
      }
      if (!deps.modelSeesImages()) {
        const label = deps.getRouteLabel?.() ?? 'current model';
        return toolErr(
          `当前模型 ${label} 不支持图像输入，请改用 describe_image（或 llm_switch_model 到支持视觉的模型）。`,
          { path, hint: 'describe_image 会用视觉模型把它转成文字描述。' },
        );
      }
      const sessionId = deps.getCurrentSessionId();
      if (!sessionId) {
        return toolErr('No active session — cannot attach the image to a request.');
      }
      deps.enqueueImageAttachment(sessionId, { path }, 'view_image');
      return toolOk({
        attached: true,
        path,
        note: '图片会附在你下一条消息里，你能直接看到；不要再调 describe_image。',
      });
    },
  };
}
