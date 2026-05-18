/**
 * 总入口：网页爬取 → 结构化 JSON
 *
 * 职责：
 *   1) 用 fetcher 拉取目标 URL 的渲染后 HTML
 *   2) 若用户未指定模式，自动判定是 article 还是 feed
 *   3) 分发到 article / feed 管线并返回固定结构
 *
 * 对外只暴露 `crawl({ url, mode })` 一个函数。
 */

import { fetchHtml } from "./fetcher";
import {
  detectArticleByMeta,
  extractArticleFromDocument,
  prepareDocument,
  tryExtractArticle,
} from "./article";
import { detectFeed, extractFeedFromDocument } from "./feed";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export type CrawlMode = "article" | "feed" | "auto";

export interface CrawlInput {
  /** 目标爬取的地址 */
  url: string;
  /** 预设爬取模式：article=单篇文章，feed=文章列表，auto=自动检测 */
  mode?: CrawlMode;
}

export interface CrawlFeedItem {
  /** 文章标题 */
  title: string;
  /** 文章小结，没有为空 */
  summary: string;
  /** 文章详情页的链接 */
  link: string;
  /** 文章日期，取最接近的字符串 */
  date: string;
  /** 文章标签 */
  tag: string[];
}

export interface CrawlResult {
  /** 被爬网站的标题 */
  title: string;
  /** 自动检测是文章详情页，还是文章列表 */
  mode: "article" | "feed";
  /** 只有判断是 feed 流才返回 items，否则为 [] */
  items?: CrawlFeedItem[];
  /** 检测到目标页面是 article，才返回页面主体内容 */
  markdown?: string;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 爬取目标 URL，返回结构化结果。
 */
export async function crawl(input: CrawlInput): Promise<CrawlResult> {
  const url = input.url?.trim();
  if (!url) {
    throw new Error("[crawl] url 为必填参数");
  }
  const mode: CrawlMode = input.mode ?? "auto";

  // 1) 抓取
  const html = await fetchHtml(url);

  // 2) 一次解析、预清洗，供探测与提取共用
  const { document } = prepareDocument(html, url);

  // 3) 路由
  if (mode === "feed") {
    return runFeed(document, url);
  }
  if (mode === "article") {
    return runArticle(document, url);
  }

  // auto：按信号强度从高到低逐级判定。前面的层级越强、越确定，越不需要
  // 走后面的 DOM 启发式（启发式在带 nav/侧边栏的文章页上最容易翻车）。
  //
  //   ┌────────────────────────────────────────────────────────┐
  //   │ Layer 1: 强信号（站点自己声明的元数据 / URL 形式）     │
  //   │   - JSON-LD @type 含 Article/NewsArticle/BlogPosting   │
  //   │   - <meta property="og:type" content="article|news…">  │
  //   │   - article:published_time 等发布时间 meta             │
  //   │   - URL 命中 /p/<id>、/article/<…>、/2024/01/01/<…>    │
  //   │ 命中即返回 article，跳过 Readability 与 feed 探测。    │
  //   ├────────────────────────────────────────────────────────┤
  //   │ Layer 2: 真跑 Readability                              │
  //   │   抽出正文 → article；抽不出 → 继续往下。              │
  //   ├────────────────────────────────────────────────────────┤
  //   │ Layer 3: feed 启发式（重复兄弟卡片）                   │
  //   │   命中且能抽出 items → feed。                          │
  //   ├────────────────────────────────────────────────────────┤
  //   │ Layer 4: 兜底走文章管线（fallbackExtract 用 body）     │
  //   └────────────────────────────────────────────────────────┘
  if (detectArticleByMeta(document, url)) {
    return runArticle(document, url);
  }

  const article = tryExtractArticle(document, url);
  if (article) {
    return {
      title: article.title,
      mode: "article",
      items: [],
      markdown: article.markdown,
    };
  }

  if (detectFeed(document)) {
    const feedResult = tryFeed(document, url);
    if (feedResult) return feedResult;
  }

  return runArticle(document, url);
}

// ---------------------------------------------------------------------------
// 分发管线
// ---------------------------------------------------------------------------

function runArticle(document: Document, url: string): CrawlResult {
  const { title, markdown } = extractArticleFromDocument(document, url);
  return { title, mode: "article", items: [], markdown };
}

function runFeed(document: Document, url: string): CrawlResult {
  const result = tryFeed(document, url);
  if (result) return result;
  throw new Error(
    "[crawl] mode=feed 但未能识别出列表卡片。请检查页面或改用 mode=auto。",
  );
}

function tryFeed(document: Document, url: string): CrawlResult | null {
  const feed = extractFeedFromDocument(document, url);
  if (!feed) return null;
  return {
    title: feed.title,
    mode: "feed",
    items: feed.items,
  };
}

// ---------------------------------------------------------------------------
// 重新导出
// ---------------------------------------------------------------------------

export { fetchHtml, closeBrowser } from "./fetcher";
export { createServer } from "./server";
