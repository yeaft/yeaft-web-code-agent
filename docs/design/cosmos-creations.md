# Cosmos Creations & File Canvas（统一创作与画布系统）设计文档

## 1. 背景与架构演进

早期的 Cosmos Creations 仅存在于 `galaxy` 尺度（`10²¹`）的独立模态框（`CreationInteriorModal` / `DirectorChatPane`）中，与普通 Yeaft Session、Project 及 Workbench 割裂，既无法在 Classic UI 中使用，也无法直接操作真实磁盘目录。

重构后的统一 **Creation & Canvas** 架构将**文件级画布（Canvas）**与**文件夹级创作工作区（Creation）**严格解耦，并通过真实的 Yeaft Session、Server 权威 Project 以及 Per-Agent 工作区持久化，在 **Classic UI** 与 **Cosmos Galaxy** 两种界面模式间提供一致的共创与阅读体验。

## 2. 严格粒度分离：文件级 Canvas 与文件夹级 Creation

### 2.1 文件级 Canvas（`FileCanvasView`）

- **归属入口**：集成在 `Workbench -> Files`（`web/components/FilesTab.js`）内，按文件扩展名（`isCanvasSupportedFile`）自动识别并允许切换进入画布视图（`web/components/workbench/FileCanvasView.js`、`web/styles/canvas.css`）。
- **支持的文件类型与能力**：
  - **文档**（`.md` / `.markdown` / `.mdx` / `.txt`）：Apple Pages 风格阅读/编辑双态切换、Markdown 标题目录（H1–H4 Heading TOC，文档至少有两个标题时才显示入口）、字数统计与字号缩放（收在工具栏「···」菜单首行），以及阅读态/编辑态划词选区引用（自动匹配 `lineStart`–`lineEnd` 行号范围）；支持将工作区相对路径 Markdown 图片（如 `../images/cover.png`）解析为受权预览地址展示，并拦截文内相对文档/媒体链接以在 `CreationTab` 内直接跳转至对应文档、图片或视频视图。
  - **图片**（`.png` / `.jpg` / `.jpeg` / `.gif` / `.webp` / `.svg` / `.bmp` / `.avif`）：自适应/百分比缩放、全屏灯箱预览（`openImagePreview`）、基于不透明源（opaque-origin `data:image/svg+xml` + `<img>`）的安全 SVG 预览（`<SvgPreview>`，不作为活跃文档或同源 Blob 执行）及一键引用图片到对话。
  - **视频**（`.mp4` / `.webm` / `.mov` / `.m4v` / `.ogg` / `.ogv`）：基于 HTTP `Range` 的流式播放、倍速控制（`0.75x / 1x / 1.25x / 1.5x / 2x`）、时间戳书签标记（`videoMarkers`）及当前时间点/书签引用。
- **编辑与保存**：编辑选区提供按类别排列的快捷改写；局部改写使用选区、附近正文和筛选后的写作资料，不自动读取整个 Sources 目录，也不写入 Session 历史。文档审阅保留在独立面板。作品文稿停止输入约一秒后自动落盘，保存状态以 Agent 确认为准；冲突或断线保留草稿，可手动处理。
- **Canvas → Session Composer 引用链路**（`web/utils/canvas-context.js` → `web/components/ChatInput.js`）：
  - 引用条目按 `routeKey` 暂存并通过 `canvas-context-added` 事件投递到对应 Session 的 `ChatInput` 顶部 **Context Chips** 栏（支持单条移除）。Sources 可逐文件引用，发送时传文件位置、由模型按需读取；上传资料不会自动把整个目录注入会话。
  - **按目标严格隔离与发送安全**：`ChatInput` 通过 `enableCanvasRefs` 与 `canvasRouteKey` 严格限定引用归属——`CosmosQuickComposer` 显式设置 `enableCanvasRefs=false`（不消费画布引用），`SplitPane` 显式传入当前分栏的 `canvasRouteKey`（`paneRouteKey`）；发送时经 `formatCanvasContextPrefix` 拼装为结构化上下文前缀，对引用文本中的 `@` 提及做零宽字符中和（`neutralizeSnippetMentions`，避免误触发 `@` 路由/提及），发送被接受后仅按快照 ID（`removeCanvasContextRefsByIds`）移除已消费条目，保留异步发送期间新增的引用；鉴权重置/登出时由 `web/stores/auth.js` 与 `creationsStore.clearAll()` 清空所有路由的缓存引用。
  - **输入区克制原则**：Session Composer 内不设任何 Creation 模式开关按钮，仅在存在引用项时渲染轻量 Context Chips。

Creation 正文选区会以「当前选区」显示在同一会话的输入框，下一条普通消息自动附带标明的选区和有界前后文（包含尚未保存的编辑，长选区会截取并标明）。不想发可移除，也可显式「引用到会话」以固定该片段。自动选区不等于整篇文稿，Sources 仍需显式引用。阅读模式的前后文来自屏幕实际选中的位置，不猜测 Markdown 源文行号。编辑模式的「去AI味」「加强逻辑」「关注重点」和其他快改动作都可以叠加文字指令；「加上会话草稿」只把同一会话未发送的文字复制到快改指令，不发送或清空原草稿。快改沿用主 Session 的模型和已配置的推理强度，不写入会话历史，流式预览后需点「替换」才修改正文。需要更多推理 token 时只在模型和 Agent 的输出上限内调整请求，放不下则报错，不静默降低强度。

#### 给本篇文件加批注

- 在阅读或编辑模式选中原文 → **添加批注**（编辑模式也可按 `Ctrl+Alt+M` / `Cmd+Option+M`）→ 写下意见 → **保存批注**（`Ctrl/Cmd+Enter`）。只保存，不调用模型，也不写入 Markdown、常规导出或纯正文复制。尚未保存的输入只在当前编辑器内保留。
- 点工具栏的**批注**展开或隐藏侧栏。宽屏上卡片跟随原文滚动，密集时向下错开；窄屏显示紧凑列表。点高亮和卡片可相互定位。编辑模式可修改、解决、重开、删除或重新绑定。选区前的文字增删会移动批注；位置不确定时请在编辑模式重选，不根据相同引文猜测位置。
- **保存并让 AI 快改**（已有批注点**按这条修改**）：只用这一条意见、选段、附近正文和允许使用的写作资料。不会提交其他意见或本章总要求。重叠、锁定和超过 32 KiB 的选段不能直接快改。
- **附到对话**：把本篇当前工作稿（包括未保存的正文）、已保存且未解决的批注以及**本章总要求**放进当前 Yeaft 会话的输入框。每段意见紧挨原文，交叉范围也有对应的起止标记。例如输入「按批注提出修改，先不要写回」再发送。不会自动发送；可移除，改稿后请重新附上。快照不会跟随斜杠命令发送。普通文件读取不包含批注；需要交给外部工具或超过 256 KiB 快照上限时，可用**导出批注稿**下载独立的 `.comments.md`。请按含私人意见的文稿保管。
- **按批注统稿**：在批注或审阅面板中，按按钮数量将可处理、尚无待审建议的批注连同正文、总要求和获准的写作资料交给 AI。通常整章一次请求；超过 256 KiB 正文或 100 条批注时分为带上下文的连续片段。所有片段返回且校验通过才展示结果。若有批注选了「仅据正文」、特定人物或自定义资料，共享请求只使用正文和作者意见，单条快改仍按自己的设置使用资料。旧 Agent 保留逐条调用的**按批注改稿**。建议可逐条试读、对比、追改；放弃建议保留批注，接受后归入已解决，撤销恢复原文与批注。
- 综合审阅时可以勾选附带未解决批注、总要求和允许使用的人物等资料，让多个审阅视角一起参考。需完整章节（最多 48,000 字符），不接受范围冲突或重叠的批注。未勾选的审阅、选区审阅和普通写作待办不自动发送批注。
- 保存复用 `creation_writing` 的文档记录和修订校验。`board.comments` 与 `tasks` 分开，旧版网页的普通待办也不能自动执行批注。归属按项目绑定和文件相对路径区分，外部改名不自动迁移。旧端改变共享正文基线但没跟踪批注时，需在新版重选范围。
- 接受或撤销批注改稿时，先记录带唯一 ID 的 `board.commentEdit`，再立即保存当前工作稿（含手动改动）。确认正文写入后才完成归档或撤销。批注用独立的 `board.commentHistory`，在批注面板撤销，不混入普通待办。若保存中关闭窗口，重新打开会按磁盘正文核对，未确认的操作不会自动重写正文。其他窗口尚在保存时请等待并刷新；确定已经放弃操作后才点「载入已同步版本」。

#### 单稿行内编辑、写作资料与人物上下文

上面的快改浮层是旧 Agent 的兼容入口。Agent 上报 `creation_inline_writing` 后，在 Creation 编辑态选中一句，点「精简」，即可在原处连读、切换差异和原文；只有点「接受」才改稿。光标处用「＋」，选区也可用右键、`Ctrl+/`（macOS 用 `Cmd+/`）或 `Alt+Enter` 打开动作搜索。`Esc` 返回正文，`Shift` 加右键保留原生菜单。运行选项可固定动作、调整篇幅和力度、设置章节净增上限及启用小说预设。原来的多版本和对照融合仍可用。

- **润色和补写对白**：在书稿中圈选台词（可以只选引号内几个字）点「润色对白」，或把光标放在提示语后点工具栏的「＋」→「补写对白」。选中一段叙述后也可从「更多」选「补写对白」，默认只穿插、不替换原文。默认「随语境」让模型结合附近正文、对话对象和可用人物资料调整口吻；也可指定「自然口语」「突出口吻」「含蓄表达」或补充要求。先试读，接受才写入。
- **确认说话人**：本地根据当前引语前后的提示语、姓名与别名预选人物，例如「阿宁对老周说」预选阿宁，不把被喊到的人当作说话人。识别本身不发模型请求；同称谓、多人对话或线索不足时，先从附近人物或全部人物中选择，也可选「不指定，仅用正文」。选择随待办保存，不修改文档视角，重复操作会重新判断。没有人物卡也可临时描述口吻。说话人旁的「＋」可直接把姓名、别名和可公开引用的背景与说话习惯存为本项目的人物卡；受限信息、阶段变化和 Markdown 绑定在「写作资料」维护，不要求固定文件名。
- **对白候选和资料变更**：新建人物要等项目保存成功才会选中；遇到其他窗口抢先保存，可先复制表单内容，再到写作待办查看同步状态。改选说话人、切换仅据正文或调整资料后，原建议仍可查看，但不能按新配置采纳。旧版没有记录人物选择依据的对白建议也需重新生成，不影响正文和已经采纳的内容。
- **边写边标**：搜索支持中文和拼音，方向键选择后 `Shift+Enter` 加入待办（「润色对白」先确认说话人）。也可在「自由指令」中直接写意图，或者在完整短码（如 `【景：入夜，最多40字】`）末尾按 `Ctrl+Enter` 转为待办。仅输入字面文本不会触发请求。短码未明确替换范围时，需要重新选择位置。待办中可转回普通文字。纯正文复制与导出只取当前稿件，不含试读建议及已转换的批注。
- **审核与锁定**：批量按位置逐项处理，提供章节标题和相邻任务的位置、动作与状态，不转发其他指令或生成稿。相交范围先合并、跳过或重选。诊断不写入，按建议修改仍需审核。采纳使用原始文本的 UTF-16 区间，原文变动导致定位不唯一时拒绝写入。穿插要求保留原字序；完全锁定不允许内部变化，校对锁只自动放行标点与 Unicode 规范等价更正，保留原意须作者审读。存在锁时不能整篇采用。撤销只反向应用上次改动，作者手动输入和外部编辑器不受 AI 锁限制。
- **写作待办 → 写作资料**：可用名字建卡，或绑定项目内 Markdown 的唯一标题、一人一档的目录。绑定不等于批准引用；刷新来源后审核条目。来源变更会使旧摘录失效。提取建议必须带逐字出处；推测只记笔记，确认卡片与预览、追加写回 Markdown 是分开的操作。阶段、时间线、故事时间、叙事进度、视角、说话人和对象按文档设置；故事时间和揭晓进度按含端点的整数下限过滤，倒叙时可单独设置。切换场景后旧候选需重新生成。
- **对话**：原生主输入框可用「@ 资料」按名称和别名选择已审核片段，场景会话也支持直接键入 `@`。资料引用只携带过滤后的片段，不指示模型读取整个文件；主对话不附加需要重新读盘核验的条目。项目、角色或已注册资料范围变化会清除待发资料引用。与手动添加的 Sources 文件引用不同。
- **保存与恢复**：Agent 在所属用户命名空间的 `creation_writing` 表中以 `(creation_id, binding, file_path)` 为键保存修订；项目资料和偏好占用保留空路径，正文待办使用工作区相对路径。单条上限 3 MiB，单个 Creation 共 64 MiB。未确认状态暂存在当前标签页，冲突时可先导出本地待办与资料，再确认载入已同步版本。正文文件和待办不是同一事务。切章或刷新中断的请求需作者手动重试，不自动再次调用模型。

### 2.2 文件夹级 Creation（`CreationTab`）

- **归属入口**：作为 `WorkbenchPanel`（`web/components/WorkbenchPanel.js`、`web/components/WorkbenchCapabilityHost.js`）的一等能力（capability `'creation'`，与 `terminal` / `git` / `files` 并列），由 `web/components/workbench/CreationTab.js`（样式 `web/styles/creation-workbench.css`）承载。
- **文件夹组织与画布复用**：
  - 递归扫描绑定的真实工作区文件夹（跳过 `.git`、`node_modules`、`.yeaft`、`dist`、`__pycache__`、`.DS_Store` 以及所有符号链接条目 `isSymlink` / `type === 'symlink'`，深度上限 4、条目上限 600），按 **Documents（多级目录树 `buildDocTree`）**、**Images**、**Videos**、**Sources** 视图组织文件。Images / Videos 只在工作区有对应文件、该视图正打开或 Creation 属于 `media` 类别时出现在顶栏；空的媒体视图不占位。在文档视图里点「+ → 上传媒体」可以同时选图片和视频，按文件类型分别存进 `images/` 和 `videos/`，上传后对应视图出现。
  - 直接复用 `FileCanvasView` 完成文档读写、图片预览、视频播放及向当前 Session 的上下文引用；图片网格与预览对 SVG 统一使用不透明源 `<SvgPreview>`。
  - **严格请求关联与单调围栏**：所有 Workbench WS 文件请求（`list_directory`、`read_file`、`write_file`、`create_file`、`video_metadata`、`upload_to_dir`）均经由 `createRouteBoundWorkbenchStore` 绑定路由并强制校验唯一 `requestId`（拒绝无 ID 或不匹配的回复），避免与 `FilesTab` 互相干扰；工作区激活与扫描统一由单调递增围栏（`activationEpoch` + `routeKey` + `workspaceGeneration`）保护，丢弃过期异步回调。
  - **路径校验、草稿保护与媒体刷新**：发起新建/上传等 Workbench 请求前强制执行相对名称校验（`isSafeRelativeChildName`）与根目录包含校验（`isPathInsideRoot`），并携带 `creationId` 由 Agent 侧强制隔离；文档编辑采用按 `${rootDir}::${docPath}` 隔离的草稿缓冲（`docDrafts`），在切换文档、局部刷新及保存失败时均保留未保存改动（切换 Creation 或关闭 Workbench `'creation'` 能力标签页时均触发未保存脏草稿拦截确认）；图片与视频采用基于路径的选中态（`selectedImagePath` / `selectedVideoPath`），重扫时比对 `size` 与 `mtimeMs` 并在文件变更时自动失效重建预览缓存。
  - **窄面板容器响应**：`CreationTab`（`@container creation-wb (max-width: 680px)`）与 `FileCanvasView`（`@container canvas-pane (max-width: 640px)`）通过 CSS Container Queries 在窄分屏面板下自动将文档目录树折叠为浮层抽屉、将 Markdown TOC 栏折叠至正文上方，确保正文编辑区可读。顶栏有四个视图时在 `<= 680px` 换到单独一行，只有「文档 / 资料」时到 `<= 440px` 才换行；`<= 640px` 时不显示常态的「已保存」文字（保存中、离线和失败仍显示）。
  - **多模型对照融合层**：打开时覆盖文档区，「合成稿 / 参考版本」窄屏切换随之隐藏；未产出文本的候选和「重试」放在对照层标题行。工具栏、候选标签和版本列表的按钮统一为无边框文字按钮，打开 / 选中态用填充底色表示。
  - **调整宽度**：经典布局下 Workbench 左边缘整条都可拖拽（`.resize-handle` 位于 Creation 顶栏与对照层之上、菜单与弹窗之下）。
- **三选一文件夹引导（Onboarding）**：当当前 Session 尚未绑定 Creation 或用户切换工作区时，提供三种入口：
  1. **新建 Creation（New Creation）**：唤起 `CreationCreateModal` 创建并初始化目录；
  2. **将当前目录作为 Creation 打开（Open Current Folder as Creation）**：经 `find_by_folder` 查找已有绑定或新建绑定；
  3. **打开当前 Agent 已有 Creation（Existing Creations）**：选中后若为旧版纯 DB 记录，自动幂等调用 `ensure_workspace` 落盘后再打开。
- **回到上次位置**：同一浏览器按登录账号和工作台路由记住上次打开的 Creation，按 Agent、Creation 和工作区绑定记住上次的视图、文件、读写模式及打开的版本对照批次。刷新或重新打开时只使用当前可访问的工作区和文件；已删除的目标回退到默认视图，显式打开的目标优先。这些偏好不保存正文或未提交的选区，也不同步到其他设备。
- **回合完成自动刷新**：监听当前 Session 的执行状态变化，在 Agent 完成一轮回复（turn completion）后防抖自动重扫文件夹，实时呈现新产出或修改的文档与媒体文件。

## 3. 真实 Session / Project 联动与 Per-Agent 工作区持久化

### 3.1 Per-Agent 命名空间与磁盘布局

所有 Creation 元数据与受管工作区均持久化在目标 Agent 的 `<yeaftDir>/creations/` 命名空间内（由 `agent/yeaft/creations/bridge.js` 按 `sha256(serverUrl + "\0" + agentId + "\0" + ownerId)` 前 24 位派生 `namespaceKey`，并写入 `.namespace.json` 校验绑定）：

```text
<yeaftDir>/
  creations/
    ns-<namespaceKey>/
      .namespace.json                     # (serverUrl, agentId, ownerId) 归属校验标记
      creations.db                        # node:sqlite (WAL, foreign_keys=ON, FTS5)
      workspaces/
        <creationId>/                     # Agent 自动初始化的默认工作区（删除 Creation 时保留）
          README.md                       # 初始标题与 mission 概览
          docs/                           # 文档与（迁移后的）canon/
          images/                         # 图片资产
          videos/                         # 视频资产
          sources/                        # 上传原料副本
      <creationId>/                       # 兼容保留的原始原料、修订快照与内部缓存存储
        sources/<sourceId>/original
        sources/<sourceId>/parsed.json
        artifacts/<nodeId>/...
        assets/<assetId>.<ext>
```

### 3.2 关键数据字段与工作区操作

Windows Agent 可以在本机已有的项目目录中初始化 Creation，包括与 Agent 数据目录不同盘的项目。初始化会补齐 `docs/`、`images/`、`videos/`、`sources/`；已有 README 保留，重名但内容不同的素材另存，不会覆盖。删除 Creation 不会删除用户提供的目录。

Windows 实现使用可选依赖 `koffi` 调用系统目录句柄接口，按父句柄逐级打开子项，不跟随重解析点（包括 junction）。仅支持普通本地固定盘和大小写不敏感的目录；UNC、映射盘、目录链接以及缺少原生依赖的安装会拒绝初始化，不会退回不安全的路径写入。

Creation 面板的文件读写、文档版本、整篇采用、阅读问答的本地工具和整目录素材导入在 Windows 上与 Linux 行为一致（`agent/workbench/creation-files-windows.js`）。每次操作从盘符根起逐级持有不共享删除的目录句柄，期间路径上的目录无法被改名或替换为 junction；子项相对父句柄以 `NtCreateFile` + `OBJ_DONT_REPARSE` 打开，遇到重解析点即拒绝。缺少 `koffi` 的 Agent 不上报 `creation_workbench_files`，前端不会让用户在其上新建 Creation，并在工作台说明原因。

在 `agent/yeaft/creations/store.js` 与 `agent/yeaft/creations/service.js` 中：

- **关联字段**：Creation 记录新增并持久化可选的 `sessionId`、`projectId`、`rootDir`（经 `lstatSync` + `realpathSync` 校验为无符号链接的规范目录）。
- **`initializeFolder`**：`create_creation` 传入 `initializeFolder: true` 且未指定外部 `rootDir` 时，在 `<namespaceRoot>/workspaces/<creationId>/` 自动创建 `{docs, images, videos, sources}` 子目录与 `README.md`，并将随建上传的原料拷贝至 `sources/`；目录遍历与文件写入全程执行 `lstatSync`、规范路径包含检查与 `O_NOFOLLOW`（`O_CREAT | O_EXCL`）拒绝符号链接。
- **`ensure_workspace`**：幂等地将尚未落盘的旧版纯 DB Creation 记录物化到工作区目录（全链路同样执行 `lstatSync` + `O_NOFOLLOW` 与规范路径包含校验）：
  - `markdown_doc` 节点直接导出为 `docs/` 下的 `.md` 文件，`canon` 导出至 `docs/canon/`，`sources` 导出至 `sources/`，`assets` 按 MIME/扩展名分流至 `images/` / `videos/` / `assets/`。
  - **旧版结构化作品迁移**：旧版 `slide_deck`（幻灯片、内容块、讲者备注）、`image_gallery`（画幅、说明、提示词及内联 SVG）与 `video_episode`（分镜、时间戳、旁白、字幕、视觉提示词）单元均经 `legacyMarkdown` 转换为可读的 Markdown 文件写入 `docs/`，并将其引用的图片/视频资源（含内联 SVG 帧与媒体类型 `sources`）物化到 `images/` 与 `videos/` 目录中，使 `CreationTab` 无需旧版专用阅读器即可直接浏览。
  - 若 `rootDir` 已指向有效的无符号链接目录，则直接返回 `materialized: false`。
- **`find_by_folder`**：对传入 `rootDir` 执行 `lstatSync` + `realpathSync` 规范化与无符号链接校验，按 `json_extract(data, '$.rootDir')` 检索同命名空间下已绑定的 Creation。
- **删除保护策略（永不删除磁盘工作区）**：`create_creation` / `update_creation` / `find_by_folder` 拒绝与内部缓存树（`<namespaceRoot>/<creationId>` 或 `<namespaceRoot>/` 缓存子树）重叠的 `rootDir`，并在 SQLite 中维护受保护工作区表（`protected_workspaces`）记录历史落盘路径；`delete_creation` 仅删除 SQLite 中的 Creation 记录并只清理已知内部缓存子目录（`sources` / `artifacts` / `assets`），若路径命中受保护工作区或存在 `rootDir` 重叠（含 `id === 'workspaces'`）则跳过清理；**所有磁盘工作区目录（无论是用户绑定的外部文件夹，还是 Agent 自动初始化的 `workspaces/<creationId>`）一律永久保留，永不递归删除**。

### 3.3 真实 Session 与 Server 权威 Project 联动

前端 `web/stores/creations.js`（`createWorkspaceCreation` / `resolveCreationSession`）取代已下线的孤立组件 `CreationInteriorModal`、`DirectorChatPane` 及旧 `readers/*`、`studio/*`：

1. 若用户选择新建 Project，先调用 Server 权威 `yeaft_project_mutation`（`create`）创建 Project；若失败重试携带 `resumeProjectId`，则直接复用已有 Project 避免重复创建。
2. 调用 `create_creation`（`initializeFolder: true`、`autoPlan: false`）在目标 Agent 上落盘工作区；若失败重试携带 `resumeCreationId`，则复用已创建的 Creation。
3. 创建真实 Yeaft Session（`createYeaftSession`，默认 `workDir = rootDir`）或复用已有 Session（若其尚无 `workDir`，则通过 `sessionCrudRequest('update', { sessionId, patch: { workDir } }, { agentId })` 补充绑定）。
4. 若指定了 Project，通过 `yeaft_project_mutation`（`move_session`）将 Session 归入对应 Project。
5. 调用 `update_creation` 将最终的 `sessionId` 与 `projectId` 回写至 Creation 记录；任意后续步骤失败时均在异常对象上附带 `partialProjectId` 与 `partialCreation` 供 `CreationCreateModal` / `CosmosGalaxyOverlay` 幂等续传重试；后续打开旧 Creation 时若缺少 Session，由 `resolveCreationSession` 自动补建并关联。

## 4. 跨模式统一体验（Classic UI 与 Cosmos Galaxy）

### 4.1 Classic UI

- **侧栏入口**（`web/components/YeaftSidebar.js`）：新增可折叠 **Creations** 分区，汇总当前在线且具备 `'creations'` 能力的 Agent 下的 Creation 列表，支持一键新建与点击直达。
- **快速创建弹窗**（`web/components/workbench/CreationCreateModal.js`）：统一配置项涵盖 **Agent**、**Project**（已有或内联新建）、**Session**（新建或绑定已有）、**Kind**（`book` / `deck` / `gallery` / `video`）、**Folder Path**（可选）、**Initial Prompt** 与 **Sources** 原料文件。
- **打开与阅读**（`web/components/YeaftPage.js`、`web/components/WorkbenchPanel.js`）：通过 `openCreationInClassic` 切换到关联的真实 Session，经 `pendingWorkbenchTarget` 自动激活 `Workbench -> Creation` 标签页；使用 Workbench 原生 **Maximize**（`workbenchMaximized`）即可进入纯粹的全屏阅读/编辑态。

### 4.2 Cosmos Galaxy UI

- **L1 银河全景与星表**（`web/components/cosmos/creations/CosmosGalaxyOverlay.js`、`web/components/cosmos/CosmosPage.js`）：
  - 保留按 Agent 隔离的旋臂星图与四类天体原型（`book` 主序恒星、`deck` 秩序星环星、`gallery` 发光星云、`video` 律动脉冲星），支持全屏拖拽投料、形态筛选、搜索与「星图 / 星表」切换。
  - 底部 **Omni-Ignite Dock** 升级为支持内联 **Agent / Project（含新建）/ Session（新建或复用已有）** 选择器，点火后直接走统一 `createWorkspaceCreation` 流程。
- **L2 轨道聚焦卡（Orbital Inspector）**：展示天体归属 Agent、关联 Project、关联 Session、单元/字数/原料统计，点击「着陆阅读（`read`）」或「进入工坊（`studio`）」（或双击星体）直接调用 `openGalaxyCreation`，路由进入真实的 `CosmosConversationDrawer` + `WorkbenchPanel` 的 `Creation` 标签页。
- **分屏、阅读态、异步围栏与一键返回银河**（`web/components/cosmos/CosmosConversationDrawer.js`、`web/components/cosmos/CosmosPage.js`、`web/components/cosmos/creations/CosmosGalaxyOverlay.js`）：
  - **桌面并排分屏**：仅当 `viewportWidth >= 1024 && widened && workbenchOpen && !workbenchMaximized` 同时满足时启用 `is-workbench-split` 并排分屏布局，同时展示真实 Session 对话与 `CreationTab` 画布；桌面端抽屉宽度经 `effectiveDrawerWidth <= drawerMaxWidth` 严格钳制（含加宽态与最大化态），为星图保留最小可见余量。
  - **窄面板响应式折叠**：Workbench 内部面板通过 CSS `@container` 查询自适应折叠——`CreationTab` 在 `<= 680px` 时收起侧边目录树为顶部切换浮层，`FileCanvasView` 在 `<= 640px` 时将 Markdown 标题目录栏折叠至正文上方。
  - **Epoch 异步围栏与卸载失效**：星体打开（`CosmosPage.js` 的 `openCreationEpoch`）与 Omni-Ignite 切换 Agent / 提交创建（`CosmosGalaxyOverlay.js` 的 `igniteReqEpoch` + `isUnmounted` 标记）均由单调递增 epoch 保护，在修改 `pendingFiles`、草稿、错误或续传状态前先行校验围栏，确保快速连点星体、切换 Agent 或组件卸载时过期异步响应不会覆写当前抽屉或 Ignite 草稿状态。
  - **Workbench 接管展开与全抽屉阅读模式**：`openGalaxyCreation` 仅打开抽屉并写入 `pendingWorkbenchTarget`（携带 `maximize: mode === 'read'`），由 `WorkbenchPanel` 在 `hasCreations` 且 `openCapability('creation')` 真正接受目标后统一执行 `store.openWorkbench()` 与 `store.workbenchMaximized`；`CosmosPage` 监听 `store.workbenchExpanded` 同步 `workbenchWidened`，避免在目标被拒绝时误拉宽或强制最大化抽屉。以 `mode: 'read'` 着陆或在抽屉内点击最大化时，隐藏对话栏提供纯粹的全抽屉阅读与编辑体验。
  - **一键返回银河**：从银河打开抽屉时（`openedFromGalaxy`），顶部提供「返回银河（`return-galaxy`）」按钮，收起抽屉与 Workbench 并平滑回到星图视角。

## 5. 通信与安全边界

- **Capability**：Agent 注册 `'creations'` 能力。
- **WebSocket 协议**（`server/handlers/client-creation.js`）：
  - Client → Server → Agent：`creation_request` 共 **27 个白名单 `op`**：
    - 生命周期与工作区：`list_creations`、`create_creation`、`get_creation`、`update_creation`、`delete_creation`、`ensure_workspace`、`find_by_folder`
    - 原料与星核：`add_sources`、`get_source`、`delete_source`、`upsert_canon`、`get_canon`、`delete_canon`
    - 产物节点与修订：`create_node`、`get_node`、`update_node`、`reorder_nodes`、`delete_node`、`restore_revision`
    - 提案、线程与批处理导出：`list_proposals`、`get_proposal`、`resolve_proposal`、`get_thread`、`send_message`、`start_batch_run`、`control_run`、`export_creation`
  - Server 强校验活跃账号、Agent 归属权（`resolveAgentAccessError`）与能力；对上传附件执行同用户归属与 TTL 校验，拒绝客户端伪造 `payload.files`。
  - Agent → Server → Client：`creation_response` 仅投递给原请求连接（使用服务端派生的 `agentId` 与原 `requestId`）；`creation_event` 按 owner 作用域广播并支持 Agent 断线缓冲。
- **文件系统与命名空间隔离**：
  - Agent 侧校验 `namespaceKey` 与 `.namespace.json` 一致性，`ensure_workspace`、`initializeFolder` 与 `find_by_folder` 均采用 `lstatSync` + `O_NOFOLLOW` 及规范路径包含检查拒绝符号链接，并禁止 `rootDir` 与内部缓存树重叠；内部资产读写采用原子写入（`writeAtomic` + 硬链接发布）。
  - `delete_creation` 结合受保护工作区表（`protected_workspaces`）与 `rootDir` 重叠检测，仅清理 DB 记录与不重叠的内部已知缓存子目录（`sources` / `artifacts` / `assets`），所有磁盘工作区目录（包括外部目录与自动初始化的 `workspaces/<creationId>`）一律保留。
  - Agent Workbench 文件操作层（`agent/workbench/work-item-path.js` 与 `agent/workbench/file-ops.js`）强制执行基于 `creationId` 的工作区目录边界隔离（confinement），并在目录枚举中返回 `isSymlink` 与 `mtimeMs`；前端 `CreationTab` 在递归扫描时跳过符号链接条目，并在发出 Workbench 文件请求前校验相对路径名与根目录包含关系。
  - 在 Linux 上，现有文件的保存通过同目录暂存后原子替换。保存保留文件属主、权限、访问 ACL 和可见的 `user.*` 扩展属性；无法保留可见元数据，或发现文件能力、完整性签名时，拒绝替换，保留旧文件。
  - 在 Windows 上，保存从校验到替换全程以「只共享读取」持有原文件：其他程序既不能写入，也不能改名或覆盖它；若已有程序以写方式打开，保存直接返回 `FILE_CONFLICT`。Windows 没有 `RENAME_EXCHANGE`，因此先按句柄把仍被锁住的原文件移到同目录的临时名，再以不覆盖方式发布新文件；若恰有程序在这一瞬间新建同名文件，双方都保留（原文件改名为 `*.concurrent-backup-*`）并返回 `FILE_CONFLICT`。新文件保留原文件的 DACL（含自动继承标记）、所有者、备用数据流、隐藏/系统/存档属性和创建时间，任一项无法回读一致即拒绝替换。
- **媒体流 HTTP 通道**：
  - `GET / HEAD /api/yeaft/creations/:agentId/:creationId/media/:mediaKind/:mediaId`（`requireSessionAuth`），经 `creation_media_read` / `creation_media_chunk` 拉取 1 MiB 有界分块，支持 HTTP `Range`（`200` / `206` / `416`）与背压取消；Server 侧强制 `X-Content-Type-Options: nosniff` 并对 SVG 施加 CSP `sandbox`。
  - Workbench 文件画布内的图片/视频预览复用 `/api/preview/:fileId` 受权预览通道，同样支持 HTTP `Range` 视频拖动播放。

## 6. 验证与回归覆盖

- **Agent 存储与服务**：`test/agent/yeaft/creations/store-and-service.test.js`（覆盖命名空间隔离、`sessionId` / `projectId` / `rootDir` 字段、`initializeFolder`、`ensure_workspace` 幂等落盘与旧版结构化作品迁移、`find_by_folder`、符号链接防护与工作区目录删除保护）
- **Agent 运行器与工具兼容**：`test/agent/yeaft/creations/runner-and-tools.test.js`
- **Server 中继与媒体流**：`test/server/creation-relay.test.js`（覆盖 27 个白名单 `op`、鉴权归属、附件策略与 HTTP Range 媒体流）
- **Web 前端与跨模式联动**：`test/web/cosmos-creations.test.js`（覆盖 `FileCanvasView`、`canvas-context`、`CreationTab`、`CreationCreateModal`、`creations` store、Classic/Cosmos 路由与 i18n 回归）

## 7. 对照写作与资料授权

### 作者入口

在文档的「编辑」工具栏选择「参考区」，从项目文件选择资料，或拖动左树文件到正文区。可以不使用大纲、知识库或预设。阅读卡片内可再次固定选段或 Markdown 小节，整篇和片段可以独立取消固定。卡片标题可拖动排序；「更多」也有上下移、改标题、关联正文和跳回正文。标签页适合较窄的窗口。「沉浸」临时隐藏侧栏，不移除组合。

- 参考区底部的「本篇灵感」默认收起。点「保存灵感」或按 Ctrl/⌘ + Enter 后，文字随当前文档的写作记录保存在 Agent，不写入原文件、不随正文导出，也不自动发送给模型。可以复制到其他文档；点「编辑灵感」可修改或移除。仅输入而未保存的速记不会跨文档恢复。
- 在正文点一个插入位置或选择要替换的文字，再点灵感下的「在正文试读」，可原样预览，接受后才写入；「加入写作待办」则把它作为写作要求，执行任务时才请求 AI。
- 速记框下的「使用模板」只把字段追加到速记框。通过下拉菜单「存为项目模板」为当前内容命名后，同项目的其他文档也能套用。模板不是已保存灵感的同步副本。
- 上下拖动横向分隔条可调整本篇灵感、写作待办以及堆叠显示的版本或审阅面板高度。键盘上下键微调，双击或 Home 恢复默认值。`board.notesHeight`、`board.notesOpen`、`board.queueHeight` 是可选字段，版本与审阅高度随浏览器的工作区视图保存。

显式点「编辑原件」进入独立草稿；`Ctrl+S` 或「保存原件」只提交卡片对应的范围。打开的正文不能从参考卡片再次写入。参考区撤销针对本次挂载期间对应文件的最近一次保存，须确认该文件仍为保存后的版本；不是正文的 AI 撤销。多个卡片引用一个文件时，操作任一张卡片都可能使其他草稿过期。保存前发现冲突时不覆盖。Linux 使用与整篇采用相同的原子交换和读租约保护；交换后发现外部写者仍持有旧文件时，保留原文件为恢复文件并提示核对，不自动合并。遇到外部改名、删除或无法唯一定位的段落，先刷新文件清单，再重新选择文件及片段。

### 范围、版本与容量

- 复用 `creation_writing` 文档记录（owner 实例、creation、binding、相对路径）和原有 revision。`schema:1` 新增可选 `board`，旧记录默认空；新版 Agent 收到不包含 board 的旧客户端写入会保留已有 board。板内保存卡片、排序、折叠、宽度、活动标签、阅读位置、关联、进度、灵感和未完成的资料编辑。模板属于项目 prefs。无 DDL 迁移。
- 只支持当前 Creation 文件清单中的 UTF-8 Markdown、MDX 和 TXT。每篇最多 32 张卡，单文件读取上限为 10 MiB（10,485,760 字节）。新版 Server 和 Agent 对大参考原件使用工作台分片传输，不扩大模型上下文和普通消息队列。保存后超过上限时保留草稿，拒绝写入。固定整篇只存引用，不占用整篇大小的写作配额；编辑中的草稿共享原有 3 MiB 单记录和 64 MiB 项目写作配额。大型资料请固定小节或选段再编辑。未收到确认的写入仍按原 revision 重放，确定拒绝的超限数据可以删减再保存。
- 拖动文件树、参考区与写作待办共用栏、版本或审阅面板的分隔线调整宽度；对照融合时拖动表头之间的分隔线，正文各行同步对齐。聚焦分隔线后可用左右键微调，按住 Shift 加速，Home 或双击复位。窄屏会收起分隔线，不覆盖已记住的桌面宽度。
- 引用只持久化相对路径和定位证据；读取时复核文件。可见资料在窗口回到前台、手动同步和定期检查时重读。同一文件按哈希比对；变更后段落按文本、重复数和相邻证据匹配，重复引用需要双侧证据。Markdown 支持 ATX 标题及子标题，忽略围栏代码；标题改名可由唯一未变的节正文重定位。证据不足时要求重新固定。保存通过原有 `write_file`，附工作区版本、原 SHA-256、可用的大小和时间戳、文本目标及空锁集合；有锁即拒绝。只拼接授权范围，底层仍是既有的原子文件替换。

### AI 数据边界

- 普通参考卡片默认仅阅读，不创建或解除知识库绑定。排除一份资料按当前正文生效，对同文件卡片、绑定条目和带来源的事实生效；取消固定不解除显式排除。此策略管辖写作工作流和知识库引用，不是对独立聊天会话的文件工具设置权限。
- 仅风格时发送长度与标点统计，不发送源文件名及原文。自动参考仅取相关行，显式 `@` 和一次授权最多取前 1800 个 UTF-16 单元；一次授权只驻留在当前挂载的内存中，正文任务启动时取走。授权绑定源哈希，源变更后需重新确认。绑定的知识库原文不走自动摘录，仍需通过阶段及可见性解析。请求沿用单条 8 KiB、合计 32 KiB 和八条引用上限。
- 参考区的「发送选段给 AI」使用只读 `explore` 模式，不传全篇正文，不隐式加载章节知识。明确选择知识库 ID 才解析对应条目。返回内容只能手动保存为灵感、补入原件草稿，或在正文选定范围后加入待办、创建试读建议；正文仍需单独接受。新版 Web 与 Agent 配套使用，旧 Agent 不认识 explore 时不回退到可写编辑模式。
- 复现：`e2e/tests/workbench/creation-inline.spec.js` 使用临时项目、真实 Creation service/SQLite 与本地 Responses 流式测试端点，拦截工作台文件消息。`test/web/cosmos-creations.test.js` 覆盖锚点和授权；Agent 测试覆盖写入保护、新旧数据与模型模式约束。测试端点不能验证真实模型的风格、事实准确性和创作质量。
