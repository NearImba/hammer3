/**
 * 列表 / Feed 页提取
 *
 * 职责：把一个「文章列表 / 索引页」的 HTML 提取为 `{ title, items[] }`。
 *
 * 提取策略（优先级从高到低）：
 *   1) JSON-LD 嗅探：解析 <script type="application/ld+json"> 中的 ItemList
 *   2) 通用启发式：扫描 DOM，找出 ≥ N 个同签名兄弟组成的「卡片组」
 *
 * 全程确定性，不依赖任何 LLM。
 */

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface FeedItem {
  /** 文章标题 */
  title: string;
  /** 文章小结，没有为空字符串 */
  summary: string;
  /** 文章详情页链接 */
  link: string;
  /** 文章日期（取最接近的字符串） */
  date: string;
  /** 文章标签 */
  tag: string[];
}

export interface FeedResult {
  /** 页面标题 */
  title: string;
  /** 文章卡片 */
  items: FeedItem[];
}

export interface FeedExtractOptions {
  /** 重复兄弟的最少条目数，低于此数视为噪音；默认 5。 */
  minItems?: number;
  /** 链接密度阈值，超过则倾向判定为列表页；默认 0.5。 */
  linkDensityThreshold?: number;
}

const DEFAULT_MIN_ITEMS = 5;
const DEFAULT_LINK_DENSITY_THRESHOLD = 0.5;

// ---------------------------------------------------------------------------
// 模式探测
// ---------------------------------------------------------------------------

/**
 * 判断（已经过 preStrip 的）Document 是否更像「列表页」。
 *
 * 任一强信号命中即返回 true：
 *   • 含可解析的 JSON-LD ItemList
 *   • 能找到一组 ≥ N 个的重复兄弟卡片
 *   • 链接密度过高（导航 / 卡片墙）
 */
export function detectFeed(
  document: Document,
  opts: FeedExtractOptions = {},
): boolean {
  const minItems = opts.minItems ?? DEFAULT_MIN_ITEMS;
  const threshold = opts.linkDensityThreshold ?? DEFAULT_LINK_DENSITY_THRESHOLD;

  if (extractFromJsonLd(document, "https://placeholder.local").length > 0) {
    return true;
  }
  if (findRepeatingGroup(document, minItems)) {
    return true;
  }
  if (computeLinkDensity(document) > threshold) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 从已构建好的 Document 中提取列表。命中即返回，失败返回 null。
 */
export function extractFeedFromDocument(
  document: Document,
  baseUrl: string,
  opts: FeedExtractOptions = {},
): FeedResult | null {
  const minItems = opts.minItems ?? DEFAULT_MIN_ITEMS;

  // 1) JSON-LD 优先
  const jsonItems = extractFromJsonLd(document, baseUrl);
  if (jsonItems.length > 0) {
    return {
      title: extractPageTitle(document) ?? "",
      items: jsonItems,
    };
  }

  // 2) 重复兄弟启发式
  const group = findRepeatingGroup(document, minItems);
  if (!group) return null;

  const items: FeedItem[] = [];
  for (const card of group.items) {
    const item = extractItemFields(card, baseUrl);
    if (item) items.push(item);
  }
  if (items.length === 0) return null;

  return {
    title: extractPageTitle(document) ?? "",
    items,
  };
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
  if (isListType(obj["@type"])) {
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

  const link = safeResolve(
    stringOf(inner.url) ?? stringOf(inner["@id"]) ?? "",
    baseUrl,
  );
  const title = (stringOf(inner.name) ?? stringOf(inner.headline) ?? "").trim();
  if (!title || !link) return null;

  const summary = (stringOf(inner.description) ?? "").trim();
  const date =
    stringOf(inner.datePublished) ??
    stringOf(inner.dateCreated) ??
    stringOf(inner.dateModified) ??
    "";

  const tag = jsonLdExtractTags(inner.keywords);

  return { title, summary, link, date, tag };
}

function jsonLdExtractTags(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const v of value) {
      if (typeof v === "string" && v.trim()) out.push(v.trim());
    }
    return out;
  }
  return [];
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
 * 评分综合：条目数、平均文本长度、链接覆盖率、图片覆盖率。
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
  if (/^_/.test(c)) return ""; // CSS Module 私有前缀
  if (/^css-[a-z0-9]+$/i.test(c)) return ""; // emotion 风格
  if (/^[a-z0-9_-]+__[a-z0-9_-]+--[a-z0-9_-]+$/i.test(c)) {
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
  const link = extractLink(card, title, baseUrl);
  if (!link) return null;

  return {
    title,
    link,
    summary: extractSummary(card, title),
    date: extractDate(card),
    tag: extractTags(card),
  };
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

function extractLink(card: Element, title: string, baseUrl: string): string {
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

function extractSummary(card: Element, title: string): string {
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
  return best;
}

function extractDate(card: Element): string {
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
  return "";
}

function extractTags(card: Element): string[] {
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
  return tags;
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
