/**
 * HTML 抓取层
 *
 * 唯一职责：拉取目标页面渲染后的 HTML。
 *
 * 工作方式：
 *   通过 CDP 接管一个**手动启动**的真实 Chrome 窗口，复用用户的登录态
 *   与已通过的人机验证 cookie；不再自行启动 headless Chromium。
 *
 * 启动你的真实 Chrome（macOS 示例）：
 *   /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
 *     --remote-debugging-port=9222 \
 *     --user-data-dir=/tmp/chrome-debug-profile
 *
 * 远程调试端口可通过环境变量 `CHROME_CDP_ENDPOINT` 覆盖（默认 http://localhost:9222）。
 *
 * 单浏览器单例 + per-hostname 并发节流（默认每个站点最多 2 个并发请求）。
 * 进程退出前请调用 `closeBrowser()` 收尾。
 */

import type { Browser } from "playwright";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 30_000;

/** CDP 接入点，可被 CHROME_CDP_ENDPOINT 覆盖。 */
const DEFAULT_CDP_ENDPOINT =
  process.env.CHROME_CDP_ENDPOINT ?? "http://localhost:9222";

/**
 * 同一 hostname 的最大并发请求数。可通过 SAME_HOST_MAX_CONCURRENCY 覆盖。
 * 高并发同站会立即触发风控（同 IP + 同 UA + 同 cookie）——所以默认压到 2。
 */
const SAME_HOST_MAX_CONCURRENCY = (() => {
  const raw = parseInt(process.env.SAME_HOST_MAX_CONCURRENCY ?? "2", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 2;
})();

/**
 * 首屏后追加等待网络稳定的时长上限。
 * 这是「锦上添花」——能等就等，等不到也直接返回当前 HTML。
 * 因为很多站点有持续 analytics/SSE/广告轮询，networkidle 永远不会触发。
 */
const POST_LOAD_NETWORK_IDLE_MS = 3_000;

/**
 * HTML 解析不需要的资源——拦掉以加速、且避免它们持续制造请求让 networkidle 永不触发。
 */
const BLOCKED_RESOURCE_TYPES = new Set<string>([
  "image",
  "media",
  "font",
]);

// ---------------------------------------------------------------------------
// 浏览器单例
// ---------------------------------------------------------------------------

let sharedBrowser: Browser | null = null;
let launching: Promise<Browser> | null = null;

async function connectStandaloneBrowser(): Promise<Browser> {
  let playwright: typeof import("playwright");
  try {
    playwright = await import("playwright");
  } catch {
    throw new Error(
      "[fetcher] 缺少 playwright，请安装：\n  npm install playwright",
    );
  }

  try {
    return await playwright.chromium.connectOverCDP(DEFAULT_CDP_ENDPOINT);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[fetcher] 无法连接到 standalone Chrome（${DEFAULT_CDP_ENDPOINT}）。\n` +
        "请先用如下命令启动你的真实 Chrome：\n" +
        "  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\\n" +
        "    --remote-debugging-port=9222 \\\n" +
        "    --user-data-dir=/tmp/chrome-debug-profile\n" +
        `（或通过环境变量 CHROME_CDP_ENDPOINT 指定其他地址）\n原始错误：${msg}`,
    );
  }
}

async function getBrowser(): Promise<Browser> {
  // 陈旧的缓存（disconnected 事件还没跑/或永远不会跑）会让我们误用一个已断开的 browser
  // → 先用 isConnected() 主动校验，断了就立即丢弃
  if (sharedBrowser && !sharedBrowser.isConnected()) {
    sharedBrowser = null;
  }
  if (sharedBrowser) return sharedBrowser;
  if (launching) return launching;

  launching = (async () => {
    try {
      const browser = await connectStandaloneBrowser();
      // 用户关掉 Chrome / 网络掉了 → 清空缓存，下次请求会自动重连
      browser.on("disconnected", () => {
        if (sharedBrowser === browser) {
          sharedBrowser = null;
        }
      });
      sharedBrowser = browser;
      return browser;
    } finally {
      launching = null;
    }
  })();

  return launching;
}

/**
 * 断开当前 CDP 连接（幂等）。
 * 注意：standalone 模式下这只是断开 WebSocket，并**不会**关闭用户的 Chrome 窗口。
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
// per-hostname 并发节流
// ---------------------------------------------------------------------------
//
// 真实 Chrome 上所有 tab 共享同一份 cookie/IP/UA；并发请求同一个站点会立即被识别成
// bot，反而拖慢甚至触发封禁。所以按 hostname 加一个简单信号量，超出上限的请求排队。
//
// 算法要点：
//   - 仍然有空位时，acquire 端自增 running 并立即返回 release 句柄
//   - 已满则把 resolve 推入 waiters 等待
//   - release 时优先「把名额直接转交给下一个 waiter」，不动 running 计数；
//     没有等待者才递减。这样可以避免「释放后新请求插队、把还在等待的请求挤超额」
//
interface HostSemaphore {
  running: number;
  waiters: Array<() => void>;
}

const hostSemaphores = new Map<string, HostSemaphore>();

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || "<unknown>";
  } catch {
    return "<invalid-url>";
  }
}

async function acquireHostSlot(host: string): Promise<() => void> {
  let sem = hostSemaphores.get(host);
  if (!sem) {
    sem = { running: 0, waiters: [] };
    hostSemaphores.set(host, sem);
  }

  if (sem.running < SAME_HOST_MAX_CONCURRENCY) {
    sem.running += 1;
  } else {
    // 等到释放方把名额转交给我；resume 时 running 不需要再加（释放方未递减）
    await new Promise<void>((resolve) => sem!.waiters.push(resolve));
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const s = hostSemaphores.get(host);
    if (!s) return;
    const next = s.waiters.shift();
    if (next) {
      // 直接转交名额：running 不动，唤醒下一个
      next();
    } else {
      s.running -= 1;
      if (s.running === 0) {
        hostSemaphores.delete(host);
      }
    }
  };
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
 *
 * 同一 hostname 的请求会自动排队，并发不超过 SAME_HOST_MAX_CONCURRENCY（默认 2）。
 * 不同 hostname 之间互不影响。
 */
export async function fetchHtml(
  url: string,
  opts: FetchOptions = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const release = await acquireHostSlot(hostnameOf(url));

  try {
    const browser = await getBrowser();

    // 复用真实 Chrome 已有的默认 context（带登录态和已通过的人机验证）。
    // CDP 连接下 browser.newContext() 行为不可靠且会丢失登录态，故不再做兜底。
    const contexts = browser.contexts();
    if (contexts.length === 0) {
      throw new Error(
        "[fetcher] standalone Chrome 未暴露任何 BrowserContext。\n" +
          "可能原因：\n" +
          "  1) 你刚刚重启/关闭过真实 Chrome（重试本次请求即可重连）\n" +
          "  2) Chrome 启动参数缺失或所有窗口已被关闭\n" +
          "建议确认 Chrome 仍在运行且至少有一个标签页，然后重试。",
      );
    }
    const context = contexts[0];
    const page = await context.newPage();

    try {
      // 拦截 image/font/media：HTML 解析用不到，加载它们只会拖慢页面、阻塞 networkidle
      // route 只挂在本次新建的 page 上，不影响 standalone 模式下用户其他标签页
      await page.route("**/*", (route) => {
        if (BLOCKED_RESOURCE_TYPES.has(route.request().resourceType())) {
          return route.abort();
        }
        return route.continue();
      });

      // 1) 等到 DOM 解析完即返回（快速且可靠）
      //    不用 networkidle：很多站点持续上报 analytics / 长连接，networkidle 永远不会触发
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });

      // 2) 锦上添花：再给最多 POST_LOAD_NETWORK_IDLE_MS 让异步组件初始化完
      //    等不到也无所谓——大部分内容此时已经存在于 DOM
      await page
        .waitForLoadState("networkidle", { timeout: POST_LOAD_NETWORK_IDLE_MS })
        .catch(() => {
          /* 容忍超时 */
        });

      return await page.content();
    } finally {
      // 只关本次新建的 page，**绝对不**关 context（那是用户的默认 context）
      await page.close().catch(() => {
        /* 释放 page；失败也不阻塞响应 */
      });
    }
  } finally {
    release();
  }
}
