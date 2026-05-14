/**
 * Playwright 浏览器单例管理
 *
 * 用于 HTTP 服务等长生命周期场景：浏览器进程开一次复用到底，
 * 每个请求只创建独立的 BrowserContext（隔离 cookies/storage），
 * 用完即关，避免冷启动 1-2 秒的开销。
 *
 * CLI 一次性场景仍可走 fetcher.ts 中的"一次性启停"路径，互不干扰。
 *
 * stealth 增强（可选）：
 *   通过 `playwright-extra` + `puppeteer-extra-plugin-stealth` 实现，
 *   两者均为 optionalDependency；未安装时 stealth=true 会抛出清晰错误。
 */

export interface SharedBrowserOptions {
  /** 代理 URL，如 "http://user:pass@host:port"。 */
  proxy?: string;
  /** true 表示用有头浏览器（仅本地调试用）。默认 false。 */
  headful?: boolean;
  /**
   * 启用 stealth 反检测增强（playwright-extra + stealth plugin）。
   * 适合爬 Cloudflare / 检测严格的站点。默认 false。
   */
  stealth?: boolean;
}

type Browser = Awaited<ReturnType<typeof import("playwright").chromium.launch>>;
/** Playwright 与 playwright-extra 的 chromium 都满足这个最小接口。 */
type ChromiumLike = Pick<typeof import("playwright").chromium, "launch">;

interface SharedSlot {
  browser: Browser;
  /** 启动参数指纹；变更时需要重新启动。 */
  key: string;
}

let shared: SharedSlot | null = null;
let launching: Promise<Browser> | null = null;
let stealthApplied = false;

/**
 * 获取共享浏览器实例。同参数下幂等；参数变更（proxy / headful / stealth）会重启。
 *
 * 多次并发调用会自动合并到一次启动。
 */
export async function getSharedBrowser(
  opts: SharedBrowserOptions = {},
): Promise<Browser> {
  const key = JSON.stringify({
    proxy: opts.proxy ?? null,
    headful: !!opts.headful,
    stealth: !!opts.stealth,
  });

  if (shared && shared.key === key) {
    return shared.browser;
  }
  if (shared && shared.key !== key) {
    const old = shared;
    shared = null;
    await old.browser.close().catch(() => {
      /* 忽略关闭异常 */
    });
  }
  if (launching) {
    return launching;
  }

  launching = (async () => {
    try {
      const chromium = await loadChromium(!!opts.stealth);
      const launchOpts: Parameters<ChromiumLike["launch"]>[0] = {
        headless: !opts.headful,
      };
      if (opts.proxy) {
        launchOpts.proxy = { server: opts.proxy };
      }
      const browser = await chromium.launch(launchOpts);
      shared = { browser, key };
      return browser;
    } catch (err) {
      throw mapLaunchError(err);
    } finally {
      launching = null;
    }
  })();

  return launching;
}

/**
 * 关闭共享浏览器（幂等）。服务进程退出前调用。
 */
export async function closeSharedBrowser(): Promise<void> {
  if (!shared) return;
  const slot = shared;
  shared = null;
  await slot.browser.close().catch(() => {
    /* 忽略关闭异常 */
  });
}

/**
 * 探针：当前共享浏览器是否已启动（不会触发懒启动）。
 */
export function isSharedBrowserReady(): boolean {
  return shared !== null;
}

// ---------------------------------------------------------------------------
// 共享：chromium 加载（供本模块单例 + fetcher 一次性路径复用）
// ---------------------------------------------------------------------------

/**
 * 按需加载 chromium：
 *   - stealth=false → 标准 playwright.chromium
 *   - stealth=true  → playwright-extra.chromium + stealth plugin（仅注册一次）
 *
 * 任何依赖缺失时都会抛出**带操作指引**的清晰错误，调用方无须再判别。
 */
export async function loadChromium(stealth: boolean): Promise<ChromiumLike> {
  if (!stealth) {
    return (await loadPlaywright()).chromium;
  }
  return loadStealthChromium();
}

async function loadPlaywright(): Promise<typeof import("playwright")> {
  try {
    return await import("playwright");
  } catch {
    throw new Error(
      "[renderer] 未安装 playwright。render 模式需要 playwright 作为可选依赖：\n" +
        "  npm install playwright\n" +
        "  npx playwright install chromium",
    );
  }
}

async function loadStealthChromium(): Promise<ChromiumLike> {
  let extra: typeof import("playwright-extra");
  try {
    extra = await import("playwright-extra");
  } catch {
    throw new Error(
      "[renderer] stealth 模式需要 playwright-extra：\n" +
        "  npm install playwright-extra puppeteer-extra-plugin-stealth\n" +
        "  npx playwright install chromium",
    );
  }

  let stealthPluginFactory: () => unknown;
  try {
    const mod = await import("puppeteer-extra-plugin-stealth");
    // 兼容 ESM default 导出与 CJS 直出
    stealthPluginFactory =
      (mod as { default?: () => unknown }).default ??
      (mod as unknown as () => unknown);
  } catch {
    throw new Error(
      "[renderer] stealth 模式需要 puppeteer-extra-plugin-stealth：\n" +
        "  npm install puppeteer-extra-plugin-stealth",
    );
  }

  const chromium = (extra as unknown as { chromium: ChromiumLike & { use: (p: unknown) => void } }).chromium;
  if (!stealthApplied) {
    chromium.use(stealthPluginFactory());
    stealthApplied = true;
  }
  return chromium;
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function mapLaunchError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /Executable doesn't exist|Please run the following command|browserType\.launch/i.test(
      msg,
    )
  ) {
    return new Error(
      "[renderer] 未检测到 Chromium，请先运行：\n  npx playwright install chromium",
    );
  }
  return err instanceof Error ? err : new Error(msg);
}
