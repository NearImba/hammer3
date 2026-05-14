/**
 * HTML 抓取层
 *
 * 唯一职责：用 Playwright（统一启用 stealth）拉取目标页面渲染后的 HTML。
 *
 * - 通过 `playwright-extra` + `puppeteer-extra-plugin-stealth` 实现反检测
 * - 浏览器进程跨请求复用（单例），每次请求只新建一个独立 BrowserContext
 * - 进程退出前请调用 `closeBrowser()` 收尾
 */

import type { Browser } from "playwright";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_LOCALE = "zh-CN";

// ---------------------------------------------------------------------------
// 浏览器单例
// ---------------------------------------------------------------------------

/** 支持 `launch()` 的最小接口，兼容 playwright-extra.chromium 与 playwright.chromium。 */
type ChromiumLike = {
  launch: (opts?: { headless?: boolean }) => Promise<Browser>;
  use?: (plugin: unknown) => void;
};

let sharedBrowser: Browser | null = null;
let launching: Promise<Browser> | null = null;
let stealthApplied = false;

async function loadStealthChromium(): Promise<ChromiumLike> {
  let extra: typeof import("playwright-extra");
  try {
    extra = await import("playwright-extra");
  } catch {
    throw new Error(
      "[fetcher] 缺少 playwright-extra，请安装：\n" +
        "  npm install playwright-extra puppeteer-extra-plugin-stealth\n" +
        "  npx playwright install chromium",
    );
  }

  let stealthFactory: () => unknown;
  try {
    const mod = await import("puppeteer-extra-plugin-stealth");
    stealthFactory =
      (mod as { default?: () => unknown }).default ??
      (mod as unknown as () => unknown);
  } catch {
    throw new Error(
      "[fetcher] 缺少 puppeteer-extra-plugin-stealth，请安装：\n" +
        "  npm install puppeteer-extra-plugin-stealth",
    );
  }

  const chromium = (extra as unknown as { chromium: ChromiumLike }).chromium;
  if (!stealthApplied && typeof chromium.use === "function") {
    chromium.use(stealthFactory());
    stealthApplied = true;
  }
  return chromium;
}

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser) return sharedBrowser;
  if (launching) return launching;

  launching = (async () => {
    try {
      const chromium = await loadStealthChromium();
      const browser = await chromium.launch({ headless: true });
      sharedBrowser = browser;
      return browser;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Executable doesn't exist|Please run the following command/i.test(msg)) {
        throw new Error(
          "[fetcher] 未检测到 Chromium，请先运行：\n  npx playwright install chromium",
        );
      }
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      launching = null;
    }
  })();

  return launching;
}

/**
 * 关闭共享浏览器（幂等）。服务进程退出前调用。
 */
export async function closeBrowser(): Promise<void> {
  if (!sharedBrowser) return;
  const b = sharedBrowser;
  sharedBrowser = null;
  await b.close().catch(() => {
    /* 忽略关闭异常 */
  });
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export interface FetchOptions {
  /** 总超时（毫秒），默认 30000。 */
  timeoutMs?: number;
}

/**
 * 拉取指定 URL 的渲染后 HTML。
 */
export async function fetchHtml(
  url: string,
  opts: FetchOptions = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: DEFAULT_UA,
    viewport: DEFAULT_VIEWPORT,
    locale: DEFAULT_LOCALE,
  });

  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "networkidle", timeout: timeoutMs });
    return await page.content();
  } finally {
    await context.close().catch(() => {
      /* 释放 context；失败也不阻塞响应 */
    });
  }
}
