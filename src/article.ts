/**
 * 文章详情页提取管线
 *
 * 流程：
 *   HTML → JSDOM → 预清洗 → Readability（启发式打分）
 *        → URL 绝对化 → 残留噪音剪枝 → Turndown(GFM)
 *        → 空白压缩 → Markdown
 *
 * 纯确定性：全程规则/算法驱动，不依赖任何 LLM。
 *
 * 本模块对外提供 3 个层级的 API：
 *   - extractArticle(html, baseUrl, options)               高层：自带 DOM 构建
 *   - extractArticleFromDocument(doc, baseUrl, lang, opts) 低层：接收已预清洗的 document
 *   - prepareArticleDocument(html, baseUrl, options)       工具：仅做「构建 DOM + 预清洗」
 *
 * 上层路由（index.ts）在 auto / list 模式下会复用 prepareArticleDocument 的结果，
 * 避免在「模式探测」与「文章管线」之间重复构建 DOM。
 */

/// <reference path="./types/turndown-plugin-gfm.d.ts" />

import { JSDOM, VirtualConsole } from "jsdom";
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface ArticleExtractOptions {
  /** 是否在 Markdown 顶部插入 `# title`（默认 true）。 */
  includeTitle?: boolean;
  /** 是否在 Markdown 顶部插入来源 URL（默认 false）。 */
  includeSource?: boolean;
  /**
   * 是否给中文标点「追加」一个英文标点标记以提升 Readability 对中文网页的评分。
   * 采用「零宽连字 \u200c + 英文逗号」作为哨兵附加在中文标点之后，Readability 会把
   * 它计入段落标点数量；提取完成后再把哨兵删除。该策略**不会**修改原始字符，
   * 因此对代码块、URL、英文原文完全安全。默认关闭。
   */
  normalizeCjkPunctuation?: boolean;
  /** 预清洗阶段额外需要移除的选择器（广告、分享按钮、订阅条等）。 */
  removeSelectors?: string[];
  /**
   * 允许在 Readability 无法识别正文时，用简易降级算法直接对 <body> 做转换。
   * 默认 true。
   */
  enableFallback?: boolean;
  /** 透传给 TurndownService 的选项。 */
  turndownOptions?: TurndownService.Options;
}

export interface ArticleExtractResult {
  title: string | null;
  byline: string | null;
  excerpt: string | null;
  siteName: string | null;
  lang: string | null;
  /** 提取后（绝对化 + 二次清洗）的 HTML 片段。 */
  contentHtml: string;
  /** 最终 Markdown 字符串。 */
  markdown: string;
  /** true 表示走了降级路径。 */
  usedFallback: boolean;
}

export interface PreparedDocument {
  document: Document;
  lang: string | null;
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 预清洗阶段：这些标签几乎总是噪音，直接删除。 */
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
  '[aria-hidden="true"]',
  "[hidden]",
  '[style*="display:none" i]',
  '[style*="display: none" i]',
  '[style*="visibility:hidden" i]',
  '[style*="visibility: hidden" i]',
].join(",");

/**
 * 正文提取后再扫一遍，剔除内嵌在正文里的残留广告/分享按钮等。
 *
 * 使用 `[class~="ad"]` 这样的「token 精确匹配」，避免误伤 `admin`、`addon` 等
 * 合法类名。
 */
const DEFAULT_POST_STRIP_SELECTOR = [
  // 广告
  '[class~="ad"]',
  '[class~="ads"]',
  '[class~="advert"]',
  '[class~="advertisement"]',
  '[class~="advertising"]',
  "[class*='advert' i]",
  "[class*='promo' i]",
  "[id*='advert' i]",
  // 分享栏
  "[class*='share' i]",
  "[class*='social-share' i]",
  "[class*='social-bar' i]",
  "[id*='share' i]",
  // 订阅/推荐阅读
  "[class*='subscribe' i]",
  "[class*='newsletter' i]",
  "[class*='related-post' i]",
  "[class*='related-article' i]",
  // 角色
  "[role='complementary']",
  "[aria-label*='advert' i]",
].join(",");

/** 给中文标点追加的哨兵序列：Readability 会把其中的英文逗号计入评分。 */
const CJK_SENTINEL = "\u200c,";
const CJK_PUNCT_REGEX = /([，。；：！？])/g;

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 从原始 HTML 字符串中提取文章正文，返回 Markdown 与 Readability 元数据。
 *
 * @param html    原始 HTML 字符串。
 * @param baseUrl 页面原始 URL，用于将相对路径解析为绝对路径。必填。
 */
export function extractArticle(
  html: string,
  baseUrl: string,
  options: ArticleExtractOptions = {},
): ArticleExtractResult {
  if (!baseUrl) {
    throw new Error(
      "[html-to-markdown] baseUrl 为必填：否则无法把相对链接 / 图片解析为绝对地址。",
    );
  }
  const { document, lang } = prepareArticleDocument(html, baseUrl, options);
  return extractArticleFromDocument(document, baseUrl, lang, options);
}

/**
 * 仅做「构建 DOM + 预清洗」，返回 document 与 lang。
 *
 * 上层路由（index.ts）会在 auto / list 模式下复用此结果，避免重复解析。
 * 注意：返回的 document 已不再含 script / style / 广告等噪音，可安全用于模式探测。
 */
export function prepareArticleDocument(
  html: string,
  baseUrl: string,
  options: ArticleExtractOptions = {},
): PreparedDocument {
  const { removeSelectors = [] } = options;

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

  // 预清洗：硬移除确定性噪音
  //   注意 Readability 会剥离 class 属性，所以 class-based 过滤必须前置在此处。
  preStrip(document, removeSelectors);

  // 把 <code class="language-xxx"> 的语言标识落到 data-lang 上，
  // 因为 Readability 会移除大多数 class，但保留 data-* 属性。
  preserveCodeLanguage(document);

  return { document, lang };
}

/**
 * 从「已预清洗」的 Document 中提取文章正文。
 *
 * 调用方应先用 `prepareArticleDocument` 构建并预清洗 document。
 * 此函数会修改 document（调用 Readability 时会克隆，所以原 document 安全），
 * 但会在内部追加 CJK 哨兵——若不希望污染原文档，请传 clone。
 */
export function extractArticleFromDocument(
  document: Document,
  baseUrl: string,
  lang: string | null,
  options: ArticleExtractOptions = {},
): ArticleExtractResult {
  const {
    includeTitle = true,
    includeSource = false,
    normalizeCjkPunctuation = false,
    enableFallback = true,
    turndownOptions,
  } = options;

  // 1) 中文标点「附加」哨兵（不修改原字符，安全无副作用）
  if (normalizeCjkPunctuation) {
    appendCjkSentinel(document);
  }

  // 2) 可读性预判 + Readability 解析
  //    克隆文档以避免 Readability 把原文档清空，影响降级策略。
  const documentClone = document.cloneNode(true) as Document;
  const readable = isProbablyReaderable(documentClone, {
    minContentLength: 120,
  });
  let article: ReadabilityResult | null = null;
  if (readable) {
    article = new Readability(documentClone, {
      keepClasses: false,
      disableJSONLD: false,
      classesToPreserve: ["language"],
    }).parse() as ReadabilityResult | null;
  }

  // 3) 若启用了哨兵，这里把 Readability 输出里的哨兵字符串删掉
  let contentHtml: string | null = article?.content ?? null;
  if (contentHtml && normalizeCjkPunctuation) {
    contentHtml = stripCjkSentinel(contentHtml);
  }

  // 4) 走正常路径还是降级路径？
  let usedFallback = false;
  if (!contentHtml) {
    if (!enableFallback) {
      throw new Error(
        "[html-to-markdown] Readability 未能识别正文，且 enableFallback=false。",
      );
    }
    usedFallback = true;
    contentHtml = fallbackExtract(document, normalizeCjkPunctuation);
  }

  // 5) URL 绝对化 + 二次清洗
  const cleanedHtml = postProcessHtml(contentHtml, baseUrl);

  // 6) Turndown 转 Markdown
  const turndownService = buildTurndownService(turndownOptions);
  let markdown = turndownService.turndown(cleanedHtml);

  // 7) 后处理：空白压缩、去首尾空白
  markdown = squeezeBlankLines(markdown).trim();

  // 8) 拼接顶部元信息
  const title =
    sanitizeTitle(article?.title) ?? extractFallbackTitle(document);
  const byline = sanitizeTitle(article?.byline);
  const excerpt = sanitizeTitle(article?.excerpt);
  const siteName = sanitizeTitle(article?.siteName);

  if (includeSource) {
    markdown = `> Source: <${baseUrl}>\n\n${markdown}`;
  }
  if (includeTitle && title) {
    markdown = `# ${title}\n\n${markdown}`;
  }

  return {
    title,
    byline,
    excerpt,
    siteName,
    lang,
    contentHtml: cleanedHtml,
    markdown,
    usedFallback,
  };
}

// ---------------------------------------------------------------------------
// 阶段函数
// ---------------------------------------------------------------------------

function preStrip(document: Document, extraSelectors: string[]): void {
  const selector = [
    HARD_STRIP_SELECTOR,
    DEFAULT_POST_STRIP_SELECTOR,
    ...extraSelectors,
  ]
    .filter(Boolean)
    .join(",");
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
 * 给 body 内所有文本节点里的中文标点「追加」哨兵序列 `\u200c,`。
 * 这不会改动任何原有字符，也不会影响 href / src 等属性。
 */
function appendCjkSentinel(document: Document): void {
  const root = document.body ?? document.documentElement;
  const walker = document.createTreeWalker(root, 0x4 /* SHOW_TEXT */);
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue ?? "";
    if (text && CJK_PUNCT_REGEX.test(text)) {
      CJK_PUNCT_REGEX.lastIndex = 0;
      node.nodeValue = text.replace(CJK_PUNCT_REGEX, `$1${CJK_SENTINEL}`);
    }
    node = walker.nextNode();
  }
}

/** 移除 HTML 字符串里所有哨兵序列。 */
function stripCjkSentinel(contentHtml: string): string {
  if (!contentHtml.includes(CJK_SENTINEL)) return contentHtml;
  return contentHtml.split(CJK_SENTINEL).join("");
}

/**
 * 降级提取：移除显式的 header/footer/nav/aside 等，直接把剩余 body 当正文。
 * 只在 Readability 判定失败时使用。
 */
function fallbackExtract(
  document: Document,
  normalizedCjk: boolean,
): string {
  const doc = document.cloneNode(true) as Document;
  doc
    .querySelectorAll(
      [
        "header",
        "footer",
        "nav",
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
        "[role='navigation']",
        "[role='banner']",
        "[role='contentinfo']",
      ].join(","),
    )
    .forEach((el) => el.remove());
  const html = doc.body ? doc.body.innerHTML : doc.documentElement.innerHTML;
  return normalizedCjk ? stripCjkSentinel(html) : html;
}

/**
 * 后处理 HTML：
 *   - 把 img[src] / a[href] / source[srcset] / video[poster] 等绝对化
 *   - 剪掉残留的广告/分享等节点
 *   - 去除空的 <p>、<div>、<span>
 */
function postProcessHtml(contentHtml: string, baseUrl: string): string {
  const dom = new JSDOM(`<body>${contentHtml}</body>`, { url: baseUrl });
  const { document } = dom.window;

  // 二次过滤：残留广告 / 分享按钮
  document
    .querySelectorAll(DEFAULT_POST_STRIP_SELECTOR)
    .forEach((el) => el.remove());

  absolutizeAttr(document, "a", "href", baseUrl);
  absolutizeAttr(document, "img", "src", baseUrl);
  absolutizeAttr(document, "img", "data-src", baseUrl, "src");
  absolutizeAttr(document, "source", "src", baseUrl);
  absolutizeAttr(document, "video", "src", baseUrl);
  absolutizeAttr(document, "video", "poster", baseUrl);
  absolutizeAttr(document, "audio", "src", baseUrl);

  // srcset 需要单独处理：逗号分隔的 URL 列表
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
    // 锚点 / 伪协议不解析
    if (/^(#|javascript:|mailto:|tel:|data:)/i.test(raw)) return;
    const resolved = safeResolve(raw, baseUrl);
    el.setAttribute(writeToAttr, resolved);
  });
}

function safeResolve(url: string, baseUrl: string): string {
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return url;
  }
}

/** 反复删除空的段落/容器标签。 */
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

function buildTurndownService(
  overrides?: TurndownService.Options,
): TurndownService {
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
    hr: "---",
    ...overrides,
  });

  service.use(gfm);

  // <figcaption> → 斜体说明
  service.addRule("figcaption", {
    filter: "figcaption",
    replacement: (content) => {
      const trimmed = content.trim();
      return trimmed ? `\n\n*${trimmed}*\n\n` : "";
    },
  });

  // <figure> → 展开子节点
  service.addRule("figure", {
    filter: "figure",
    replacement: (content) => `\n\n${content.trim()}\n\n`,
  });

  // 带语言标识的 fenced code block
  service.addRule("fencedCodeWithLang", {
    filter: (node) => {
      return (
        node.nodeName === "PRE" &&
        node.firstChild !== null &&
        (node.firstChild as HTMLElement).nodeName === "CODE"
      );
    },
    replacement: (_content, node) => {
      const codeEl = (node as HTMLElement).firstChild as HTMLElement;
      const lang = detectLanguage(codeEl) || detectLanguage(node as HTMLElement);
      const raw = codeEl.textContent ?? "";
      const fence = "```";
      return `\n\n${fence}${lang}\n${raw.replace(/\n+$/g, "")}\n${fence}\n\n`;
    },
  });

  // 行内 <code>
  service.addRule("inlineCode", {
    filter: (node) => {
      return (
        node.nodeName === "CODE" &&
        (!node.parentNode || node.parentNode.nodeName !== "PRE")
      );
    },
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

  // 丢弃纯锚点链接 <a name="..."></a>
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
  // data-lang 最可靠（已在 preserveCodeLanguage 阶段保留）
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
