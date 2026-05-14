重构这个项目
* 移除cli调用，只保留http接口调用，只输出JSON格式
* 统一使用 playwright 请求页面，统一启用 stealth
* 输入的参数如下
```
{
    url: string; // 目标爬取的地址
    mode: 'article' | 'feed' | 'auto'; // 预设爬取的模式，article为单篇文章，feed为文章列表，auto为模式自动检测
}
```
* 返回的结构体如下，确保就返回这些字段
```
{
    title: string, // 被爬网站的标题
    mode: 'article' | 'feed', // 自动检测是文章详情页，还是文章列表
    items?: Array<{
        title: string; // 文章标题
        summary: string; // 文章小结，没有为空
        link: string; // 文章详情页的链接
        date: string; // 文章日期，取最接近的字符串
        tag: string[]; // 文章标签
    }>, // 只有判断是 feed流才返回items，否则为[]
    markdown?: string; // 检测到目标页面是 article，才返回页面主题内容
}
```

* 确保文件功能单一
 - index.ts 按照以上约定输入输出，先调用fetcher获取html，如果用户没有制定模式，则判断应该用哪种模式，并调用相应的模式处理
 - server.ts 调用 index.ts 能力封装成http接口
 - fetcher.ts 调用playwright 获取html
 - article.ts 按照 article模式 获取markdown
 - feed.ts 按照feed模式，获取items
