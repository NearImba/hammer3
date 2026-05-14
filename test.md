curl -X POST http://localhost:3000/crawl \
  -H 'content-type: application/json' \
  -d '{"url":"https://juejin.cn/","mode":"auto", "chrome": "standalone"}'

curl -X POST http://localhost:3000/crawl \
  -H 'content-type: application/json' \
  -d '{"url":"https://36kr.com/","mode":"auto"}'

curl -X POST http://localhost:3000/crawl \
  -H 'content-type: application/json' \
  -d '{"url":"https://36kr.com/p/3808474045292288","mode":"auto"}'

curl -X POST http://localhost:3000/crawl \
  -H 'content-type: application/json' \
  -d '{"url":"https://36kr.com/","mode":"auto"}'

curl -X POST http://localhost:3000/crawl \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.huxiu.com/","mode":"auto"}'
