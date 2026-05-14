#!/usr/bin/env node
/**
 * HTTP 服务
 *
 * 职责：把 `crawl()` 暴露成 JSON Web API。
 *
 * 端点：
 *   GET  /health                             健康检查
 *   POST /crawl   body: {url, mode}          爬取并返回 JSON
 *   GET  /crawl?url=...&mode=auto            等价的 GET 形式
 *
 * 输入：
 *   { url: string, mode?: 'article' | 'feed' | 'auto' }
 *
 * 浏览器：始终通过 CDP 接管手动启动的真实 Chrome（见 fetcher.ts 头部注释）。
 * 同 hostname 的请求自动按 SAME_HOST_MAX_CONCURRENCY（默认 2）排队。
 *
 * 输出（固定结构）：
 *   {
 *     title: string,
 *     mode: 'article' | 'feed',
 *     items?: Array<{ title, summary, link, date, tag[] }>,
 *     markdown?: string
 *   }
 *
 * 启动：
 *   node dist/server.js          PORT=3000 默认
 *   PORT=8080 HOST=127.0.0.1 node dist/server.js
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";

import { crawl, type CrawlMode } from "./index";
import { closeBrowser } from "./fetcher";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface ServerConfig {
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

  if (reqUrl.pathname === "/crawl") {
    return handleCrawl(req, res, reqUrl, config);
  }

  return sendJson(res, 404, {
    error: "Not Found",
    path: reqUrl.pathname,
    hint: "可用端点: GET /health, GET|POST /crawl",
  });
}

async function handleCrawl(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  config: ServerConfig,
): Promise<void> {
  // GET 用 query string；POST 合并 body
  const params: Record<string, unknown> = Object.fromEntries(
    reqUrl.searchParams.entries(),
  );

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

  const url = typeof params.url === "string" ? params.url.trim() : "";
  if (!url) {
    return sendJson(res, 400, {
      error: "Missing required parameter: url",
      hint: 'GET /crawl?url=...   或   POST /crawl  {"url": "..."}',
    });
  }

  const mode = parseMode(params.mode);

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
    const result = await crawl({ url, mode });
    if (res.writableEnded) return; // 已被超时打断
    sendJson(res, 200, result);
  } catch (err) {
    if (res.writableEnded) return;
    const status = classifyError(err);
    sendJson(res, status, {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

function parseMode(raw: unknown): CrawlMode {
  if (raw === "article" || raw === "feed" || raw === "auto") return raw;
  return "auto";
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
  if (/Invalid url|Failed to parse URL|Invalid URL|url 为必填/i.test(msg)) {
    return 400;
  }
  if (/mode=feed 但未能识别/i.test(msg)) return 422;
  if (/HTTP [45]\d\d/.test(msg)) return 502;
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|getaddrinfo/i.test(msg)) {
    return 502;
  }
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
    process.stderr.write(`\n[crawl-serve] received ${signal}, shutting down...\n`);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeBrowser();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

// ---------------------------------------------------------------------------
// 独立运行入口
// ---------------------------------------------------------------------------

if (require.main === module) {
  const port = parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST ?? "0.0.0.0";

  const config: ServerConfig = {
    maxBodyBytes: toPositiveInt(process.env.MAX_BODY_BYTES),
    requestTimeoutMs: toPositiveInt(process.env.REQUEST_TIMEOUT_MS),
  };

  const server = createServer(config);
  server.listen(port, host, () => {
    process.stderr.write(
      `[crawl-serve] listening on http://${host}:${port}\n` +
        `  GET  /health\n` +
        `  GET|POST /crawl   { url, mode }\n`,
    );
  });
}

function toPositiveInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
