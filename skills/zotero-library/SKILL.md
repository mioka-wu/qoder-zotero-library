---
name: zotero-library
description: 在 Qoder 中操作与精读用户的 Zotero 文献库。当用户要求浏览/检索 Zotero 文献、精读某篇 PDF、把摘录或整篇文献引用进对话、生成 APA/GB-T 7714 参考文献、让 AI 整理分类/打标签/按 DOI 或本地 PDF 导入文献、管理笔记与高亮标注时使用。需要本机 Zotero 桌面版正在运行并开启本地 API。
---

# Zotero 文献库

把 Zotero 个人文库接进 Qoder：检索、精读、摘录、讨论、整理在同一条工作流里完成。数据来自本机 Zotero 本地 API（默认 `http://127.0.0.1:23119`），写操作优先走 Zotero 集成 MCP 桥接（默认 `http://127.0.0.1:23120/mcp`）。

## 何时使用

用户提到 Zotero、文献库、某篇论文、综述对比、方法对比、数据提取、参考文献、导入论文、整理分类、高亮/笔记时激活。先确认连接，再按需调用工具。

## 前置检查

1. 先调用 `zotero_status`。`local.ok=false` 时停下，告诉用户：启动 Zotero 桌面版，并在「设置 → 高级」勾选「允许此计算机上的其他应用程序与 Zotero 通信」；不要反复重试。
2. `bridge.ok=false` 表示未装 Zotero MCP Plugin（包名 `zotero-integrated-mcp`）。只读功能不受影响；需要 AI 改库（建分类、导入、打标签）时，提示用户在 Zotero「工具 → 插件」搜索 `mcp` 安装，并在其设置里勾选「允许写操作」。

## 读操作（默认只读，随时可用）

- 浏览结构：`zotero_list_collections` 返回分类树（`parentKey` 为空即顶层）、群组文库、已保存搜索。
- 列条目：`zotero_list_items`，按 `collectionKey` / `searchKey` / `groupId` / `tag` 过滤，`scope=trash` 看回收站，支持 `limit`/`start` 分页。
- 检索：`zotero_search`，`mode=titleCreatorYear`（标题/作者/年份）或 `everything`（所有字段+标签+附件全文）。
- 详情与全文：`zotero_get_item` 拿元数据+附件/笔记/标注；`zotero_get_fulltext` 拿 PDF 索引全文（可传父条目 key，自动定位 PDF）。综述、方法对比、数据提取必须基于 `zotero_get_fulltext` 的原文，不要凭标题或摘要臆造结论；引用结论时给出条目 key 与页码线索。
- 标注/笔记：`zotero_get_annotations`、`zotero_get_notes`。
- 参考文献：`zotero_format_bibliography`，`style=apa`（APA 7）或 `gbt7714`（GB/T 7714-2025），单次 ≤50 条，由 Zotero CSL 引擎生成，不要手写拼接。
- 导出文件：`zotero_export_items`（`ris`/`bibtex`/`biblatex`/`csv`/`markdown`；BibTeX/BibLaTeX 经 Better BibTeX，未装时改用 ris/csv/markdown 或原生参考文献）。
- 划词翻译：`zotero_translate`（Edge 免密钥，中英互译自动判断，可指定 `target`）；网络不可用时优雅报错，不要重试轰炸。
- 续读/最近阅读：`zotero_get_reading_state` / `zotero_set_reading_state`（服务端持久化）。
- 语义检索：桥接 `semantic_search` / `find_similar`（需用户在 Zotero MCP 设置启用 semantic 并建库）；未启用时降级 `zotero_search` 关键词检索并说明。

## 把文献带进对话

交互界面（左侧「更多」菜单或会话右侧应用菜单打开「Zotero 文献库」）支持划词摘录、整篇引用、笔记/标注一键加入对话。模型侧需要原文时直接调用 `zotero_get_fulltext` / `zotero_get_notes` / `zotero_get_annotations`，不要把大段全文塞进不必要的工具参数。

## 写操作（严格受控）

默认 `writeEnabled=false`，所有写工具不可用。开启路径：插件设置打开「允许写入 Zotero」→ 调用 `zotero_authorize_write`（Zotero 会弹授权框，请用户选「始终允许」以永久保存）。

铁律：
- **不要**用 shell/curl 直打 `http://127.0.0.1:23119` 写库——本地 API 授权端点每次调用都弹框且每分钟限 5 次，硬试会把用户堵在弹窗里。
- 授权失败或 401 时**停下并转告用户**重新授权，不要自动重试、不要替用户点弹窗。
- 写条目/分类/标签/按标识符入库：优先用集成 MCP 桥接工具（如 `create_collection`、`write_item`、`add_by_identifier`、`add_items_to_collection`），它们在 Zotero 进程内执行、不触发授权弹窗。桥接不可用时再考虑本地 API 通道。
- 标注与笔记的写操作桥接做不到，用本插件 `zotero_create_note` / `zotero_update_note` / `zotero_delete_note` / `zotero_update_annotation` / `zotero_delete_annotation`。笔记正文是 HTML，纯文本包成 `<p>…</p>`；含引文/标注锚点的笔记必须原样带回 `data-citation` / `data-annotation` 属性。
- **破坏性操作**（`delete_*` / `remove_*` / `trash_*`、删除笔记/标注）执行前必须向用户点明具体对象并得到确认。删除笔记/标注是硬删，不进回收站、不可撤销。
- 批量归类/导入前，先给分类方案与每类篇数，用户确认后再写入；大文件夹先试十几篇。按 DOI/标题去重，报告导入/跳过/失败数量。
- 群组文库只读，写操作只作用于个人文库。

## 交付

- 检索/整理结果给出条目 key、标题、年份，便于用户在界面定位。
- 导出题录/参考文献时只读取题录，不写回 Zotero；源条目缺字段就留空，不凭 PDF 臆造。
- 写操作完成后回报名称、key 与数量，并提示用户在界面点「刷新」查看。