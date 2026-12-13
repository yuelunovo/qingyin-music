# 轻音

免费、免登录、高音质的全网音乐站。

在线使用：https://qingyin-music.yuelunovo.dpdns.org/

## 特性

- **全网实时搜索**：歌名 / 歌手搜全网，热门和小众一视同仁
- **完整版播放**：自动绕开 30/45 秒试听，必要时切换 B 站完整音源
- **音质选择**：标准 / 高品质 / 无损，可按版权情况自动降级
- **歌词**：官方同源歌词、时间轴手动校准、沉浸模式、歌词海报
- **离线与下载**：IndexedDB 缓存、Service Worker 离线壳、可选下载音频/歌词/封面
- **趣味功能**：手气不错、音乐画像、快捷键
- **桌面 / 移动客户端**：Release 提供 Windows exe（便携版 + 安装版）和 Android apk

## 说明

- 站点是纯静态页面（原生 HTML/CSS/JS，无框架无构建），后端能力由 EdgeOne Pages Functions 提供
- 客户端是 WebView 壳，直接加载上面的线上地址，需要联网才能搜索和播放
- 不收集任何数据，不需要账号；搜索和缓存只存在你自己的浏览器里

## 部署

- 页面：EdgeOne Pages 绑定本仓库自动部署
- Functions：`functions/api/*` 同源代理（搜索 / 直链 / 歌词 / 封面 / B 站音源）
- Cloudflare Worker：`worker.js`，用于网易云直链出口，域名写进 `index.html` 的 `QINGYIN_CACHE_WORKER`

## 客户端构建

见 `packaging/` 目录：

- `packaging/electron/` — `npm install && npm run dist`
- `packaging/android/` — `npm install && npx cap add android && ./gradlew assembleRelease`

## License

MIT
