import { App, Notice, Platform, setTooltip } from "obsidian";
import DidaFocusPlugin from "../main";
import { DatePickerModal } from "../modals/DatePickerModal";
import { TaskScheduleValue } from "../taskSchedule";
import { resolveTaskIndex } from "../taskIndex";
import { formatRelativeDayLabel } from "../relativeDate";
import { summarizeTaskReminders } from "../taskReminders";
import { DidaTask, INBOX_PROJECT_NAME } from "../types";
import { setIconElement, setTextWithIcon, showToggleMenu } from "../utils";
import { LAYER_Z, LayerHandle, layerManagerFor } from "../layerManager";
import { TaskMenuBase } from "./TaskMenuBase";
import { ensureFocusedElementVisible, getVisibleViewport } from "../viewport";
import { createTaskCheckbox, renderTaskTitleElement } from "../taskPresenter";
import { getTaskChildTasks, getTaskRowDateState } from "../taskViewModel";
import { openAddTaskModal } from "../modals/addTaskModalHost";

/**
 * 任务详情浮层（外壳）。
 *
 * 侧边栏列表和最近事项视图都用同一个浮层：挂在 document.body 上、跟随锚点行定位，
 * 点外部 / Esc / 滚动越界时关闭，关闭前先 flush 正在编辑的内容。
 * 面板内容由 `TaskDetailsPanel` 渲染，两边共用。
 */
export class TaskDetailsPopup {
    readonly el: HTMLElement;
    private anchor: HTMLElement;
    private readonly onDismiss: (() => void) | null;
    private layer: LayerHandle | null = null;
    private flush: (() => void) | null = null;
    private closed = false;

    constructor(anchor: HTMLElement, options: { extraClass?: string; onDismiss?: () => void } = {}) {
        this.anchor = anchor;
        this.onDismiss = options.onDismiss || null;

        const doc = anchor.ownerDocument || document;
        const win = doc.defaultView || window;
        const cls = options.extraClass
            ? `dida-task-details dida-task-details-popup ${options.extraClass}`
            : "dida-task-details dida-task-details-popup";
        const popup = doc.body.createDiv(cls);

        const anchorRect = anchor.getBoundingClientRect();
        const vp = getVisibleViewport(doc, win);
        const viewportWidth = Math.max(200, vp.width - 16);
        const width = Math.min(Math.max(anchorRect.width, 280), 460, viewportWidth);
        popup.style.width = `${Math.round(width)}px`;
        // 长检查项 / 长介绍不把浮层撑到近满屏：最多约可见区域 2/3 高，超出在浮层内滚动。
        // 键盘弹出后 vp.height 缩小，reposition() 会继续收紧 maxHeight。
        const maxHeight = Math.max(160, Math.floor(vp.height - 16));
        const preferredHeight = Math.min(maxHeight, Math.max(220, Math.round(vp.height * 2 / 3)));
        popup.style.maxHeight = `${Math.max(160, preferredHeight)}px`;
        this.el = popup;

        // 浮层管理器统一处理外部点按 / Esc / 滚动 / 缩放：
        // - 点 Obsidian 菜单、弹窗、最近事项视图窗口里的内容，以及宿主视图顶栏（同步 / 视图切换按钮）
        //   不算「点外部」：否则点同步会先关掉浮层，看起来就像同步把详情关了；
        // - 日期 / 时间选择器等比详情更高的层由主管理器按栈序先处理，点在它们里面不会误关详情；
        // - Esc 只派发给栈顶，关闭详情时不会连带关掉外层最近事项视图窗口 / 其他键盘处理。
        this.layer = layerManagerFor(doc).open({
            kind: "details",
            name: "task-details",
            zIndex: LAYER_Z.details,
            elements: () => [this.el],
            anchors: () => [this.anchor],
            ignoreHostOverlayTargets: true,
            ignoreOutsideTarget: (target) => !!target.closest(".dida-timeline-custom-window, .dida-task-header"),
            scroll: () => this.reposition(),
            resize: () => this.reposition(),
            onDismiss: () => this.close()
        });

        this.reposition();
    }

    isAnchoredTo(anchor: HTMLElement): boolean {
        return this.anchor === anchor;
    }

    getAnchorElement(): HTMLElement {
        return this.anchor;
    }

    /**
     * 列表重建后把同一浮层原位挂到新行上（不重建内容）。
     * 编辑中用它保住焦点/光标/未保存草稿；锚点行被替换时必须重新定位。
     */
    retarget(anchor: HTMLElement) {
        if (this.closed || this.anchor === anchor) return;
        this.anchor = anchor;
        this.reposition();
    }

    /** 浮层里有正在输入的控件（标题/描述/检查项等）：重建时应只重定位，不重建内容。 */
    isEditing(): boolean {
        if (this.closed) return false;
        const active = this.el.ownerDocument.activeElement as HTMLElement | null;
        if (!active || !this.el.contains(active)) return false;
        const tag = active.tagName;
        return tag === "INPUT" || tag === "TEXTAREA" || active.isContentEditable;
    }

    /** 关闭前执行的落盘动作（自动保存正在编辑的标题/描述）。 */
    setFlushHandler(flush: (() => void) | null) {
        this.flush = flush;
    }

    reposition() {
        if (this.closed) return;
        const popup = this.el;
        const anchor = this.anchor;
        if (!anchor.isConnected) {
            this.close();
            return;
        }

        const doc = popup.ownerDocument;
        const win = doc?.defaultView || window;
        const margin = 8;
        const vp = getVisibleViewport(doc, win);
        const anchorRect = anchor.getBoundingClientRect();
        const layoutHeight = vp.layoutHeight || win.innerHeight || 0;
        if (layoutHeight > 0 && (anchorRect.bottom < 0 || anchorRect.top > layoutHeight)) {
            this.close();
            return;
        }

        const width = Math.min(Math.max(anchorRect.width, 280), 460, Math.max(200, vp.width - margin * 2));
        popup.style.width = `${Math.round(width)}px`;
        const maxHeight = Math.max(160, Math.floor(vp.height - margin * 2));
        const preferredHeight = Math.min(maxHeight, Math.max(220, Math.round(vp.height * 2 / 3)));
        popup.style.maxHeight = `${Math.max(160, preferredHeight)}px`;

        const popupRect = popup.getBoundingClientRect();
        const maxLeft = Math.max(vp.left + margin, vp.right - popupRect.width - margin);
        const left = Math.min(Math.max(vp.left + margin, anchorRect.left), maxLeft);
        let top = anchorRect.bottom + 6;
        if (top + popupRect.height > vp.bottom - margin) {
            const above = Math.min(anchorRect.top, vp.bottom - margin) - popupRect.height - 6;
            top = above >= vp.top + margin ? above : Math.max(vp.top + margin, vp.bottom - popupRect.height - margin);
        }
        top = Math.max(vp.top + margin, Math.min(top, Math.max(vp.top + margin, vp.bottom - popupRect.height - margin)));

        popup.style.left = `${Math.round(left)}px`;
        popup.style.top = `${Math.round(top)}px`;

        const active = doc?.activeElement as HTMLElement | null;
        if (active && popup.contains(active)) {
            ensureFocusedElementVisible(doc, vp, active);
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        const flush = this.flush;
        this.flush = null;
        if (flush) {
            try { flush(); } catch (e) { }
        }
        if (this.layer) {
            this.layer.dispose();
            this.layer = null;
        }
        this.el.remove();
        this.onDismiss?.();
    }
}

export type TaskDetailsPanelOptions = {
    app: App;
    plugin: DidaFocusPlugin;
    task: DidaTask;
    /** 浮层里放内容的容器（通常是 TaskDetailsPopup.el）。 */
    container: HTMLElement;
    tab?: string;
    /** 标题/描述自动增高后重新定位浮层。 */
    onLayout?: () => void;
    /** 标题落盘后同步宿主里那一行的标题文本。 */
    onTitleSaved?: (title: string) => void;
    /** 检查项改动落盘后通知宿主刷新。 */
    onCheckItemsChanged?: () => void;
    /** 任务被移动到别的清单后通知宿主刷新。 */
    onProjectChanged?: () => void;
    /** 切换优先级：由宿主负责落盘与刷新。 */
    onPriorityChange?: (task: DidaTask, priority: number) => void | Promise<void>;
    /** 切换日期/时间：由宿主负责落盘与刷新。 */
    onScheduleChange: (
        index: number,
        value: TaskScheduleValue
    ) => void | Promise<void>;
    /** 请求关闭浮层（如解绑 markdown 链接后）。 */
    onRequestClose?: () => void;
    /** 手机端右下角「⋯」入口：打开任务右键菜单（宿主负责）。 */
    onMoreActions?: (event: MouseEvent) => void;
};

function priorityLabel(plugin: DidaFocusPlugin, priority: number): string {
    if (priority === 5) return plugin.t("taskView.priorityHigh");
    if (priority === 3) return plugin.t("taskView.priorityMedium");
    if (priority === 1) return plugin.t("taskView.priorityLow");
    return plugin.t("taskView.priorityNone");
}

function priorityClassName(priority: number): string {
    if (priority === 5) return "high";
    if (priority === 3) return "medium";
    if (priority === 1) return "low";
    return "none";
}

function buildPriorityMenuTitle(label: string, kind: string): DocumentFragment {
    const fragment = document.createDocumentFragment();
    const iconEl = document.createElement("span");
    iconEl.className = `dida-priority-menu-icon dida-priority-menu-icon-${kind}`;
    setIconElement(iconEl, "flag");
    fragment.appendChild(iconEl);
    fragment.appendChild(document.createTextNode(label));
    return fragment;
}

function applyPriorityButtonState(plugin: DidaFocusPlugin, button: HTMLElement, priority: number) {
    button.classList.remove("dida-priority-high", "dida-priority-medium", "dida-priority-low");
    if (priority === 5) button.classList.add("dida-priority-high");
    else if (priority === 3) button.classList.add("dida-priority-medium");
    else if (priority === 1) button.classList.add("dida-priority-low");
    button.setAttribute("aria-label", priorityLabel(plugin, priority));
}

type DetailPanelMenuItem = {
    label: string;
    checked?: boolean;
    icon?: string;
    iconClass?: string;
    /** 原生菜单的自定义标题（如优先级彩色旗帜）；缺省用 label。 */
    nativeTitle?: DocumentFragment;
    onClick?: () => void | Promise<void>;
};

/**
 * 任务详情底栏（清单 / 优先级）的锚定浮层。
 *
 * 手机端侧边栏是独立 WebView，Obsidian 原生菜单在下方空间不足时向上翻转会把菜单底边
 * 压在按钮上；HTML 版 Obsidian 菜单又会触发侧栏折叠。这里用插件自己的菜单骨架在锚点
 * 所在文档内渲染，由 `placeBelowAnchor` 统一处理上下翻转与边距。
 */
class DetailPanelMenu extends TaskMenuBase {
    constructor(
        private readonly anchorTarget: HTMLElement,
        private readonly entries: DetailPanelMenuItem[],
        private readonly onClosed: () => void
    ) {
        super();
    }

    protected onMenuClosed(): void {
        this.onClosed();
    }

    open(): void {
        const root = this.createRoot("dida-task-context-menu dida-task-detail-menu", this.anchorTarget);
        this.enableMobileBackdrop();
        this.entries.forEach((entry) => {
            const item = this.addMenuItem(root, {
                icon: entry.icon,
                label: entry.label,
                checked: entry.checked,
                onClick: async () => {
                    this.close();
                    await entry.onClick?.();
                }
            });
            if (!entry.iconClass) return;
            item.querySelector(".dida-task-context-menu-icon")?.classList.add(entry.iconClass);
        });
        this.placeBelowAnchor(root, this.anchorTarget);
        this.activateRoot(root);
    }
}

/**
 * 任务详情面板内容：标题 / 检查项 / 描述 / 底部（清单 · 优先级 · 日期 · markdown 链接）。
 *
 * 侧边栏（TaskView）和最近事项视图（TimelineViewModal）共用这一份实现，
 * 改动只写一次，两个入口自动一致。宿主差异通过 options 回调注入。
 */
export class TaskDetailsPanel {
    private readonly options: TaskDetailsPanelOptions;
    private readonly task: DidaTask;
    private titleInput: HTMLTextAreaElement | null = null;
    private contentTextarea: HTMLTextAreaElement | null = null;
    private contentField = "content";
    private savedTitle = "";
    private savedContent = "";
    private flushDetails: () => Promise<void> = async () => { };
    private detailMenu: DetailPanelMenu | null = null;
    private detailMenuAnchor: HTMLElement | null = null;

    constructor(options: TaskDetailsPanelOptions) {
        this.options = options;
        this.task = options.task;
        this.render();
    }

    /** 立即落盘正在编辑的标题/描述（浮层关闭前调用）。 */
    flush() {
        void this.flushDetails();
    }

    private get plugin(): DidaFocusPlugin {
        return this.options.plugin;
    }

    private resolveLiveIndex(): number {
        return resolveTaskIndex(this.plugin.settings.tasks, this.task, (this.task as any).originalIndex);
    }

    private relayout() {
        this.options.onLayout?.();
    }

    private render() {
        const { container, plugin } = this.options;
        const currentTask = this.task;
        currentTask.content = typeof currentTask.content === "string" ? currentTask.content : (currentTask.content || "");
        currentTask.desc = typeof currentTask.desc === "string" ? currentTask.desc : (currentTask.desc || "");
        currentTask.items = currentTask.items || [];

        // ---- 检查项进度条（吸附在浮层顶部；只统计检查项，不含子任务） ----
        const progressBar = container.createDiv("dida-task-detail-progress");
        const progressFill = progressBar.createDiv("dida-task-detail-progress-fill");
        const updateCheckProgress = () => {
            const items = currentTask.items || [];
            progressBar.toggleClass("is-empty", items.length === 0);
            if (items.length === 0) return;
            const done = items.filter(item => item && item.status === 1).length;
            progressFill.setCssStyles({ width: `${(done / items.length) * 100}%` });
            progressBar.setAttribute("aria-label", plugin.t("taskView.checkItemsProgress", { done, total: items.length }));
        };

        // ---- 标题 ----
        const titleRow = container.createDiv("dida-task-detail-header");
        const titleInput = titleRow.createEl("textarea", { cls: "dida-task-detail-title-input" });
        this.titleInput = titleInput;
        titleInput.value = currentTask.title || "";
        titleInput.placeholder = plugin.t("taskView.detailTitlePlaceholder");
        titleInput.spellcheck = false;
        titleInput.rows = 1;
        const autoGrowTitle = () => {
            titleInput.setCssStyles({ height: "auto" });
            titleInput.setCssStyles({ height: `${Math.max(24, titleInput.scrollHeight)}px` });
            this.relayout();
        };
        titleInput.addEventListener("input", autoGrowTitle);
        // 必须在挂载时同步撑开：延后到 setTimeout 会先按单行高度绘制一帧再跳成多行，
        // 同步刷新重绘时看起来就是文字闪一下。
        autoGrowTitle();

        // ---- 描述（对齐滴答详情：紧跟在标题后） ----
        const contentRow = container.createDiv("dida-task-detail-content");
        let contentValue = currentTask.content || "";
        if (currentTask.kind === "CHECKLIST") {
            this.contentField = "desc";
            contentValue = currentTask.desc || "";
        }
        const contentTextarea = contentRow.createEl("textarea", { cls: "dida-task-detail-textarea" });
        this.contentTextarea = contentTextarea;
        contentTextarea.placeholder = plugin.t("timeline.contentPlaceholder");
        contentTextarea.value = contentValue;
        const autoGrowTextarea = () => {
            contentTextarea.setCssStyles({ height: "auto" });
            contentTextarea.setCssStyles({ height: `${Math.max(32, contentTextarea.scrollHeight)}px` });
            this.relayout();
        };
        contentTextarea.addEventListener("input", autoGrowTextarea);
        // 同标题：同步撑开，避免重建后先绘制塌缩状态导致文字闪。
        autoGrowTextarea();

        // ---- 检查项 ----
        const checkSection = container.createDiv("dida-task-detail-check-items");
        const checkList = checkSection.createDiv("dida-check-items-list");
        const addCheckItemBtn = checkSection.createEl("button", { cls: "dida-task-detail-add-check" });
        setIconElement(addCheckItemBtn, "plus");
        addCheckItemBtn.createSpan({ text: plugin.t("timeline.addCheckItem") });

        const persistCheckItems = async (immediate: boolean) => {
            const index = this.resolveLiveIndex();
            if (index === -1) return;
            const task = plugin.settings.tasks[index];
            task.items = currentTask.items;
            if (task.items && task.items.length > 0) {
                if (task.content && !task.desc) task.desc = task.content;
                else if (task.desc && !task.content) task.content = task.desc;
            }
            task.updatedAt = new Date().toISOString();
            this.options.onCheckItemsChanged?.();
            await plugin.saveSettings();
            if (plugin.settings.accessToken && task.didaId) {
                if (immediate) {
                    try { await plugin.updateTaskInDidaList(task); } catch (e) { }
                } else {
                    setTimeout(() => {
                        void plugin.updateTaskInDidaList(task).catch(() => { });
                    }, 0);
                }
            }
        };

        const renderCheckItems = () => {
            checkList.empty();
            checkSection.toggleClass("is-empty", !(currentTask.items && currentTask.items.length > 0));
            updateCheckProgress();
            if (!currentTask.items || currentTask.items.length === 0) return;

            currentTask.items.forEach((item: any, idx: number) => {
                const itemDiv = checkList.createDiv("dida-check-item dida-task-detail-check-item");
                const cb = itemDiv.createEl("input", { type: "checkbox" });
                cb.checked = item.status === 1;
                const input = itemDiv.createEl("input", {
                    type: "text",
                    value: item.title,
                    cls: item.status === 1 ? "dida-task-completed dida-task-detail-check-input" : "dida-task-detail-check-input",
                    placeholder: plugin.t("timeline.checkItemPlaceholder")
                });

                cb.onchange = () => {
                    item.status = cb.checked ? 1 : 0;
                    if (cb.checked) {
                        item.completedTime = new Date().toISOString();
                        input.classList.add("dida-task-completed");
                    } else {
                        item.completedTime = null;
                        input.classList.remove("dida-task-completed");
                    }
                    updateCheckProgress();
                    void persistCheckItems(false);
                };

                input.onchange = () => {
                    item.title = input.value;
                    void persistCheckItems(false);
                };

                input.onkeydown = (e) => {
                    if (e.key !== "Enter" || e.isComposing) return;
                    e.preventDefault();
                    item.title = input.value;
                    const nextItem = {
                        id: Date.now().toString(),
                        title: "",
                        status: 0,
                        sortOrder: idx + 1
                    };
                    currentTask.items.splice(idx + 1, 0, nextItem);
                    currentTask.items.forEach((entry: any, order: number) => {
                        if (entry && typeof entry === "object") entry.sortOrder = order;
                    });
                    void persistCheckItems(false);
                    renderCheckItems();
                    const checkInputs = Array.from(checkList.querySelectorAll("input[type=\"text\"]")) as HTMLInputElement[];
                    checkInputs[idx + 1]?.focus();
                };

                const delBtn = itemDiv.createEl("button", { cls: "dida-task-delete dida-task-detail-check-delete" });
                setIconElement(delBtn, "x");
                delBtn.onclick = (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    currentTask.items.splice(idx, 1);
                    void persistCheckItems(true);
                    renderCheckItems();
                };
            });
        };
        renderCheckItems();

        addCheckItemBtn.onclick = () => {
            if (!currentTask.items) currentTask.items = [];
            currentTask.items.push({
                id: Date.now().toString(),
                title: "",
                status: 0,
                sortOrder: currentTask.items.length
            });
            void persistCheckItems(false);
            renderCheckItems();
            const checkInputs = Array.from(checkList.querySelectorAll("input[type=\"text\"]")) as HTMLInputElement[];
            const lastInput = checkInputs[checkInputs.length - 1];
            if (lastInput) lastInput.focus();
        };

        // ---- 描述与子任务之间的分界线 ----
        container.createDiv("dida-task-detail-divider");

        // ---- 子任务 ----
        const subtaskSection = container.createDiv("dida-task-detail-subtasks-section");
        const subtaskList = subtaskSection.createDiv("dida-task-detail-subtask-list");
        const addSubtaskBtn = subtaskSection.createEl("button", {
            cls: "dida-task-detail-add-check dida-task-detail-add-subtask",
            attr: { type: "button" }
        });
        setIconElement(addSubtaskBtn, "plus");
        addSubtaskBtn.createSpan({ text: plugin.t("taskContextMenu.addSubtask") });

        const getSubtaskDateInfo = (child: DidaTask): { label: string; state: string } => {
            const value = child.dueDate || child.startDate;
            if (!value) return { label: "", state: "none" };
            const date = new Date(value);
            if (Number.isNaN(date.getTime())) return { label: "", state: "none" };
            const state = getTaskRowDateState(child);
            let label = formatRelativeDayLabel(value, {
                language: plugin.getUiLanguage(),
                translate: (key, params) => plugin.t(key, params),
                style: plugin.settings.relativeDateStyle === "days" ? "days" : "weekday"
            });
            if (!label) return { label: "", state: "none" };
            if (!child.isAllDay) {
                const timeLabel = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
                label = `${label} ${timeLabel}`;
            }
            return { label, state };
        };

        const renderSubtasks = () => {
            subtaskList.empty();
            const children = getTaskChildTasks(currentTask, plugin.settings.tasks || []);
            subtaskSection.toggleClass("is-empty", children.length === 0);
            children.forEach((child) => {
                const row = subtaskList.createDiv("dida-task-detail-subtask-item");
                const checkbox = createTaskCheckbox(child, {
                    cls: "dida-task-detail-subtask-checkbox",
                    ariaLabel: plugin.t(child.status === 2 ? "taskView.restoreIncomplete" : "taskView.completeTask"),
                    onChange: async () => {
                        const childIndex = resolveTaskIndex(plugin.settings.tasks, child, (child as any).originalIndex);
                        if (childIndex === -1) {
                            renderSubtasks();
                            return;
                        }
                        await plugin.toggleTask(childIndex);
                        renderSubtasks();
                        this.relayout();
                    }
                });
                checkbox.onclick = (event) => event.stopPropagation();
                row.appendChild(checkbox);
                renderTaskTitleElement(row, child, {
                    completedClass: "dida-task-detail-subtask-title is-completed",
                    titleClass: "dida-task-detail-subtask-title",
                    fallbackTitle: plugin.t("common.untitledTask")
                });
                const dateInfo = getSubtaskDateInfo(child);
                if (dateInfo.label) {
                    const dateEl = row.createSpan({ cls: "dida-task-detail-subtask-date", text: dateInfo.label });
                    if (dateInfo.state === "today") dateEl.addClass("today");
                    else if (dateInfo.state === "overdue") dateEl.addClass("overdue");
                }
            });
        };
        renderSubtasks();

        addSubtaskBtn.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            void this.flushDetails();
            const projectId = currentTask.projectId || "inbox";
            const projectName = currentTask.projectName || plugin.getProjectDisplayName(INBOX_PROJECT_NAME);
            openAddTaskModal({
                app: this.options.app,
                plugin,
                containerEl: this.options.container.ownerDocument.body,
                t: (key, params) => plugin.t(key, params),
                refresh: () => {
                    renderSubtasks();
                    this.relayout();
                },
                projectName,
                projectId,
                target: addSubtaskBtn,
                defaultDate: new Date(),
                heading: plugin.t("taskContextMenu.addSubtask"),
                onCreated: async (created) => {
                    await plugin.reparentTask(created, currentTask);
                }
            });
        };

        // ---- 底部：清单 / 优先级 / 日期 ----
        const footer = container.createDiv("dida-task-detail-footer");
        const projectSpan = footer.createEl("span", { cls: "dida-task-detail-project dida-clickable-project" });
        setTextWithIcon(projectSpan, plugin.getProjectDisplayName(currentTask.projectName || INBOX_PROJECT_NAME), "folder");
        projectSpan.setAttribute("aria-label", plugin.t("taskView.switchProject"));
        projectSpan.onclick = (event) => {
            event.stopPropagation();
            this.openProjectSwitchMenu(projectSpan);
        };

        const priorityBtn = footer.createEl("button", { cls: "dida-task-detail-priority-btn" });
        setIconElement(priorityBtn, "flag");
        applyPriorityButtonState(plugin, priorityBtn, currentTask.priority || 0);
        priorityBtn.onclick = (event) => {
            event.stopPropagation();
            this.openPriorityMenu(priorityBtn);
        };

        const dateChip = footer.createEl("span", { cls: "dida-task-detail-date dida-clickable-date" });
        dateChip.setAttribute("aria-label", plugin.t("timeline.setDueDate"));
        const renderDateChip = () => {
            dateChip.empty();
            dateChip.removeClass("overdue", "today", "is-empty");
            const dueValue = currentTask.dueDate || currentTask.startDate;
            const dueDate = dueValue ? new Date(dueValue) : null;
            if (!dueDate || Number.isNaN(dueDate.getTime())) {
                dateChip.textContent = plugin.t("taskView.setDate");
                dateChip.addClass("is-empty");
                return;
            }
            const timeLabel = `${String(dueDate.getHours()).padStart(2, "0")}:${String(dueDate.getMinutes()).padStart(2, "0")}`;
            const dayLabel = formatRelativeDayLabel(dueValue, {
                language: plugin.getUiLanguage(),
                translate: (key, params) => plugin.t(key, params),
                style: plugin.settings.relativeDateStyle === "days" ? "days" : "weekday"
            });
            const startDate = currentTask.startDate ? new Date(currentTask.startDate) : null;
            const isCrossDay = !!startDate
                && !Number.isNaN(startDate.getTime())
                && startDate.toDateString() !== dueDate.toDateString();
            dateChip.textContent = isCrossDay
                ? `${startDate!.getMonth() + 1}/${startDate!.getDate()}–${dueDate.getMonth() + 1}/${dueDate.getDate()}`
                : currentTask.isAllDay
                    ? (plugin.settings.hideAllDayTimeRange ? dayLabel : `${dayLabel} · ${plugin.t("schedule.allDay")}`)
                    : `${dayLabel} ${timeLabel}`;
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            const compareDay = new Date(dueDate);
            compareDay.setHours(0, 0, 0, 0);
            if (currentTask.status !== 2 && compareDay.getTime() < todayStart.getTime()) {
                dateChip.addClass("overdue");
            } else if (compareDay.getTime() === todayStart.getTime()) {
                dateChip.addClass("today");
            }
            const reminderSummary = summarizeTaskReminders(currentTask.reminders, {
                isAllDay: currentTask.isAllDay === true,
                translate: (key, params) => plugin.t(key, params)
            });
            if (reminderSummary) {
                const bell = dateChip.createSpan({ cls: "dida-task-detail-reminder-icon" });
                setIconElement(bell, "bell");
                setTooltip(dateChip, reminderSummary);
            }
        };
        renderDateChip();

        // 手机端：详情右下角「⋯」入口，打开与任务行一致的右键菜单全部功能。
        if (Platform.isMobile && this.options.onMoreActions) {
            const moreBtn = footer.createEl("button", { cls: "dida-task-detail-more-btn" });
            setIconElement(moreBtn, "more-horizontal");
            moreBtn.setAttribute("aria-label", plugin.t("taskView.moreActions"));
            moreBtn.onclick = (event) => {
                event.stopPropagation();
                event.preventDefault();
                this.options.onMoreActions?.(event);
            };
        }

        // ---- markdown 链接（只有绑定了滴答任务的行才有） ----
        if (currentTask.didaId) {
            void plugin.findFilesWithDidaId(currentTask.didaId).then(files => {
                if (files.length === 0) return;
                const linkText = files.length === 1 ? files[0].basename : plugin.t("taskView.linkedFiles", { count: files.length });
                const jumpBtn = footer.createEl("button", { cls: "dida-task-jump-btn dida-task-detail-link-btn" });
                jumpBtn.setAttribute("aria-label", linkText);
                const linkIcon = jumpBtn.createSpan({ cls: "dida-task-detail-link-icon" });
                setIconElement(linkIcon, "link");
                jumpBtn.createSpan({ cls: "dida-task-detail-link-text", text: linkText });
                jumpBtn.onclick = async () => {
                    await plugin.jumpToDidaIdInFile(currentTask.didaId!, jumpBtn);
                };

                const unlinkBtn = footer.createEl("button", {
                    cls: "dida-task-delete-link-btn",
                    attr: { "aria-label": plugin.t("taskView.unlinkMarkdown") }
                });
                setIconElement(unlinkBtn, "x");
                unlinkBtn.onclick = async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (confirm(plugin.t("taskView.confirmRemoveAllLinks"))) {
                        await plugin.deleteDidaIdFromMarkdown(currentTask.didaId!);
                        this.options.onRequestClose?.();
                    }
                };
            });
        }

        // ---- 自动保存 ----
        this.savedTitle = currentTask.title;
        this.savedContent = contentValue;
        const flushDetails = async () => {
            const nextTitle = (titleInput.value || "").trim();
            const nextContent = contentTextarea.value;
            if (!nextTitle) {
                titleInput.value = this.savedTitle;
                return;
            }
            if (nextTitle === this.savedTitle && nextContent === this.savedContent) return;
            this.savedTitle = nextTitle;
            this.savedContent = nextContent;
            const index = this.resolveLiveIndex();
            if (index === -1) return;
            const task = plugin.settings.tasks[index];
            // 有检查项时滴答会同时用到 content / desc，保持两边同步（与列表详情原有行为一致）
            if (task.items && task.items.length > 0) {
                task.content = nextContent;
                task.desc = nextContent;
            }
            // saveTaskDetails 会在首个 await 前同步写入 task 字段；先通知宿主原地刷新标题，
            // 再等本地保存/远端同步，避免界面等同步完成才更新。
            const pending = plugin.saveTaskDetails(index, nextTitle, nextContent, this.contentField);
            this.options.onTitleSaved?.(nextTitle);
            await pending;
        };
        this.flushDetails = flushDetails;

        titleInput.addEventListener("blur", () => { void flushDetails(); });
        contentTextarea.addEventListener("blur", () => { void flushDetails(); });
        titleInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                void flushDetails();
                titleInput.blur();
            }
        });
        contentTextarea.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void flushDetails();
                contentTextarea.blur();
            }
        });

        dateChip.onclick = (e) => {
            e.stopPropagation();
            void flushDetails();
            const index = this.resolveLiveIndex();
            if (index === -1) return;
            new DatePickerModal(this.options.app, currentTask.startDate || currentTask.dueDate || null, async (value) => {
                const pending = this.options.onScheduleChange(index, value);
                renderDateChip();
                this.relayout();
                await pending;
            }, dateChip, plugin, index, { popupClass: "dida-sidebar-date-popup" }).open();
        };

        if (this.options.tab === "check-items-tab" && currentTask.items && currentTask.items.length > 0) {
            window.setTimeout(() => checkSection.scrollIntoView({ block: "nearest" }), 60);
        }
        // 打开详情时是否自动全选标题由设置控制（默认关）；
        // 移动端聚焦会立刻呼出虚拟键盘，所以始终跳过。
        if (plugin.settings.autoSelectTaskTitleOnOpen === true && !Platform.isMobile) {
            window.setTimeout(() => {
                titleInput.focus();
                titleInput.select();
            }, 100);
        }
    }

    private showPanelMenu(anchor: HTMLElement, entries: DetailPanelMenuItem[]) {
        if (!Platform.isMobile) {
            showToggleMenu(anchor, menu => {
                entries.forEach(entry => {
                    menu.addItem(item => item
                        .setTitle(entry.nativeTitle ?? entry.label)
                        .setChecked(!!entry.checked)
                        .onClick(async () => {
                            await entry.onClick?.();
                        })
                    );
                });
            });
            return;
        }
        if (this.detailMenu && this.detailMenuAnchor === anchor) {
            this.detailMenu.close();
            return;
        }
        this.detailMenu?.close();
        const menu = new DetailPanelMenu(anchor, entries, () => {
            if (this.detailMenu === menu) {
                this.detailMenu = null;
                this.detailMenuAnchor = null;
            }
        });
        this.detailMenu = menu;
        this.detailMenuAnchor = anchor;
        menu.open();
    }

    private openPriorityMenu(anchor: HTMLElement) {
        const plugin = this.plugin;
        const current = this.task.priority || 0;
        const options = [
            { value: 5, label: plugin.t("taskView.priorityMenuHigh") },
            { value: 3, label: plugin.t("taskView.priorityMenuMedium") },
            { value: 1, label: plugin.t("taskView.priorityMenuLow") },
            { value: 0, label: plugin.t("taskView.priorityNone") }
        ] as Array<{ value: number; label: string }>;
        const apply = async (value: number) => {
            applyPriorityButtonState(plugin, anchor, value);
            await this.options.onPriorityChange?.(this.task, value);
        };
        this.showPanelMenu(anchor, options.map(option => {
            const kind = priorityClassName(option.value);
            return {
                label: option.label,
                icon: "flag",
                iconClass: `dida-priority-menu-icon-${kind}`,
                nativeTitle: buildPriorityMenuTitle(option.label, kind),
                checked: current === option.value,
                onClick: () => apply(option.value)
            };
        }));
    }

    private openProjectSwitchMenu(anchor: HTMLElement) {
        const plugin = this.plugin;
        const currentProjectId = this.task.projectId || "";
        const rawEntries = [
            { id: "inbox", name: plugin.getProjectDisplayName(INBOX_PROJECT_NAME) },
            ...plugin.getProjectCatalog()
                .filter(project => !project.isArchived && !!project.id)
                .map(project => ({ id: project.id, name: plugin.getProjectDisplayName(project.name) }))
        ];
        const seen = new Set<string>();
        const entries: Array<{ id: string; name: string; isCurrent: boolean }> = [];
        rawEntries.forEach(entry => {
            if (seen.has(entry.id)) return;
            seen.add(entry.id);
            const isCurrent = entry.id === currentProjectId || (entry.id === "inbox" && currentProjectId.includes("inbox"));
            entries.push({ ...entry, isCurrent });
        });
        const selectProject = async (entry: { id: string; name: string; isCurrent: boolean }) => {
            if (entry.isCurrent) return;
            try {
                const pending = plugin.moveTaskToProject(this.task, entry.id);
                this.options.onProjectChanged?.();
                await pending;
                new Notice(plugin.t("taskView.taskMovedTo", { name: entry.name }));
            } catch (error: any) {
                new Notice(error?.message || plugin.t("taskView.subtaskSetFailed"));
            }
        };
        this.showPanelMenu(anchor, entries.map(entry => ({
            label: entry.name,
            checked: entry.isCurrent,
            onClick: () => selectProject(entry)
        })));
    }
}

