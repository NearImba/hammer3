#!/usr/bin/env node
/**
 * CLI 入口
 *
 * 用法：
 *   html2md --url https://example.com/article
 *   html2md --file ./page.html --base-url https://example.com/article
 *   cat page.html | html2md --base-url https://example.com/article
 *   html2md --url https://example.com --out result.md
 */

import { readFile, writeFile } from "node:fs/promises";
import { stdin as input } from "node:process";
import { webToMarkdown, extract, type WebToMarkdownOptions } from "./index";

interface CliArgs {
  url?: string;
  file?: string;
  baseUrl?: string;
  out?: string;
  json?: boolean;
  noTitle?: boolean;
  includeSource?: boolean;
  help?: boolean;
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

选项:
  -u, --url <url>           直接拉取指定 URL 的 HTML 并转换
  -f, --file <path>         读取本地 HTML 文件并转换
  -b, --base-url <url>      当通过 --file 或 stdin 输入时，用此 URL 作为相对路径的 base
  -o, --out <path>          将结果写入文件（默认输出到 stdout）
      --json                以 JSON 形式输出 {title, byline, excerpt, markdown, ...}
      --no-title            不在顶部插入 "# 标题"
      --include-source      在顶部插入来源 URL
  -h, --help                查看帮助

示例:
  html2md --url https://example.com/article
  html2md --file page.html --base-url https://example.com/
  curl -s https://example.com | html2md --base-url https://example.com
`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchUrl(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      // 伪装成真实浏览器，避免反爬；这是一次性客户端，开放即可。
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`);
  }
  return await res.text();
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
    html = await fetchUrl(args.url);
    baseUrl = args.baseUrl ?? args.url;
  } else if (args.file) {
    html = await readFile(args.file, "utf8");
    if (!args.baseUrl) {
      throw new Error("使用 --file 时必须同时提供 --base-url");
    }
    baseUrl = args.baseUrl;
  } else {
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
