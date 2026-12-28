# Mikan 适配层（beta3 公开接口）

## 目标

保留原有 `lib/mikan.js` / `core/mikan-api.js` 的 Mikan 查询接口与返回结构，同时把新的公开端点适配层独立出来，方便后续 beta4 接入登录态、个性化端点和周表同步。

`core/mikan-adapter.js` 的公开适配器满足：

- `auth: 'none'`，不需要 Cookie / 账号 / 密码
- 只使用**游客与登录结果一致**的公开端点
- 不包含 `MyBangumi`、`PublishData`、个人 CoverFlow、`EpisodeUpdateRows`、私人 RSS 等会话端点
- 不保存或传递任何凭据

旧接口与旧解析器保持不变；现有公开查询通过适配层调用公开端点，输出格式保持原样。

## 设置中的新旧工具层 switch（beta3）

设置 → **网络 / 镜像** → **Mikan 工具层** 提供下拉：

- **新版（公开适配层 · beta3）**：默认值，配置 `mikanAdapterMode: 'public'`，对应 `createPublicMikanAdapter`
  - 字幕组列表走 `/Home/ExpandBangumi?showSubscribed=false`
  - 统一能力声明与归一化输出
- **旧版（旧 Mikan 接口）**：配置 `mikanAdapterMode: 'legacy'`，对应 `createLegacyMikanAdapter`
  - 保持迁移前的直接页面/RSS 解析路线（字幕组由 `/Home/Bangumi/{id}` 解析）
  - 输出接口与新版一致，方便回退

切换会立即自动保存到 `config.json`，下一次 Mikan 查询生效；`createService().mikanAdapter` 是运行时可切换的 facade，可用 `await service.mikanAdapter.getInfo()` / `await service.mikanAdapter.getMode()` 查看当前生效版本。插件端的 `mikan_ops config` 与 HTTP `/config` 也支持 `mikanAdapterMode`。两版都只使用公开/游客一致端点，不读取登录态。

## 适配器方法

| 方法 | 请求端点 | 返回 |
|---|---|---|
| `searchPage(keyword)` | `GET /Home/Search?searchstr=...` | `{ bangumi, resources }`（`parseSearchPage`） |
| `seasonFlow(year, season)` | `GET /Home/BangumiCoverFlowByDayOfWeek?year=...&seasonStr=...` | `{ groups }`（`parseSeasonFlow`） |
| `bangumi(id)` | `GET /Home/Bangumi/{id}` | 番剧详情对象（`parseBangumiPage`） |
| `subgroups(id)` | `GET /Home/ExpandBangumi?bangumiId=...&showSubscribed=false` | 字幕组数组 `{ subgroupId, name, subscribed }` |
| `episodes(id, subgroupId, {take})` | `GET /Home/ExpandEpisodeTable?bangumiId=...&subtitleGroupId=...&take=...` | 资源数组（`parseBangumiWorks`），`take` 上限 1000 |
| `rssClassic()` | `GET /RSS/Classic` | 最新资源数组（`parseRss`），最多 100 条 |
| `rssBangumi(id, subgroupId?)` | `GET /RSS/Bangumi?bangumiId=...[&subgroupid=...]` | 番剧/字幕组 RSS 数组（`parseRss`） |

元数据：`id: 'mikan-public'`、`mode: 'public'`、`auth: 'none'`、`capabilities`、`endpoints`、`supports(name)`。

## 实测：游客 vs 登录

使用测试账号（订阅前/订阅后各测一轮）确认：

- 公开一致：`BangumiCoverFlowByDayOfWeek`、`ExpandEpisodeTable`、`ExpandBangumi` 的公开内容、`RSS/Classic`、`RSS/Bangumi`、`Home/Search`、`Home/Bangumi/{id}`
- 登录后变化（不属于 beta3，留给 beta4）：
  - `GET /Home/MyBangumi`：游客看到登录表单，登录后出现个人订阅卡片和私人 RSS 链接
  - `GET /Home/BangumiCoverFlow?year=&seasonStr=`：游客返回「添加订阅吧」，登录后按订阅返回季度番组
  - `GET /Home/ExpandBangumi?showSubscribed=true`：登录后带订阅标记
  - `GET /Home/EpisodeUpdateRows?...`：游客空状态，登录后按订阅返回更新行
  - `GET /RSS/MyBangumi?token=...`：个人订阅 RSS，需要 token
  - `POST /Home/PublishData`：发布页用的目录/用户字幕组 JSON；游客 400 跳登录，登录后 200；**不是订阅列表，也不是 beta3 的公开适配层**

## 后续边界（beta4 / 正式版）

beta4 在同一个适配器契约上增加会话实现（或给公开适配器增加 session provider），用于：

- 登录态管理与 Cookie/凭据安全存储（系统凭据库，不写配置/日志）
- `MyBangumi`、个人 CoverFlow、`ExpandBangumi(showSubscribed=true)`
- `EpisodeUpdateRows` 的订阅更新
- 私人 RSS token
- 与我们的周表适配、数据同步

beta3 不读取、不保存用户 Mikan 凭据，也不改动现有登录/订阅写入流程。
