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

/**
 * 正文提取后再扫一遍，剔除残留的广告/分享/订阅/推荐/导航/版权 等噪音块。
 *
 * 选择器约定：
 *   • 优先 `[class~="x"]`（空格分隔的精确 token 匹配），最安全，不会把 "research" 匹成 "search"。
 *   • 必要时用 `[class*="x-y" i]` / `[class*="x_y" i]`：带分隔符的子串匹配也算安全。
 *   • 避免无边界的 `[class*="login" i]` 之类，容易误伤（如 "blogin"）。
 */
const POST_STRIP_SELECTOR = [
  // 广告 / 推广
  '[class~="ad"]',
  '[class~="ads"]',
  '[class~="advert"]',
  '[class~="advertisement"]',
  '[class~="advertising"]',
  '[class~="promo"]',
  '[class~="promotion"]',
  '[class*="advert" i]',
  '[class*="ad-" i]',
  '[class*="-ad-" i]',
  '[id*="advert" i]',
  '[aria-label*="advert" i]',

  // 分享 / 社交
  '[class~="share"]',
  '[class~="sharebar"]',
  '[class*="share-" i]',
  '[class*="-share" i]',
  '[class*="social-" i]',
  '[id*="share" i]',

  // 订阅 / newsletter
  '[class~="subscribe"]',
  '[class~="newsletter"]',
  '[class*="subscribe-" i]',
  '[class*="newsletter-" i]',

  // 推荐 / 相关 / 热门
  '[class~="related"]',
  '[class~="recommend"]',
  '[class~="recommended"]',
  '[class~="recommendation"]',
  '[class~="recommendations"]',
  '[class~="hot"]',
  '[class~="trending"]',
  '[class~="more-articles"]',
  '[class*="related-" i]',
  '[class*="recommend-" i]',
  '[class*="hot-" i]',
  '[class*="popular-" i]',

  // 评论
  '[class~="comment"]',
  '[class~="comments"]',
  '[class*="comment-" i]',
  '[id*="comment" i]',

  // 站点框架元素 残留（preStrip 已删 nav/header/footer 等标签，
  // 这里删带这些 class 但不是标签的）
  '[class~="sidebar"]',
  '[class~="navbar"]',
  '[class~="toolbar"]',
  '[class~="topbar"]',
  '[class~="breadcrumb"]',
  '[class~="breadcrumbs"]',
  '[class~="pagination"]',
  '[class~="pager"]',
  '[class*="sidebar-" i]',
  '[class*="navbar-" i]',
  '[class*="topbar-" i]',
  '[class*="footer-" i]',
  '[class*="header-" i]',

  // 登录 / 注册 / 搜索
  '[class~="login"]',
  '[class~="signin"]',
  '[class~="signup"]',
  '[class~="register"]',
  '[class~="login-bar"]',
  '[class*="login-" i]',
  '[class*="-login" i]',
  '[role="search"]',
  '[role="dialog"]',

  // 版权 / 备案 / 合作伙伴 / 下载 / 二维码
  '[class~="copyright"]',
  '[class~="copy-right"]',
  '[class~="icp"]',
  '[class~="beian"]',
  '[class~="partner"]',
  '[class~="partners"]',
  '[class~="brand"]',
  '[class~="brands"]',
  '[class~="download"]',
  '[class~="qrcode"]',
  '[class~="qr-code"]',
  '[class*="qrcode" i]',
  '[class*="qr-code" i]',
  '[class*="partner-" i]',
  '[class*="copyright-" i]',
  '[class*="download-" i]',
  '[class*="app-download" i]',
  '[class*="footer-info" i]',

  // 投票/评分/作者卡（章末作者推荐区，通常包含作者其它文章列表）
  '[class~="author-card"]',
  '[class~="author-box"]',
  '[class*="author-card" i]',
  '[class*="author-box" i]',
  '[class*="article-actions" i]',
  '[class*="article-footer" i]',
  '[class*="post-footer" i]',
  '[class*="vote" i]',

  // ARIA 补充语义
  "[role='complementary']",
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
 * 降级提取：Readability 没识别出正文时的兜底策略。
 *
 * 三层尝试，命中即返回：
 *   1) **语义正文容器** —— `<article>` / `[itemprop="articleBody"]` /
 *      `*article-content*` / `*post-body*` 等约定俗成的容器
 *   2) **评分选最大内容块** —— 扫所有 article/section/main/div，按
 *      `文本长度 × (1 - 链接密度)` 打分，选最高
 *   3) **body 兜底** —— 都没找到才返回整个 body
 *
 * 注意：这里"找正文"的逻辑跟 Readability 的算法不同——Readability 偏好 `<p>`
 * 段落密度，而很多中国站（36氪、虎嗅等）正文用 `<div>` 套 `<div>`，Readability
 * 跑不出来。本函数不依赖 `<p>` 数量，能覆盖这类站点。
 */
function fallbackExtract(document: Document): string {
  const doc = document.cloneNode(true) as Document;
  if (!doc.body) return doc.documentElement.innerHTML;

  // 先做一次激进清洗：删掉所有 POST_STRIP 命中的噪音，避免它们参与下面的评分
  doc.querySelectorAll(POST_STRIP_SELECTOR).forEach((el) => el.remove());
  doc.querySelectorAll("aside,form").forEach((el) => el.remove());

  // 1) 语义性正文容器
  const semanticHit = findSemanticArticleContainer(doc);
  if (semanticHit) return semanticHit.innerHTML;

  // 2) 评分选最大内容块
  const scoredHit = findBestContentBlock(doc);
  if (scoredHit) return scoredHit.innerHTML;

  // 3) 兜底：整个 body
  return doc.body.innerHTML;
}

/** 约定俗成的语义性正文容器选择器，按可信度从高到低排。 */
const SEMANTIC_ARTICLE_SELECTORS = [
  '[itemprop="articleBody"]',
  '[itemprop="mainContentOfPage"]',
  'main article',
  'article[class*="article" i]',
  'article[class*="post" i]',
  '[id="article-content"]',
  '[id="articleContent"]',
  '[id="article-body"]',
  '[id="articleBody"]',
  '[id="post-content"]',
  '[id="postContent"]',
  '[id="content"]',
  '[id="main-content"]',
  '[id="mainContent"]',
  '[class~="article-content"]',
  '[class~="article-body"]',
  '[class~="article-main"]',
  '[class~="post-content"]',
  '[class~="post-body"]',
  '[class~="entry-content"]',
  '[class~="markdown-body"]',
  '[class~="rich-content"]',
  '[class~="rich_media_content"]', // 微信公众号
  '[class*="article-content" i]',
  '[class*="article-body" i]',
  '[class*="article__content" i]',
  '[class*="article__body" i]',
  '[class*="post-content" i]',
  '[class*="post-body" i]',
  '[class*="entry-content" i]',
  'main',
  '[role="main"]',
  'article',
];

function findSemanticArticleContainer(doc: Document): Element | null {
  let best: { el: Element; score: number } | null = null;
  for (const sel of SEMANTIC_ARTICLE_SELECTORS) {
    const candidates = doc.querySelectorAll(sel);
    for (const el of Array.from(candidates)) {
      const score = scoreAsContent(el);
      if (score <= 0) continue;
      if (!best || score > best.score) best = { el, score };
    }
    // 一旦在高可信度选择器里找到合适的，就停手，不要被靠后的宽泛选择器抢走
    if (best) return best.el;
  }
  return null;
}

function findBestContentBlock(doc: Document): Element | null {
  let best: { el: Element; score: number } | null = null;
  const candidates = doc.body.querySelectorAll("article,section,main,div");
  for (const el of Array.from(candidates)) {
    // 嵌套容器只看「最里层」的——外层包了一堆有正文的子元素得分会虚高
    if (el.querySelector("article,section,main")) continue;
    const score = scoreAsContent(el);
    if (score <= 0) continue;
    if (!best || score > best.score) best = { el, score };
  }
  return best ? best.el : null;
}

/**
 * 给一个候选元素打"是否像正文"的分。
 * 规则：文本太短 / 链接密度过高 → 0；否则 `文本长度 × (1 - 链接密度)`。
 */
function scoreAsContent(el: Element): number {
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text.length < 200) return 0;

  let linkTextLen = 0;
  el.querySelectorAll("a").forEach((a) => {
    linkTextLen += (a.textContent ?? "").replace(/\s+/g, "").length;
  });
  const totalLen = text.replace(/\s+/g, "").length || 1;
  const linkDensity = linkTextLen / totalLen;
  if (linkDensity > 0.5) return 0;

  return text.length * (1 - linkDensity);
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
