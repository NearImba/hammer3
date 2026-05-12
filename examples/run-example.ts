/**
 * 本地示例：把 examples/sample.html 转成 Markdown 并打印到 stdout。
 *
 * 运行：
 *   npx ts-node examples/run-example.ts
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extract } from "../src/index";

const html = readFileSync(join(__dirname, "sample.html"), "utf8");
const baseUrl = "https://example.com/post/1";

const t0 = Date.now();
const article = extract(html, baseUrl, {
  includeTitle: true,
  includeSource: true,
});
const cost = Date.now() - t0;

process.stdout.write("===== Metadata =====\n");
process.stdout.write(
  JSON.stringify(
    {
      title: article.title,
      byline: article.byline,
      excerpt: article.excerpt,
      siteName: article.siteName,
      lang: article.lang,
      usedFallback: article.usedFallback,
      costMs: cost,
    },
    null,
    2,
  ) + "\n",
);
process.stdout.write("\n===== Markdown =====\n");
process.stdout.write(article.markdown + "\n");
