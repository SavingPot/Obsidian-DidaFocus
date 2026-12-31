import { App, Menu, Notice, Platform, setTooltip } from "obsidian";
import DidaFocusPlugin from "../main";
import { DatePickerModal } from "../modals/DatePickerModal";
import { TaskScheduleValue } from "../taskSchedule";
import { resolveTaskIndex } from "../taskIndex";
import { formatRelativeDayLabel } from "../relativeDate";
import { DidaTask, INBOX_PROJECT_NAME } from "../types";
import { setIconElement, setTextWithIcon, showToggleMenu } from "../utils";
import { applyDetailPriorityButtonState, createDetailField, renderTaskDetailDateChip } from "./taskDetailFields";
import { LAYER_Z, LayerDismissReason, LayerHandle, layerManagerFor } from "../layerManager";
import { TaskMenuBase } from "./TaskMenuBase";
import { ProjectPickerMenu } from "./ProjectPickerMenu";
import { buildPriorityMenuTitle, getTaskPriorityKind, TASK_PRIORITY_MENU_OPTIONS } from "./priorityMenu";
import { ensureFocusedElementVisible, getVisibleViewport } from "../viewport";
import { createTaskCheckbox, renderTaskTitleElement } from "../taskPresenter";
import { getTaskChildTasks, getTaskRowDateState } from "../taskViewModel";
import { openAddTaskModal } from "../modals/addTaskModalHost";
import {
    formatAttachmentFileSize,
    getAttachmentFileIconName,
    normalizeAttachmentLayout,
    parseTaskAttachmentSegments
} from "../taskAttachments";
import type { MessageKey } from "../i18n";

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
    private readonly onDismiss: ((reason?: LayerDismissReason) => void) | null;
    private readonly minWidth: number;
    private layer: LayerHandle | null = null;
    private flush: (() => void) | null = null;
    private closed = false;
    private dismissReason: LayerDismissReason | null = null;

    constructor(anchor: HTMLElement, options: {
        extraClass?: string;
        onDismiss?: (reason?: LayerDismissReason) => void;
        minWidth?: number;
        /** 触发器的自定义外部点按判定：命中的点按先不关闭浮层，交给触发器自己的 click 做开关（避免 pointerdown 关闭后 click 又重开）。 */
        ignoreOutsidePointer?: (target: Element) => boolean;
    } = {}) {
        this.anchor = anchor;
        this.onDismiss = options.onDismiss || null;
        this.minWidth = options.minWidth ?? 280;

        const doc = anchor.ownerDocument || document;
        const win = doc.defaultView || window;
        const cls = options.extraClass
            ? `dida-task-details dida-task-details-popup ${options.extraClass}`
            : "dida-task-details dida-task-details-popup";
        const popup = doc.body.createDiv(cls);

        const anchorRect = anchor.getBoundingClientRect();
        const vp = getVisibleViewport(doc, win);
        const viewportWidth = Math.max(200, vp.width - 16);
        const width = Math.min(Math.max(anchorRect.width, this.minWidth), 460, viewportWidth);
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
            ignoreOutsideTarget: (target) => !!target.closest(".dida-timeline-custom-window, .dida-task-header")
                || !!options.ignoreOutsidePointer?.(target),
            scroll: () => this.reposition(),
            resize: () => this.reposition(),
            onDismiss: (reason) => {
                this.dismissReason = reason;
                this.close();
            }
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

        const width = Math.min(Math.max(anchorRect.width, this.minWidth), 460, Math.max(200, vp.width - margin * 2));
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
        const reason = this.dismissReason || undefined;
        this.dismissReason = null;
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
        this.onDismiss?.(reason);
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
    /** 标题栏显示「在侧边栏定位」按钮：由 Markdown 关联任务浮层传入。 */
    onShowInSidebar?: () => void;
    /** 手机端右下角「⋯」入口：打开任务右键菜单（宿主负责）。 */
    onMoreActions?: (event: MouseEvent) => void;
    /** 已完成任务详情：在顶部额外显示「完成时间」。 */
    showCompletedTime?: boolean;
    /** 覆盖完成勾选框行为（已完成缓存任务用于恢复任务）。 */
    onToggleComplete?: (checked: boolean, checkbox: HTMLInputElement) => void | Promise<void>;
};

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
    private projectPickerMenu: ProjectPickerMenu | null = null;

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

    private formatDateValue(value?: string | null): string {
        if (!value) return "";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, "0");
        const d = String(date.getDate()).padStart(2, "0");
        return `${y}-${m}-${d}`;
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

        // ---- 顶部工具行（对齐官方详情）：完成勾选 + 日期/时间 + 优先级旗帜 ----
        const toolbar = container.createDiv("dida-task-detail-toolbar");
        const completionCheckbox = createTaskCheckbox(currentTask, {
            cls: "dida-task-detail-complete-checkbox",
            ariaLabel: plugin.t(currentTask.status === 2 ? "taskView.restoreIncomplete" : "taskView.completeTask"),
            onChange: async (_checked, cb) => {
                if (this.options.onToggleComplete) {
                    cb.disabled = true;
                    try {
                        await this.options.onToggleComplete(cb.checked, cb);
                    } catch (e) {
                        cb.checked = !cb.checked;
                    } finally {
                        cb.disabled = false;
                    }
                    return;
                }
                const index = this.resolveLiveIndex();
                if (index === -1) {
                    cb.checked = !cb.checked;
                    return;
                }
                cb.disabled = true;
                try {
                    await plugin.toggleTask(index);
                } catch (e) {
                    cb.checked = !cb.checked;
                } finally {
                    cb.disabled = false;
                }
            }
        });
        completionCheckbox.checked = currentTask.status === 2;
        toolbar.appendChild(completionCheckbox);
        toolbar.createSpan({ cls: "dida-task-detail-toolbar-separator" });

        const dateChip = toolbar.createEl("span", { cls: "dida-task-detail-date dida-clickable-date" });
        dateChip.setAttribute("aria-label", plugin.t("timeline.setDueDate"));
        const renderDateChip = () => {
            renderTaskDetailDateChip(plugin, dateChip, currentTask, currentTask.status);
        };
        renderDateChip();

        const priorityBtn = toolbar.createEl("button", { cls: "dida-task-detail-priority-btn" });
        setIconElement(priorityBtn, "flag");
        applyDetailPriorityButtonState(plugin, priorityBtn, currentTask.priority || 0);
        priorityBtn.onclick = (event) => {
            event.stopPropagation();
            this.openPriorityMenu(priorityBtn);
        };

        if (this.options.showCompletedTime) {
            const completedRow = container.createDiv("dida-task-detail-completed-time");
            completedRow.createSpan({
                cls: "dida-task-detail-completed-label",
                text: plugin.t("taskView.details.completedAt")
            });
            completedRow.createSpan({
                cls: "dida-task-detail-completed-value",
                text: this.formatDateValue(currentTask.completedTime) || plugin.t("taskView.notRecorded")
            });
        }

        // ---- 标题 ----
        const titleRow = container.createDiv("dida-task-detail-header");
        const titleInput = createDetailField(titleRow, currentTask.title || "", plugin.t("taskView.detailTitlePlaceholder"), true);
        this.titleInput = titleInput;
        titleInput.addEventListener("input", () => this.relayout());
        if (this.options.onShowInSidebar) {
            const sidebarBtn = titleRow.createEl("button", {
                cls: "dida-task-detail-sidebar-btn",
                attr: {
                    type: "button",
                    "aria-label": plugin.t("linkedTask.sidebar")
                }
            });
            setIconElement(sidebarBtn, "panel-right-open");
            setTooltip(sidebarBtn, plugin.t("linkedTask.sidebar"));
            sidebarBtn.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.flush();
                this.options.onShowInSidebar?.();
            };
        }

        // ---- 描述（内联附件编辑器：图片显示为内联节点，原始 Markdown 不展开成文本） ----
        const contentRow = container.createDiv("dida-task-detail-content");
        let contentValue = currentTask.content || "";
        if (currentTask.kind === "CHECKLIST") {
            this.contentField = "desc";
            contentValue = currentTask.desc || "";
        }
        const contentEditor = contentRow.createDiv("dida-task-detail-content-editor");
        contentEditor.setAttribute("contenteditable", "true");
        contentEditor.setAttribute("role", "textbox");
        contentEditor.setAttribute("aria-multiline", "true");
        contentEditor.setAttribute("aria-label", plugin.t("timeline.contentPlaceholder"));
        let editorValue = contentValue;
        let flushContentNow: () => void = () => { };

        const showAttachmentMessage = (
            row: HTMLElement,
            messageKey: MessageKey,
            retry?: () => void
        ) => {
            row.empty();
            if (retry) {
                const retryBtn = row.createEl("button", {
                    cls: "dida-task-detail-attachment-message dida-task-detail-attachment-retry",
                    attr: { type: "button" },
                    text: plugin.t(messageKey)
                });
                retryBtn.onclick = (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    retry();
                };
                return;
            }
            row.createSpan({
                cls: "dida-task-detail-attachment-message",
                text: plugin.t(messageKey)
            });
        };
        const loadAttachmentIntoRow = (row: HTMLElement, ref: { sid: string; fileName: string; isImage: boolean; alt?: string; raw?: string }) => {
            const previousVersion = Number((row as any).__attachmentRequest || 0);
            const requestVersion = previousVersion + 1;
            (row as any).__attachmentRequest = requestVersion;
            (row as any).__attachmentDataUrl = "";
            row.empty();
            if (Platform.isMobile) {
                showAttachmentMessage(row, "attachment.mobileUnsupported");
                return;
            }
            row.createSpan({
                cls: "dida-task-detail-attachment-message is-loading",
                text: plugin.t("attachment.loading")
            });
            const reader = plugin.attachmentReader;
            if (!reader) {
                showAttachmentMessage(row, "attachment.loadFailed", () => loadAttachmentIntoRow(row, ref));
                return;
            }
            const retry = () => loadAttachmentIntoRow(row, ref);
            void reader.loadAttachment(currentTask, ref as any).then((result) => {
                if ((row as any).__attachmentRequest !== requestVersion || !row.isConnected) return;
                if (result.status === "ok") {
                    (row as any).__attachmentDataUrl = result.dataUrl;
                    (row as any).__attachmentMime = result.mime;
                    row.empty();
                    if (ref.isImage) {
                        const img = row.createEl("img", {
                            cls: "dida-task-detail-attachment-image",
                            attr: {
                                alt: ref.fileName || plugin.t("attachment.imageAlt"),
                                loading: "lazy"
                            }
                        });
                        img.src = result.dataUrl;
                        img.onload = () => this.relayout();
                        img.onerror = () => {
                            if (!row.isConnected) return;
                            showAttachmentMessage(row, "attachment.loadFailed", retry);
                            this.relayout();
                        };
                    } else {
                        const card = row.createDiv({ cls: "dida-task-detail-attachment-file" });
                        const iconEl = card.createSpan({ cls: "dida-task-detail-attachment-file-icon" });
                        setIconElement(iconEl, getAttachmentFileIconName(ref.fileName));
                        const metaEl = card.createDiv({ cls: "dida-task-detail-attachment-file-meta" });
                        const nameEl = metaEl.createSpan({
                            cls: "dida-task-detail-attachment-file-name",
                            text: ref.fileName
                        });
                        setTooltip(nameEl, ref.fileName);
                        const sizeText = formatAttachmentFileSize(result.size);
                        if (sizeText) {
                            metaEl.createSpan({
                                cls: "dida-task-detail-attachment-file-size",
                                text: sizeText
                            });
                        }
                    }
                } else if (result.status === "mobile") {
                    showAttachmentMessage(row, "attachment.mobileUnsupported");
                } else if (result.status === "login-required") {
                    showAttachmentMessage(row, "attachment.loginRequired", retry);
                } else {
                    showAttachmentMessage(row, "attachment.loadFailed", retry);
                }
                this.relayout();
            }).catch(() => {
                if ((row as any).__attachmentRequest !== requestVersion || !row.isConnected) return;
                showAttachmentMessage(row, "attachment.loadFailed", retry);
                this.relayout();
            });
        };
        const serializeEditorNodes = (nodes: NodeListOf<ChildNode> | ChildNode[]): string => {
            const parts: string[] = [];
            const walk = (node: Node) => {
                if (node.nodeType === 3) {
                    parts.push((node.nodeValue || "").replace(/\u200b/g, ""));
                    return;
                }
                if (node.nodeType !== 1) return;
                const el = node as HTMLElement;
                const markdown = el.getAttribute("data-attachment-markdown");
                if (markdown !== null) {
                    parts.push(markdown);
                    return;
                }
                if (el.tagName === "BR") {
                    parts.push("\n");
                    return;
                }
                el.childNodes.forEach(walk);
            };
            for (const node of Array.from(nodes)) walk(node);
            return parts.join("");
        };
        const serializeEditor = (): string => serializeEditorNodes(contentEditor.childNodes);
        let selectedAttachment: HTMLElement | null = null;
        let clearSelectedAttachment: () => void = () => { };
        let selectAttachmentWidget: (widget: HTMLElement) => void = () => { };
        let openAttachmentContextMenu: (widget: HTMLElement, ref: any, event: MouseEvent) => void = () => { };
        let deleteAttachmentWidgets: (widgets: HTMLElement[]) => void = () => { };
        const makeAttachmentWidget = (ref: { sid: string; fileName: string; isImage: boolean; raw?: string }) => {
            const doc = contentEditor.ownerDocument || document;
            const widget = doc.createElement("span") as HTMLElement;
            widget.className = "dida-task-detail-attachment dida-task-detail-attachment-inline";
            widget.setAttribute("contenteditable", "false");
            widget.setAttribute("data-attachment-sid", ref.sid);
            widget.setAttribute("data-attachment-markdown", ref.raw || `![${ref.isImage ? "image" : "file"}](${ref.sid}/${encodeURIComponent(ref.fileName)})`);
            (widget as any).__attachmentRef = ref;
            widget.addEventListener("mousedown", (event) => {
                event.stopPropagation();
                const target = event.target as Element | null;
                if (!target?.closest?.("button")) event.preventDefault();
            });
            widget.addEventListener("click", (event) => {
                const target = event.target as Element | null;
                if (target?.closest?.("button")) return;
                event.preventDefault();
                event.stopPropagation();
                selectAttachmentWidget(widget);
            });
            widget.addEventListener("contextmenu", (event) => {
                event.preventDefault();
                event.stopPropagation();
                openAttachmentContextMenu(widget, ref, event);
            });
            loadAttachmentIntoRow(widget, ref);
            return widget;
        };
        const isAttachmentWidgetNode = (node: Node | null | undefined): boolean => {
            if (!node || node.nodeType !== 1) return false;
            return (node as HTMLElement).getAttribute("data-attachment-markdown") !== null;
        };
        const ensureEditorEdgeSentinels = () => {
            if (!contentEditor.firstChild) return;
            const doc = contentEditor.ownerDocument || document;
            if (isAttachmentWidgetNode(contentEditor.firstChild)) {
                contentEditor.insertBefore(doc.createTextNode("\u200b"), contentEditor.firstChild);
            }
            if (isAttachmentWidgetNode(contentEditor.lastChild)) {
                contentEditor.appendChild(doc.createTextNode("\u200b"));
            }
        };
        const renderEditor = (value: string) => {
            const normalized = normalizeAttachmentLayout(value);
            editorValue = normalized;
            contentEditor.empty();
            contentEditor.setAttribute("data-placeholder", plugin.t("timeline.contentPlaceholder"));
            const segments = parseTaskAttachmentSegments(normalized);
            const doc = contentEditor.ownerDocument || document;
            for (const segment of segments) {
                if (segment.type === "attachment") {
                    contentEditor.appendChild(makeAttachmentWidget(segment.ref));
                } else if (segment.text) {
                    contentEditor.appendChild(doc.createTextNode(segment.text));
                }
            }
            ensureEditorEdgeSentinels();
            contentEditor.toggleClass("is-empty", !editorValue);
        };
        let handleEditorInput: () => void = () => { };
        const applyEditorInput = () => {
            editorValue = normalizeAttachmentLayout(serializeEditor());
            contentEditor.toggleClass("is-empty", !editorValue);
            this.relayout();
        };
        handleEditorInput = applyEditorInput;
        const getEditorRange = (): Range | null => {
            const doc = contentEditor.ownerDocument || document;
            const selection = (doc.defaultView || window).getSelection();
            if (!selection || selection.rangeCount === 0) return null;
            const range = selection.getRangeAt(0);
            if (!contentEditor.contains(range.startContainer) || !contentEditor.contains(range.endContainer)) return null;
            return range.cloneRange();
        };
        const createEditorEndRange = (): Range => {
            const doc = contentEditor.ownerDocument || document;
            const range = doc.createRange();
            range.selectNodeContents(contentEditor);
            range.collapse(false);
            return range;
        };
        const setCaretRange = (range: Range) => {
            const doc = contentEditor.ownerDocument || document;
            const selection = (doc.defaultView || window).getSelection();
            if (!selection) return;
            selection.removeAllRanges();
            selection.addRange(range);
        };
        const isIgnorableAttachmentText = (node: Node | null | undefined): boolean => {
            return !!node && node.nodeType === 3 && !(node.nodeValue || "").replace(/\u200b/g, "");
        };
        const skipIgnorableAttachmentText = (node: Node | null, direction: -1 | 1): Node | null => {
            let current = node;
            while (current && isIgnorableAttachmentText(current)) {
                current = direction < 0 ? current.previousSibling : current.nextSibling;
            }
            return current;
        };
        const findAdjacentAttachmentWidget = (range: Range, direction: -1 | 1): HTMLElement | null => {
            const node = range.startContainer;
            const offset = range.startOffset;
            if (node.nodeType === 3) {
                const text = node.nodeValue || "";
                if (direction < 0) {
                    if (text.slice(0, offset).replace(/\u200b/g, "").length > 0) return null;
                    const prev = skipIgnorableAttachmentText(node.previousSibling, -1);
                    return isAttachmentWidgetNode(prev) ? prev as HTMLElement : null;
                }
                if (text.slice(offset).replace(/\u200b/g, "").length > 0) return null;
                const next = skipIgnorableAttachmentText(node.nextSibling, 1);
                return isAttachmentWidgetNode(next) ? next as HTMLElement : null;
            }
            if (node.nodeType === 1) {
                if (direction < 0) {
                    let child: Node | null = node.childNodes[Math.max(0, offset - 1)] || null;
                    child = skipIgnorableAttachmentText(child, -1);
                    return isAttachmentWidgetNode(child) ? child as HTMLElement : null;
                }
                let child: Node | null = node.childNodes[offset] || null;
                child = skipIgnorableAttachmentText(child, 1);
                return isAttachmentWidgetNode(child) ? child as HTMLElement : null;
            }
            return null;
        };
        const finishAttachmentDeletion = (refs: Array<{ sid: string; fileName?: string; isImage?: boolean }>) => {
            clearSelectedAttachment();
            ensureEditorEdgeSentinels();
            handleEditorInput();
            flushContentNow();
            this.relayout();
            const validRefs = refs.filter(ref => !!ref?.sid);
            const reader = plugin.attachmentReader;
            if (reader && validRefs.length > 0) {
                const update = this.contentField === "desc" ? { desc: editorValue } : { content: editorValue };
                void reader.deactivateAttachments(currentTask, validRefs, update).then((ok) => {
                    if (!ok) console.warn("[DidaFocus] Failed to deactivate attachment on Dida");
                }).catch(() => { });
            }
        };
        clearSelectedAttachment = () => {
            if (selectedAttachment) {
                selectedAttachment.removeClass("is-selected");
                selectedAttachment = null;
            }
        };
        selectAttachmentWidget = (widget: HTMLElement) => {
            if (selectedAttachment === widget) return;
            clearSelectedAttachment();
            selectedAttachment = widget;
            widget.addClass("is-selected");
            contentEditor.focus();
            const doc = contentEditor.ownerDocument || document;
            const range = doc.createRange();
            range.setStartAfter(widget);
            range.collapse(true);
            setCaretRange(range);
        };
        deleteAttachmentWidgets = (widgets: HTMLElement[]) => {
            const unique = widgets.filter((widget, index) => widget && widgets.indexOf(widget) === index && contentEditor.contains(widget));
            if (unique.length === 0) return;
            const refs = unique.map(widget => (widget as any).__attachmentRef || {
                sid: widget.getAttribute("data-attachment-sid") || "",
                fileName: widget.getAttribute("data-attachment-filename") || "attachment",
                isImage: true
            }).filter(ref => !!ref.sid);
            const doc = contentEditor.ownerDocument || document;
            const first = unique[0];
            const parent = first.parentNode || contentEditor;
            const index = Array.from(parent.childNodes).indexOf(first);
            for (const widget of unique) {
                try { widget.remove(); } catch (error) { }
            }
            finishAttachmentDeletion(refs);
            try {
                const range = doc.createRange();
                range.setStart(parent, Math.max(0, Math.min(index, parent.childNodes.length)));
                range.collapse(true);
                setCaretRange(range);
            } catch (error) { }
            contentEditor.focus();
        };
        const saveDataUrlToDisk = async (fileName: string, dataUrl: string, mime?: string) => {
            const match = /^data:([^,]*?),(.*)$/s.exec(dataUrl || "");
            if (!match) {
                new Notice(plugin.t("attachment.downloadFailed"));
                return;
            }
            const isBase64 = match[1].includes(";base64");
            const payload = match[2];
            let bytes: Uint8Array;
            if (isBase64) {
                const binary = atob(payload);
                bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            } else {
                bytes = new TextEncoder().encode(decodeURIComponent(payload));
            }
            const contentType = mime || match[1].split(";")[0] || "application/octet-stream";
            if (!Platform.isMobile) {
                try {
                    const electron: any = (window as any).electron?.remote ? (window as any).electron : await import("electron");
                    const remote = electron?.remote || electron?.default?.remote;
                    const dialog = remote?.dialog;
                    if (dialog?.showSaveDialog) {
                        const result = await dialog.showSaveDialog({ defaultPath: fileName || "attachment" });
                        if (result?.canceled || !result?.filePath) return;
                        // @ts-ignore - fs is only loaded in the desktop Electron renderer.
                        const fs: any = await import("fs");
                        const fsApi = fs?.promises ? fs : (fs?.default || fs);
                        await fsApi.promises.writeFile(result.filePath, bytes);
                        new Notice(plugin.t("attachment.downloaded", { path: result.filePath }));
                        return;
                    }
                } catch (error) { }
            }
            try {
                const blob = new Blob([bytes], { type: contentType });
                const url = URL.createObjectURL(blob);
                const doc = contentEditor.ownerDocument || document;
                const anchor = doc.createElement("a");
                anchor.href = url;
                anchor.download = fileName || "attachment";
                anchor.style.display = "none";
                (doc.body || doc.documentElement).appendChild(anchor);
                anchor.click();
                anchor.remove();
                setTimeout(() => { try { URL.revokeObjectURL(url); } catch (error) { } }, 1000);
            } catch (error) {
                new Notice(plugin.t("attachment.downloadFailed"));
            }
        };
        const downloadAttachmentWidget = async (widget: HTMLElement, ref: { fileName?: string; sid?: string; isImage?: boolean; raw?: string }) => {
            const fileName = ref.fileName || "attachment";
            let dataUrl = String((widget as any).__attachmentDataUrl || "");
            let mime = String((widget as any).__attachmentMime || "");
            if (!dataUrl) {
                const reader = plugin.attachmentReader;
                if (reader) {
                    const result = await reader.loadAttachment(currentTask, ref as any);
                    if (result.status === "ok") {
                        dataUrl = result.dataUrl;
                        mime = result.mime;
                        (widget as any).__attachmentDataUrl = dataUrl;
                        (widget as any).__attachmentMime = mime;
                    }
                }
            }
            if (!dataUrl) {
                new Notice(plugin.t("attachment.downloadFailed"));
                return;
            }
            await saveDataUrlToDisk(fileName, dataUrl, mime);
        };
        openAttachmentContextMenu = (widget: HTMLElement, ref: any, event: MouseEvent) => {
            const menu = new Menu();
            menu.addItem((item) => item
                .setTitle(plugin.t("attachment.download"))
                .setIcon("download")
                .onClick(() => { void downloadAttachmentWidget(widget, ref); })
            );
            menu.addItem((item) => item
                .setTitle(plugin.t("attachment.delete"))
                .setIcon("trash-2")
                .setWarning(true)
                .onClick(() => { deleteAttachmentWidgets([widget]); })
            );
            menu.showAtMouseEvent(event);
        };
        const computeRangeOffsets = (range: Range): { start: number; end: number } => {
            const doc = contentEditor.ownerDocument || document;
            const startRange = doc.createRange();
            startRange.selectNodeContents(contentEditor);
            startRange.setEnd(range.startContainer, range.startOffset);
            const endRange = doc.createRange();
            endRange.selectNodeContents(contentEditor);
            endRange.setEnd(range.endContainer, range.endOffset);
            return {
                start: serializeEditorNodes(startRange.cloneContents().childNodes).length,
                end: serializeEditorNodes(endRange.cloneContents().childNodes).length
            };
        };
        const insertTextAtCursor = (text: string) => {
            const doc = contentEditor.ownerDocument || document;
            let range = getEditorRange();
            if (!range) range = createEditorEndRange();
            const startEl = range.startContainer.nodeType === 1
                ? range.startContainer as Element
                : range.startContainer.parentElement;
            const widget = startEl?.closest?.("[data-attachment-markdown]");
            if (widget && contentEditor.contains(widget) && range.collapsed) {
                range = doc.createRange();
                range.setStartAfter(widget);
                range.collapse(true);
            }
            range.deleteContents();
            const textNode = doc.createTextNode(text);
            range.insertNode(textNode);
            const afterRange = doc.createRange();
            afterRange.setStartAfter(textNode);
            afterRange.collapse(true);
            setCaretRange(afterRange);
            handleEditorInput();
        };
        renderEditor(contentValue);
        contentEditor.addEventListener("mousedown", (event) => {
            const target = event.target as Element | null;
            if (!target?.closest?.("[data-attachment-markdown]")) clearSelectedAttachment();
        });
        contentEditor.addEventListener("input", handleEditorInput);
        contentEditor.addEventListener("keydown", (event) => {
            if (event.isComposing) return;
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) return;
            if (event.key === "Backspace" || event.key === "Delete") {
                if (selectedAttachment && contentEditor.contains(selectedAttachment)) {
                    event.preventDefault();
                    deleteAttachmentWidgets([selectedAttachment]);
                    return;
                }
                const range = getEditorRange();
                if (range) {
                    if (!range.collapsed) {
                        const widgets = Array.from(contentEditor.querySelectorAll<HTMLElement>("[data-attachment-markdown]"))
                            .filter(widget => {
                                try { return range.intersectsNode(widget); } catch (error) { return false; }
                            });
                        if (widgets.length > 0) {
                            event.preventDefault();
                            const refs = widgets.map(widget => (widget as any).__attachmentRef).filter(ref => !!ref?.sid);
                            try { range.deleteContents(); } catch (error) { }
                            finishAttachmentDeletion(refs);
                            contentEditor.focus();
                            return;
                        }
                    } else {
                        const adjacent = findAdjacentAttachmentWidget(range, event.key === "Backspace" ? -1 : 1);
                        if (adjacent) {
                            event.preventDefault();
                            deleteAttachmentWidgets([adjacent]);
                            return;
                        }
                    }
                }
            }
            if (event.key === "Enter") {
                event.preventDefault();
                insertTextAtCursor("\n");
            }
        });
        const getClipboardFiles = (event: ClipboardEvent): File[] => {
            const files: File[] = [];
            const items = Array.from(event.clipboardData?.items || []);
            for (const item of items) {
                if (item.kind !== "file") continue;
                const file = item.getAsFile?.();
                if (file) files.push(file);
            }
            if (files.length === 0) {
                for (const file of Array.from(event.clipboardData?.files || [])) {
                    if (file) files.push(file);
                }
            }
            return files;
        };
        const uploadPastedFiles = async (files: File[], initialRange: Range) => {
            const reader = plugin.attachmentReader;
            if (!reader) {
                new Notice(plugin.t("attachment.uploadFailed"));
                return;
            }
            const doc = contentEditor.ownerDocument || document;
            let range = initialRange;
            let rawCurrent = serializeEditor();
            let normalizedCurrent = normalizeAttachmentLayout(rawCurrent);
            let offsets = computeRangeOffsets(range);
            let changed = false;
            let hadError = false;
            contentEditor.setAttribute("contenteditable", "false");
            new Notice(plugin.t("attachment.uploading"));
            for (const file of files) {
                let nextForCallback: string | null = null;
                let rawNextForCallback: string | null = null;
                try {
                    const data = await file.arrayBuffer();
                    const result = await reader.uploadAttachment(currentTask, {
                        data,
                        fileName: file.name || `image-${Date.now()}.png`,
                        mimeType: file.type || undefined
                    }, {
                        resolveContentUpdate: (markdown) => {
                            rawNextForCallback = `${rawCurrent.slice(0, offsets.start)}${markdown}${rawCurrent.slice(offsets.end)}`;
                            nextForCallback = normalizeAttachmentLayout(rawNextForCallback);
                            return this.contentField === "desc" ? { desc: nextForCallback } : { content: nextForCallback };
                        }
                    });
                    if (result.status === "ok") {
                        const markdown = result.markdown;
                        const rawNext = rawNextForCallback ?? `${rawCurrent.slice(0, offsets.start)}${markdown}${rawCurrent.slice(offsets.end)}`;
                        const next = nextForCallback ?? normalizeAttachmentLayout(rawNext);
                        range.deleteContents();
                        const widget = makeAttachmentWidget({
                            sid: result.sid,
                            fileName: result.fileName,
                            isImage: result.fileType.toUpperCase().includes("IMAGE"),
                            raw: markdown
                        });
                        range.insertNode(widget);
                        const afterRange = doc.createRange();
                        afterRange.setStartAfter(widget);
                        afterRange.collapse(true);
                        range = afterRange;
                        offsets = { start: offsets.start + markdown.length, end: offsets.start + markdown.length };
                        rawCurrent = rawNext;
                        normalizedCurrent = next;
                        changed = true;
                    } else {
                        hadError = true;
                        new Notice(
                            result.status === "login-required"
                                ? plugin.t("attachment.loginRequired")
                                : result.status === "file-too-large"
                                    ? plugin.t("attachment.fileTooLarge")
                                    : plugin.t("attachment.uploadFailed")
                        );
                    }
                } catch (error) {
                    hadError = true;
                    new Notice(plugin.t("attachment.uploadFailed"));
                }
            }
            contentEditor.setAttribute("contenteditable", "true");
            if (changed) {
                ensureEditorEdgeSentinels();
                editorValue = normalizedCurrent;
                contentEditor.toggleClass("is-empty", !editorValue);
                setCaretRange(range);
                this.relayout();
                flushContentNow();
                if (!hadError) new Notice(plugin.t("attachment.uploaded"));
            }
            contentEditor.focus();
        };
        contentEditor.addEventListener("paste", (event: ClipboardEvent) => {
            const files = getClipboardFiles(event);
            if (files.length > 0) {
                event.preventDefault();
                const range = getEditorRange() || createEditorEndRange();
                void uploadPastedFiles(files, range);
                return;
            }
            const text = event.clipboardData?.getData("text/plain");
            if (text !== null && text !== undefined) {
                event.preventDefault();
                insertTextAtCursor(text);
            }
        });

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

        // ---- 底部（对齐官方详情）：左侧清单，右侧关联笔记 + 更多操作 ----
        const footer = container.createDiv("dida-task-detail-footer");
        const projectSpan = footer.createEl("span", { cls: "dida-task-detail-project dida-clickable-project" });
        setTextWithIcon(projectSpan, plugin.getProjectDisplayName(currentTask.projectName || INBOX_PROJECT_NAME), "folder");
        projectSpan.setAttribute("aria-label", plugin.t("taskView.switchProject"));
        projectSpan.onclick = (event) => {
            event.stopPropagation();
            this.openProjectSwitchMenu(projectSpan);
        };

        const footerActions = footer.createDiv("dida-task-detail-footer-actions");
        const linksEl = footerActions.createDiv("dida-task-detail-links");

        // 详情右下角「⋯」入口：桌面与手机都显示，打开与任务行一致的右键菜单全部功能。
        if (this.options.onMoreActions) {
            const moreBtn = footerActions.createEl("button", { cls: "dida-task-detail-more-btn" });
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
                const jumpBtn = linksEl.createEl("button", { cls: "dida-task-jump-btn dida-task-detail-link-btn" });
                jumpBtn.setAttribute("aria-label", linkText);
                const linkIcon = jumpBtn.createSpan({ cls: "dida-task-detail-link-icon" });
                setIconElement(linkIcon, "link");
                jumpBtn.createSpan({ cls: "dida-task-detail-link-text", text: linkText });
                jumpBtn.onclick = async () => {
                    await plugin.jumpToDidaIdInFile(currentTask.didaId!, jumpBtn);
                };

                const unlinkBtn = linksEl.createEl("button", {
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
            const nextContent = editorValue;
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
        flushContentNow = () => { void flushDetails(); };

        titleInput.addEventListener("blur", () => { void flushDetails(); });
        contentEditor.addEventListener("blur", () => {
            void flushDetails();
        });
        titleInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                void flushDetails();
                titleInput.blur();
            }
        });
        contentEditor.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void flushDetails();
                contentEditor.blur();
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
        const apply = async (value: number) => {
            applyDetailPriorityButtonState(plugin, anchor, value);
            await this.options.onPriorityChange?.(this.task, value);
        };
        this.showPanelMenu(anchor, TASK_PRIORITY_MENU_OPTIONS.map(option => {
            const kind = getTaskPriorityKind(option.value);
            const label = plugin.t(option.labelKey);
            return {
                label,
                icon: "flag",
                iconClass: `dida-priority-menu-icon-${kind}`,
                nativeTitle: buildPriorityMenuTitle(label, option.value),
                checked: current === option.value,
                onClick: () => apply(option.value)
            };
        }));
    }

    private openProjectSwitchMenu(anchor: HTMLElement) {
        const plugin = this.plugin;
        if (this.projectPickerMenu) {
            this.projectPickerMenu.close();
            this.projectPickerMenu = null;
            return;
        }
        const info = plugin.resolveTaskProjectInfo(this.task);
        const currentProjectId = info.id === "inbox" ? "inbox" : (this.task.projectId || "inbox");
        const projects = plugin.getAvailableProjectConfigs()
            .filter((project) => !project.isArchived && !!project.id)
            .map((project) => ({ id: project.id || "inbox", name: project.name }));
        const menu = new ProjectPickerMenu({
            plugin,
            anchor,
            projects,
            currentProjectId,
            onSelect: async (entry) => {
                if (entry.id === currentProjectId) return;
                try {
                    const pending = plugin.moveTaskToProject(this.task, entry.id);
                    this.options.onProjectChanged?.();
                    await pending;
                    new Notice(plugin.t("taskView.taskMovedTo", { name: plugin.getProjectDisplayName(entry.name) }));
                } catch (error: any) {
                    new Notice(error?.message || plugin.t("taskView.subtaskSetFailed"));
                }
            },
            onClose: () => {
                if (this.projectPickerMenu === menu) this.projectPickerMenu = null;
            }
        });
        this.projectPickerMenu = menu;
        menu.open();
    }
}

