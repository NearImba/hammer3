# html-to-markdown

**精准 HTML 内容提取与 Markdown 转换**（基于 Readability + Turndown 的双引擎方案）。

- **确定性** — 全程启发式算法 + DOM 规则，**不依赖任何 LLM**，输出可预测。
- **精准** — 复用 Mozilla Firefox 阅读模式内核 `@mozilla/readability`，过滤侧栏、导航、广告、相关推荐。
- **完整** — 保留代码块语言标识、GFM 表格、`<figcaption>`、相对路径自动绝对化。
- **解耦** — 内容提取（清洗噪音）与格式转换（HTML → Markdown）严格分离。

## 安装

```bash
npm install
npm run build
```

依赖：

| 作用 | 库 |
| --- | --- |
| HTML 解析 | `jsdom` |
| 内容提取 | `@mozilla/readability` |
| 格式转换 | `turndown` + `turndown-plugin-gfm` |

## 作为库使用

```ts
import { webToMarkdown, extract } from "./src";

// 只要 Markdown
const md = webToMarkdown(html, "https://example.com/post/1");

// 同时拿到标题、摘要等元数据
const article = extract(html, "https://example.com/post/1", {
  includeTitle: true,
  includeSource: false,
});

console.log(article.title);     // "..."
console.log(article.excerpt);   // "..."
console.log(article.markdown);  // "# 标题\n\n..."
```

### 选项

```ts
interface WebToMarkdownOptions {
  includeTitle?: boolean;          // 顶部插入 "# title"（默认 true）
  includeSource?: boolean;         // 顶部插入 "> Source: <url>"（默认 false）
  normalizeCjkPunctuation?: boolean; // 中文标点评分增强（默认 false，见下）
  removeSelectors?: string[];      // 额外的预清洗选择器
  enableFallback?: boolean;        // Readability 失败时启用降级（默认 true）
  turndownOptions?: TurndownService.Options; // 透传给 Turndown
}
```

`normalizeCjkPunctuation` 采用**无损附加哨兵**策略：在每个中文标点之后追加
`\u200c,`（零宽连字 + 英文逗号），让 Readability 对中文段落计入更多标点权重；
提取完成后再把哨兵原样删除。**不会**修改原字符，因此对代码块、URL、
英文原文完全安全。通常情况下 Readability 对中文文章已能很好工作，该选项默认
关闭，仅在中文短文评分偏低时启用。

## 命令行

```bash
# 从 URL 抓取并转换
node dist/cli.js --url https://example.com/article

# 从本地文件 + base URL
node dist/cli.js --file page.html --base-url https://example.com/article

# 从 stdin + base URL
curl -s https://example.com | node dist/cli.js --base-url https://example.com

# 写入文件 / 输出 JSON
node dist/cli.js --url https://example.com --out article.md
node dist/cli.js --url https://example.com --json
```

查看全部选项：`node dist/cli.js --help`。

## 架构

```
输入: HTML String
    ↓
[1] JSDOM 解析（构建 Live DOM Tree）
    ↓
[2] 预清洗：移除 <script>/<style>/<noscript>/<iframe>/<svg>/<canvas>
            及广告/分享/订阅/相关推荐（class-based 精准 token 匹配）
    ↓
[2.1] 保存 <code class="language-xxx"> 到 data-lang（Readability 会剥离 class）
    ↓
[3] （可选）中文标点附加哨兵 \u200c, 以增强 Readability 评分
    ↓
[4] Readability 启发式打分（文本密度 / 链接密度 / 类名先验）
    ↓
[5] URL 绝对化：img[src] / a[href] / source[srcset] / video[poster]
    ↓
[6] 二次清洗：剪枝残留空节点，应用严格 token 选择器
    ↓
[7] Turndown + GFM：H1-6、P、列表、表格、引用、<figure>/<figcaption>、
                     带语言标识的 fenced code block
    ↓
[8] 空白压缩：trim + 连续空行折叠
    ↓
输出: Markdown String
```

## 示例对比

输入 `examples/sample.html` 含：导航、侧栏、`.share-bar`、`.ad`、`related-posts`、
代码块、表格、引用、figure、相对路径图片等噪音与富内容。

运行：

```bash
npx ts-node examples/run-example.ts
```

输出的 Markdown **只**包含正文：标题、段落、有序列表、代码块（带 `ts`
语言标识）、blockquote、带 alt 的绝对图片链接、GFM 表格、超链接（相对路径
已解析为 `https://example.com/post/appendix.html`）。耗时 ~180ms（含 JSDOM 冷启动），
稳定调用 ≤30ms/篇。

## 特殊场景

| 场景 | 策略 |
| --- | --- |
| **中文标点评分** | 默认不处理；启用 `normalizeCjkPunctuation` 时采用**无损附加哨兵**策略，**不会**污染 URL / 代码块 |
| **相对路径** | `baseUrl` 必填；`img[src]`、`img[srcset]`、`img[data-src]`、`a[href]`、`source[src]`、`video[src/poster]`、`audio[src]` 全部绝对化 |
| **代码语言** | 在 Readability 之前把 `class="language-xxx"` 转存到 `data-lang`，Turndown 输出时还原 |
| **GFM 表格** | 启用 `turndown-plugin-gfm` |
| **降级策略** | Readability 失败时，直接对 `<body>` 剔除 header/footer/nav/aside 后转换 |
| **评论区** | Readability 默认丢弃；如需保留，通过 `removeSelectors` 反向控制或后续自定义规则 |

## 目录结构

```
src/
  index.ts                       # 核心模块：webToMarkdown / extract
  cli.ts                         # 命令行入口
  types/turndown-plugin-gfm.d.ts # 第三方库类型补全
examples/
  sample.html                    # 含噪音的示例页面
  run-example.ts                 # 端到端调用示例
```

## 开发

```bash
npm run test        # 跑 examples/run-example.ts
npm run build       # tsc 编译到 dist/
npm run clean       # 清理 dist/
```

## License

MIT
