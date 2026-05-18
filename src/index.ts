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
  extractArticleFromDocument,
  looksLikeArticle,
  prepareDocument,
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

  // auto：先用 Readability 启发式判断「是否像一篇文章」，是 → 直接走文章管线。
  // 这一步是必要的：文章详情页常常带导航条/侧边栏/推荐位等同签名兄弟，
  // 若先跑 detectFeed，会被这些噪音误判成 feed，永远轮不到 Readability 抽正文。
  if (looksLikeArticle(document)) {
    return runArticle(document, url);
  }

  // 不像文章，再去探测列表特征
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
