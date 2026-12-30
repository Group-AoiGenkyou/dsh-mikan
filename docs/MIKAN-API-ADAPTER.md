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

## beta4 登录态适配与周表同步

已在 beta4 实现的模块：

- `lib/mikan-session.js`：`https://mikanani.me` 同源登录（防伪 token + 表单 + 内存 Cookie），处理跳转、失效检测和瞬时网络重试；不落盘凭据
- `core/mikan-session-adapter.js`：`createSessionMikanAdapter({ session, publicAdapter })`
  - 公共方法继续委托 public adapter（`auth: 'none'`）
  - 会话方法：`myBangumi()`、`personalCoverFlow(year, season)`、`subgroups(id)`（`showSubscribed=true`，带 `js-subscribed` 标记）、`episodeUpdates({predate,enddate,maximumItems})`、`rssMyBangumi()`
  - 能力表标记 `login/personalization/myBangumi/updates/rssMyBangumi/weeklySync`
  - 私人 RSS token 只在内存中从页面提取并请求，不向调用方/日志返回
- `core/mikan-sync.js`：`syncMyBangumi({adapter, publicAdapter, store})`
  - 读取「我的番组」当前季度卡片 → 用公开详情拿放送星期 → 用登录态字幕组列表取已订阅字幕组
  - 合并进本地周表：只增不删、刷新星期/季度、保留本地静默与已看进度；新字幕组用最新 RSS 初始化水位
  - 整番订阅没有指定字幕组时以「全部字幕组」占位
- 桌面端追番/搜索页的源连接状态栏中，「刷新状态」左侧账号按钮：未登录「登录蜜柑」（弹窗登录），已登录「退出登录」（直接退出并清理凭据）；顶部连接模式左侧有登录状态气泡（游客模式黄灯 / 已登录绿灯 + `mikan已登录：用户名`）；连接模式气泡颜色：代理绿 / 直连黄 / 异常红（带圆点）；凭据用 Electron safeStorage 加密到 `mikan-account.dat`；追番页「同步蜜柑周表」位于五个按钮最左侧且仅登录后可见（游客隐藏）
- 插件端与桌面端共享核心，但登录 UI/凭据存储先由桌面端提供；`POST /Home/PublishData` 仍不接入

## 后续边界（正式版）

后续在同一个适配器契约上继续完善：

- 多季度/全量同步与冲突处理
- 订阅更新调度与 Mikan 更新行更深度整合
- 跨设备/导入导出时的同步策略
- 可选的上游登录/同步体验打磨

beta4 读取用户 Mikan 订阅仅用于周表合并；不改写蜜柑端订阅，不接入发布接口。

## 0.4.5：番剧详情信息栏

- `parseBangumiPage` 新增提取 `.bangumi-poster` 背景图（失败回退详情页 `/images/Bangumi/` 图片）为 `cover`
- `bangumiInfo` / `mikan_browse(level: 'bangumi')` 新增 `cover`（相对当前镜像拼成绝对 URL）与 `totalEpisodes`（详情页没有总集数时为 0 / 界面显示「未知」）
- 桌面端番剧详情弹窗（仅 `browse.level === 'bangumi'`）改为左右布局：左侧展示封面、番名、放送日期、总集数、放送开始；右侧为字幕组列表；`works` 层不加左侧信息栏
- 状态气泡去掉圆点：游客/直连黄、已登录/代理绿、异常红，颜色通过气泡底色和文字表达
