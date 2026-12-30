# AGENTS.md — DidaFocus

## 0. 优先级

用户明确指令 > 本文件 > 代码注释 / 其他文档。先读本文件，用最少探索与试错完成改动。

- **跟进上游**：开发者说「跟进上游 / 跟进上游更新 / 查看并跟进原上游版本」等时，自动先阅读并严格按 `docs/UPSTREAM_FOLLOWUP_WORKFLOW.md` 的工作流执行；默认只做选择性移植与 DidaFocus 适配，禁止整包合并上游，新增代码统一使用 DidaFocus 命名。

## 1. 项目

Obsidian ↔ Dida365/TickTick 任务同步插件（GPL-3.0-only）。插件 id `didafocus`；产物为 esbuild 打包的 `main.js` 与由 `src/styles/*.css` 拼接生成的 `styles.css`。

## 2. 构建 / 测试 / 部署

- `npm run build`：先用 `scripts/build-styles.mjs` 生成 `styles.css`，再 esbuild → `main.js`；`npm run dev` 监听 JS + 样式；`npm run build:css` 只重建样式。
- `npm test` 跑全部（无框架，tsc/esbuild + node；**无 lint 脚本**）；单个如 `npm run test:i18n`。`test:styles` 要求 `src/styles/*.css` 无重复选择器 / 重复 `@keyframes`，`!important` 不超 `scripts/styles-baseline.json`。
- 类型检查：`npx tsc --noEmit` 与 `npx tsc -p tsconfig.tests.json --noEmit` 均须 **0 错误**（保持 `noImplicitAny:false`、`strictNullChecks:false`）。
- 部署（**改 JS/CSS 必做**）：vault 路径读根目录 `.didafocus-dev-config` 的 `vault-path`（TOML，已 gitignore）；按 `manifest.json` 的 `"id": "didafocus"` 找插件目录（**勿写死文件夹名**），复制 `main.js styles.css manifest.json`：

  ```bash
  VAULT="$(sed -n 's/^[[:space:]]*vault-path[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .didafocus-dev-config | head -n 1 | sed 's:/*$::')"
  PLUGIN_DIR="$(dirname "$(grep -l '"id": "didafocus"' "$VAULT"/.obsidian/plugins/*/manifest.json | head -n 1)")"
  cp main.js styles.css manifest.json "$PLUGIN_DIR/"
  ```

  回复写明部署路径并让用户 **Reload app without saving**（或禁用/启用插件）后自测。配置缺失、`vault-path` 为空或找不到目录时，必须明确写「**部署失败：原因**」，不要跳过或当成功。
- 发布：打 tag → `.github/workflows/release.yml` 自动构建上传；版本用 `npm run version`。

## 3. 模块地图（先看这里，别全仓搜）

| 路径 | 职责 |
| --- | --- |
| `docs/UPSTREAM_FOLLOWUP_WORKFLOW.md` | 原上游跟进工作流（对比、差异盘点、选择性移植、验证、汇报）；开发者提到跟进上游时按此执行 |
| `src/main.ts` | 入口：命令、视图、事件、设置、`openDidaWebApp`。**核心大文件，慎改** |
| `src/views/TaskView.ts`、`DidaTimeBlockView.ts` | `TaskViewSurface` 负责列表/时间块/日历渲染交互（keyed 见 §4 #25），`TaskView` 是外壳；`DidaTimeBlockView` 继承 TaskView。**核心大文件，慎改** |
| `src/views/TaskSelectionController.ts`、`TimeBlockGestureController.ts`、`taskDragGesture.ts`、`PomodoroController.ts` | 多选/批量操作（列表与象限共用）、日视图鼠标+触摸拖拽缩放、`attachTaskDrag` 共享坐标系无关手势（`TimeBlockGestureController` 与时间线委托）、番茄钟（列表/笔记内嵌块/象限共用） |
| `src/views/TaskDetailsPanel.ts` | 唯一详情浮层/面板：`TaskDetailsPopup` + `TaskDetailsPanel`，TaskView / TimelineViewModal / QuadrantViewModal / ProjectTimelineModal / InlineTaskBlockView 共用 |
| `src/views/TaskMenuBase.ts`、`TaskContextMenu.ts`、`TaskActionMenu.ts`、`TaskComposerMenu.ts`、`TaskTagMenu.ts`、`ProjectPickerMenu.ts`、`priorityMenu.ts`、`TimeBlockOverflowPopover.ts` | 菜单骨架（含 `addProjectMenuItems`）及行内/右键/创建/标签/清单/优先级菜单 |
| `src/views/InlineTaskBlockView.ts`、`src/inlineTaskBlock.ts`、`NoteSyncPanel.ts`、`taskDuplicate.ts` | 笔记 `didafocus` 内嵌任务块、笔记同步面板、任务复制 |
| `src/taskPresenter.ts`、`taskCardRenderer.ts`、`taskViewModel.ts`、`markdownTaskDisplay*.ts`、`markdownTaskFieldSync.ts`、`taskHostActions.ts` | 共用任务 DOM/视图模型、markdown 任务展示与字段同步、宿主公共动作 |
| `src/taskStore.ts`、`domReconciler.ts`、`src/layerManager.ts` | TaskStore 按任务 key 发差 + `reconcileKeyedChildren`；body 浮层层栈 / `LAYER_Z` / 宿主层提权（§4 #13/#16） |
| `src/modals/*` | 弹窗与独立视图：`QuadrantViewModal`（四象限）、`TimelineViewModal`（旧日程视图）、`ProjectTimelineModal`（项目时间线：清单泳道+横向日期轴）、`PomodoroViewModal`、AddTask/DatePicker/Repeat/TaskSchedulePicker/SyncFailure 等 |
| `src/projectTimeline.ts`、`src/taskScheduleCommit.ts`、`src/nativeTaskSchedule.ts` | 项目时间线纯函数（刻度/跨度/裁剪/泳道/移动缩放拖选/滚动位移）；改期提交编排（同步内存→render→串行 save/原生行/远端）；原生行排期回写共享函数（TaskViewSurface 委托） |
| `src/sync/*`、`src/managers/SyncManager.ts` | 同步引擎：`UnifiedSyncEngine` 编排，`TaskSyncService` 与 API 往返，Conflict/Outbox/Reconciler |
| `src/managers/NativeTaskSyncManager.ts`、`NoteSyncManager.ts`、`TaskNoteSyncManager.ts` | 原生 `- [ ]` 行同步（仅带 Dida 链接行）、笔记同步（默认关）、任务写笔记块（手动/快照） |
| `src/managers/RepeatTaskManager.ts`、`src/core/RRuleParser.ts`、`ReminderNotifier.ts`、`taskReminders.ts`、`reminderPopup.ts`、`reminderSound.ts`、`McpServerManager.ts` | 重复规则、任务提醒、MCP 服务（桌面专用） |
| `src/api/DidaApiClient.ts`、`src/taskLineFormat.ts`、`src/eventOut.ts`、`src/i18n.ts` | API 客户端；`- [ ]` 行解析/生成；对外事件契约；en/zh 字典（必须成对） |
| `src/tagColor.ts`、`projectColor.ts`、`calendarColor.ts`、`colorUtils.ts`、`taskDateFilter.ts`、`taskDateGroups.ts`、`dateUtils.ts`、`calendarMonth.ts`、`calendarCompletedFetch.ts`、`chinaHolidays*.ts`、`repeatDays.ts`、`relativeDate.ts` | 颜色与日期/日历/法定节假日工具（`dateUtils` 零依赖） |
| `src/taskTree.ts`、`taskIndex.ts`、`taskNote*.ts`、`taskSchedule*.ts`、`timeGrid.ts`、`completedTaskCache.ts`、`legacyMigration.ts`、`nativeSubtaskProjection.ts`、`viewport.ts`、`taskStatus.ts`、`taskCompletion.ts` | 纯函数工具（多数有单测） |
| `src/editor/*`、`src/platform/DesktopOAuthCallbackServer.ts`、`src/settings/views/*`、`src/skills/*`、`src/styles/*.css` | 编辑器扩展、桌面 OAuth、设置分区、MCP skill、样式源（只改这里，见 §2） |

## 4. 已知坑（编号被代码注释引用，别改号）

1. **i18n 成对**：`messages.en` / `messages.zh` key 必须一致（`tests/i18n.test.ts`）。
2. **移动端别急切加载桌面模块**：`http`/`electron` 只在非移动端动态 import（见 `McpServerManager`；`tests/mobileCompatibility.test.ts`）。
3. **样式只改 `src/styles/*.css`**：`styles.css` 是生成物，别手改；选择器全局只能定义一次，`!important` 不超基线；新增组件文件要加进 `scripts/styles-config.mjs` 的 `STYLE_SOURCES`。
4. **别碰 token / `data.json`**：含 OAuth token、`mcpToken`、任务缓存，禁止读取后外泄/提交/打印，示例用假值。
5. **四个同步面别混**：任务同步（`SyncManager`/`sync/*`）、原生行同步（`NativeTaskSyncManager`，仅带 Dida 链接行）、笔记同步（`NoteSyncManager`，默认关）、任务写笔记块（`TaskNoteSyncManager`，`> [!todo]`，手动/快照）。
6. **链接即契约**：`[🔗Dida](obsidian://dida-task?didaId=…)` 是绑定键；解析/生成只走 `taskLineFormat.ts`。
7. **别重造抽象**：vault 读写走 Obsidian API，同步走现有 service，不自建 HTTP。
8. **端口**：MCP 绑 `127.0.0.1:${mcpPort||35829}`（桌面）；OAuth 回调 `serverPort` 默认 8080，别改默认值。
9. **对外事件**：`eventOut.ts` 的 `dida-focus:task-completed` / `dida-focus:task-uncompleted`（payload `version: 1`）；改结构视为 breaking，需升 `version`。
10. **日期按时区**：按本地时区判“今天”，别用 UTC。
11. **禁止 `setAttribute("title", …)`**：tooltip 用 Obsidian `setTooltip(el, text)`；纯无障碍标记可用 `aria-label`。
12. **图标按钮吃 Obsidian 全局样式**：`button:not(.clickable-icon)` 优先级 (0,1,1) 高于单类；用复合选择器提权，显式 `padding:0; border:none; background:transparent; box-shadow:none; min-width/min-height`，`svg` 给宽高 + `flex: 0 0 auto`（见 `menus.css` `.dida-task-context-icon-btn`）。
13. **自定义浮层统一走 `layerManager`**：`layerManager.open({kind, zIndex: LAYER_Z.*, elements, anchors, ...})`（多文档用 `layerManagerFor(doc)`），关闭 `dispose()`；外部点按/Esc/滚动按层栈派发，别手写全局监听或写死 z-index；槽位集中 `src/layerManager.ts`，元素重建后 `refresh()`。
14. **详情面板只有一份**：`TaskDetailsPanel.ts`，宿主差异走 options 回调（`onTitleSaved` / `onProjectChanged` / `onPriorityChange` / `onScheduleChange` / `onMoreActions` / `onRequestClose`）；唯一例外是 `TaskView.toggleCompletedTaskDetails` 只读浮层。keyed 增量下锚点保留，仅外壳重建才关浮层。
15. **侧边栏底色**：在 `.dida-task-view` 定义 `--dida-task-surface`（默认 `--background-secondary`，`.workspace-split.mod-root` 下用 `--background-primary`），头部/输入条用此变量；Obsidian 只有 `mod-sidedock`，无 `mod-left-split` / `mod-right-split`。
16. **宿主层提权走 `layerManager`**：有高于 tooltip 的层打开时 body 挂 `dida-layer-open` + `--dida-layer-top-z`，`base.css` 统一提 `.tooltip`(topZ+1000) / `.menu`(topZ+1) / `.suggestion-bg`(topZ)；**别再新增 `body:has(...) .tooltip` 规则**。浮层之上的原生 `Menu` 用 `utils.elevateMenuAboveLayers(menu)`（`showToggleMenu` 已内置）。
17. **法定工作/节假日重复**：`repeatFlag` 含 `TT_SKIP=` 时 create/update 必须带 `repeatFrom: "2"`（`utils.isStatutoryRepeatFlag`）；艾宾浩斯不受限。
18. **Obsidian `input[type=text]` 全局样式会压过插件类名**：覆盖要带 `:hover` 或两层类名提权（例 `.dida-task-tag-menu .dida-tag-menu-input:hover`）；查 `obsidian.asar` 内 `app.css`。
19. **单点时间**：滴答存 `startDate == dueDate`，判定必须用**时间戳相等**（别比 `HH:mm`）；`createTaskScheduleState` 相等时按单一日期+时刻回填；同步工具在 `taskScheduleSync.ts`。
20. **筛选态展开/收起子任务**：强制展开只对无显式收起状态（`childTaskCollapsedStates`）生效；`toggleTaskChildrenCollapsed` 按当前可见状态取反后 `renderTaskList()`；行内计数按钮 `onmousedown` 阻止冒泡 + `click` `preventDefault`。
21. **远端完成缓存不能挡广播**：`notifyRemoteTaskCompleted` 先 `upsertCompletedTaskCache` 再广播；`emitTaskUncompletedEvent` 对称 `removeCompletedTaskCache`；都包 `try/catch + console.warn`；写入前经 `sanitizeCompletedTaskCacheEntries` 清脏条目；回归 `tests/remoteCompletionCache.test.ts`。
22. **任务列表多选**（逻辑在 `TaskSelectionController`）：桌面 Ctrl/Cmd+点击、Shift 范围选（`lastRenderedTaskRowKeys`）、Esc；手机长按进多选，右键菜单改从详情右下角「⋯」（`.dida-task-detail-more-btn`）打开。`suppressSelectionClickUntil`（400ms）吞合成 click；选中键用 `getDidaTaskTreeKey`，`pruneTaskSelection` 自动退出；批量完成跳过已达标（`(status===2)===completeTarget`）；`.dida-task-selection-header` / `.dida-task-selection-bar` 必须是滚动容器直系子元素（勿改 fixed）；行首 `.dida-task-select-marker` 替代复选框。
23. **背景刷新不关浮层/菜单，不重建复用节点**：keyed 增量，勿先关后开（120ms 动画闪烁）。TaskStore delta → `refreshOpenDetailsFromStore`（TaskView / TimelineViewModal / QuadrantViewModal / InlineTaskBlockView）：编辑中只 retarget，空闲原位重绘并恢复 `scrollTop`，锚点失联才关。动作前用 `findTaskRowElement` / `resolveTaskItem` 取实时锚点。**`taskDetailsTask` 必须在 `openTaskDetailsPopup()` 之后赋值**（用 `dismissed` 兜底）。外部点按由 `layerManager` 层栈判定。
24. **原生 Menu 翻转会盖住触发按钮**：`utils.showToggleMenu` 已读 `menu.dom` 修正（上移或左侧展开；移动端 sheet 跳过）；`menu.dom` 是内部属性，升级 Obsidian 需核对。
25. **TaskView 必须 keyed 增量，禁 `container.empty()`**：列表用 `reconcileKeyedChildren` + 行签名；外壳按 shell/structure key 复用；任务节点按 `getDidaTaskTreeKey` 复用，仅 `data-render-signature` 变化才重建；根级监听用 `rebindElement` / `nextElementAbortController` + `{signal}`；共享片段走 `taskPresenter` / `taskCardRenderer`；仅结构性变化（模式/日期/语言/颜色等）才整树重建。其他视图（Timeline/Quadrant/InlineTaskBlock）同样 keyed + TaskStore。
26. **详情底栏 sticky 漏缝**：sticky 被钳在滚动容器内容盒；底栏 `::after` 用继承背景补满浮层 `padding-bottom`（`src/styles/task-details.css` 的 `.dida-task-details.dida-task-details-popup .dida-task-detail-footer::after`），改 padding 同步高度。
27. **2px 圆形复选框勾偏 1px**：勾盒按内盒居中 `top / inset-inline-start: calc((100% - var(--checkbox-size)) / 2)`，只用于 2px 边框选择器，勿写死 `-2px`。
28. **时间段视图单点任务消失**：`getTimeGridTaskRange` 对 `start >= due` 按 15 分钟块处理；`isPointTimeGridTask` 判单点，渲染显示单个时刻（取 `segment.end`）；别在渲染层绕过这两个函数。
29. **时间块拖拽/滚轮/视角**：拖动位移并入 `scrollTop - startScrollTop` 并监听 scrollHost 的 `scroll` 重算，up 时移除监听；完成只需 `renderTaskList()`；全天拖入用自绘拖拽（克隆 `.dida-time-block-drag-clone`、`transition:none !important`、落点 `.dida-time-block-drag-time`、`suppressDragClickUntil`）；**别用原生 HTML5 拖放**（拖拽中不派发滚轮）。
30. **sticky 默认要吸在目标位**：文档流原位 = 吸附位置（容器 `padding-top:0`、sticky `margin-top:0`，间距放下边）；别用 `margin-top` 垫高；验证实测 `getBoundingClientRect()`（按内容盒计算）。
31. **自绘拖拽用 `TimeBlockGestureController.attachBlockDrag`**：鼠标 5px 起拖；触摸长按 280ms（之前位移 >10px 算滚动放弃），之后 `touchmove` `preventDefault`；`touch-action:none` 只给缩放把手；长按达标立即 `navigator.vibrate(8)` + `.is-block-drag-armed`；`touchcancel` 只清视觉；手势期间在 window 捕获阶段吞 `contextmenu`；`user-select:none`，标题仅触摸允许（鼠标排除）；忽略触摸后 <800ms 合成 `mousedown`；松手用 `suppressNextClickAfterDrag` 吞合成 click。
32. **移动端浮层**：`TaskMenuBase` 加 `is-mobile-sheet` 对齐 `.dida-task-filter-bar` 全宽，二级菜单用 `is-mobile-sheet-submenu` 同宽下叠；`pointerenter` 仅鼠标开门，触摸 click 按 `dataset.kind` 折叠；`enableMobileBackdrop()` 建 `.dida-task-menu-backdrop`（`LAYER_Z.backdrop`，`outsidePointer:"ignore"`）走 `attachBackdropDismiss`（touchstart preventDefault 防穿透），只在 `teardown()` 清理；**禁 `history.pushState` / `popstate` 拦返回**（Obsidian 接管，`history.back()` 会乱跳）。
33. **同一任务多行**（「所有」+ 真实清单）：行/分组带 `data-task-row-scope`，`findTaskRowElement(task, preferredScope)` 优先同 scope；切换前用 `isSameTaskForDetails` 判同任务。
34. **本地修改先改内存 → 立刻刷新 → 再 await**：用 `const pending = plugin.saveTaskDetails(...) / addTask(...) / toggleTask(...)` 先同步改内存并 patch/render 再 await；`flushDetails` 先调 `onTitleSaved`，`persistCheckItems` 先调 `onCheckItemsChanged`。多视图靠 TaskStore/keyed 同步；批量操作在循环内同步启动 promise 再 `allSettled`，禁 `for ... await`；新建/恢复/重命名等先 refresh 再 await，回滚也先刷新；回归用永不 resolve 的 `saveSettings` mock 验证 DOM 已更新。

## 5. 改完必做

- [ ] `npm run build`、`npm test`、两个 `tsc` 均通过
- [ ] 改 JS/CSS 按 §2 部署并让用户 reload；失败写「**部署失败：原因**」
- [ ] 改 i18n 成对；改事件/行格式说明兼容性与 `version`
- 验证/部署不在回复里单独大段展开，末尾 1–2 句带过（如「已通过 build/test，tsc 无报错；已部署 `main.js <md5>`，请 reload」）。

## 6. 分支 / 提交 / 合并 / PR

- **分支**：动代码前从最新 `main` 切 `<type>/<slug>`（feat/fix/docs/chore/refactor/test）；一分支一件事；相关 bug 就地修，无关 bug 另开 `fix/`；纯查询/部署/只读不用建分支。
- **提交**：`type(scope): summary`；多逻辑点拆原子 commit；提交前跑 §5；**禁止不看工作区就 `git add -A` / `git add .`**，先查 status/diff 区分他人 WIP，只暂存本次相关改动；未经同意不 commit/push/tag/Release（说「合并」/「提 PR」即授权对应操作）。
- **合并**（未提 PR）：默认合并工作区**所有**未提交改动；本次对话第一次合并前先问并列出非本会话改动；检查 status，敏感/临时文件（`.didafocus-dev-config`、`data.json`、token 文件）跳过并说明；按逻辑拆原子 commit；需切分支/验证时用 `git stash push -u --keep-index` 保留非本会话改动并恢复；`git switch main && git pull --ff-only` → `git merge --no-ff <branch>`（冲突就地解决并说明）→ 重跑 §5 → 直接 `git push origin main` → 删本地/远端分支。
- **PR**：推送分支后 `gh pr list --state all` 查重（有 open 则追加提交）；`gh pr create --base main --head <branch>`，body 写动机/改动/验证（build、test、tsc 0 错误）/兼容影响（i18n、行格式、`eventOut`），长文用 `--body-file`；**PR 不自动合并**，用户同意后 `gh pr merge <n> --merge --delete-branch` 并更新本地 main、删分支；合入后新开分支。
- **仓库**：已独立，不向上游 `CYZice/Obsidian-DidaSync` 提 PR，不维护 `upstream`；互不相关改动拆独立 PR，有依赖需注明。

## 7. 维护本文件

- 新模块 → 补 §3；可复现坑 → 补 §4；命令/端口/契约变化 → §1/§2/§4；用户纠正 → 补 §4。
- **先验证再写**，一条一义，写“症状 → 做法”，只增有证据条目，不确定就问用户；**修改本文件前先向用户申请**。
- 保持精简：及时合并/删除重复过时条目；变更记录看 `git log` / `CHANGELOG.md`，不写进本文件。

## 8. 逆向资料（apk-res/，不入库）

- 先查网络资料（TickTick 优先 Stack Overflow / 官方文档 / GitHub issues，滴答优先 CSDN / 知乎）；仍解释不了再查 APK / web bundle / OpenAPI。
- Android：`com.ticktick.task.data.repeat.*`、`defpackage.l7a`（解析/序列化）、`defpackage.wd8`（规则判定）、`RepeatSetDialogFragment`（菜单）；jadx 大方法失败用 androguard。web chunk 搜 `TT_SKIP` / `FORGETTINGCURVE`；OpenAPI 看 `developer.ticktick.com` 并用第三方 SDK 交叉验证。结论见 §4 #17。
- `apk-res/` 已在 `.gitignore`，不要提交；排查后把新确认（或修正）的映射补进 `apk-res/CODE_MAP.md`（混淆名/实际类、职责、关键字段方法、依据、置信度、日期；猜测放「待确认 / TODO」）。
- 全量制作需先征得用户同意：`apktool.jar d -f -o tt-smali tt.apk`；`JAVA_OPTS='-Xmx4g' jadx -d tt-java --no-res tt.apk`（少量类失败退出码 1 属正常）。日常用 `jadx --single-class 'defpackage.l7a' ... tt.apk -d apk-res/single` 更快。

## 9. 功能一致性

- 用户要求「和某处一致 / 一样 / 参考它」且参照实现 >10 行时：优先抽公共接口复用（例：`attachBackdropDismiss`、`layerManager` / `elevateMenuAboveLayers`、`showToggleMenu`、`addProjectMenuItems`、`dateUtils`、`viewport`），**不要 copy**。
- 不适合复用（生命周期/定位/宿主耦合太强）→ 在 `code-docs/` 写简要说明（涉及文件、关键路径、为何不能复用、需对齐行为），注明**可能过时，使用前先看代码**。
- 完成后回复说明：复用已有接口 / 抽象出新接口 / copy / 额外新写。
