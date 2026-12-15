/**
 * feishu-client.ts — 飞书 WebSocket 客户端
 *
 * 基于 @larksuiteoapi/node-sdk 的 Client + WSClient + EventDispatcher 封装。
 * 负责 WebSocket 长连接管理、入站消息去重、附件下载和普通卡片回复。
 *
 * 参考：openclaw-lark 项目的 lark-client.ts 和 monitor.ts
 */

import * as Lark from "@larksuiteoapi/node-sdk";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { STATE } from "../../core/config.ts";
import type { FeishuConfig } from "./types.ts";
import type { ConnectionStatus } from "../../im/handler.ts";
import type { FeishuCardEvent, FeishuCardResponse } from "./cards.ts";

// ─── 日志 ─────────────────────────────────────────────

function _warn(...args: unknown[]): void {
  console.warn("[FeishuClient]", ...args);
}

// ─── 常量 ─────────────────────────────────────────────

/** 消息去重 TTL（12 小时） */
const DEDUP_TTL_MS = 12 * 60 * 60 * 1000;
/** 去重最大条目 */
const DEDUP_MAX_ENTRIES = 5000;
/** 去重定期清理间隔（5 分钟） */
const DEDUP_SWEEP_INTERVAL = 5 * 60 * 1000;
/** 消息过期判定（30 小时） */
const MESSAGE_EXPIRY_MS = 30 * 60 * 60 * 1000;
const MESSAGE_WRITE_TIMEOUT_MS = 10_000;
/** 媒体文件临时目录 */
const MEDIA_TEMP_DIR = join(STATE, "feishu-media");
// ─── 飞书事件类型 ───────────────────────────────────────

/** SDK 传入的 im.message.receive_v1 事件数据结构 */
interface FeishuMessageEvent {
  sender: {
    sender_id: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
    sender_type?: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    create_time?: string;
    update_time?: string;
    chat_id: string;
    thread_id?: string;
    chat_type: "p2p" | "group";
    message_type: string;
    content: string; // JSON 字符串
    user_agent?: string;
  };
}

// ─── 导出类型 ──────────────────────────────────────────

/** 入站消息中可能携带的资源描述 */
export interface InboundResource {
  type: "image" | "file" | "audio" | "video";
  fileKey: string;
  fileName?: string;
}

// ─── FeishuClient 类 ───────────────────────────────────

export class FeishuClient {
  private client: Lark.Client;
  private wsClient: Lark.WSClient | null = null;
  private status: ConnectionStatus = "disconnected";

  // 消息去重
  private dedupMap: Map<string, number> = new Map();
  private dedupSweepTimer: ReturnType<typeof setInterval> | null = null;

  // 回调 — 扩展为包含资源列表
  private onMessageCallback:
    | ((
        chatId: string,
        msgId: string,
        text: string,
        chatType: "p2p" | "group",
        resources: InboundResource[],
        sender: string,
        parentId?: string,
        messageTime?: number,
      ) => void)
    | null = null;
  private onStatusChangeCallback: ((status: ConnectionStatus) => void) | null = null;
  private onCardAction?: (event: FeishuCardEvent) => FeishuCardResponse | undefined;

  private readonly config: FeishuConfig;

  constructor(config: FeishuConfig) {
    this.config = config;
    const domain = config.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
    const http: Lark.HttpInstance = Object.create(Lark.defaultHttpInstance);
    // The SDK's Axios interceptor unwraps the response body for both methods.
    http.post = (url, data, options) => Lark.defaultHttpInstance.post<unknown, any>(url, data, {
      ...options, signal: AbortSignal.timeout(MESSAGE_WRITE_TIMEOUT_MS),
    });
    http.request = options => Lark.defaultHttpInstance.request<unknown, any>({
      ...options,
      signal: options.method === "POST" || options.method === "PATCH" ? AbortSignal.timeout(MESSAGE_WRITE_TIMEOUT_MS) : undefined,
    });

    this.client = new Lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      appType: Lark.AppType.SelfBuild,
      domain,
      httpInstance: http,
    });

    // 确保临时目录存在
    if (!existsSync(MEDIA_TEMP_DIR)) {
      mkdirSync(MEDIA_TEMP_DIR, { recursive: true });
    }
  }

  // ─── 公开 API ───────────────────────────────────────

  /** 连接飞书 WebSocket 长连接 */
  async connect(): Promise<void> {
    if (this.status === "connected" || this.status === "connecting") {
      return;
    }

    this.setStatus("connecting");

    try {
      const dispatcher = new Lark.EventDispatcher({
        encryptKey: this.config.encryptKey ?? "",
        verificationToken: this.config.verificationToken ?? "",
      });

      dispatcher.register({
        "im.message.receive_v1": (data: any) => {
          this.handleInboundMessage(data);
        },
        "card.action.trigger": (data: FeishuCardEvent) => this.onCardAction?.(data),
        "im.message.message_read_v1": async () => {},
        "im.message.reaction.created_v1": async () => {},
        "im.message.reaction.deleted_v1": async () => {},
        "im.chat.member.bot.added_v1": async () => {},
        "im.chat.member.bot.deleted_v1": async () => {},
        "im.chat.access_event.bot_p2p_chat_entered_v1": async () => {},
      });

      if (this.wsClient) {
        try {
          (this.wsClient as any).close({ force: true });
        } catch { /* ignore */ }
      }

      const domain = this.config.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
      this.wsClient = new Lark.WSClient({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
        domain,
        loggerLevel: Lark.LoggerLevel.info,
        autoReconnect: true,
        handshakeTimeoutMs: 15000,
        wsConfig: {
          pingTimeout: 30,
        },
        onReady: () => {
          this.setStatus("connected");
        },
        onReconnecting: () => {
          _warn("WSClient: connection lost, reconnecting...");
          this.setStatus("connecting");
        },
        onReconnected: () => {
          this.setStatus("connected");
        },
        onError: (err: Error) => {
          _warn("WSClient: terminal error:", err.message);
          this.setStatus("error");
        },
      });

      this.patchCardEvents();
      this.startDedupSweep();

      await this.wsClient.start({ eventDispatcher: dispatcher });

      // start() may return while the SDK is still retrying. Only its ready callbacks confirm the connection.
    } catch (err) {
      _warn("Connect failed:", err);
      this.setStatus("error");
      throw err;
    }
  }

  /** 断开连接 */
  disconnect(): void {

    if (this.wsClient) {
      try {
        (this.wsClient as any).close({ force: true });
      } catch { /* ignore */ }
      this.wsClient = null;
    }

    if (this.dedupSweepTimer) {
      clearInterval(this.dedupSweepTimer);
      this.dedupSweepTimer = null;
    }

    this.setStatus("disconnected");
  }

  // ─── 消息发送 ──────────────────────────────────────────

  /** 发送文本消息到飞书（回复模式优先，使用 interactive 卡片格式） */
  async sendMessage(chatId: string, text: string, replyToMsgId?: string): Promise<string | undefined> {
    return this.sendCard(chatId, FeishuClient.buildTextCard(text), replyToMsgId);
  }

  async sendCard(chatId: string, card: Record<string, unknown>, replyToMsgId?: string): Promise<string | undefined> {
    const content = JSON.stringify(card);

    try {
      const response = replyToMsgId
        ? await this.client.im.message.reply({
          path: { message_id: replyToMsgId },
          data: { content, msg_type: "interactive" },
        })
        : await this.client.im.message.create({
          params: { receive_id_type: "chat_id" },
          data: { receive_id: chatId, content, msg_type: "interactive" },
        });
      return response.data?.message_id;
    } catch (err: any) {
      if (replyToMsgId && (err?.code === 230011 || err?.code === 231003)) {
        _warn("Reply failed (message withdrawn), falling back to create");
        const response = await this.client.im.message.create({
          params: { receive_id_type: "chat_id" },
          data: { receive_id: chatId, content, msg_type: "interactive" },
        });
        return response.data?.message_id;
      } else {
        throw err;
      }
    }
  }

  async updateMessage(messageId: string, text: string): Promise<void> {
    return this.updateCard(messageId, FeishuClient.buildTextCard(text));
  }

  async updateCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    const response = await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (response.code !== 0) throw new Error(`飞书更新消息失败（code=${response.code}）`);
  }

  /** 下载消息中的资源（图片/文件）到本地临时目录 */
  async downloadResource(
    messageId: string,
    fileKey: string,
    resourceType: string,
    fileName?: string,
  ): Promise<string | null> {
    try {
      const resp = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: resourceType as any },
      });

      if (!resp) return null;

      // SDK 返回 { writeFile, getReadableStream, headers }
      // 生成文件名
      const ext = resourceType === "image" ? ".png" : resourceType === "audio" ? ".ogg" : "";
      const safeName = (fileName && fileName.length > 0)
        ? fileName.replace(/[^a-zA-Z0-9._-]/g, "_")
        : `${fileKey}${ext}`;
      const localPath = join(MEDIA_TEMP_DIR, `${randomUUID()}-${safeName.slice(-120)}`);

      // 优先使用 writeFile()（SDK 原生写入磁盘）
      if (typeof resp.writeFile === "function") {
        await resp.writeFile(localPath);
        return localPath;
      }

      // 回退：使用 getReadableStream() 手动收集
      if (typeof resp.getReadableStream === "function") {
        const stream = resp.getReadableStream();
        const chunks: Buffer[] = [];
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          chunks.push(Buffer.from(chunk));
        }
        const buffer = Buffer.concat(chunks);
        writeFileSync(localPath, buffer);
        return localPath;
      }

      _warn("No writeFile or getReadableStream on response");
      return null;
    } catch (err) {
      _warn("Download resource failed:", err);
      return null;
    }
  }

  // ─── 回调注册 ──────────────────────────────────────────

  setOnMessage(
    cb: (
      chatId: string,
      msgId: string,
      text: string,
      chatType: "p2p" | "group",
      resources: InboundResource[],
      sender: string,
      parentId?: string,
      messageTime?: number,
    ) => void,
  ): void {
    this.onMessageCallback = cb;
  }

  setOnStatusChange(cb: (status: ConnectionStatus) => void): void {
    this.onStatusChangeCallback = cb;
  }

  setOnCardAction(cb: (event: FeishuCardEvent) => FeishuCardResponse | undefined): void {
    this.onCardAction = cb;
  }

  // ─── 内部方法 ───────────────────────────────────────

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    this.onStatusChangeCallback?.(status);
  }

  /** 处理入站消息事件 */
  private handleInboundMessage(data: FeishuMessageEvent): void {
    try {
      const msg = data.message;
      const sender = data.sender;

      if (msg.create_time && this.isMessageExpired(msg.create_time)) return;
      if (!this.tryRecordDedup(msg.message_id)) return;

      const senderType = sender.sender_type;
      if (senderType === "bot" || senderType === "app") return;

      const chatId = msg.chat_id;
      const chatType = msg.chat_type;
      const messageId = msg.message_id;

      // 解析消息内容和资源
      const { text, resources } = this.parseContentWithResources(msg.content, msg.message_type);

      if (!text && resources.length === 0) return;

      this.onMessageCallback?.(chatId, messageId, text ?? "", chatType, resources, sender.sender_id?.open_id ?? "", msg.parent_id,
        msg.create_time ? Number(msg.create_time) : undefined);
    } catch (err) {
      _warn("Error handling inbound message:", err);
    }
  }

  // ─── 内容解析 ─────────────────────────────────────────

  /**
   * 解析消息内容和资源列表。
   * 媒体类型的消息会返回占位文本 + 资源描述，由 index.ts 决定是否下载。
   */
  private parseContentWithResources(
    rawContent: string,
    messageType: string,
  ): { text: string; resources: InboundResource[] } {
    let parsed: any;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      return { text: rawContent, resources: [] };
    }

    let text = "";
    const resources: InboundResource[] = [];

    switch (messageType) {
      case "text":
        text = parsed?.text ?? "";
        break;

      case "post": {
        const locale = parsed?.zh_cn ?? parsed?.en_us ?? parsed?.ja_jp;
        const trimTitle = (value: unknown) => typeof value === "string" ? value.trim() : "";
        const title = trimTitle(locale?.title) || trimTitle(parsed?.title);
        const addFile = (file: any) => {
          if (typeof file?.file_key !== "string" || file.is_folder) return;
          if (!resources.some(resource => resource.type === "file" && resource.fileKey === file.file_key))
            resources.push({ type: "file", fileKey: file.file_key, fileName: file.file_name });
        };
        // Desktop posts carry attachments alongside content/content_v2, including attachment-only posts.
        for (const files of [locale?.files, parsed?.files]) if (Array.isArray(files)) for (const file of files) addFile(file);
        // 飞书也会把 post 正文直接放在顶层，同一正文可能同时出现在两个字段。
        for (const content of [locale?.content, locale?.content_v2, parsed?.content, parsed?.content_v2]) {
          if (!Array.isArray(content)) continue;
          const rows: string[] = [];
          for (const row of content) {
            if (!Array.isArray(row)) continue;
            const parts: string[] = [];
            for (const elem of row) {
              if (["text", "a", "md"].includes(elem?.tag) && typeof elem.text === "string") parts.push(elem.text);
              else if (elem?.tag === "at") parts.push(elem.user_id ?? "");
              else if (elem?.tag === "file") addFile(elem);
              else if (elem?.tag === "img") {
                parts.push("[图片]");
                if (elem.image_key) resources.push({ type: "image", fileKey: elem.image_key });
              }
            }
            rows.push(parts.join(""));
          }
          const body = rows.join("\n").trim();
          if (body) return { text: [title, body].filter(Boolean).join("\n"), resources };
        }
        return { text: title, resources };
      }

      case "image":
        text = "[图片]";
        if (parsed?.image_key) {
          resources.push({ type: "image", fileKey: parsed.image_key });
        }
        break;

      case "file":
        text = `[文件: ${parsed?.file_name ?? "unknown"}]`;
        if (parsed?.file_key) {
          resources.push({
            type: "file",
            fileKey: parsed.file_key,
            fileName: parsed?.file_name,
          });
        }
        break;

      case "audio":
        text = "[语音消息]";
        if (parsed?.file_key) {
          resources.push({ type: "audio", fileKey: parsed.file_key });
        }
        break;

      case "video":
        text = "[视频]";
        if (parsed?.file_key) {
          resources.push({ type: "video", fileKey: parsed.file_key, fileName: parsed?.file_name });
        }
        break;

      case "sticker":
        text = "[表情]";
        break;

      case "interactive":
        text = "[卡片消息]";
        break;

      case "share_chat":
        text = "[群分享]";
        break;

      case "merge_forward":
        text = "[合并转发消息]";
        break;

      default:
        text = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    }

    // 移除 @Bot mention 占位符
    return { text: text.replace(/(?:^|\s)@_user_\d+(?=\s|$)/g, " ").trim(), resources };
  }

  // ─── 交互卡片构建 ──────────────────────────────────────

  /** v2 卡片外壳 */
  private static v2Card(elements: Record<string, unknown>[]): Record<string, unknown> {
    return {
      schema: "2.0",
      body: { elements },
    };
  }

  /** 截断过长文本 */
  private static safeText(text: string, limit = 3500): string {
    return text.length > limit ? text.substring(0, limit) + "\n..." : text;
  }

  /** 构建纯文本卡片（用于普通消息回复，支持完整 Markdown） */
  static buildTextCard(text: string): Record<string, unknown> {
    return FeishuClient.v2Card([
      { tag: "markdown", content: FeishuClient.safeText(text) },
    ]);
  }

  // ─── Card Event Patch ─────────────────────────────────

  private patchCardEvents(): void {
    if (!this.wsClient) return;
    const wsClientAny = this.wsClient as any;
    const origHandleEventData = wsClientAny.handleEventData?.bind(wsClientAny);
    if (!origHandleEventData) return;

    wsClientAny.handleEventData = (data: any) => {
      const msgType = data?.headers?.find?.((h: any) => h?.key === "type")?.value;
      if (msgType === "card") {
        const patchedData = {
          ...data,
          headers: data.headers.map((h: any) =>
            h.key === "type" ? { ...h, value: "event" } : h,
          ),
        };
        return origHandleEventData(patchedData);
      }
      return origHandleEventData(data);
    };
  }

  // ─── 去重 ───────────────────────────────────────────

  private tryRecordDedup(msgId: string): boolean {
    const now = Date.now();
    const existing = this.dedupMap.get(msgId);
    if (existing !== undefined) {
      if (now - existing < DEDUP_TTL_MS) return false;
      this.dedupMap.delete(msgId);
    }

    if (this.dedupMap.size >= DEDUP_MAX_ENTRIES) {
      const firstKey = this.dedupMap.keys().next().value;
      if (firstKey !== undefined) this.dedupMap.delete(firstKey);
    }

    this.dedupMap.set(msgId, now);
    return true;
  }

  private startDedupSweep(): void {
    if (this.dedupSweepTimer) clearInterval(this.dedupSweepTimer);
    this.dedupSweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, ts] of this.dedupMap) {
        if (now - ts >= DEDUP_TTL_MS) {
          this.dedupMap.delete(key);
        } else {
          break;
        }
      }
    }, DEDUP_SWEEP_INTERVAL);
    if (this.dedupSweepTimer.unref) this.dedupSweepTimer.unref();
  }

  private isMessageExpired(createTimeStr: string): boolean {
    const createTime = parseInt(createTimeStr, 10);
    if (isNaN(createTime)) return false;
    return Date.now() - createTime > MESSAGE_EXPIRY_MS;
  }
}
