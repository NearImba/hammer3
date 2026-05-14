/**
 * HTML 抓取层：把「获取 HTML」与「提取 / 转换」解耦。
 *
 * 两种模式：
 *   - "http"   ：Node 内置 fetch，适合 SSR / 静态页（默认，零依赖）
 *   - "render" ：Playwright 启动 headless Chromium 渲染，适合 CSR / SPA
 *
 * 浏览器生命周期：
 *   - 默认 `reuseBrowser=false`（CLI 一次性场景）：每次新启停浏览器
 *   - `reuseBrowser=true`（HTTP 服务等长生命周期场景）：走 renderer.ts 单例，
 *     仅每请求新建/释放 BrowserContext，节省冷启动开销
 *
 * Playwright 作为 **optionalDependency**：未安装时调用 render 模式会抛出
 * 带操作指引的清晰错误（提示 `npx playwright install chromium`）。
 */

import { getSharedBrowser, loadChromium } from "./renderer";

export type FetchMode = "http" | "render";

export type WaitUntilEvent = "load" | "domcontentloaded" | "networkidle";

export type BlockableResource =
  | "image"
  | "font"
  | "media"
  | "stylesheet"
  | "other";

export interface FetcherOptions {
  /** 抓取模式，默认 "http"。 */
  mode?: FetchMode;
  /** 自定义 User-Agent。 */
  userAgent?: string;
  /** 额外请求头。 */
  extraHeaders?: Record<string, string>;
  /** 总超时（毫秒），默认 30000。 */
  timeoutMs?: number;

  // ---- 仅 mode === "render" 时生效 ----
  /** Playwright 的导航等待事件，默认 "networkidle"。 */
  waitUntil?: WaitUntilEvent;
  /** 等待该 CSS 选择器出现后再取 HTML（适合等列表卡片渲染完）。 */
  waitForSelector?: string;
  /** 在导航完成后再额外 sleep 多少毫秒（兜底）。 */
  waitForMs?: number;
  /** 跳过加载哪些类型的资源以加速（如 ["image","font"]）。 */
  blockResources?: BlockableResource[];
  /** 视口尺寸，默认 1280x800。 */
  viewport?: { width: number; height: number };
  /** 代理 URL，如 "http://user:pass@host:port"。 */
  proxy?: string;
  /** true 表示用有头浏览器（仅本地调试用）。默认 false。 */
  headful?: boolean;
  /**
   * 是否复用全局共享的浏览器实例（renderer.ts 提供）。
   * 长生命周期进程（HTTP 服务、批量爬取）应设为 true，节省冷启动开销。
   * CLI 一次性运行保持默认 false。
   */
  reuseBrowser?: boolean;
  /**
   * 启用 stealth 反检测增强（playwright-extra + puppeteer-extra-plugin-stealth）。
   * 适合爬 Cloudflare / 检测严格的站点。默认 false。
   *
   * 需要额外的 optionalDependency；缺失时会抛出带操作指引的错误。
   */
  stealth?: boolean;
}

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const DEFAULT_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const DEFAULT_ACCEPT_LANG = "zh-CN,zh;q=0.9,en;q=0.8";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 拉取指定 URL 的最终 HTML。
 *
 * @param url  目标 URL。
 * @param opts 抓取选项。
 */
export async function fetchHtml(
  url: string,
  opts: FetcherOptions = {},
): Promise<string> {
  if (opts.mode === "render") {
    return fetchHtmlByRender(url, opts);
  }
  return fetchHtmlByHttp(url, opts);
}

// ---------------------------------------------------------------------------
// http 模式
// ---------------------------------------------------------------------------

async function fetchHtmlByHttp(
  url: string,
  opts: FetcherOptions,
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "user-agent": opts.userAgent ?? DEFAULT_UA,
        accept: DEFAULT_ACCEPT,
        "accept-language": DEFAULT_ACCEPT_LANG,
        ...(opts.extraHeaders ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`);
    }
    return await res.text();
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`[fetcher] http 超时 (${timeoutMs}ms): ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// render 模式（Playwright）
// ---------------------------------------------------------------------------

async function fetchHtmlByRender(
  url: string,
  opts: FetcherOptions,
): Promise<string> {
  // 浏览器获取：复用模式走单例，一次性模式临时启动一个
  const reuse = !!opts.reuseBrowser;
  let browser;
  let ownsBrowser = false;
  if (reuse) {
    browser = await getSharedBrowser({
      proxy: opts.proxy,
      headful: opts.headful,
      stealth: opts.stealth,
    });
  } else {
    const chromium = await loadChromium(!!opts.stealth);
    const launchOpts: Parameters<typeof chromium.launch>[0] = {
      headless: !opts.headful,
    };
    if (opts.proxy) {
      launchOpts.proxy = { server: opts.proxy };
    }
    try {
      browser = await chromium.launch(launchOpts);
      ownsBrowser = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /Executable doesn't exist|Please run the following command|browserType\.launch/i.test(
          msg,
        )
      ) {
        throw new Error(
          "[fetcher] 未检测到 Chromium，请先运行：\n" +
            "  npx playwright install chromium",
        );
      }
      throw err;
    }
  }

  // 每次请求独立 context，确保 cookies / storage 隔离
  const context = await browser.newContext({
    userAgent: opts.userAgent ?? DEFAULT_UA,
    viewport: opts.viewport ?? DEFAULT_VIEWPORT,
    extraHTTPHeaders: opts.extraHeaders,
    locale: "zh-CN",
  });

  try {
    const page = await context.newPage();

    // 资源拦截：阻止图片/字体/媒体等以加速
    if (opts.blockResources && opts.blockResources.length > 0) {
      const blocked = new Set<string>(opts.blockResources);
      await page.route("**/*", (route) => {
        const type = route.request().resourceType();
        if (blocked.has(type)) {
          return route.abort();
        }
        return route.continue();
      });
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    await page.goto(url, {
      waitUntil: opts.waitUntil ?? "networkidle",
      timeout: timeoutMs,
    });

    if (opts.waitForSelector) {
      await page.waitForSelector(opts.waitForSelector, { timeout: timeoutMs });
    }
    if (opts.waitForMs && opts.waitForMs > 0) {
      await page.waitForTimeout(opts.waitForMs);
    }

    return await page.content();
  } finally {
    await context.close().catch(() => {
      /* 释放 context；失败也不阻塞响应 */
    });
    if (ownsBrowser) {
      await browser.close().catch(() => {
        /* 一次性模式收尾关闭浏览器 */
      });
    }
  }
}

// Playwright / playwright-extra 的动态加载与错误提示集中在 renderer.ts 中。
