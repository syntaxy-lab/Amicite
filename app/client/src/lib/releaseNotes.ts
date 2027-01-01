export type ReleaseChangeKind = "feat" | "improve" | "fix";

export interface ReleaseChangeItem {
  kind: ReleaseChangeKind;
  text: string;
}

export interface ReleaseNoteEntry {
  version: string;
  date: string;
  summary: string;
  changes: ReleaseChangeItem[];
}

export const RELEASE_NOTES: readonly ReleaseNoteEntry[] = [
  {
    version: "1.1.39",
    date: "2027-01-01",
    summary: "全新独立 Go 协议守护进程，支持 iOS 备份导入与收尾卡顿自动恢复",
    changes: [
      {
        kind: "feat",
        text: "全新独立 Go 协议守护模块（amicite-protocol）：容器内置完整协议引擎与看门狗守护，支持高清晰度扫码登录、内置滑块验证与局域网直连，无需依赖本地桌面客户端。",
      },
      {
        kind: "feat",
        text: "新增 iOS 备份导入支持：支持直接解析并导入 iOS 微信备份数据。",
      },
      {
        kind: "fix",
        text: "修复传输收尾阶段（finalizing）偶发卡顿与停滞问题，新增异常检测与自动恢复机制。",
      },
      {
        kind: "improve",
        text: "优化扫码登录与部署体验：新增登录原理说明弹窗，完善选择性备份与缓存提示，同步更新一体化 Docker 与飞牛 fnOS 部署配置。",
      },
    ],
  },
  {
    version: "1.1.38",
    date: "2026-12-28",
    summary: "修复扫码登录认领窗口过窄，并加固账号安全",
    changes: [
      {
        kind: "fix",
        text: "修复扫码确认后仍误报“已在手机端取消登录”的问题：账号认领宽限由 60 秒延长至 180 秒，协议侧同步稍晚或账号以离线状态落盘时也会被正确关联，不再把已成功的登录判为取消。",
      },
      {
        kind: "fix",
        text: "补齐登录认领失败的诊断日志：如升级后仍登录失败，日志可直接定位失败原因。",
      },
      {
        kind: "improve",
        text: "账号安全加固：无密码账号首次设置密码、删除账号、导入覆盖与存储迁移等操作现在要求管理员验证；别名冲突不再自动合并账号，避免误合并不同账号的数据。",
      },
      {
        kind: "improve",
        text: "性能与部署改进：导入改为验证通过后原子替换并保留备份，存储扫描与重查询不再阻塞登录，单容器端口预检与日志轮转补齐。",
      },
    ],
  },
  {
    version: "1.1.37",
    date: "2026-12-27",
    summary: "修复慢速 NAS 上扫码登录误判取消、看门狗误杀与存储扫描阻塞",
    changes: [
      {
        kind: "fix",
        text: "修复性能较弱的 NAS 上扫码登录的误判：协议网关响应慢时，手机确认后页面不再误报“已在手机端取消登录”；协议侧已同步出的账号会被应用侧正确认领，登录状态轮询给足等待时间。",
      },
      {
        kind: "fix",
        text: "看门狗不再误杀只是响应慢的协议进程：探活超时放宽，重启前先确认进程真死而非慢，避免反复重启让登录会话更难完成。",
      },
      {
        kind: "fix",
        text: "修复 temp_cache 首次扫描长时间阻塞的问题：扫描不再与登录等操作抢资源，大数据量账号首次打开不再长时间无响应。",
      },
      {
        kind: "improve",
        text: "图标库 lucide-react 升级至 1.96，图标默认带 aria-hidden，对屏幕阅读器更友好。",
      },
    ],
  },
  {
    version: "1.1.36",
    date: "2026-12-27",
    summary: "维护更新：构建工具链升级，前端构建大幅提速",
    changes: [
      {
        kind: "improve",
        text: "前端构建工具升级至 Vite 8（Rolldown），构建时间由约 11 秒降至约 2 秒，页面资源拆分更细，首屏加载更轻。浏览器最低版本相应提升至 Safari 16.4 / Chrome 111，旧设备访问如遇异常请反馈。",
      },
      {
        kind: "improve",
        text: "开发工具链同步升级：ESLint 10、TypeScript 6，并修复新版规则发现的冗余赋值等代码问题；CI 新增前端测试环节，避免依赖升级引入的回归未被发现。",
      },
    ],
  },
  {
    version: "1.1.35",
    date: "2026-12-27",
    summary: "新增单容器部署，协议网关挂起自动重启，登录不再长时间无响应",
    changes: [
      {
        kind: "feat",
        text: "新增单容器（all-in-one）镜像：将协议网关与应用合并为一个容器，版本天然同步，不再需要分别拉取、重启两个镜像；数据目录与双容器完全一致，可直接沿用原有数据。飞牛 FPK 同步切换为单容器并移除 docker.sock 挂载。arm64 设备请继续使用纯应用镜像。",
      },
      {
        kind: "fix",
        text: "修复协议网关挂起时所有账号都拿不到二维码、且重启应用无效的问题：单容器内置看门狗，网关无响应时自动重启（备份进行中自动暂缓）；登录前增加快速预检，网关未就绪时立即给出明确提示，不再等待 25 秒只显示“网关尚未就绪”。",
      },
      {
        kind: "improve",
        text: "启动时检测协议端口 20365 是否被占用（如飞牛原生微备份未停用），被占时明确报错并指出处理方法；部署模板与安装向导新增管理员访问口令引导，未设置口令时启动日志醒目提醒切勿将端口转发到公网。",
      },
      {
        kind: "improve",
        text: "供应链加固：CI 依赖的 GitHub Actions 固定到提交哈希，基础镜像固定到 digest，并新增 Dependabot 自动更新提醒；同时更新 fastify 至 5.12.10。",
      },
    ],
  },
  {
    version: "1.1.34",
    date: "2026-12-26",
    summary: "修复多账号扫码登录串号循环、备份失败诊断与存储扫描卡顿",
    changes: [
      {
        kind: "fix",
        text: "修复多账号重登扫码循环：身份解析改为仅按 wxid 精确匹配，不再以第一个在线账号顶替目标账号；扫错账号时不再拼凑身份，状态 17 定向重登增加次数上限，未知协议状态码超时后明确报错而非无限等待。",
      },
      {
        kind: "fix",
        text: "备份失败时记录原始 backup_status、code 与传输进度诊断信息，不再只有一句“数据库出错”；新增备份前磁盘空间预检，空间不足时提前拦截并提示清理，避免长时间传输后才失败。",
      },
      {
        kind: "improve",
        text: "存储清理扫描缓存由 180 秒延长至 600 秒并改为后台异步刷新，解决 temp_cache 接口每次约 9 秒的卡顿；同时避免清理后旧扫描报告复活、刷新失败反复重扫。",
      },
    ],
  },
  {
    version: "1.1.33",
    date: "2026-12-24",
    summary: "根除微备份 .xb 异或密钥差异导致的反复乱码，支持旧库原地自动修复与统计重建",
    changes: [
      {
        kind: "fix",
        text: "彻底解决微备份目录导入及后续正常备份反复出现中文与数字乱码的问题：将原硬编码 0x61 解码升级为按库动态探测真实 XOR 密钥（兼容 0x61、0x32、纯中文库及群聊带前缀 XML），并保护纯文本十六进制与 8 位日期不被误解码。",
      },
      {
        kind: "feat",
        text: "新增历史乱码库原地自愈能力：升级后执行增量备份或导入时自动识别密钥不匹配并绕过快跳水位，原地修复正文、会话预览、媒体路径与 FTS5 全文检索索引，无需删除账号重导。",
      },
      {
        kind: "improve",
        text: "自愈期间同步兼容早期短整型与无 new_msgid（h_...）降级主键去重，杜绝重复消息，并在修复完成后自动重建数据分析 daily_stats 与清除统计缓存。",
      },
    ],
  },
  {
    version: "1.1.32",
    date: "2026-12-15",
    summary: "协议端真实状态机回传手机、.xb 权威入库内核统一与同盘双挂载路径去重修复",
    changes: [
      {
        kind: "improve",
        text: "传回手机升级为协议网关真实状态机对接：上线实时校验协议端可回传会话，发起回传后轮询真实传输进度、支持中止与手机确认超时保护；同时统一 .xb 离线导入与实时增量入库引擎。",
      },
      {
        kind: "fix",
        text: "修复 Docker 容器内外双重挂载（/protocol-shares 与宿主机映射路径）因 dev 号不同被重复扫描、导致误判存在未入库 .xb 的问题，并修复同文件体积异常时硬链接静默跳过未覆盖的边界情况。",
      },
    ],
  },
  {
    version: "1.1.31",
    date: "2026-12-14",
    summary: "微备份迁移完成后自动弹出原目录删除确认，支持含未引用碎片目录一键彻底清理",
    changes: [
      {
        kind: "feat",
        text: "微备份导入完成后（无论留在弹窗内还是转入后台执行）若原微备份目录已核验安全可删，将自动弹出「确认删除已归档的冗余目录」询问是否直接删除。",
      },
      {
        kind: "fix",
        text: "修复原微备份目录中若包含未被任何消息引用的中断传输碎片文件（MigrationFiles 残留），会导致整个原目录无法被识别为可一键清理冗余目录的问题（仍严格保护全部数据库引用媒体与 BackupFiles）。",
      },
    ],
  },
  {
    version: "1.1.30",
    date: "2026-12-14",
    summary: "扩充 GHCR 多镜像加速源、升级端到端 Blob 测速基准，并在全部源 502/超时时自动兜底热更新",
    changes: [
      {
        kind: "improve",
        text: "默认加速源池扩充至 ghcr.dockerproxy.net、ghcr.milu.moe、ghcr.1ms.run、ghcr.m.daocloud.io 与 ghcr.nju.edu.cn，测速阶段改为并行验证清单与配置 Blob 全链路可用性与耗时，放宽并行结算窗口（1.2s）并严格按实测最快源优先拉取。",
      },
      {
        kind: "fix",
        text: "修复全部镜像源遇到 Docker Daemon 502 Bad Gateway 或拉取超时时直接报错退出的问题，自动降级为内置安全热更新通道拉取轻量应用更新层。",
      },
    ],
  },
  {
    version: "1.1.29",
    date: "2026-12-14",
    summary: "手机迁移暂停超时自动保护、已归档迁移残留一键彻底清理与冗余目录即时重算",
    changes: [
      {
        kind: "fix",
        text: "修复未入库迁移残留清理后因缓存沿用导致原目录未及时刷新或反复提示的问题，并默认勾选系统设置中已核验安全可删的迁移残留清理项。",
      },
      {
        kind: "improve",
        text: "新增手机端迁移暂停超限（默认 15 分钟无进度且连接已断开）自动判定中断与解锁机制，并展示暂停倒计时，防止服务端长时间卡在「迁移已暂停」阻塞后续备份。",
      },
    ],
  },
  {
    version: "1.1.27",
    date: "2026-12-14",
    summary: "全栈安全边界与架构整洁度升级、已导入冗余目录智能识别清理及顶部固定导航体验优化",
    changes: [
      {
        kind: "feat",
        text: "新增已完整归档的原微备份/冗余媒体目录智能核验与一键安全清理，支持分段式导入进度展示、异常 .xb 抢救解析及国内外最快镜像源自动测速切换。",
      },
      {
        kind: "improve",
        text: "全面强化多账号访问鉴权、realpath 存储路径沙箱、HTTPS + Ed25519 热更新验签、流式零内存驻留导出与全链路异步非阻塞 I/O，建立零包环单向整洁架构门禁。",
      },
      {
        kind: "fix",
        text: "固定顶栏面包屑导航并消除外层壳体滚动抖动，统一 RFC 9457 标准错误响应、DELETE 语义接口、跨库星标一致性与离线 CSP 文件预览沙箱。",
      },
    ],
  },
  {
    version: "1.1.17",
    date: "2026-12-13",
    summary: "全面切换公开 GHCR 镜像直拉与极简部署文档，并精简移除废弃桥接驱动与冗余代码",
    changes: [
      {
        kind: "improve",
        text: "全部服务与协议网关镜像公开托管至 ghcr.io/syntaxy-lab，重写精简 README，支持单条 docker compose up -d 开箱拉取使用。",
      },
      {
        kind: "improve",
        text: "移除已废弃的独立 HTTP 桥接驱动（WX_BRIDGE_URL）与旧发布脚本，统一采用 WX_PROTOCOL_URL 直连内置协议网关并清理未使用的日历网格与前端辅助代码。",
      },
    ],
  },
  {
    version: "1.1.16",
    date: "2026-12-13",
    summary: "新增 SILK/AMR/wxen 语音在线解码播放、升级 shadcn 日历选择器，并修复企微/个人会话群聊误判",
    changes: [
      {
        kind: "feat",
        text: "新增微信语音全链路解码播放：内置 silk-wasm 支持 SILK v3 无损转 WAV、ffmpeg 转码 AMR 与 wxen 透明解包，新增 /api/msg/convert_voice 与 /api/msg/voice_raw 及上游语音兜底缓存，并完整解析微备份语音时长与转写文本。",
      },
      {
        kind: "improve",
        text: "升级日期选择体系：聊天日历（含热力图与单日/区间筛选）及导出、全局搜索、恢复、统计弹窗全面迁移至 shadcn/ui Calendar 与 DatePicker。",
      },
      {
        kind: "fix",
        text: "修复部分企业微信联系人（含 @openim 别名）及明确个人会话被误归类为群聊并展示群成员的问题，统一前后端识别与数据库自愈逻辑。",
      },
    ],
  },
  {
    version: "1.1.15",
    date: "2026-12-13",
    summary: "修复迁移媒体 wxen 包装与动画表情无法展示问题，并支持自更新自动降级 HTTP 热更新",
    changes: [
      {
        kind: "fix",
        text: "新增 wxen 头部透明解包与魔数 MIME 嗅探：MigrationFiles 下带 wxen 包装头的照片、缩略图、视频与音频可零拷贝直出渲染，文件预览与视频转码自动解包。",
      },
      {
        kind: "fix",
        text: "新增带缓存与域名白名单的动画表情代理并自动按 md5 补全缺失 CDN 链接，解决 HTTP/证书异常与自己发送的表情显示为纯文字的问题。",
      },
      {
        kind: "fix",
        text: "自更新遇到宿主机 Docker 未配置 HTTP 仓库白名单（HTTPS/HTTP 协议报错）时，自动降级切换为内置 HTTP 热更新通道。",
      },
    ],
  },
  {
    version: "1.1.14",
    date: "2026-12-12",
    summary: "全面重构上传整理、断点入库、消息去重与存储释放链路，防止已传数据作废与空间放大",
    changes: [
      {
        kind: "fix",
        text: "整理阶段（transferring/parsing/finalizing）全面保护：拦截应用自更新、1104 协议容器自动重置、整理中登出与非预期取消（默认仅停止前端等待，强行中止需二次确认），并关闭 Watchtower 无守护自动重启。",
      },
      {
        kind: "fix",
        text: "收紧加密分片自动清理策略：移除低磁盘空间降至 5 分钟保护期的逻辑，增加启动稳定观察期与 .xb 已入库校验。",
      },
      {
        kind: "feat",
        text: "本地 .xb 高速合并支持按批持久化游标断点续传，自定义存储目录附件镜像支持按 media_mirror_max_rowid 断点接续。",
      },
      {
        kind: "fix",
        text: "统一缺失 new_msgid 消息的确定性内容哈希主键（h_...）及短 ID 双向去重，杜绝重传重建 .xb 导致的重复消息。",
      },
      {
        kind: "improve",
        text: "附件镜像与微备份媒体导入优先使用硬链接减少双倍占用，.xb 只读打开优先免拷贝直读，并配置 WAL 大小上限与同步后 TRUNCATE 截断。",
      },
    ],
  },
  {
    version: "1.1.13",
    date: "2026-12-11",
    summary: "修复退出后重新扫码持续触发「请求二维码过于频繁」(1104) 的问题",
    changes: [
      {
        kind: "fix",
        text: "移除重登时 0ms 连续调用协议端 logout 与 login 触发本地 3 秒频控锁（1104）的缺陷，并在遇到协议端内存级频控锁时自动回退无状态新码及自愈重置协议进程。",
      },
      {
        kind: "fix",
        text: "修复扫码弹窗同步设备名后重复触发二维码请求以及并发请求未合并的问题，避免额外消耗微信二维码配额。",
      },
    ],
  },
  {
    version: "1.1.12",
    date: "2026-12-11",
    summary: "深度清理残留迁移缓存释放磁盘与句柄、自更新容器环境净化及退出登录全链路锁定",
    changes: [
      {
        kind: "feat",
        text: "备份首页与系统设置新增存储空间告警与「一键清理传输缓存并释放句柄」，精准清除中断迁移遗留的 BAK_* 加密分片与未入库临时文件，并自动重启协议容器释放占满磁盘的已删除文件句柄，恢复手机微信导出。",
      },
      {
        kind: "fix",
        text: "彻底解决点击「退出登录」提示成功后界面仍显示已登录的问题：统一前后端 conn_state 离线真值、作废并发陈旧刷新请求，并在磁盘写满（SQLITE_FULL）时通过内存离线锁确保即时切为离线可重登状态。",
      },
      {
        kind: "fix",
        text: "修复容器自更新继承旧版 AMICITE_* 环境变量及陈旧 /data/app_update 目录覆盖新镜像代码的问题，确保应用内一键更新立即生效。",
      },
    ],
  },
  {
    version: "1.1.11",
    date: "2026-12-11",
    summary: "修复协议容器陈旧状态导致账号无法退出重登及手机导出状态失同步问题",
    changes: [
      {
        kind: "fix",
        text: "修复协议端重启或核心掉线后残留在线标记导致点击「退出登录」及刷新后自动弹回已登录、无法扫码重登的问题。",
      },
      {
        kind: "fix",
        text: "修复多别名映射账号被离线副本覆盖远端 ID 的问题，退出登录与停止备份时自动覆盖全部关联协议 ID，并在重登时强制拉取真实新二维码以刷新手机导出通道。",
      },
      {
        kind: "improve",
        text: "补齐协议核心未登录码 1102 与 8015 备份端口占用码 1118 的即时识别提示，阻止后台轮询反复重附着已手动取消的迁移任务。",
      },
    ],
  },
  {
    version: "1.1.10",
    date: "2026-12-11",
    summary: "超大体量迁移数据防误删保护、共享卷 .xb 直连极速无损合并及历史回填优化",
    changes: [
      {
        kind: "fix",
        text: "阻断刷新或启动时协议列表未就绪引发的加密分片误清理竞态，并为迁移临时目录加入 6 小时活动保护窗与全区间备份状态码覆盖。",
      },
      {
        kind: "feat",
        text: "新增共享卷 /protocol-shares 本地 .xb 数据库直连 B-tree 游标无损合并通道，对齐微信全局唯一 new_msgid 主键并自动补齐早期历史回填记录。",
      },
      {
        kind: "improve",
        text: "引入批量入库触发器作用域、HTTP 升序流尾部安全跳页与异步增量附件镜像，消除百万级消息入库卡顿及协议解密阶段进度长期停留在 27% 的问题。",
      },
    ],
  },
  {
    version: "1.1.9",
    date: "2026-12-10",
    summary: "词云微信表情渲染、Top 3 会话弹窗浏览及本地更新日志页面优化",
    changes: [
      {
        kind: "feat",
        text: "高频热词词云支持微信表情规范化归并与图标渲染，点击热词可跨中英文及旧版别名联动检索与高亮。",
      },
      {
        kind: "feat",
        text: "点击「高频互动榜 Top 3」或分析搜索结果支持直接弹窗浏览该会话聊天记录，关闭后保留停留在数据分析页。",
      },
      {
        kind: "improve",
        text: "优化「版本与帮助」更新页面，主展示本地版本更新内容与历史更新日志，精简底层拉取来源展示。",
      },
      {
        kind: "fix",
        text: "修复消息详情、媒体灯箱、文件预览与会话弹窗打开时首帧自动聚焦触发的悬浮提示，以及群成员数未知时徽章文字拼接异常。",
      },
    ],
  },
  {
    version: "1.1.8",
    date: "2026-12-10",
    summary: "年度聊天报告范围联动与关键词代码过滤",
    changes: [
      {
        kind: "improve",
        text: "年度聊天报告同步顶部年份与会话范围（全部/单聊/群聊）筛选，并过滤代码片段、JSON、SQL 与文件路径干扰词。",
      },
      {
        kind: "improve",
        text: "词云热词点击检索自动关联当前所选年份范围，互动排行榜聚焦展示高频 Top 3。",
      },
    ],
  },
  {
    version: "1.1.7",
    date: "2026-12-10",
    summary: "微备份重新导入修复与媒体路径/头像自动回填",
    changes: [
      {
        kind: "fix",
        text: "修复微备份离线目录重新导入时缺失媒体文件路径、联系人头像及历史消息元数据未回填的问题。",
      },
    ],
  },
  {
    version: "1.1.6",
    date: "2026-12-10",
    summary: "协议账号与离线备份账号自动合并",
    changes: [
      {
        kind: "feat",
        text: "支持按微信号别名自动合并协议端账号与微信备份导入账号，整合同一账号的离线归档与在线能力。",
      },
    ],
  },
  {
    version: "1.1.5",
    date: "2026-12-10",
    summary: "微备份后台异步导入与实时进度卡片",
    changes: [
      {
        kind: "improve",
        text: "微备份目录迁移改为后台异步执行，并在首页账号卡片实时展示当前导入进度与阶段。",
      },
    ],
  },
  {
    version: "1.1.4",
    date: "2026-12-10",
    summary: "首页账号卡片交互精简",
    changes: [
      {
        kind: "improve",
        text: "精简首页账号卡片按钮与操作布局，提升多账号切换与日常查阅效率。",
      },
    ],
  },
  {
    version: "1.1.3",
    date: "2026-12-10",
    summary: "64 位 SQLite 整数精度兼容",
    changes: [
      {
        kind: "fix",
        text: "在解析微备份数据库时启用 readBigInts，避免超过安全整数范围的 ID 与时间戳出现精度丢失。",
      },
    ],
  },
  {
    version: "1.1.2",
    date: "2026-12-10",
    summary: "版本同步与构建流程优化",
    changes: [
      {
        kind: "improve",
        text: "统一服务端、前端与飞牛 fnOS FPK 应用包的版本号同步脚本。",
      },
    ],
  },
  {
    version: "1.1.1",
    date: "2026-12-10",
    summary: "临时传输分片自动清理与版本展示简化",
    changes: [
      {
        kind: "feat",
        text: "支持自动清理孤立加密传输临时分片并在启动时给出轻量提示，同步空闲已解析会话数据。",
      },
      {
        kind: "improve",
        text: "简化页面版本显示并优化取消备份后的冷却保护机制。",
      },
    ],
  },
];

export function normalizeReleaseVersion(raw?: string): string {
  const cleaned = (raw ?? "").trim().replace(/^v/i, "");
  const plusIdx = cleaned.indexOf("+");
  return plusIdx >= 0 ? cleaned.slice(0, plusIdx) : cleaned;
}

export function getReleaseNotesForVersion(rawVersion?: string): {
  current: ReleaseNoteEntry;
  exactMatch: boolean;
  history: ReleaseNoteEntry[];
} {
  const normalized = normalizeReleaseVersion(rawVersion);
  const idx = normalized
    ? RELEASE_NOTES.findIndex((entry) => entry.version === normalized)
    : -1;
  const currentIdx = idx >= 0 ? idx : 0;
  const current = RELEASE_NOTES[currentIdx] ?? RELEASE_NOTES[0];
  const history = RELEASE_NOTES.filter((_, i) => i !== currentIdx);
  return {
    current,
    exactMatch: idx >= 0,
    history,
  };
}
