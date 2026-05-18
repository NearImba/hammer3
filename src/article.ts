/**
 * 文章详情页提取
 *
 * 职责：把一个「文章详情页」的 HTML 提取为 `{ title, markdown }`。
 *
 * 流程：
 *   HTML → JSDOM → 预清洗 → Readability(启发式打分)
 *        → URL 绝对化 → 二次清洗 → Turndown(GFM) → Markdown
 *
 * 纯确定性：规则/算法驱动，不依赖任何 LLM。
 */

/// <reference path="./types/turndown-plugin-gfm.d.ts" />

import { JSDOM, VirtualConsole } from "jsdom";
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface ArticleResult {
  title: string;
  markdown: string;
}

export interface PreparedDocument {
  document: Document;
  lang: string | null;
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 预清洗：这些标签几乎总是噪音，直接删除。 */
const HARD_STRIP_SELECTOR = [
  "script",
  "style",
  "noscript",
  "iframe",
  "svg",
  "canvas",
  "object",
  "embed",
  "template",
  "link",
  "meta",
  // 站点框架元素：天然不是正文也不是文章卡片，留着会把 feed 启发式拐到
  // 导航/页脚的链接墙上，也会污染文章管线（Readability 已有类似规则，
  // 这里在预清洗阶段统一抹掉）。
  "nav",
  "header",
  "footer",
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
  "[hidden]",
  '[style*="display:none" i]',
  '[style*="display: none" i]',
  '[style*="visibility:hidden" i]',
  '[style*="visibility: hidden" i]',
].join(",");

/** 正文提取后再扫一遍，剔除残留的广告/分享/订阅块。 */
const POST_STRIP_SELECTOR = [
  '[class~="ad"]',
  '[class~="ads"]',
  '[class~="advert"]',
  '[class~="advertisement"]',
  '[class~="advertising"]',
  "[class*='advert' i]",
  "[class*='promo' i]",
  "[id*='advert' i]",
  "[class*='share' i]",
  "[class*='social-share' i]",
  "[class*='social-bar' i]",
  "[id*='share' i]",
  "[class*='subscribe' i]",
  "[class*='newsletter' i]",
  "[class*='related-post' i]",
  "[class*='related-article' i]",
  "[role='complementary']",
  "[aria-label*='advert' i]",
].join(",");

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 从 HTML 字符串中提取文章正文。
 */
export function extractArticle(html: string, baseUrl: string): ArticleResult {
  const { document } = prepareDocument(html, baseUrl);
  return extractArticleFromDocument(document, baseUrl);
}

/**
 * 文章页强信号探测：命中任一即可一票决定为 article。
 *
 * 这些都是「站点设计者亲自声明」的元数据/约定俗成的 URL 形式，
 * 比任何 DOM 启发式都可靠。先于 Readability 与 feed 探测使用。
 *
 * 检测顺序：
 *   1. JSON-LD `@type` 含 Article / NewsArticle / BlogPosting 等
 *   2. `<meta property="og:type" content="article">`
 *   3. `<meta property="article:published_time">` 或 `article:author` 存在
 *   4. URL 路径符合常见文章模式（/p/123、/article/xxx、/2024/01/01/title 等）
 */
export function detectArticleByMeta(
  document: Document,
  url: string,
): boolean {
  if (hasArticleJsonLd(document)) return true;
  if (hasArticleOgType(document)) return true;
  if (hasArticleMeta(document)) return true;
  if (matchesArticleUrlPattern(url)) return true;
  return false;
}

/**
 * 真去跑一次 Readability，跑出正文返回 ArticleResult，否则 null。
 * 与 `extractArticleFromDocument` 的区别：本函数不做 body 兜底，专门给
 * auto 路由用作「这一页 Readability 真识别到了正文」的硬信号。
 */
export function tryExtractArticle(
  document: Document,
  baseUrl: string,
): ArticleResult | null {
  const article = runReadability(document);
  if (!article || !article.content) return null;
  return buildArticleResult(document, baseUrl, article);
}

/**
 * 仅做「构建 DOM + 预清洗」，返回 document。
 * 复用此结果可在「模式探测」与「文章管线」之间避免重复解析。
 */
export function prepareDocument(
  html: string,
  baseUrl: string,
): PreparedDocument {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("error", () => {
    /* 吞掉 jsdom 解析 CSS / 资源报的 noise */
  });
  const dom = new JSDOM(html, { url: baseUrl, virtualConsole });
  const document = dom.window.document;
  const lang =
    document.documentElement.getAttribute("lang") ??
    document.documentElement.getAttribute("xml:lang") ??
    null;

  preStrip(document);
  preserveCodeLanguage(document);

  return { document, lang };
}

/**
 * 从已预清洗的 Document 中提取文章正文。
 *
 * 与 `tryExtractArticle` 不同，本函数**永远返回结果**：Readability 失败时
 * 退回 `fallbackExtract`（用 body 当正文）。适用于 `mode=article` 强制场景
 * 与 auto 模式所有判定都没命中时的最终兜底。
 */
export function extractArticleFromDocument(
  document: Document,
  baseUrl: string,
): ArticleResult {
  const article = runReadability(document);
  return buildArticleResult(document, baseUrl, article);
}

// ---------------------------------------------------------------------------
// 内部：Readability 调用 + 共享后处理
// ---------------------------------------------------------------------------

function runReadability(document: Document): ReadabilityResult | null {
  const documentClone = document.cloneNode(true) as Document;
  if (!isProbablyReaderable(documentClone, { minContentLength: 120 })) {
    return null;
  }
  return new Readability(documentClone, {
    keepClasses: false,
    disableJSONLD: false,
    classesToPreserve: ["language"],
  }).parse() as ReadabilityResult | null;
}

function buildArticleResult(
  document: Document,
  baseUrl: string,
  article: ReadabilityResult | null,
): ArticleResult {
  const contentHtml = article?.content ?? fallbackExtract(document);
  const cleanedHtml = postProcessHtml(contentHtml, baseUrl);

  const turndown = buildTurndownService();
  const markdown = squeezeBlankLines(turndown.turndown(cleanedHtml)).trim();

  const title =
    sanitizeTitle(article?.title) ?? extractFallbackTitle(document) ?? "";

  return { title, markdown };
}

// ---------------------------------------------------------------------------
// 文章强信号探测：实现细节
// ---------------------------------------------------------------------------

/** 常见 article 路径模式：xxx/<key>/<slug-or-id>。 */
const ARTICLE_URL_KEYS = [
  "p",
  "article",
  "articles",
  "post",
  "posts",
  "blog",
  "blogs",
  "news",
  "story",
  "stories",
  "entry",
  "item",
  "detail",
  "view",
] as const;
const ARTICLE_URL_KEY_RE = new RegExp(
  `/(?:${ARTICLE_URL_KEYS.join("|")})/[^/?#]+`,
  "i",
);
/** 日期型博客路径：/2024/01/01/title 之类。 */
const ARTICLE_URL_DATE_RE = /\/\d{4}\/\d{1,2}\/\d{1,2}\/[^/?#]+/;

function matchesArticleUrlPattern(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  if (ARTICLE_URL_KEY_RE.test(pathname)) return true;
  if (ARTICLE_URL_DATE_RE.test(pathname)) return true;
  return false;
}

function hasArticleOgType(document: Document): boolean {
  const type = document
    .querySelector('meta[property="og:type"]')
    ?.getAttribute("content")
    ?.trim()
    .toLowerCase();
  // og:type 的 "article" / "news" / "blog" 这几类官方/约定俗成都是详情页
  return type === "article" || type === "news" || type === "blog";
}

function hasArticleMeta(document: Document): boolean {
  return !!document.querySelector(
    [
      'meta[property="article:published_time"]',
      'meta[property="article:modified_time"]',
      'meta[property="article:author"]',
      'meta[name="article:published_time"]',
      'meta[name="pubdate"]',
      'meta[itemprop="datePublished"]',
    ].join(","),
  );
}

function hasArticleJsonLd(document: Document): boolean {
  const scripts = document.querySelectorAll(
    'script[type="application/ld+json"]',
  );
  for (const script of Array.from(scripts)) {
    const raw = (script.textContent ?? "").trim();
    if (!raw) continue;
    try {
      // 有些站会用 HTML 注释包裹 JSON-LD，去掉一层
      const stripped = raw
        .replace(/^<!--/, "")
        .replace(/-->$/, "")
        .trim();
      const data = JSON.parse(stripped);
      if (jsonLdHasArticleType(data)) return true;
    } catch {
      /* 单个 JSON-LD 块解析失败不影响其他块 */
    }
  }
  return false;
}

const ARTICLE_TYPE_RE =
  /^(?:NewsArticle|Article|BlogPosting|Report|TechArticle|ScholarlyArticle|OpinionNewsArticle|AnalysisNewsArticle|ReportageNewsArticle|BackgroundNewsArticle|SocialMediaPosting|LiveBlogPosting)$/i;

function jsonLdHasArticleType(node: unknown): boolean {
  if (!node) return false;
  if (Array.isArray(node)) return node.some(jsonLdHasArticleType);
  if (typeof node !== "object") return false;
  const obj = node as Record<string, unknown>;
  const type = obj["@type"];
  if (typeof type === "string" && ARTICLE_TYPE_RE.test(type)) return true;
  if (
    Array.isArray(type) &&
    type.some((t) => typeof t === "string" && ARTICLE_TYPE_RE.test(t))
  ) {
    return true;
  }
  // schema.org 常见把多个对象塞在 @graph 数组里
  if ("@graph" in obj && jsonLdHasArticleType(obj["@graph"])) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 阶段函数
// ---------------------------------------------------------------------------

function preStrip(document: Document): void {
  const selector = [HARD_STRIP_SELECTOR, POST_STRIP_SELECTOR].join(",");
  document.querySelectorAll(selector).forEach((el) => el.remove());
}

/**
 * 把 `<code class="language-ts">` 的语言标识迁移到 `data-lang`，
 * 供 Readability 剥离 class 后仍可恢复。
 */
function preserveCodeLanguage(document: Document): void {
  document.querySelectorAll("code[class], pre[class]").forEach((el) => {
    if (el.hasAttribute("data-lang")) return;
    const classList = el.getAttribute("class")?.split(/\s+/) ?? [];
    for (const cls of classList) {
      const m = cls.match(/^(?:language|lang|hljs-language)-([\w+-]+)$/);
      if (m) {
        el.setAttribute("data-lang", m[1]);
        return;
      }
    }
  });
}

/**
 * 降级提取：移除显式的 header/footer/nav/aside 等，直接把剩余 body 当正文。
 */
function fallbackExtract(document: Document): string {
  const doc = document.cloneNode(true) as Document;
  // 注意：nav / header / footer 及对应 role 已在 preStrip 阶段统一移除，这里不再列。
  doc
    .querySelectorAll(
      [
        "aside",
        "form",
        ".sidebar",
        "#sidebar",
        ".header",
        ".footer",
        ".nav",
        ".menu",
        ".advert",
        ".ads",
        ".ad",
      ].join(","),
    )
    .forEach((el) => el.remove());
  return doc.body ? doc.body.innerHTML : doc.documentElement.innerHTML;
}

/**
 * 后处理 HTML：URL 绝对化、剪噪音、删空容器。
 */
function postProcessHtml(contentHtml: string, baseUrl: string): string {
  const dom = new JSDOM(`<body>${contentHtml}</body>`, { url: baseUrl });
  const { document } = dom.window;

  document.querySelectorAll(POST_STRIP_SELECTOR).forEach((el) => el.remove());

  absolutizeAttr(document, "a", "href", baseUrl);
  absolutizeAttr(document, "img", "src", baseUrl);
  absolutizeAttr(document, "img", "data-src", baseUrl, "src");
  absolutizeAttr(document, "source", "src", baseUrl);
  absolutizeAttr(document, "video", "src", baseUrl);
  absolutizeAttr(document, "video", "poster", baseUrl);
  absolutizeAttr(document, "audio", "src", baseUrl);

  document.querySelectorAll("img[srcset], source[srcset]").forEach((el) => {
    const raw = el.getAttribute("srcset");
    if (!raw) return;
    const normalized = raw
      .split(",")
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return "";
        const [url, descriptor] = trimmed.split(/\s+/, 2);
        const absolute = safeResolve(url, baseUrl);
        return descriptor ? `${absolute} ${descriptor}` : absolute;
      })
      .filter(Boolean)
      .join(", ");
    el.setAttribute("srcset", normalized);
  });

  pruneEmpty(document);

  return document.body.innerHTML;
}

function absolutizeAttr(
  document: Document,
  tag: string,
  attr: string,
  baseUrl: string,
  writeToAttr: string = attr,
): void {
  document.querySelectorAll(`${tag}[${attr}]`).forEach((el) => {
    const raw = el.getAttribute(attr);
    if (!raw) return;
    if (/^(#|javascript:|mailto:|tel:|data:)/i.test(raw)) return;
    el.setAttribute(writeToAttr, safeResolve(raw, baseUrl));
  });
}

function safeResolve(url: string, baseUrl: string): string {
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return url;
  }
}

function pruneEmpty(document: Document): void {
  const targets = ["p", "div", "span", "section", "article", "li"];
  let changed = true;
  let safety = 0;
  while (changed && safety < 5) {
    changed = false;
    safety += 1;
    for (const tag of targets) {
      document.querySelectorAll(tag).forEach((el) => {
        const hasMedia = el.querySelector("img,video,audio,picture,svg,code");
        if (hasMedia) return;
        const text = (el.textContent ?? "").replace(/\s|\u00a0/g, "");
        if (!text && el.childElementCount === 0) {
          el.remove();
          changed = true;
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Turndown
// ---------------------------------------------------------------------------

function buildTurndownService(): TurndownService {
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
    hr: "---",
  });

  service.use(gfm);

  service.addRule("figcaption", {
    filter: "figcaption",
    replacement: (content) => {
      const trimmed = content.trim();
      return trimmed ? `\n\n*${trimmed}*\n\n` : "";
    },
  });

  service.addRule("figure", {
    filter: "figure",
    replacement: (content) => `\n\n${content.trim()}\n\n`,
  });

  service.addRule("fencedCodeWithLang", {
    filter: (node) =>
      node.nodeName === "PRE" &&
      node.firstChild !== null &&
      (node.firstChild as HTMLElement).nodeName === "CODE",
    replacement: (_content, node) => {
      const codeEl = (node as HTMLElement).firstChild as HTMLElement;
      const lang =
        detectLanguage(codeEl) || detectLanguage(node as HTMLElement);
      const raw = codeEl.textContent ?? "";
      const fence = "```";
      return `\n\n${fence}${lang}\n${raw.replace(/\n+$/g, "")}\n${fence}\n\n`;
    },
  });

  service.addRule("inlineCode", {
    filter: (node) =>
      node.nodeName === "CODE" &&
      (!node.parentNode || node.parentNode.nodeName !== "PRE"),
    replacement: (_content, node) => {
      const text = (node as HTMLElement).textContent ?? "";
      if (!text) return "";
      const maxBackticks = (text.match(/`+/g) ?? []).reduce(
        (m, s) => Math.max(m, s.length),
        0,
      );
      const fence = "`".repeat(maxBackticks + 1);
      const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";
      return `${fence}${padding}${text}${padding}${fence}`;
    },
  });

  service.addRule("emptyAnchor", {
    filter: (node) => {
      if (node.nodeName !== "A") return false;
      const el = node as HTMLElement;
      return !el.getAttribute("href") && !el.textContent?.trim();
    },
    replacement: () => "",
  });

  return service;
}

function detectLanguage(codeEl: HTMLElement): string {
  const dataLang = codeEl.getAttribute("data-lang");
  if (dataLang) return dataLang;

  const classList = codeEl.getAttribute("class")?.split(/\s+/) ?? [];
  for (const cls of classList) {
    const match = cls.match(/^(?:language|lang|hljs-language)-([\w+-]+)$/);
    if (match) return match[1];
  }
  return "";
}

// ---------------------------------------------------------------------------
// 杂项
// ---------------------------------------------------------------------------

function squeezeBlankLines(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

function sanitizeTitle(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function extractFallbackTitle(document: Document): string | null {
  const candidates: Array<string | null | undefined> = [
    document
      .querySelector('meta[property="og:title"]')
      ?.getAttribute("content"),
    document
      .querySelector('meta[name="twitter:title"]')
      ?.getAttribute("content"),
    document.querySelector("title")?.textContent,
    document.querySelector("h1")?.textContent,
  ];
  for (const c of candidates) {
    const cleaned = c?.trim();
    if (cleaned) return cleaned;
  }
  return null;
}

/** Readability.parse() 返回类型在 d.ts 中未完整暴露；按实际字段定义。 */
interface ReadabilityResult {
  title: string;
  byline: string | null;
  dir: string | null;
  lang: string | null;
  content: string;
  textContent: string;
  length: number;
  excerpt: string;
  siteName: string | null;
  publishedTime: string | null;
}
