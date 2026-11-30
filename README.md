# Zotero 文献库（Qoder 本地插件）

把 Zotero 个人文献库接进 Qoder：在侧栏浏览分类与标签、双击精读 PDF、划词摘录 / 翻译 / 整篇引用进对话，管理标注与笔记、导出参考文献，并让 AI 直接检索、整理、导入文献。数据全程留在本机。

- **版本**：0.1.0　**许可**：MIT　**形态**：Qoder 本地 Plugin（MCP App + MCP Server + Skill）
- **运行时**：Qoder 内置 Node（`${QODER_NODE_RUNTIME}`），零第三方依赖
- **数据通道**：Zotero 本地 API（`127.0.0.1:23119`，只读为主）+ Zotero 集成 MCP 桥接（`127.0.0.1:23120/mcp`，写操作）+ 本地 API 授权写（标注/笔记）
- **仓库**：https://github.com/mioka-wu/qoder-zotero-library
- **Release**：https://github.com/mioka-wu/qoder-zotero-library/releases/tag/v0.1.0
- **插件包下载**：https://github.com/mioka-wu/qoder-zotero-library/releases/download/v0.1.0/zotero-library-0.1.0.zip

---

## 界面预览

| 浏览与检索 | 条目详情 |
| :---: | :---: |
| ![浏览与检索](docs/screenshots/1-browse.png) | ![条目详情](docs/screenshots/2-detail.png) |
| **PDF 精读** | **暗色主题** |
| ![PDF 精读](docs/screenshots/3-reader.png) | ![暗色主题](docs/screenshots/4-dark.png) |

---

## 1. 功能总览

### 浏览与检索
- 分类树：我的文库（嵌套分类）、群组文库（只读）、已保存搜索、回收站、**最近阅读**。
- 标签面板过滤；条目列表分页、多选。
- 检索三档：标题/作者/年份、所有字段+全文、**语义检索入口**（桥接 semantic，未启用时自动降级为全文检索）。

### 精读 PDF
- pdf.js 连续滚动、文本层划词、原位高亮叠加（明暗主题均可见）、缩放、**书签目录 / 页码跳转**。
- **续读与阅读进度持久化**（服务端保存页码/缩放，跨会话恢复）。
- 目录 / 标注 / 笔记三标签侧栏；渲染并发限流保证稳定。

### 摘录、引用与翻译
- 划词：摘录进对话、**翻译（Edge 免密钥，中英互译自动判断）**、复制、新建高亮、新建笔记。
- 条目 / 全文 / 笔记 / 标注一键加入对话（composer 可见、可撤回）；**多选综述对比进对话**。
- 参考文献：APA 7、GB/T 7714-2025（Zotero 本地 CSL 引擎）。

### 写与管理（默认只读，需开启+授权）
- 标注：改色（语义色板）/ 评论 / 删除 / 引用；笔记：新建 / 编辑 / 删除 / 引用。
- 桥接管理：建/改/删分类、批量归类、打标签、按 DOI/arXiv/ISBN/PMID 导入、移入回收站。
- 界面提供 DOI 导入框、分类/标签/笔记/标注管理入口。

### 导出
- RIS / CSV / Markdown 阅读清单（本地生成）；BibTeX / BibLaTeX（经 Better BibTeX）。
- 通过 Qoder 原生下载保存；宿主不支持下载时降级为复制内容。

### AI 模型工具
- 读：状态、分类、条目、检索、详情、全文、标注、笔记、标签、参考文献、导出、翻译、阅读状态。
- 写：笔记/标注 CRUD、新建高亮（界面）、桥接管理写工具（受开关与授权约束）。

---

## 2. 环境要求

| 组件 | 要求 | 必需 |
| --- | --- | --- |
| Qoder Desktop | 支持 MCP App 的版本（macOS/Windows） | 是 |
| Zotero 桌面版 | 10+（兼容 8.0.1–11.*），**正在运行** | 是 |
| Zotero 本地通信 | 设置→高级→勾选「允许此计算机上的其他应用程序与 Zotero 通信」 | 是 |
| Zotero MCP Plugin（cookjohn/zotero-mcp） | 提供 23120 集成 MCP；设置里勾「允许写操作」才开放写 | AI 改库时需要 |
| Better BibTeX（retorquere） | 提供 BibTeX/BibLaTeX 导出与引用键 | 仅 BibTeX/BibLaTeX 导出需要 |

自检：浏览器开 `http://127.0.0.1:23119/connector/ping` 应见 "Zotero is running"。（注意：`/api/` 根路径返回 "Nothing to see here." 属正常，不要据此判断故障。）

## 3. 安装

**方式 A（推荐，分享用）**：打包 zip 后在 Qoder「扩展管理 → 本地 Plugin → 导入/安装」选择 zip。
```sh
cd zotero-library
zip -r ../zotero-library.zip .qoder-plugin .mcp.json server.mjs app.html app.js assets skills scripts README.md LICENSE .gitignore
```
zip 根目录直接含 `.qoder-plugin/plugin.json`。

或直接从 Release 下载插件包：https://github.com/mioka-wu/qoder-zotero-library/releases/download/v0.1.0/zotero-library-0.1.0.zip

**方式 B（手动）**：把本目录复制到 `~/.qoder-cn/plugins/cache/local/zotero-library/0.1.0/`，在 `~/.qoder-cn/plugins/installed_plugins_v2.json` 的 `plugins` 增加 `"zotero-library@local"` 条目（scope=user、installPath 指向该目录、version=0.1.0），并在 `~/.qoder-cn/settings.json` 的 `enabledPlugins` 置 `"zotero-library@local": true`。重启 Qoder 或重载插件。

安装 Zotero 侧插件（MCP Plugin / BBT）：Zotero「工具→插件→从文件安装」选择对应 .xpi 后重启；若侧载未自动注册，可在关闭 Zotero 时向配置目录 `extensions.json` 预置条目再启动。

## 4. 打开与使用

- **全局入口**：左侧「更多」菜单 →「Zotero 文献库」，整页打开。
- **会话入口**：当前会话右侧应用菜单 →「Zotero 文献库」，对话旁开标签页。
- **模型调用**：让 AI 调用 `open_library`（可带 `itemKey` 直接精读某篇）。

界面操作：侧栏选分类/标签/最近阅读 → 列表单击看详情、双击精读 → 详情可加入对话/复制引用/导出/编辑笔记 → 精读页划词弹出工具条（摘录/翻译/复制/高亮/笔记）→ 侧栏三标签管理目录/标注/笔记 → 顶栏「导入」按标识符入库、勾选多条后「对比进对话」。

对话示例：
- 「检索 Zotero 里关于双光子光刻的文献，列出标题年份」
- 「精读 JKQT4LVM，总结方法并给出原文页码」
- 「把『口腔异味』分类导出为 RIS 和 BibTeX」
- 「新建分类『待读』并把这 3 篇放进去」（需先开启写+授权）

## 5. 配置说明

Qoder「设置 → 已安装 MCP 详情 → Zotero 文献库」：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| Zotero 本地 API 地址 | `http://127.0.0.1:23119` | 本机 Zotero |
| 集成 MCP 地址 | `http://127.0.0.1:23120/mcp` | cookjohn MCP Plugin |
| 允许写入 Zotero | 关 | 关闭=严格只读 |
| 默认每页条数 | 50 | 1–100 |
| 全文返回字符上限 | 204800 | 模型读全文截断 |
| 请求超时(ms) | 8000 | 1000–60000 |

**写授权**：开启「允许写入」后调用 `zotero_authorize_write`，Zotero 弹框选「**始终允许**」→ key 永久保存于 `~/.qoder-cn/plugins/data/zotero-library-local/state.json`（含阅读进度/最近阅读），重启复用。选「允许」仅一次性、不落盘。

## 6. 注意事项与安全

- 默认纯只读；写需「开关 + 授权」双前提。群组文库只读。
- 删除笔记/标注为**硬删**（不进回收站）；桥接 `trash_item` 进回收站可恢复。破坏性操作执行前必须与用户确认。
- **不要**用 shell/curl 直打 23119 写库：授权端点每次弹框且每分钟限 5 次。
- 翻译与 BBT 导出需联网/对应插件；不可用时优雅报错或降级，不重试轰炸。
- PDF 渲染依赖页面可见：浏览器标签隐藏时定时器/rAF 节流会使渲染暂停（测试环境现象，真实 Qoder 打开即可见）。
- 数据不出本机；端口仅监听回环。

## 7. 常见问题排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 未连接 / 403 | Zotero 未运行或本地通信未开 | 启动 Zotero、勾选高级开关 |
| 桥接工具 0 / 写报错 | 未装 MCP Plugin 或未勾允许写 | 装 cookjohn MCP Plugin 并勾写 |
| 写报「尚未授权」/401 | 未授权或一次性 key 用完 | 重新 `zotero_authorize_write` 选始终允许 |
| BibTeX 导出 404 | 未装 Better BibTeX | 装 BBT，或改用 RIS/CSV/Markdown/APA |
| 语义检索不可用 | Zotero MCP 未启用 semantic/未建库 | 启用 semantic 建库，或自动降级全文检索 |
| 高亮不显示 | 旧版读标注端点/暗色混合模式缺陷 | 已修复（v0.1.0）；确保重载插件 |
| `/api/` 显示 Nothing to see here | 正常根路径响应 | 用 `/connector/ping` 自检 |

## 8. 验证与开发

```sh
node scripts/smoke.mjs      # 协议冒烟（30 项）
node scripts/fullcheck.mjs  # 全量功能检查（55 项，含净零写往返）
node scripts/harness.mjs    # 模拟宿主 http://127.0.0.1:8765，浏览器验证界面
node scripts/make-icons.mjs # 重新生成入口图标
node scripts/make-market-icon.mjs # 重新生成市场 Z 图标
```

目录结构：
```
zotero-library/
├── .qoder-plugin/plugin.json   # 清单（name/displayName/version/description）
├── .mcp.json                   # MCP 声明（${QODER_NODE_RUNTIME} + ${QODER_PLUGIN_ROOT}）
├── server.mjs                  # 零依赖 stdio MCP 服务器
├── app.html / app.js           # MCP App 界面（自包含，明暗主题）
├── assets/                     # pdf.js 3.11.174 + cmaps(169) + standard_fonts(16) + 图标
├── skills/zotero-library/SKILL.md
├── scripts/                    # smoke / fullcheck / harness / make-icons / make-market-icon
├── docs/screenshots/           # 界面预览图（16:9，README 展示用）
└── README.md
```

## 9. 参考项目与借鉴

- [peijiping/dsh-plugin-zotero](https://github.com/peijiping/dsh-plugin-zotero)（MIT）：原 DSH 插件，本插件适配其数据层思路；借鉴续读/最近阅读、目录、导出、划词翻译、标注笔记管理、DOI 导入、综述对比。
- [cookjohn/zotero-mcp](https://github.com/cookjohn/zotero-mcp)：Zotero 集成 MCP 桥接（23120），提供管理写与语义检索。
- [retorquere/zotero-better-bibtex](https://github.com/retorquere/zotero-better-bibtex)：BibTeX/BibLaTeX 导出与引用键。
- [pdfjs-dist](https://github.com/mozilla/pdf.js)（Apache-2.0）：PDF 渲染。
- [Zotero 中文社区插件商店](https://zotero-chinese.github.io/plugins/)：借鉴 Ethereal Style/上游 journal-tags 的期刊指标展示、Highlight color descriptions 的颜色语义标签。
- 未整合（重复/冲突/重依赖）：Translate/PDF2zh/Better Notes/Awesome GPT/llm-for-zotero/PapersGPT/AI-Butler（重复）、54yyyu Agent/ZotSeek/MCP Bridge（MCP 冲突）、Sci-Hub 类（合规）、MinerU/Docling/Notero（重依赖/外部服务）。

## 10. 致谢 / Acknowledgements

本插件的设计、实现与验证过程中使用了以下模型与平台，特此致谢：

- **模型：Qwen-4.0-Max** —— 用于代码生成、方案分析与文档撰写辅助。
- **AI 平台：Qoder CN** —— 提供 MCP App / 插件的运行与开发环境。

This plugin was designed, implemented, and verified with the assistance of the **Qwen-4.0-Max** model and the **Qoder CN** AI platform. We gratefully acknowledge their support.

亦感谢上游与社区开源项目（见第 9 节参考项目）。

## 11. 许可

MIT（与原项目一致）。pdf.js 资产 Apache-2.0。