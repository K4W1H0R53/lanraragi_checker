# EH 本地查询器

一个运行在 [exhentai.org](https://exhentai.org/) / [e-hentai.org](https://e-hentai.org/)
上的 Tampermonkey 用户脚本，用来把 EH 画廊和你自建的
[LANraragi](https://github.com/Difegue/LANraragi) 漫画库对账。

## 功能

- **列表页批量查询**：检查当前页每个画廊是否已在本地库中，已存在的用黄框高亮，
  并提供一键隐藏。右下角进度窗口实时显示进度、命中数和每个实例的查询统计。
- **详情页状态提示**：以**内联**方式在 EH 信息表里加一行 `Local:`，显示该画廊在哪些
  LANraragi 实例中存在，可一键跳转阅读或删除（不再使用悬浮弹窗）。
- **旧版本追溯与清理**：沿画廊的 `Parent:` 链接向上追溯历史版本，
  以**内联**方式在信息表里加一行 `Old versions:`（紧贴 `Local:` 行），
  列出每层旧版本及其命中实例，逐个清理（默认最大深度 6 层）。

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
2. 新建脚本，把 [`script.js`](./script.js) 的内容粘贴进去并保存。
3. 打开任意 EH 画廊页面，脚本会自动运行。

## 配置 API Key

**脚本源码里不包含任何 API Key。** 首次运行时会弹出设置面板要求填写，
填写后保存在 Tampermonkey 存储中；之后可通过页面左下角的 **⚙** 按钮随时修改。

也可以手动写入（Tampermonkey 控制台）：

```js
GM_setValue('lrrApiKey', '你的Key');
```

需要访问的实例在源码顶部 `lanraragiInstances` 中配置，默认是：

```
https://lrr-cn.ostdb.top
https://lrr-jp.ostdb.top
https://lrr-anth.ostdb.top
```

> 鉴权方式使用 `?key=` 查询参数。LANraragi 的 Basic 头在 openresty 反代后会被丢弃，
> 实测只有 `?key=` 有效，因此 Key 会出现在请求 URL 中（即反代访问日志里）。
> 请自行评估这一风险，并为该 Key 使用最小权限。

## 已知设计取舍

- **用 `POST /api/plugins/use?plugin=urlfinder` 而非 `/api/search`**：
  后者要逐条扫全库，慢约 40 倍；urlfinder 直接查哈希表。注意该接口必须用 POST，
  GET 会静默返回空数组。
- **用 `GM_xmlhttpRequest` 而非 `fetch`**：实例域名解析到 CGNAT 保留段，
  `fetch` 会被 Chromium 的 Private Network Access 策略反复弹权限框。
- **日常不设并发限制**：GM 请求几乎全是握手开销，属于延迟受限场景，
  限流反而更慢。仅保留 `MAX_CONCURRENCY`（150）作为极端大页的兜底。
- **结果缓存持久化**：查询结果写入 GM 存储并带 5 分钟 TTL，
  站内翻页 / 前进后退不再重复请求；**主动刷新页面时会清空缓存强制重查**，
  保证刷新后看到的是最新状态。

## 安全提示

脚本的删除功能使用同一个 API Key。请勿把 Key 提交到仓库或分享给他人；
一旦泄露，建议立即在 LANraragi 侧轮换。

## 版本

- `2.12`：旧版本追溯默认折叠成一个可点击符号，点击才在浮层里展开，彻底避免溢出信息表。
- `2.11`：内联信息行的条目改为在单元格内换行，避免长内容溢出到右侧标签区。
- `2.10`：修正内联信息行标签在多层旧版本时被垂直居中的问题，标签改为顶对齐。
- `2.9`：旧版本追溯由悬浮黑框改为内联 `Old versions:` 信息行，与 `Local:` 行统一风格，清理完成后自动收起状态提示。
- `2.8`：详情页"已在库"提示由悬浮弹窗改为内联信息行，删除按钮降噪，整体更贴近 EH 原生样式。
- `2.7`：刷新页面时清空缓存强制重查，修复「刷新后不重新检查」的问题。
- `2.6`：移除硬编码 Key，改为首次运行配置；缓存持久化；新增并发兜底闸门与追溯重试。
- `2.5`：优化查询逻辑，增强旧版本追溯与清理。
- `2.4` 及更早：初版。
