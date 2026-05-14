/**
 * 总入口：网页 → Markdown
 *
 * 本文件只承担三件事：
 *   1. 定义对外的公共类型（WebToMarkdownOptions / ExtractedArticle / PageMode）
 *   2. 把入参按「页面模式」分发到对应管线：
 *        - 详情页：./article.ts
 *        - 列表/Feed 页：./feed.ts
 *   3. 重新导出两条管线的核心类型，便于库使用者直接 import
 *
 * 真正的算法实现分别住在 article.ts 与 feed.ts 中，本文件不参与具体提取。
 */

import {
  extractArticleFromDocument,
  prepareArticleDocument,
  type ArticleExtractOptions,
  type ArticleExtractResult,
} from "./article";
import {
  detectListMode,
  extractFeed,
  renderFeedMarkdown,
  type FeedExtractResult,
  type FeedOutputStyle,
} from "./feed";

export type {
  ArticleExtractOptions,
  ArticleExtractResult,
} from "./article";

export type {
  FeedItem,
  FeedExtractResult,
  FeedOutputStyle,
} from "./feed";

export type {
  FetchMode,
  WaitUntilEvent,
  BlockableResource,
  FetcherOptions,
} from "./fetcher";

export type { SharedBrowserOptions } from "./renderer";
export type { ServerConfig } from "./server";

// 同时显式 re-export 详情页 / 列表页 / 抓取层 / 渲染单例 / HTTP 服务的公共入口
export {
  extractArticle,
  extractArticleFromDocument,
  prepareArticleDocument,
} from "./article";
export { extractFeed, renderFeedMarkdown, detectListMode } from "./feed";
export { fetchHtml } from "./fetcher";
export {
  getSharedBrowser,
  closeSharedBrowser,
  isSharedBrowserReady,
} from "./renderer";
export { createServer } from "./server";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

/**
 * 页面模式：
 *   - "article"：强制走文章详情页管线（Readability）
 *   - "list"   ：强制走列表 / Feed 页管线
 *   - "auto"   ：先按列表特征探测，命中则走列表管线，否则走文章管线（默认）
 */
export type PageMode = "auto" | "article" | "list";

/**
 * 总入口的 options。继承自详情页 options，并叠加 list 模式相关字段。
 */
export interface WebToMarkdownOptions extends ArticleExtractOptions {
  /** 页面模式，默认 "auto"。 */
  mode?: PageMode;
  /** 列表模式的渲染样式，默认 "simple"。 */
  listOutput?: FeedOutputStyle;
  /** 列表模式下的重复兄弟最少条目数，默认 5。 */
  listMinItems?: number;
}

/**
 * 总入口的返回值：在 ArticleExtractResult 基础上追加路由信息。
 * 列表模式下 `contentHtml` 为空字符串，`feed` 字段提供结构化卡片数据。
 */
export interface ExtractedArticle extends ArticleExtractResult {
  /** 实际命中的页面模式：article | list。 */
  mode: "article" | "list";
  /** 仅在 mode==="list" 时存在，提供结构化的卡片数据。 */
  feed?: FeedExtractResult;
}

// ---------------------------------------------------------------------------
// 总入口
// ---------------------------------------------------------------------------

/**
 * 将 HTML 字符串转换为 Markdown（仅返回 markdown 字符串）。
 *
 * @param html    原始 HTML 字符串。
 * @param baseUrl 页面原始 URL，用于将相对路径解析为绝对路径。必填。
 * @param options 可选参数（含模式、列表渲染样式等）。
 */
export function webToMarkdown(
  html: string,
  baseUrl: string,
  options: WebToMarkdownOptions = {},
): string {
  return extract(html, baseUrl, options).markdown;
}

/**
 * 将 HTML 字符串转换为 Markdown，并附带结构化元数据。
 *
 * 这是「文章详情页管线」与「列表/Feed 页管线」的总入口，自动按 `options.mode`
 * 进行路由。每条管线的具体实现位于对应模块（article.ts / feed.ts）。
 */
export function extract(
  html: string,
  baseUrl: string,
  options: WebToMarkdownOptions = {},
): ExtractedArticle {
  if (!baseUrl) {
    throw new Error(
      "[html-to-markdown] baseUrl 为必填：否则无法把相对链接 / 图片解析为绝对地址。",
    );
  }

  const mode: PageMode = options.mode ?? "auto";

  // 1) 准备 DOM（一次解析、一次预清洗，供探测 / 文章 / 列表三个分支共用）
  const { document, lang } = prepareArticleDocument(html, baseUrl, options);

  // 2) 模式判定：list / auto 探测命中 → 走列表管线
  const listMinItems = options.listMinItems ?? 5;
  const shouldGoList =
    mode === "list" ||
    (mode === "auto" && detectListMode(document, { listMinItems }));

  if (shouldGoList) {
    const feedResult = runFeedPipeline(document, baseUrl, lang, {
      listMinItems,
      listOutput: options.listOutput ?? "simple",
      includeTitle: options.includeTitle ?? true,
      includeSource: options.includeSource ?? false,
    });
    if (feedResult) return feedResult;

    // 强制 list 但未识别 → 报错；auto 则继续往下走文章管线作为兜底。
    if (mode === "list") {
      throw new Error(
        "[html-to-markdown] mode=list 但未能识别出列表卡片。请检查页面或改用 mode=auto。",
      );
    }
  }

  // 3) 文章管线（复用已预清洗的 document，避免重复解析）
  const articleResult = extractArticleFromDocument(
    document,
    baseUrl,
    lang,
    options,
  );
  return { ...articleResult, mode: "article" };
}

// ---------------------------------------------------------------------------
// 列表 / Feed 管线适配层
// ---------------------------------------------------------------------------

interface FeedPipelineOptions {
  listMinItems: number;
  listOutput: FeedOutputStyle;
  includeTitle: boolean;
  includeSource: boolean;
}

/**
 * 把 feed.ts 的结构化输出适配成 ExtractedArticle 形态，便于上层透明使用。
 * 失败返回 null（让上层决定是否回退到文章管线）。
 */
function runFeedPipeline(
  document: Document,
  baseUrl: string,
  lang: string | null,
  opts: FeedPipelineOptions,
): ExtractedArticle | null {
  const feed = extractFeed(document, baseUrl, {
    listMinItems: opts.listMinItems,
  });
  if (!feed) return null;

  let markdown = renderFeedMarkdown(feed, opts.listOutput);
  // JSON 输出本身就是一个完整对象，外面不再叠加 title/source。
  if (opts.listOutput !== "json") {
    if (opts.includeSource) {
      markdown = `> Source: <${baseUrl}>\n\n${markdown}`;
    }
    if (opts.includeTitle && feed.pageTitle) {
      markdown = `# ${feed.pageTitle}\n\n${markdown}`;
    }
  }

  return {
    title: feed.pageTitle,
    byline: null,
    excerpt: null,
    siteName: feed.siteName,
    lang,
    contentHtml: "",
    markdown,
    usedFallback: false,
    mode: "list",
    feed,
  };
}
