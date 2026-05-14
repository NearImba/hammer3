#!/usr/bin/env node
/**
 * HTTP 服务器：把 html2md 暴露成一个 Web API。
 *
 * 端点：
 *   GET  /health                                          健康检查
 *   GET  /extract?url=...&mode=auto&render=true&...       URL → Markdown
 *   POST /extract  body: JSON {url, mode, render, ...}    URL → Markdown（参数多时更清晰）
 *
 * 默认输出 `text/markdown`；加 `?format=json` 或 `Accept: application/json`
 * 时返回完整的 ExtractedArticle JSON（含 title/byline/feed 等元数据）。
 *
 * 浏览器：所有请求共享同一个 Chromium 进程（renderer.ts 单例），
 * 每请求只创建/释放独立的 BrowserContext，节省冷启动开销。
 *
 * 进程退出（SIGINT / SIGTERM）时会优雅关闭浏览器与 server。
 *
 * 既可以独立运行：
 *   node dist/server.js                       PORT=3000 默认
 *   PORT=8080 HOST=127.0.0.1 node dist/server.js
 *
 * 也可以作为 library 嵌入：
 *   import { createServer } from "html-to-markdown/server";
 *   createServer({ allowHosts: ["juejin.cn"] }).listen(3000);
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";

import { extract, type WebToMarkdownOptions } from "./index";
import {
  fetchHtml,
  type BlockableResource,
  type FetcherOptions,
  type WaitUntilEvent,
} from "./fetcher";
import { closeSharedBrowser } from "./renderer";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface ServerConfig {
  /** 默认是否走 render 模式（每个请求可用 ?render=false 覆盖）。默认 false。 */
  defaultRender?: boolean;
  /** 默认是否启用 stealth（每个请求可用 ?stealth=false 覆盖）。默认 false。 */
  defaultStealth?: boolean;
  /** 默认抓取超时（毫秒），默认 30000。 */
  defaultTimeoutMs?: number;
  /** 主机白名单（含子域）。设置后会拒绝其它 host。例：["juejin.cn", "github.com"]。 */
  allowHosts?: string[];
  /** POST body 最大字节，默认 1MB。 */
  maxBodyBytes?: number;
  /** 单个请求处理总时长上限（毫秒），超过则 504。默认 60000。 */
  requestTimeoutMs?: number;
}

const DEFAULT_MAX_BODY = 1_048_576;
const DEFAULT_REQUEST_TIMEOUT = 60_000;

// ---------------------------------------------------------------------------
// 公共入口
// ---------------------------------------------------------------------------

/**
 * 创建一个 HTTP server 实例（未 listen）。
 * 调用方负责 server.listen(port, host)；服务进程退出时本模块会自动关闭浏览器。
 */
export function createServer(config: ServerConfig = {}): Server {
  const server = createHttpServer((req, res) => {
    handle(req, res, config).catch((err) => sendError(res, 500, err));
  });

  installShutdownHook(server);
  return server;
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  config: ServerConfig,
): Promise<void> {
  const reqUrl = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "OPTIONS") {
    return sendCorsPreflight(res);
  }

  if (reqUrl.pathname === "/health" || reqUrl.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  if (reqUrl.pathname === "/extract") {
    return handleExtract(req, res, reqUrl, config);
  }

  return sendJson(res, 404, {
    error: "Not Found",
    path: reqUrl.pathname,
    hint: "可用端点: GET /health, GET|POST /extract",
  });
}

async function handleExtract(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  config: ServerConfig,
): Promise<void> {
  const startedAt = Date.now();

  // GET 用 query string；POST 合并 body
  const params: Record<string, unknown> = Object.fromEntries(
    reqUrl.searchParams.entries(),
  );
  // 多值参数（如 block）转数组
  const blockMulti = reqUrl.searchParams.getAll("block");
  if (blockMulti.length > 0) params.block = blockMulti;

  if (req.method === "POST") {
    const raw = await readBody(req, config.maxBodyBytes ?? DEFAULT_MAX_BODY);
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(params, parsed);
        }
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON body" });
      }
    }
  }

  const target = typeof params.url === "string" ? params.url.trim() : "";
  if (!target) {
    return sendJson(res, 400, {
      error: "Missing required parameter: url",
      hint: "GET /extract?url=...   或   POST /extract  {\"url\": \"...\"}",
    });
  }

  // 安全：白名单
  if (config.allowHosts && config.allowHosts.length > 0) {
    let host: string;
    try {
      host = new URL(target).hostname.toLowerCase();
    } catch {
      return sendJson(res, 400, { error: "Invalid url" });
    }
    const allowed = config.allowHosts.some((h) => {
      const lh = h.toLowerCase();
      return host === lh || host.endsWith("." + lh);
    });
    if (!allowed) {
      return sendJson(res, 403, {
        error: "Host not allowed",
        host,
        allowHosts: config.allowHosts,
      });
    }
  }

  // 解析抓取参数
  // stealth 隐含 render（无头浏览器是 stealth 的载体）
  const stealth = parseBool(params.stealth) ?? config.defaultStealth ?? false;
  const renderFlag =
    stealth || parseRenderFlag(params.render, config.defaultRender);
  const fetcherOpts: FetcherOptions = {
    mode: renderFlag ? "render" : "http",
    stealth,
    timeoutMs: toPositiveInt(params.timeout) ?? config.defaultTimeoutMs,
    waitUntil: parseWaitUntil(params.waitUntil),
    waitForSelector: typeof params.waitFor === "string" ? params.waitFor : undefined,
    waitForMs: toPositiveInt(params.waitMs),
    blockResources: parseBlockResources(params.block),
    userAgent: typeof params.userAgent === "string" ? params.userAgent : undefined,
    proxy: typeof params.proxy === "string" ? params.proxy : undefined,
    viewport: parseViewport(params.viewport),
    reuseBrowser: true,
  };

  // 解析提取参数
  const extractOpts: WebToMarkdownOptions = {
    mode: parseExtractMode(params.mode) ?? "auto",
    listOutput: parseListOutput(params.listOutput),
    listMinItems: toPositiveInt(params.listMinItems),
    includeTitle: parseBool(params.includeTitle) ?? true,
    includeSource: parseBool(params.includeSource) ?? false,
    normalizeCjkPunctuation: parseBool(params.normalizeCjkPunctuation),
  };

  // 单请求总超时
  const requestTimeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT;
  const timeoutHandle = setTimeout(() => {
    if (!res.writableEnded) {
      sendJson(res, 504, {
        error: "Request timeout",
        timeoutMs: requestTimeout,
      });
    }
  }, requestTimeout);
  timeoutHandle.unref();

  try {
    const html = await fetchHtml(target, fetcherOpts);
    const result = extract(html, target, extractOpts);

    if (res.writableEnded) return; // 已被超时打断

    const wantJson =
      params.format === "json" ||
      (req.headers.accept ?? "").toLowerCase().includes("application/json");

    if (wantJson) {
      sendJson(res, 200, {
        ...result,
        elapsedMs: Date.now() - startedAt,
      });
    } else {
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "x-html2md-mode": result.mode,
        "x-html2md-elapsed-ms": String(Date.now() - startedAt),
        ...corsHeaders(),
      });
      res.end(result.markdown);
    }
  } catch (err) {
    if (res.writableEnded) return;
    const status = classifyError(err);
    sendJson(res, status, {
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - startedAt,
    });
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

function parseRenderFlag(
  raw: unknown,
  fallback: boolean | undefined,
): boolean {
  const b = parseBool(raw);
  if (b !== undefined) return b;
  return fallback ?? false;
}

function parseBool(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "boolean") return raw;
  const s = String(raw).toLowerCase().trim();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return undefined;
}

function toPositiveInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseWaitUntil(raw: unknown): WaitUntilEvent | undefined {
  if (raw === "load" || raw === "domcontentloaded" || raw === "networkidle") {
    return raw;
  }
  return undefined;
}

function parseBlockResources(raw: unknown): BlockableResource[] | undefined {
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const out: BlockableResource[] = [];
  for (const item of list) {
    const v = String(item).trim().toLowerCase();
    if (
      v === "image" ||
      v === "font" ||
      v === "media" ||
      v === "stylesheet" ||
      v === "other"
    ) {
      out.push(v);
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseViewport(
  raw: unknown,
): { width: number; height: number } | undefined {
  if (!raw) return undefined;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const w = toPositiveInt(o.width);
    const h = toPositiveInt(o.height);
    return w && h ? { width: w, height: h } : undefined;
  }
  const m = String(raw).match(/^(\d+)x(\d+)$/i);
  return m ? { width: parseInt(m[1], 10), height: parseInt(m[2], 10) } : undefined;
}

function parseExtractMode(
  raw: unknown,
): WebToMarkdownOptions["mode"] | undefined {
  if (raw === "auto" || raw === "article" || raw === "list") return raw;
  return undefined;
}

function parseListOutput(
  raw: unknown,
): WebToMarkdownOptions["listOutput"] | undefined {
  if (raw === "simple" || raw === "table" || raw === "card" || raw === "json") {
    return raw;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, accept",
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...corsHeaders(),
  });
  res.end(JSON.stringify(body));
}

function sendCorsPreflight(res: ServerResponse): void {
  res.writeHead(204, corsHeaders());
  res.end();
}

function sendError(res: ServerResponse, status: number, err: unknown): void {
  if (res.writableEnded) return;
  const msg = err instanceof Error ? err.message : String(err);
  sendJson(res, status, { error: msg });
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error(`Request body too large (max ${max} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function classifyError(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) return 504;
  if (/Invalid url|不能解析|Failed to parse URL|Invalid URL/i.test(msg))
    return 400;
  if (/baseUrl 为必填|必须是/.test(msg)) return 400;
  if (/HTTP [45]\d\d/.test(msg)) return 502;
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|getaddrinfo/i.test(msg))
    return 502;
  if (/Chromium|playwright/i.test(msg)) return 503;
  return 500;
}

// ---------------------------------------------------------------------------
// 优雅关闭
// ---------------------------------------------------------------------------

let shutdownInstalled = false;

function installShutdownHook(server: Server): void {
  if (shutdownInstalled) return;
  shutdownInstalled = true;

  const shutdown = async (signal: string): Promise<void> => {
    process.stderr.write(`\n[html2md-serve] received ${signal}, shutting down...\n`);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeSharedBrowser();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

// ---------------------------------------------------------------------------
// 独立运行入口（用作 bin）
// ---------------------------------------------------------------------------

if (require.main === module) {
  const port = parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST ?? "0.0.0.0";

  const config: ServerConfig = {
    defaultRender: parseBool(process.env.DEFAULT_RENDER) ?? false,
    defaultStealth: parseBool(process.env.DEFAULT_STEALTH) ?? false,
    defaultTimeoutMs: toPositiveInt(process.env.DEFAULT_TIMEOUT_MS),
    allowHosts: process.env.ALLOW_HOSTS
      ? process.env.ALLOW_HOSTS.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    maxBodyBytes: toPositiveInt(process.env.MAX_BODY_BYTES),
    requestTimeoutMs: toPositiveInt(process.env.REQUEST_TIMEOUT_MS),
  };

  const server = createServer(config);
  server.listen(port, host, () => {
    process.stderr.write(
      `[html2md-serve] listening on http://${host}:${port}\n` +
        `  GET /health\n` +
        `  GET /extract?url=...   (also accepts POST JSON)\n` +
        (config.allowHosts
          ? `  allowHosts: ${config.allowHosts.join(", ")}\n`
          : "") +
        (config.defaultRender ? `  defaultRender: true\n` : "") +
        (config.defaultStealth ? `  defaultStealth: true\n` : ""),
    );
  });
}
