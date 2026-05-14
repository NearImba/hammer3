/**
 * 列表页 / Feed 类页面提取管线
 *
 * 与文章详情页（Readability）正交：当页面是「N 个重复卡片」组成的索引页时，
 * Readability 会因为「文字密度低 + 链接密度高」把所有条目识别为噪音，
 * 这里用「重复兄弟检测 + 字段启发式」补这条路径。
 *
 * 提取策略（优先级从高到低）：
 *   1) JSON-LD 嗅探：解析 <script type="application/ld+json"> 中的 ItemList
 *   2) 通用启发式：扫描 DOM，找出连续 ≥ N 个同签名兄弟组成的「卡片组」
 *
 * 全程确定性，不依赖任何 LLM。
 */

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface FeedItem {
  title: string;
  url: string;
  summary?: string;
  image?: string;
  author?: string;
  date?: string;
  tags?: string[];
  metrics?: {
    likes?: number;
    comments?: number;
    views?: number;
  };
}

export interface FeedExtractResult {
  pageTitle: string | null;
  siteName: string | null;
  items: FeedItem[];
  /** 命中的提取路径，用于排错。 */
  source: "json-ld" | "heuristic";
}

export type FeedOutputStyle = "simple" | "table" | "card" | "json";

export interface FeedExtractOptions {
  /** 重复兄弟的最少条目数，低于此数视为噪音；默认 5。 */
  listMinItems?: number;
}

export interface DetectListOptions extends FeedExtractOptions {
  /** 链接密度阈值，超过则倾向判定为列表页；默认 0.5。 */
  linkDensityThreshold?: number;
}

// ---------------------------------------------------------------------------
// 模式探测
// ---------------------------------------------------------------------------

/**
 * 给定一个（已经过 preStrip 的）Document，判定它更像「列表页」还是「文章页」。
 *
 * 任一强信号命中即返回 true：
 *   • 含可解析的 JSON-LD ItemList
 *   • 链接密度过高（导航 / 卡片墙）
 *   • 能找到一组 ≥ N 个的重复兄弟卡片
 */
export function detectListMode(
  document: Document,
  opts: DetectListOptions = {},
): boolean {
  const { listMinItems = 5, linkDensityThreshold = 0.5 } = opts;

  if (extractFromJsonLd(document, "https://placeholder.local").length > 0) {
    return true;
  }

  if (findRepeatingGroup(document, listMinItems)) {
    return true;
  }

  if (computeLinkDensity(document) > linkDensityThreshold) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 从已构建好的 Document 中提取列表。失败返回 null。
 */
export function extractFeed(
  document: Document,
  baseUrl: string,
  opts: FeedExtractOptions = {},
): FeedExtractResult | null {
  const { listMinItems = 5 } = opts;

  const jsonItems = extractFromJsonLd(document, baseUrl);
  if (jsonItems.length > 0) {
    return {
      pageTitle: extractPageTitle(document),
      siteName: extractSiteName(document),
      items: jsonItems,
      source: "json-ld",
    };
  }

  const group = findRepeatingGroup(document, listMinItems);
  if (!group) return null;

  const items: FeedItem[] = [];
  for (const card of group.items) {
    const item = extractItemFields(card, baseUrl);
    if (item) items.push(item);
  }

  if (items.length === 0) return null;

  return {
    pageTitle: extractPageTitle(document),
    siteName: extractSiteName(document),
    items,
    source: "heuristic",
  };
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

/**
 * 把结构化 FeedExtractResult 渲染为 Markdown / JSON。
 * 不带顶部 H1 标题与 Source 注释，由调用方按 includeTitle/includeSource 决定。
 */
export function renderFeedMarkdown(
  feed: FeedExtractResult,
  style: FeedOutputStyle = "simple",
): string {
  switch (style) {
    case "json":
      return JSON.stringify(feed, null, 2);
    case "table":
      return renderTable(feed);
    case "card":
      return renderCard(feed);
    case "simple":
    default:
      return renderSimple(feed);
  }
}

function renderSimple(feed: FeedExtractResult): string {
  const lines: string[] = [];
  feed.items.forEach((item, idx) => {
    const head = `${idx + 1}. [${escapeMd(item.title)}](${item.url})`;
    const meta = formatMeta(item);
    const summary = item.summary ? `\n   > ${escapeMd(item.summary)}` : "";
    lines.push(meta ? `${head} — ${meta}${summary}` : `${head}${summary}`);
  });
  return lines.join("\n");
}

function renderCard(feed: FeedExtractResult): string {
  const blocks: string[] = [];
  feed.items.forEach((item) => {
    const lines: string[] = [];
    lines.push(`## [${escapeMd(item.title)}](${item.url})`);
    if (item.image) lines.push(`\n![](${item.image})`);
    if (item.summary) lines.push(`\n> ${escapeMd(item.summary)}`);
    const meta = formatMeta(item);
    if (meta) lines.push(`\n— ${meta}`);
    blocks.push(lines.join("\n"));
  });
  return blocks.join("\n\n");
}

function renderTable(feed: FeedExtractResult): string {
  const hasAuthor = feed.items.some((i) => i.author);
  const hasDate = feed.items.some((i) => i.date);
  const hasLikes = feed.items.some((i) => i.metrics?.likes !== undefined);
  const hasComments = feed.items.some(
    (i) => i.metrics?.comments !== undefined,
  );
  const hasViews = feed.items.some((i) => i.metrics?.views !== undefined);

  const headers = ["标题"];
  if (hasAuthor) headers.push("作者");
  if (hasDate) headers.push("时间");
  if (hasLikes) headers.push("👍");
  if (hasComments) headers.push("💬");
  if (hasViews) headers.push("👁");

  const lines: string[] = [];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);

  for (const item of feed.items) {
    const row: string[] = [
      `[${escapeTable(item.title)}](${item.url})`,
    ];
    if (hasAuthor) row.push(escapeTable(item.author ?? ""));
    if (hasDate) row.push(escapeTable(item.date ?? ""));
    if (hasLikes) row.push(formatNumber(item.metrics?.likes));
    if (hasComments) row.push(formatNumber(item.metrics?.comments));
    if (hasViews) row.push(formatNumber(item.metrics?.views));
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines.join("\n");
}

function formatMeta(item: FeedItem): string {
  const parts: string[] = [];
  if (item.author) parts.push(item.author);
  if (item.date) parts.push(item.date);
  if (item.metrics?.likes !== undefined) parts.push(`👍 ${item.metrics.likes}`);
  if (item.metrics?.comments !== undefined)
    parts.push(`💬 ${item.metrics.comments}`);
  if (item.metrics?.views !== undefined) parts.push(`👁 ${item.metrics.views}`);
  if (item.tags && item.tags.length > 0) parts.push(item.tags.join(", "));
  return parts.join(" · ");
}

function escapeMd(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function escapeTable(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function formatNumber(n: number | undefined): string {
  return n === undefined ? "" : String(n);
}

// ---------------------------------------------------------------------------
// JSON-LD 嗅探
// ---------------------------------------------------------------------------

function extractFromJsonLd(document: Document, baseUrl: string): FeedItem[] {
  const scripts = document.querySelectorAll(
    'script[type="application/ld+json"]',
  );
  const collected: unknown[] = [];
  scripts.forEach((script) => {
    const raw = script.textContent;
    if (!raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    collectItemLists(parsed, collected);
  });

  const items: FeedItem[] = [];
  for (const raw of collected) {
    const item = jsonLdElementToFeedItem(raw, baseUrl);
    if (item) items.push(item);
  }
  return items;
}

function collectItemLists(node: unknown, out: unknown[]): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) collectItemLists(child, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  const type = obj["@type"];
  if (isListType(type)) {
    const elements = obj.itemListElement;
    if (Array.isArray(elements)) {
      for (const el of elements) out.push(el);
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") collectItemLists(value, out);
  }
}

function isListType(type: unknown): boolean {
  if (typeof type === "string") {
    return type === "ItemList" || type === "CollectionPage";
  }
  if (Array.isArray(type)) {
    return type.some((t) => t === "ItemList" || t === "CollectionPage");
  }
  return false;
}

function jsonLdElementToFeedItem(
  raw: unknown,
  baseUrl: string,
): FeedItem | null {
  if (!raw || typeof raw !== "object") return null;
  const node = raw as Record<string, unknown>;

  const inner =
    node.item && typeof node.item === "object"
      ? (node.item as Record<string, unknown>)
      : node;

  const url = safeResolve(
    stringOf(inner.url) ?? stringOf(inner["@id"]) ?? "",
    baseUrl,
  );
  const title = (stringOf(inner.name) ?? stringOf(inner.headline) ?? "").trim();
  if (!title || !url) return null;

  const item: FeedItem = { title, url };

  const desc = stringOf(inner.description);
  if (desc) item.summary = desc.trim();

  const image = jsonLdExtractImage(inner.image, baseUrl);
  if (image) item.image = image;

  const author = jsonLdExtractAuthor(inner.author);
  if (author) item.author = author;

  const date =
    stringOf(inner.datePublished) ??
    stringOf(inner.dateCreated) ??
    stringOf(inner.dateModified);
  if (date) item.date = date;

  return item;
}

function jsonLdExtractImage(value: unknown, baseUrl: string): string | undefined {
  if (typeof value === "string") return safeResolve(value, baseUrl);
  if (Array.isArray(value) && value.length > 0) {
    const first = value[0];
    if (typeof first === "string") return safeResolve(first, baseUrl);
    if (first && typeof first === "object") {
      const url = stringOf((first as Record<string, unknown>).url);
      if (url) return safeResolve(url, baseUrl);
    }
  }
  if (value && typeof value === "object") {
    const url = stringOf((value as Record<string, unknown>).url);
    if (url) return safeResolve(url, baseUrl);
  }
  return undefined;
}

function jsonLdExtractAuthor(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value) && value.length > 0) {
    return jsonLdExtractAuthor(value[0]);
  }
  if (value && typeof value === "object") {
    const name = stringOf((value as Record<string, unknown>).name);
    if (name) return name.trim() || undefined;
  }
  return undefined;
}

function stringOf(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

// ---------------------------------------------------------------------------
// 通用启发式：重复兄弟签名检测
// ---------------------------------------------------------------------------

interface RepeatingGroup {
  container: Element;
  items: Element[];
  score: number;
}

/**
 * 扫描所有元素，找出「连续 ≥ N 个同签名兄弟」构成的最佳卡片组。
 *
 * 「签名」= tagName + 归一化后的 class 集合。
 * 评分综合考虑：条目数、平均文本长度、链接覆盖率、图片覆盖率。
 */
function findRepeatingGroup(
  document: Document,
  minItems: number,
): RepeatingGroup | null {
  const body = document.body;
  if (!body) return null;

  let best: RepeatingGroup | null = null;

  const candidates = body.querySelectorAll("*");
  candidates.forEach((container) => {
    const children = Array.from(container.children);
    if (children.length < minItems) return;

    const groups = groupBySignature(children);
    for (const group of groups) {
      if (group.length < minItems) continue;
      const score = scoreGroup(group);
      if (score <= 0) continue;
      if (!best || score > best.score) {
        best = { container, items: group, score };
      }
    }
  });

  return best;
}

function groupBySignature(children: Element[]): Element[][] {
  if (children.length === 0) return [];
  const groups: Element[][] = [];
  let current: Element[] = [children[0]];
  let currentSig = signatureOf(children[0]);
  for (let i = 1; i < children.length; i += 1) {
    const sig = signatureOf(children[i]);
    if (sig === currentSig) {
      current.push(children[i]);
    } else {
      groups.push(current);
      current = [children[i]];
      currentSig = sig;
    }
  }
  groups.push(current);
  return groups;
}

/** 元素签名：tagName + 归一化后的关键 class，对 CSS-in-JS 的随机后缀有一定鲁棒性。 */
function signatureOf(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const raw = (el.getAttribute("class") ?? "").split(/\s+/);
  const classes: string[] = [];
  for (const c of raw) {
    const n = normalizeClass(c);
    if (n) classes.push(n);
  }
  classes.sort();
  return `${tag}#${classes.join(".")}`;
}

function normalizeClass(c: string): string {
  if (!c) return "";
  if (c.length > 32) return ""; // 大概率是哈希
  if (/^_/.test(c)) return ""; // CSS Module 的私有前缀
  if (/^css-[a-z0-9]+$/i.test(c)) return ""; // emotion 风格
  if (/^[a-z0-9_-]+__[a-z0-9_-]+--[a-z0-9_-]+$/i.test(c)) {
    // BEM 修饰符差异较大，统一取 block__element 部分
    return c.replace(/--[a-z0-9_-]+$/i, "");
  }
  if (/-[a-f0-9]{5,}$/i.test(c)) return c.replace(/-[a-f0-9]{5,}$/i, "");
  return c.toLowerCase();
}

function scoreGroup(items: Element[]): number {
  const n = items.length;
  let textTotal = 0;
  let linkCount = 0;
  let imgCount = 0;
  let headingCount = 0;
  for (const it of items) {
    textTotal += (it.textContent ?? "").trim().length;
    if (it.querySelector("a[href]")) linkCount += 1;
    if (it.querySelector("img,picture,[style*=background-image]")) imgCount += 1;
    if (it.querySelector("h1,h2,h3,h4,h5,h6")) headingCount += 1;
  }
  const avgText = textTotal / n;
  const linkRate = linkCount / n;
  const imgRate = imgCount / n;
  const headingRate = headingCount / n;

  // 几乎所有条目都必须含链接，否则不是文章卡片
  if (linkRate < 0.6) return 0;
  // 平均文本太短（导航条）或太长（被误识别成正文段落）都过滤
  if (avgText < 8 || avgText > 4000) return 0;

  return (
    n * Math.log10(avgText + 1) +
    5 * linkRate +
    3 * imgRate +
    2 * headingRate
  );
}

// ---------------------------------------------------------------------------
// 字段抽取
// ---------------------------------------------------------------------------

function extractItemFields(card: Element, baseUrl: string): FeedItem | null {
  const title = extractTitle(card);
  if (!title) return null;
  const url = extractUrl(card, title, baseUrl);
  if (!url) return null;

  const item: FeedItem = { title, url };

  const summary = extractSummary(card, title);
  if (summary) item.summary = summary;

  const image = extractImage(card, baseUrl);
  if (image) item.image = image;

  const author = extractAuthor(card);
  if (author) item.author = author;

  const date = extractDate(card);
  if (date) item.date = date;

  const tags = extractTags(card);
  if (tags) item.tags = tags;

  const metrics = extractMetrics(card);
  if (metrics) item.metrics = metrics;

  return item;
}

function extractTitle(card: Element): string {
  const heading = card.querySelector("h1,h2,h3,h4,h5,h6");
  const ht = heading?.textContent?.trim();
  if (ht) return collapse(ht);

  const titled = card.querySelector("a[title]");
  if (titled) {
    const t = titled.getAttribute("title")?.trim();
    if (t) return collapse(t);
  }

  let longest = "";
  card.querySelectorAll("a").forEach((a) => {
    const t = (a.textContent ?? "").trim();
    if (t.length > longest.length) longest = t;
  });
  return collapse(longest);
}

function extractUrl(card: Element, title: string, baseUrl: string): string {
  const links = Array.from(card.querySelectorAll("a[href]"));

  for (const a of links) {
    const href = a.getAttribute("href");
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
    const text = collapse((a.textContent ?? "").trim());
    if (text && text.includes(title)) {
      return safeResolve(href, baseUrl);
    }
  }
  for (const a of links) {
    const href = a.getAttribute("href");
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
    return safeResolve(href, baseUrl);
  }
  return "";
}

function extractSummary(card: Element, title: string): string | undefined {
  const candidates = card.querySelectorAll("p,div,span");
  let best = "";
  candidates.forEach((el) => {
    if (el.querySelector("h1,h2,h3,h4,h5,h6")) return;
    if (el.children.length > 3) return; // 容器节点，跳过
    const text = collapse((el.textContent ?? "").trim());
    if (!text) return;
    if (text === title || title.includes(text) || text.includes(title)) return;
    if (text.length < 20 || text.length > 500) return;
    if (text.length > best.length) best = text;
  });
  return best || undefined;
}

function extractImage(card: Element, baseUrl: string): string | undefined {
  const imgs = Array.from(card.querySelectorAll("img"));
  for (const img of imgs) {
    const src =
      img.getAttribute("src") ||
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src");
    if (!src) continue;
    if (/^data:image\/[^;]+;base64,/i.test(src) && src.length < 200) continue;
    const w = parseInt(img.getAttribute("width") ?? "", 10);
    const h = parseInt(img.getAttribute("height") ?? "", 10);
    if ((Number.isFinite(w) && w > 0 && w < 40) || (Number.isFinite(h) && h > 0 && h < 40)) {
      continue;
    }
    return safeResolve(src, baseUrl);
  }
  return undefined;
}

function extractAuthor(card: Element): string | undefined {
  const el =
    card.querySelector("[rel='author']") ??
    card.querySelector("[class*='author' i]") ??
    card.querySelector("[class*='username' i]") ??
    card.querySelector("[class*='nickname' i]");
  if (!el) return undefined;
  const t = collapse((el.textContent ?? "").trim());
  return t && t.length < 80 ? t : undefined;
}

function extractDate(card: Element): string | undefined {
  const time = card.querySelector("time");
  if (time) {
    const dt = time.getAttribute("datetime");
    if (dt) return dt;
    const t = collapse((time.textContent ?? "").trim());
    if (t) return t;
  }
  const el =
    card.querySelector("[class*='date' i]") ??
    card.querySelector("[class*='time' i]") ??
    card.querySelector("[class*='publish' i]");
  if (el) {
    const t = collapse((el.textContent ?? "").trim());
    if (t && t.length < 50) return t;
  }
  return undefined;
}

function extractTags(card: Element): string[] | undefined {
  const els = card.querySelectorAll(
    "[class*='tag' i] a, a[rel='tag'], [class*='category' i] a, [class*='label' i] a",
  );
  const tags: string[] = [];
  const seen = new Set<string>();
  els.forEach((el) => {
    const t = collapse((el.textContent ?? "").trim());
    if (!t || t.length > 30) return;
    if (seen.has(t)) return;
    seen.add(t);
    tags.push(t);
  });
  return tags.length > 0 ? tags : undefined;
}

function extractMetrics(card: Element): FeedItem["metrics"] | undefined {
  const text = card.textContent ?? "";
  const metrics: NonNullable<FeedItem["metrics"]> = {};
  let hit = false;

  const patterns: Array<[RegExp, keyof NonNullable<FeedItem["metrics"]>]> = [
    [/(\d[\d,.]*)\s*(?:点赞|赞同|赞|likes?)/i, "likes"],
    [/(\d[\d,.]*)\s*(?:评论|回复|comments?)/i, "comments"],
    [/(\d[\d,.]*)\s*(?:阅读|浏览|views?)/i, "views"],
  ];
  for (const [re, key] of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const n = parseLooseNumber(m[1]);
    if (n !== null) {
      metrics[key] = n;
      hit = true;
    }
  }
  return hit ? metrics : undefined;
}

function parseLooseNumber(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "").trim();
  // 简化处理：忽略 "1.2k" 这类形式（后续可扩展）
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Math.round(n) : null;
}

// ---------------------------------------------------------------------------
// 页面级元信息
// ---------------------------------------------------------------------------

function extractPageTitle(document: Document): string | null {
  const candidates: Array<string | null | undefined> = [
    document.querySelector('meta[property="og:title"]')?.getAttribute("content"),
    document
      .querySelector('meta[name="twitter:title"]')
      ?.getAttribute("content"),
    document.querySelector("title")?.textContent,
    document.querySelector("h1")?.textContent,
  ];
  for (const c of candidates) {
    const t = c?.trim();
    if (t) return t;
  }
  return null;
}

function extractSiteName(document: Document): string | null {
  const c = document
    .querySelector('meta[property="og:site_name"]')
    ?.getAttribute("content")
    ?.trim();
  return c || null;
}

// ---------------------------------------------------------------------------
// 杂项
// ---------------------------------------------------------------------------

function computeLinkDensity(document: Document): number {
  const body = document.body;
  if (!body) return 0;
  const total = (body.textContent ?? "").replace(/\s+/g, "").length;
  if (total === 0) return 0;
  let inLink = 0;
  body.querySelectorAll("a").forEach((a) => {
    inLink += (a.textContent ?? "").replace(/\s+/g, "").length;
  });
  return inLink / total;
}

function safeResolve(url: string, baseUrl: string): string {
  if (!url) return "";
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return url;
  }
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
