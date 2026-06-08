# 国外科技资讯测试地址

用于测试 `/crawl` 的列表页提取和详情页正文提取。建议列表页使用 `mode=feed`，详情页使用 `mode=article` 或 `mode=auto`。

| 网站 | 列表页 | 详情页示例 |
| --- | --- | --- |
| TechCrunch | https://techcrunch.com/ | https://techcrunch.com/2026/06/07/is-this-the-dawn-of-the-tokenpocalypse/ |
| The Verge | https://www.theverge.com/tech | https://www.theverge.com/design/945540/nasa-axiom-space-prada-lcvg-spacesuit-moon-artemis |
| Wired | https://www.wired.com/category/business/ | https://www.wired.com/story/all-the-ways-europe-is-ditching-american-technology/ |
| Ars Technica | https://arstechnica.com/gadgets/ | https://arstechnica.com/culture/2026/06/rip-anthony-head-our-10-favorite-moments-of-buffys-giles/ |
| Engadget | https://www.engadget.com/ | https://www.engadget.com/2189084/ambrosia-sky-act-two-lands-on-august-6/ |
| The Register | https://www.theregister.com/software/ | https://www.theregister.com/software/2026/06/08/consultant-mistakenly-deleted-a-ton-of-data-but-reported-it-as-a-bug/5245952 |
| ZDNET | https://www.zdnet.com/topic/artificial-intelligence/ | https://www.zdnet.com/article/hands-on-with-the-microsoft-surface-ultra/ |
| CNET | https://www.cnet.com/tech/ | https://www.cnet.com/news-live/wwdc-2026-apple-live-news-updates/ |
| MIT Technology Review | https://www.technologyreview.com/topic/artificial-intelligence/ | https://www.technologyreview.com/2026/06/05/1138452/the-download-ai-hacking-mythos-chatbots-brain-impacts/ |
| Mashable | https://mashable.com/tech | https://mashable.com/entertainment/nyt-connections-sports-edition-hint-answer-today-june-8-2026 |
| Gizmodo | https://gizmodo.com/tech | https://gizmodo.com/live-updates-from-apple-wwdc-2026-2000765748 |
| IEEE Spectrum | https://spectrum.ieee.org/computing | https://spectrum.ieee.org/50-years-ieee-the-institute |

## 可能限流的补充地址

| 网站 | 列表页 | 详情页示例 | 说明 |
| --- | --- | --- | --- |
| VentureBeat | https://venturebeat.com/category/ai/ | https://venturebeat.com/orchestration/when-claude-changed-everything-changed-managing-ai-blast-radius-in-production | 常见 AI/创业科技媒体，但可能对命令行请求返回 429。 |
| Hacker News | https://news.ycombinator.com/ | https://news.ycombinator.com/item?id=40647565 | 常见技术聚合站，但可能对命令行请求返回 429。 |

## 快速测试命令

```bash
curl -s "http://localhost:3000/crawl?url=https%3A%2F%2Ftechcrunch.com%2F&mode=feed" | jq
curl -s "http://localhost:3000/crawl?url=https%3A%2F%2Fwww.theverge.com%2Fdesign%2F945540%2Fnasa-axiom-space-prada-lcvg-spacesuit-moon-artemis&mode=article" | jq
```
