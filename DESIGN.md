# MyGO Music 接入 Wow Origin

`wow-plugin` 通过 MyGO 内置 `fetch` 调用配置的 Wow `/v1` 服务。Wow 用访问密钥选取音源，插件按 Wow 协议映射搜索、歌单、歌词和播放地址。MyGO 直接运行插件的 JavaScript，vfox 管理开发联调用的 Node.js。 [MyGO 插件示例](https://github.com/egoist/mygo-music/tree/v0.1.26/examples/demo-plugin) · [Wow SDK](https://github.com/YangZxi/aduoer-wow-sdk) · [wow-origin 适配器](https://github.com/Anomi-oo/wow-origin/blob/main/src/adapter.ts)

```mermaid
sequenceDiagram
    participant M as MyGO Music
    participant P as Wow 插件
    participant W as wow-origin
    participant A as 音频 CDN
    M->>P: search / stream / lyrics
    P->>W: Wow v1 请求及 Authorization
    W-->>P: JSON 响应
    P-->>M: 曲目、音频地址或歌词
    M->>A: 请求音频数据
    A-->>M: 返回音频字节
```

## 项目结构

- `plugin.json` 放在项目根目录，声明入口、最低 MyGO 版本、导航、设置和网络权限。
- `index.js` 是清单指定的运行入口。按 Wow 配置与请求、数据映射、浏览、收藏与歌单、搜索、播放与歌词分区。MyGO 直接加载这个文件，因此本地安装和发布均无需构建。 [MyGO 插件规范](https://github.com/egoist/mygo-music/blob/v0.1.26/README.md#plugins)
- `DESIGN.md` 记录安装步骤、接口映射和验收情况。

若发布到 GitHub，保留根目录的 `plugin.json` 和 `index.js`，并添加 `mygo-music-plugin` 仓库主题，MyGO 即可发现插件。 [MyGO 发布说明](https://github.com/egoist/mygo-music/blob/v0.1.26/README.md#publishing-a-plugin)

## 安装与配置

- 在 MyGO Music `v0.1.26` 或更新版本的「插件 → +」里选择本项目根目录。`wow-plugin` 使用 `stream` 播放模式，安装无需构建。
- 在插件设置填写「Wow 服务地址」，例如 `https://wow.example.com`。地址接受 HTTP 或 HTTPS，也可填写反向代理的路径前缀及已有的 `/v1` 后缀。填写对应的「Wow API 密钥」并点击「保存更改」。从旧 ID `wow-netease` 升级时，请在新插件中重新填写设置。
- MyGO 的网络权限按清单声明，因此可配置任意服务主机的插件使用 `permissions.network: ["*"]`。请求只向配置的服务地址发送 `Authorization`，并拒绝重定向。MyGO 会在输入框遮罩密钥，设置以本地明文 JSON 保存。 [MyGO 插件网络权限及设置文档](https://github.com/egoist/mygo-music/blob/v0.1.26/README.md#setting-controls)
- 选中 `wow-plugin` 音源后，首页显示最多 12 个推荐歌单，搜索支持歌曲和歌单。有状态音源提供个人及收藏歌单时，MyGO 在侧栏显示这些歌单。点击任一歌单可查看曲目并播放。 [MyGO 首页实现](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/app/ui_browse.go) · [MyGO 搜索实现](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/app/ui_search.go)
- 左侧导航按「首页 → 每日推荐 → 歌曲漫游 → 榜单 → 歌单广场 → 我的收藏」排列。每日推荐展示可播放的曲目列表。歌曲漫游使用 MyGO 原生电台卡片提供播放、暂停和下一首，上一首在底部播放器。榜单按 Wow 分组展示，点开可查看和播放曲目。歌单广场提供公共歌单、音源支持的分类和下一页入口。音源缺少相应能力时，页面显示提示。 [MyGO 电台实现](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/app/ui_radio.go)

## 接口映射

| MyGO 入口 | Wow 接口 | 转换规则 |
| --- | --- | --- |
| 首次请求时检查配置 | `GET /v1/status` | 校验密钥与 `type: wow`。状态按服务地址和密钥短时缓存，配置变化后重新读取。 |
| `home()` | `GET /v1/playlist/recommended` | 将推荐结果放入首页歌单卡片。推荐接口不可用或结果为空时，如音源提供公共歌单，则查询 `GET /v1/playlist/list`。 |
| `playlists()` | `GET /v1/user/playlist/list` | 读取有状态音源的账号歌单。使用 `favorite` 区分个人歌单和收藏歌单。 |
| `liked({offset})` | `GET /v1/user/favorite/tracks` | 首次打开或刷新时读取 Wow 返回的收藏列表，每批最多 100 首。MyGO 滚动加载时按 `offset` 从同一份列表取下一批。可加载的总数取决于 Wow 返回的曲目数。 |
| `isLiked({ids})` | `GET /v1/user/favorite/tracks` | 共用收藏列表和本次刷新后的成功写入结果，批量返回歌曲的爱心状态。Wow 未返回且没有本地写入记录的歌曲显示为空心。 |
| `like({id, on})` | `POST /v1/track/favorite` | 需要有状态音源支持 `trackFavorite`。提交 `{id, status: on}`，确认成功和状态一致后同步分页快照，匹配 MyGO 对已加载列表的插入或移除。 |
| `playlist({id})` | `GET /v1/playlist/detail?id=…` | 使用 `coverUrl`、`description`、`creator.name` 和 `trackCount` 填充歌单信息，映射 `tracks` 供 MyGO 展示和播放。 |
| `browse({page})` 的每日推荐 | `GET /v1/track/daily` | 将对应音源返回的曲目映射为独立浏览页。 |
| `stations()` 和 `stationNext({id})` | `GET /v1/status` 和 `GET /v1/track/roam` | 按音源能力提供歌曲漫游电台。由 MyGO 开始播放和按需补充曲目。 |
| `browse({page})` 的榜单 | `GET /v1/toplist/list` | 保留榜单分组，卡片展示封面和更新频率。 |
| `playlist({id})` 的榜单详情 | `GET /v1/toplist/detail?id=…&limit=200` | 请求榜单前 200 首曲目。榜单卡片使用独立 ID 前缀，避免与普通歌单共用详情缓存。 |
| `browse({page})` 的歌单广场 | `GET /v1/playlist/list` 和 `GET /v1/playlist/category` | 展示公共歌单及可用分类，每页请求 20 条，根据 `hasMore` 提供下一页。 |
| `search({query, kind, offset})` | `GET /v1/search/tracks` 或 `GET /v1/search/playlists` | 转发关键词、`offset` 和 `limit=20`，映射 `items` 和 `hasMore`。曲目 `id` 保持字符串，`title` → `name`，`durationMs` → `duration`，保留歌手与专辑 ID。曲目 `coverUrl` 优先，缺失时取 `album.coverUrl`，写入 `album.imageUrl`。 |
| `stream({id, quality})` | `GET /v1/track/url?id=…&quality=…` | 从 `qualityMap` 选取相应或可用的备选档位，例如高音质优先 `exhigh`，也可使用 `higher`。无匹配档位时由服务选默认值。保留实际返回的音质，`bitrate` → `bitRate`，`type` 取规范化的 `format` 或 URL 路径扩展名。 |
| `lyrics({id})` | `GET /v1/track/lyrics?id=…` | `data.lyrics` → `lrc`，`data.translatedLyrics` → `translation`。逐字歌词待确认源格式后再转换为 MyGO 的 `lines`。 |

统一检查 HTTP 状态和 JSON 的 `code`。缺少密钥或鉴权返回 `401` 时使用 MyGO 的 `setup` 错误提示。歌曲无可用播放地址时用 `unavailable`，Wow 返回 `501` 时用 `unsupported`。网络和上游错误保留可辨认的提示，日志只记接口名和状态码。播放时才获取音频 URL，返回给 MyGO 的音频请求头里省略 Wow 密钥。 [Wow 路由定义](https://github.com/YangZxi/aduoer-wow-sdk/blob/main/src/routes.ts) · [MyGO 数据模型](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/music/music.go)

## 实测与验收

- 已通过 Node.js 调用插件入口，验证服务状态、首页推荐、账号歌单、歌单详情、中文歌曲与歌单搜索、搜索分页、专辑封面回退及逐行歌词。
- 已验证 `standard`、`exhigh` 和 `lossless` 三档播放地址及 CDN Range 请求。`format` 缺失时可使用音频 URL 的路径扩展名识别格式。部分音频的 MIME 与扩展名不一致，例如 `.flac` 被标为 `audio/mpeg`。无法识别格式时按不可播放处理。
- MyGO `v0.1.26` 自己提供播放缓存和保存音频功能，其插件 `Stream` 没有对应 Wow `allowDownload` 的字段。若需要让 `allowDownload: false` 同时约束 MyGO 的缓存和保存，须修改 MyGO 宿主并分别处理这两个入口。 [MyGO 播放缓存](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/player/stream.go) · [MyGO 保存音频](https://github.com/egoist/mygo-music/blob/v0.1.26/internal/player/download.go)
- 已通过模拟响应验证缺失密钥、无效密钥、仅有试听地址、反向代理路径、按配置隔离的状态缓存、公共歌单回退、无状态音源和 `higher` 音质映射。
- Windows MyGO 的安装、设置保存、解码和拖动进度仍待桌面端验收。