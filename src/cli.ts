#!/usr/bin/env node
/**
 * CLI 入口
 *
 * 用法：
 *   html2md --url https://example.com/article
 *   html2md --url https://spa-app.com/ --render          # CSR 页面
 *   html2md --file ./page.html --base-url https://example.com/article
 *   cat page.html | html2md --base-url https://example.com/article
 *   html2md --url https://example.com --out result.md
 */

import { readFile, writeFile } from "node:fs/promises";
import { stdin as input } from "node:process";
import {
  webToMarkdown,
  extract,
  type WebToMarkdownOptions,
  type PageMode,
  type FeedOutputStyle,
} from "./index";
import {
  fetchHtml,
  type BlockableResource,
  type FetcherOptions,
  type WaitUntilEvent,
} from "./fetcher";

interface CliArgs {
  url?: string;
  file?: string;
  baseUrl?: string;
  out?: string;
  json?: boolean;
  noTitle?: boolean;
  includeSource?: boolean;
  help?: boolean;
  mode?: PageMode;
  listOutput?: FeedOutputStyle;
  listMinItems?: number;

  // 抓取层
  render?: boolean;
  stealth?: boolean;
  waitUntil?: WaitUntilEvent;
  waitFor?: string;
  waitMs?: number;
  timeoutMs?: number;
  userAgent?: string;
  block?: BlockableResource[];
  viewport?: { width: number; height: number };
  proxy?: string;
}

function parseMode(raw: string | undefined): PageMode {
  if (raw === "auto" || raw === "article" || raw === "list") return raw;
  throw new Error(`--mode 取值必须是 auto | article | list，收到: ${raw}`);
}

function parseListOutput(raw: string | undefined): FeedOutputStyle {
  if (
    raw === "simple" ||
    raw === "table" ||
    raw === "card" ||
    raw === "json"
  ) {
    return raw;
  }
  throw new Error(
    `--list-output 取值必须是 simple | table | card | json，收到: ${raw}`,
  );
}

function parseWaitUntil(raw: string | undefined): WaitUntilEvent {
  if (raw === "load" || raw === "domcontentloaded" || raw === "networkidle") {
    return raw;
  }
  throw new Error(
    `--wait-until 取值必须是 load | domcontentloaded | networkidle，收到: ${raw}`,
  );
}

function parseBlockResource(raw: string | undefined): BlockableResource {
  if (
    raw === "image" ||
    raw === "font" ||
    raw === "media" ||
    raw === "stylesheet" ||
    raw === "other"
  ) {
    return raw;
  }
  throw new Error(
    `--block 取值必须是 image | font | media | stylesheet | other，收到: ${raw}`,
  );
}

function parseViewport(raw: string | undefined): { width: number; height: number } {
  const m = (raw ?? "").match(/^(\d+)x(\d+)$/i);
  if (!m) {
    throw new Error(`--viewport 取值必须形如 1280x800，收到: ${raw}`);
  }
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

function parsePositiveInt(name: string, raw: string | undefined): number {
  const v = parseInt(raw ?? "", 10);
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`${name} 必须是正整数，收到: ${raw}`);
  }
  return v;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = () => argv[(i += 1)];
    switch (token) {
      case "-u":
      case "--url":
        args.url = next();
        break;
      case "-f":
      case "--file":
        args.file = next();
        break;
      case "-b":
      case "--base-url":
        args.baseUrl = next();
        break;
      case "-o":
      case "--out":
        args.out = next();
        break;
      case "--json":
        args.json = true;
        break;
      case "--no-title":
        args.noTitle = true;
        break;
      case "--include-source":
        args.includeSource = true;
        break;
      case "-m":
      case "--mode":
        args.mode = parseMode(next());
        break;
      case "--list-output":
        args.listOutput = parseListOutput(next());
        break;
      case "--list-min-items":
        args.listMinItems = parsePositiveInt("--list-min-items", next());
        break;

      // ----- 抓取层 -----
      case "--render":
        args.render = true;
        break;
      case "--stealth":
        args.render = true; // stealth 隐含开启 render
        args.stealth = true;
        break;
      case "--wait-until":
        args.waitUntil = parseWaitUntil(next());
        break;
      case "--wait-for":
        args.waitFor = next();
        break;
      case "--wait-ms":
        args.waitMs = parsePositiveInt("--wait-ms", next());
        break;
      case "--timeout":
        args.timeoutMs = parsePositiveInt("--timeout", next());
        break;
      case "--user-agent":
        args.userAgent = next();
        break;
      case "--block":
        (args.block ??= []).push(parseBlockResource(next()));
        break;
      case "--viewport":
        args.viewport = parseViewport(next());
        break;
      case "--proxy":
        args.proxy = next();
        break;

      case "-h":
      case "--help":
        args.help = true;
        break;
      default:
        throw new Error(`未知参数: ${token}`);
    }
  }
  return args;
}

const HELP_TEXT = `用法:
  html2md [选项]

输入:
  -u, --url <url>           直接拉取指定 URL 的 HTML 并转换
  -f, --file <path>         读取本地 HTML 文件并转换
  -b, --base-url <url>      当通过 --file 或 stdin 输入时，用此 URL 作为相对路径的 base
  -o, --out <path>          将结果写入文件（默认输出到 stdout）

输出:
      --json                以 JSON 形式输出 {title, byline, excerpt, markdown, mode, feed?, ...}
      --no-title            不在顶部插入 "# 标题"
      --include-source      在顶部插入来源 URL

提取模式:
  -m, --mode <mode>         页面模式: auto | article | list (默认 auto)
                              auto    自动判定文章 / 列表
                              article 强制走文章详情页管线 (Readability)
                              list    强制走列表 / Feed 页管线
      --list-output <fmt>   列表渲染样式: simple | table | card | json (默认 simple)
      --list-min-items <n>  列表模式下重复条目的最少数量 (默认 5)

抓取（仅 --url 时有效）:
      --render              使用 Playwright + headless Chromium 渲染（适合 CSR / SPA）
                              首次使用需要安装 Chromium：
                                npx playwright install chromium
      --stealth             启用 stealth 反检测增强（隐含 --render）
                              适合爬 Cloudflare / 检测严格的站点
                              首次使用需要额外安装：
                                npm install playwright-extra puppeteer-extra-plugin-stealth
      --wait-until <event>  导航等待事件: load | domcontentloaded | networkidle (默认 networkidle)
      --wait-for <css>      等待该 CSS 选择器出现后再抓取 HTML
      --wait-ms <ms>        在导航完成后再额外 sleep 指定毫秒（兜底）
      --timeout <ms>        总超时（默认 30000）
      --user-agent <ua>     自定义 User-Agent
      --block <res>         跳过加载某类资源以加速，可重复指定:
                              image | font | media | stylesheet | other
      --viewport <WxH>      视口尺寸（默认 1280x800），如 --viewport 1920x1080
      --proxy <url>         代理 URL，如 http://user:pass@host:port

  -h, --help                查看帮助

示例:
  html2md --url https://example.com/article
  html2md --url https://juejin.cn/ --mode list
  html2md --url https://juejin.cn/ --list-output table
  html2md --url https://juejin.cn/ --list-output json

  # CSR 页面（先 npx playwright install chromium）
  html2md --url https://spa-app.com/ --render
  html2md --url https://spa-app.com/ --render --wait-for ".post-list .item"
  html2md --url https://spa-app.com/ --render --block image --block font

  # 反爬严格的站点（先 npm install playwright-extra puppeteer-extra-plugin-stealth）
  html2md --url https://cloudflare-protected.com/ --stealth
`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function buildFetcherOptions(args: CliArgs): FetcherOptions {
  return {
    mode: args.render ? "render" : "http",
    stealth: args.stealth,
    userAgent: args.userAgent,
    timeoutMs: args.timeoutMs,
    waitUntil: args.waitUntil,
    waitForSelector: args.waitFor,
    waitForMs: args.waitMs,
    blockResources: args.block,
    viewport: args.viewport,
    proxy: args.proxy,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  let html: string;
  let baseUrl: string;

  if (args.url) {
    html = await fetchHtml(args.url, buildFetcherOptions(args));
    baseUrl = args.baseUrl ?? args.url;
  } else if (args.file) {
    if (args.render || args.stealth) {
      throw new Error("--render / --stealth 仅在使用 --url 时有效");
    }
    html = await readFile(args.file, "utf8");
    if (!args.baseUrl) {
      throw new Error("使用 --file 时必须同时提供 --base-url");
    }
    baseUrl = args.baseUrl;
  } else {
    if (args.render || args.stealth) {
      throw new Error("--render / --stealth 仅在使用 --url 时有效");
    }
    html = await readStdin();
    if (!html.trim()) {
      process.stderr.write(HELP_TEXT);
      process.exit(1);
    }
    if (!args.baseUrl) {
      throw new Error("从 stdin 读取 HTML 时必须提供 --base-url");
    }
    baseUrl = args.baseUrl;
  }

  const options: WebToMarkdownOptions = {
    includeTitle: !args.noTitle,
    includeSource: !!args.includeSource,
    mode: args.mode ?? "auto",
    listOutput: args.listOutput,
    listMinItems: args.listMinItems,
  };

  let output: string;
  if (args.json) {
    const article = extract(html, baseUrl, options);
    output = JSON.stringify(article, null, 2);
  } else {
    output = webToMarkdown(html, baseUrl, options);
  }

  if (args.out) {
    await writeFile(args.out, output, "utf8");
    process.stderr.write(`已写入 ${args.out}\n`);
  } else {
    process.stdout.write(output);
    if (!output.endsWith("\n")) process.stdout.write("\n");
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[html2md] ${message}\n`);
  process.exit(1);
});
