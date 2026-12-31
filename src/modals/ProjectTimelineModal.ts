import { App, Notice, Platform, setTooltip } from "obsidian";
import type DidaFocusPlugin from "../main";
import { formatMonthDay, formatMonthShort, formatWeekdayNarrow, formatYearMonth, MessageKey, MessageParams } from "../i18n";
import { addDays, startOfDay } from "../dateUtils";
import { calendarDayDiff } from "../relativeDate";
import { DidaTask, INBOX_PROJECT_NAME } from "../types";
import { setIconElement, setTextWithIcon, showToggleMenu } from "../utils";
import { getDidaTaskTreeKey } from "../taskTree";
import { resolveTaskIndex } from "../taskIndex";
import { isTaskAbandoned } from "../taskStatus";
import type { TaskScheduleSource, TaskScheduleValue } from "../taskSchedule";
import { TaskDetailsPanel, TaskDetailsPopup } from "../views/TaskDetailsPanel";
import { TaskContextMenu, TaskContextMenuHost } from "../views/TaskContextMenu";
import { PROJECT_TIMELINE_TASK_SELECTABLE_SELECTOR, TaskSelectionController } from "../views/TaskSelectionController";
import { createSelectionMarquee, SelectionMarqueeController } from "../selectionMarquee";
import { PomodoroController } from "../views/PomodoroController";
import { duplicateTaskFromHost } from "../views/taskDuplicate";
import { openAddTaskModal } from "./addTaskModalHost";
import { buildTaskSignature, TaskStore, TaskStoreDelta } from "../taskStore";
import { KeyedNodeEntry, reconcileKeyedChildren } from "../domReconciler";
import { CalendarColorModeControl, getCalendarTaskPaintForTask } from "../views/calendarColorModeControl";
import { attachTaskDrag, TaskDragPoint } from "../views/taskDragGesture";
import { bindInlineTaskDraftListeners } from "../views/inlineTaskDraft";
import { updateNativeTaskScheduleLines, updateNativeTaskScheduleLinesBatch } from "../nativeTaskSchedule";
import { applyTaskScheduleValueToTask } from "../taskHostActions";
import { commitTaskScheduleChange, TaskScheduleCommitQueue } from "../taskScheduleCommit";
import { layerManagerFor } from "../layerManager";
import {
    buildProjectTimelineAxis,
    createProjectTimelineDragSchedule,
    getProjectTimelineDateAtOffset,
    getProjectTimelineDayOffset,
    getProjectTimelineTaskSpan,
    getProjectTimelineWindow,
    layoutProjectTimelineLanes,
    moveProjectTimelineTaskSchedule,
    placeProjectTimelineTaskInWindow,
    resolveProjectTimelineLaneKey,
    ProjectTimelineAxis,
    ProjectTimelineLaneLayout,
    ProjectTimelineScale,
    ProjectTimelineTaskSpan,
    resizeProjectTimelineTaskScheduleByDays,
    shiftProjectTimelineWindow,
    toTaskScheduleInput
} from "../projectTimeline";

const DESKTOP_SIDEBAR_WIDTH = 144;
const NARROW_SIDEBAR_WIDTH = 112;
const DAY_PIXELS: Record<ProjectTimelineScale, number> = { day: 110, week: 80, month: 25 };
const MIN_ZOOM_DAY_PIXELS = 44;
const MAX_ZOOM_DAY_PIXELS = 220;
const ZOOM_WHEEL_BASE = 1.001;
const LANE_HEIGHT = 42;
const BAR_HEIGHT = 32;
const BAR_VERTICAL_OFFSET = 5;
const COLLAPSED_ROW_HEIGHT = 44;
const AXIS_EXTEND_DAYS = 14;
const AUTO_SCROLL_EDGE_PX = 44;

const TRACK_BG_KEY = "__dida-pt-track-bg__";

type TimelineGestureKind = "move" | "resize-start" | "resize-due" | "select" | "draft-move";

interface ProjectLaneInfo {
    key: string;
    id: string;
    name: string;
    displayName: string;
    icon: string;
    color: string | null;
}

interface ActiveTimelineGesture {
    kind: TimelineGestureKind;
    taskKey: string;
    barEl: HTMLElement | null;
    trackEl: HTMLElement;
    projectKey: string;
    projectId: string;
    projectName: string;
    startClientX: number;
    startClientY: number;
    startPointerDay: Date;
    anchorDay: Date;
    baseSource: TaskScheduleSource | null;
    baseScheduleValue?: TaskScheduleValue | null;
    /** 多选整组拖动：各选中任务拖拽前的排期快照（仅 move 且选中多个任务时存在）。 */
    batchSources?: Map<string, TaskScheduleSource>;
    /** 多选整组拖动时每个任务的当前预览跨度。 */
    batchPreviewSpans?: Map<string, ProjectTimelineTaskSpan>;
    lastPoint: TaskDragPoint;
    lastValue: TaskScheduleValue | null;
    lastPreviewSpan: ProjectTimelineTaskSpan | null;
    previewEl: HTMLElement | null;
    badgeEl: HTMLElement | null;
    startLineEl: HTMLElement | null;
    endLineEl: HTMLElement | null;
    autoScrollTimer: any;
    isDragging: boolean;
    inputSource: "mouse" | "touch";
}

interface ActiveTimelineDraft {
    el: HTMLElement;
    trackEl: HTMLElement;
    titleEl: HTMLElement;
    metaEl: HTMLElement;
    laneKey: string;
    projectId: string;
    projectName: string;
    value: TaskScheduleValue;
    visualTop: number;
    disposeDrag: (() => void) | null;
    disposeListeners: (() => void) | null;
}

export interface ProjectTimelineModalOptions {
    onClose?: () => void;
}

/**
 * 项目时间线窗口：左侧清单泳道（可折叠、固定不随横滚移动）+ 右侧连续日期轴。
 * - 项目行与任务条均使用稳定 key + `reconcileKeyedChildren` 增量更新；
 * - 表头与网格放在同一个横向滚动容器里（表头 `position: sticky` 置顶、清单列 `sticky` 靠左），天然同步横滚；
 * - 复用共享 `attachTaskDrag` 手势、TaskDetailsPopup + TaskDetailsPanel、TaskContextMenu（TaskContextMenuHost）；
 * - 改期先同步改内存并 render，持久化按任务串行走 `commitTaskScheduleChange`，原生行走共享 vault 回写。
 */
export class ProjectTimelineModal {
    app: App;
    plugin: DidaFocusPlugin;
    windowElement: HTMLElement | null = null;
    overlayElement: HTMLElement | null = null;
    contentEl: HTMLElement | null = null;

    private doc: Document = document;
    private toolbarEl: HTMLElement | null = null;
    private projectBtnEl: HTMLButtonElement | null = null;
    private projectBtnLabelEl: HTMLElement | null = null;
    private completedInputEl: HTMLInputElement | null = null;
    private scaleButtons = new Map<ProjectTimelineScale, HTMLButtonElement>();
    private scrollEl: HTMLElement | null = null;
    private canvasEl: HTMLElement | null = null;
    private headerRowEl: HTMLElement | null = null;
    private cornerEl: HTMLElement | null = null;
    private monthBandEl: HTMLElement | null = null;
    private columnBandEl: HTMLElement | null = null;
    private axisHeaderTrackEl: HTMLElement | null = null;
    private projectRowsHostEl: HTMLElement | null = null;

    private scale: ProjectTimelineScale = "day";
    private zoomDayPixels = DAY_PIXELS.day;
    private showCompleted = false;
    private anchorDate: Date = startOfDay(new Date());
    private axisStartDate: Date = startOfDay(new Date());
    private axisDayCount = 28;
    private axisCache: ProjectTimelineAxis | null = null;
    private filterProjectKey = "all";
    private collapsedLaneKeys = new Set<string>();

    private taskDetailsPopup: TaskDetailsPopup | null = null;
    private taskDetailsTask: DidaTask | null = null;
    private taskDetailsTab = "task-tab";
    private contextMenu: TaskContextMenu | null = null;
    private selection: TaskSelectionController;
    private selectionMarquee: SelectionMarqueeController;
    private pomodoro: PomodoroController;
    private colorModeControl: CalendarColorModeControl;

    private storeUnsubscribe: (() => void) | null = null;
    private applyingStoreDelta = false;
    private deferredStoreRender = false;
    private deferredStoreChangedKeys = new Set<string>();

    private activeGesture: ActiveTimelineGesture | null = null;
    private activeDraft: ActiveTimelineDraft | null = null;
    private gestureAbortController: AbortController | null = null;
    private barGestureDisposers = new Map<HTMLElement, () => void>();
    private trackGestureDisposers = new Map<HTMLElement, () => void>();
    private commitQueue = new TaskScheduleCommitQueue();
    private closed = true;
    private onCloseCallback?: () => void;
    private barTitleSpans = new WeakMap<HTMLElement, HTMLElement>();
    private labelParts = new WeakMap<HTMLElement, {
        chevron: HTMLElement;
        icon: HTMLElement;
        name: HTMLElement;
        count: HTMLElement;
    }>();

    constructor(app: App, plugin: DidaFocusPlugin, options: ProjectTimelineModalOptions = {}) {
        this.app = app;
        this.plugin = plugin;
        this.onCloseCallback = options.onClose;
        this.handleKeydown = this.handleKeydown.bind(this);
        this.colorModeControl = new CalendarColorModeControl(
            plugin,
            () => this.render(),
            (key, params) => this.t(key, params)
        );
        const taskView = plugin.getTaskViewSafely();
        this.pomodoro = taskView?.pomodoro ?? new PomodoroController({
            app,
            plugin,
            t: (key, params) => plugin.t(key, params),
            getLanguage: () => plugin.getUiLanguage()
        });
        this.selection = new TaskSelectionController({
            plugin: this.plugin,
            app,
            getContainerEl: () => this.contentEl || this.windowElement || document.body,
            t: (key, params) => this.plugin.t(key, params),
            renderTaskList: () => this.render(),
            buildTaskKeyMap: () => this.buildTaskKeyMap(),
            resolveTaskOriginalIndex: (task) => this.resolveIndex(task),
            applyTaskScheduleValue: (task, value) => applyTaskScheduleValueToTask(this.plugin, task, value),
            updateNativeTaskDueDatesBatch: (tasks) => this.updateNativeTaskDueDatesBatch(tasks),
            setTaskPriority: (index, priority) => this.setTaskPriority(index, priority),
            closeTaskContextMenu: () => this.closeTaskContextMenu(),
            getSelectionItemSelector: () => PROJECT_TIMELINE_TASK_SELECTABLE_SELECTOR,
            supportsSelectionBar: () => false
        });
        this.selectionMarquee = createSelectionMarquee({
            getDoc: () => this.doc,
            getActiveTarget: () => this.windowElement,
            getItemsRoot: () => this.contentEl,
            itemSelector: PROJECT_TIMELINE_TASK_SELECTABLE_SELECTOR,
            surfaceSelector: ".dida-pt-scroll",
            canStart: () => !Platform.isMobile && !this.activeGesture,
            getValidKeys: () => new Set(this.buildTaskKeyMap().keys()),
            onSelect: (keys) => this.selection.selectTaskKeys(keys, { additive: true })
        });
        this.resetAxisForAnchor(this.anchorDate);
    }

    get isOpen(): boolean {
        return this.windowElement !== null && !this.closed;
    }

    private t(key: MessageKey, params?: MessageParams): string {
        return this.plugin.t(key, params);
    }

    private get dayPixels(): number {
        return this.zoomDayPixels;
    }

    private get sidebarWidth(): number {
        const winWidth = this.doc?.defaultView?.innerWidth || (typeof window !== "undefined" ? window.innerWidth : 1024) || 1024;
        return Platform.isMobile || winWidth < 640 ? NARROW_SIDEBAR_WIDTH : DESKTOP_SIDEBAR_WIDTH;
    }

    open(): void {
        if (this.windowElement) {
            // 重复打开：移到 body 末尾使同级自定义窗口按 DOM 顺序位于其后（不加更高 z-index），并真正聚焦窗口
            this.bringWindowToFrontInDom();
            this.windowElement.tabIndex = -1;
            this.windowElement.focus?.();
            return;
        }
        this.closed = false;
        this.doc = document;
        this.createWindow();
        this.bringWindowToFrontInDom();
        try { (this.plugin as any).syncTaskStore?.(); } catch (e) { }
        this.subscribeTaskStore();
        this.render();
        this.doc.addEventListener("keydown", this.handleKeydown);
        this.centerDateInViewport(startOfDay(new Date()));
    }

    close(): void {
        if (!this.windowElement || this.closed) return;
        // 先置 closed=true 使 isOpen 为 false，再 abort 手势：abort 同步回调 cancelActiveGesture 时走非打开分支，
        // 不会重入 render / flushDeferredStoreChanges，也不会再次触发 close。
        this.closed = true;
        this.disposeTimelineDraft();
        this.colorModeControl.close();
        this.stopGestureAutoScroll();
        const controller = this.gestureAbortController;
        this.gestureAbortController = null;
        try { controller?.abort(); } catch (e) { }
        this.disposeAllGestureDisposers();
        this.disposeActiveGesturePreview();
        this.activeGesture = null;
        this.unsubscribeTaskStore();
        this.selectionMarquee.cancel();
        this.selection.exitTaskSelection();
        this.closeTaskContextMenu();
        const popup = this.taskDetailsPopup;
        this.taskDetailsPopup = null;
        this.taskDetailsTask = null;
        popup?.close();

        const doc = this.doc;
        doc.removeEventListener("keydown", this.handleKeydown);
        this.windowElement.remove();
        this.overlayElement?.remove();
        this.windowElement = null;
        this.overlayElement = null;
        this.contentEl = null;
        this.zoomDayPixels = DAY_PIXELS.day;
        this.toolbarEl = null;
        this.projectBtnEl = null;
        this.projectBtnLabelEl = null;
        this.completedInputEl = null;
        this.scaleButtons.clear();
        this.scrollEl = null;
        this.canvasEl = null;
        this.headerRowEl = null;
        this.cornerEl = null;
        this.monthBandEl = null;
        this.columnBandEl = null;
        this.projectRowsHostEl = null;
        this.axisCache = null;

        try { this.onCloseCallback?.(); } catch (e) { }
    }

    private getWindow(): Window {
        return this.doc.defaultView || window;
    }

    private getGestureSignal(): AbortSignal | undefined {
        return this.gestureAbortController?.signal;
    }

    private bringWindowToFrontInDom(): void {
        if (!this.overlayElement || !this.windowElement) return;
        const body = this.doc.body || document.body;
        body.appendChild(this.overlayElement);
        body.appendChild(this.windowElement);
    }

    private disposeAllGestureDisposers(): void {
        for (const dispose of Array.from(this.barGestureDisposers.values())) {
            try { dispose(); } catch (e) { }
        }
        this.barGestureDisposers.clear();
        for (const dispose of Array.from(this.trackGestureDisposers.values())) {
            try { dispose(); } catch (e) { }
        }
        this.trackGestureDisposers.clear();
    }

    /** 把已不再出现在当前 keyed 渲染结果里的 bar/track 手势从 window signal 上解绑并释放。 */
    private pruneDetachedGestureDisposers(renderedBars: Set<HTMLElement>, renderedTracks: Set<HTMLElement>): void {
        for (const [bar, dispose] of Array.from(this.barGestureDisposers.entries())) {
            if (!renderedBars.has(bar)) {
                this.barGestureDisposers.delete(bar);
                try { dispose(); } catch (e) { }
            }
        }
        for (const [track, dispose] of Array.from(this.trackGestureDisposers.entries())) {
            if (!renderedTracks.has(track)) {
                this.trackGestureDisposers.delete(track);
                try { dispose(); } catch (e) { }
            }
        }
    }

    private handleKeydown(event: KeyboardEvent): void {
        if (event.key !== "Escape" && event.key !== "Esc") return;
        if (event.isComposing) return;
        if (this.activeGesture) {
            event.preventDefault();
            event.stopPropagation();
            this.cancelActiveGesture();
            return;
        }
        if (this.contextMenu || this.taskDetailsPopup) return;
        if (layerManagerFor(this.doc).hasOpenLayers()) return;
        if (this.doc.querySelector(".menu, .suggestion-container, .modal-container")) return;
        if (this.selection.hasSelectionState()) {
            event.preventDefault();
            event.stopPropagation();
            this.selection.exitTaskSelection();
            return;
        }
        event.preventDefault();
        this.close();
    }

    private createWindow(): void {
        // 每次开窗新建手势作用域 controller：所有 bar/handle/track 的 attachTaskDrag 共用这个 signal，
        // close 时统一 abort 清理 document/window 监听与长按 timer，下次 open 用手柄信号重新绑定。
        this.gestureAbortController = new AbortController();
        this.overlayElement = document.body.createDiv("dida-timeline-custom-window-overlay dida-pt-overlay");
        this.overlayElement.onclick = () => {
            if (this.activeGesture) return;
            this.close();
        };

        const winEl = document.body.createDiv("dida-timeline-custom-window dida-project-timeline-window");
        this.windowElement = winEl;
        this.doc = winEl.ownerDocument || document;
        winEl.tabIndex = -1;

        const header = winEl.createDiv("dida-timeline-custom-window-header dida-pt-window-header");
        const title = header.createEl("h2", { cls: "dida-timeline-custom-window-title dida-pt-window-title" });
        setTextWithIcon(title, this.t("projectTimeline.title"), "calendar-range");

        const closeBtn = header.createEl("button", { cls: "dida-timeline-custom-window-close dida-pt-close-btn" });
        closeBtn.type = "button";
        setIconElement(closeBtn, "x");
        closeBtn.setAttribute("aria-label", this.t("common.close"));
        setTooltip(closeBtn, this.t("common.close"));
        closeBtn.onclick = () => this.close();

        this.contentEl = winEl.createDiv("dida-timeline-custom-window-content dida-project-timeline-content");
        winEl.addEventListener("click", (event) => event.stopPropagation());
        winEl.addEventListener("contextmenu", (event) => event.stopPropagation());
        const gestureSignal = this.gestureAbortController?.signal;
        this.contentEl.addEventListener("mousedown", (event) => this.selectionMarquee.handleMouseDown(event), {
            capture: true,
            signal: gestureSignal
        });
        this.contentEl.addEventListener("click", (event) => this.handleTimelineTaskClickCapture(event), {
            capture: true,
            signal: gestureSignal
        });

        this.buildToolbar(this.contentEl);

        this.scrollEl = this.contentEl.createDiv("dida-pt-scroll");
        this.scrollEl.addEventListener("wheel", (event) => this.handleTimelineWheel(event), {
            passive: false,
            signal: this.gestureAbortController?.signal
        });
        this.canvasEl = this.scrollEl.createDiv("dida-pt-canvas");

        this.headerRowEl = this.canvasEl.createDiv("dida-pt-axis-header");
        this.cornerEl = this.headerRowEl.createDiv("dida-pt-axis-corner");
        this.axisHeaderTrackEl = this.headerRowEl.createDiv("dida-pt-axis-header-track");
        this.monthBandEl = this.axisHeaderTrackEl.createDiv("dida-pt-axis-month-band");
        this.columnBandEl = this.axisHeaderTrackEl.createDiv("dida-pt-axis-col-band");

        this.projectRowsHostEl = this.canvasEl.createDiv("dida-pt-project-rows");
    }

    private buildToolbar(content: HTMLElement): void {
        const bar = content.createDiv("dida-pt-toolbar");
        this.toolbarEl = bar;

        const projectBtn = bar.createEl("button", { cls: "dida-pt-btn dida-pt-project-btn" });
        projectBtn.type = "button";
        const projectIconWrap = projectBtn.createSpan({ cls: "dida-pt-project-btn-icon" });
        setIconElement(projectIconWrap, "folder");
        this.projectBtnLabelEl = projectBtn.createSpan({ cls: "dida-pt-project-btn-label" });
        const chevron = projectBtn.createSpan({ cls: "dida-pt-project-btn-chevron" });
        setIconElement(chevron, "chevron-down");
        projectBtn.setAttribute("aria-label", this.t("projectTimeline.projectFilter"));
        projectBtn.onclick = (event) => {
            event.stopPropagation();
            this.openProjectPicker(projectBtn);
        };
        this.projectBtnEl = projectBtn;

        const navGroup = bar.createDiv("dida-pt-toolbar-group");
        const prevBtn = navGroup.createEl("button", { cls: "dida-pt-btn dida-pt-icon-btn" });
        prevBtn.type = "button";
        setIconElement(prevBtn, "chevron-left");
        prevBtn.setAttribute("aria-label", this.t("projectTimeline.previous"));
        setTooltip(prevBtn, this.t("projectTimeline.previous"));
        prevBtn.onclick = () => this.pageBy(-1);

        const todayBtn = navGroup.createEl("button", { cls: "dida-pt-btn dida-pt-text-btn dida-pt-today-btn", text: this.t("projectTimeline.today") });
        todayBtn.type = "button";
        todayBtn.onclick = () => this.goToday();

        const nextBtn = navGroup.createEl("button", { cls: "dida-pt-btn dida-pt-icon-btn" });
        nextBtn.type = "button";
        setIconElement(nextBtn, "chevron-right");
        nextBtn.setAttribute("aria-label", this.t("projectTimeline.next"));
        setTooltip(nextBtn, this.t("projectTimeline.next"));
        nextBtn.onclick = () => this.pageBy(1);

        if (Platform.isMobile) {
            const scaleGroup = bar.createDiv("dida-pt-scale-group");
            const scales: Array<{ scale: ProjectTimelineScale; labelKey: MessageKey }> = [
                { scale: "day", labelKey: "projectTimeline.scaleDay" },
                { scale: "week", labelKey: "projectTimeline.scaleWeek" }
            ];
            for (const item of scales) {
                const btn = scaleGroup.createEl("button", { cls: "dida-pt-btn dida-pt-scale-btn", text: this.t(item.labelKey) });
                btn.type = "button";
                btn.setAttribute("aria-label", this.t(item.labelKey));
                btn.onclick = () => this.switchScale(item.scale);
                this.scaleButtons.set(item.scale, btn);
            }
        }

        const completedLabel = bar.createEl("label", { cls: "dida-calendar-completed-toggle" });
        const completedInput = completedLabel.createEl("input", { type: "checkbox" });
        completedInput.checked = this.showCompleted;
        completedInput.onchange = () => {
            this.showCompleted = completedInput.checked;
            this.render();
        };
        completedLabel.createEl("span", { text: this.t("projectTimeline.showCompleted") });
        this.completedInputEl = completedInput;

        this.colorModeControl.createButton(bar);

        bar.createDiv("dida-pt-toolbar-spacer");

        const addBtn = bar.createEl("button", { cls: "dida-pt-btn dida-pt-icon-btn dida-pt-add-btn" });
        addBtn.type = "button";
        setIconElement(addBtn, "plus");
        addBtn.setAttribute("aria-label", this.t("projectTimeline.addTask"));
        setTooltip(addBtn, this.t("projectTimeline.addTask"));
        addBtn.onclick = () => this.openAddTaskForToolbar(addBtn);
    }

    private openProjectPicker(anchor: HTMLElement): void {
        const lanes = this.getVisibleProjectLanes();
        if (this.filterProjectKey !== "all" && !lanes.some(lane => lane.key === this.filterProjectKey)) {
            this.filterProjectKey = "all";
        }
        showToggleMenu(anchor, (menu) => {
            menu.addItem(item => item
                .setTitle(this.t("projectTimeline.allProjects"))
                .setIcon("list")
                .setChecked(this.filterProjectKey === "all")
                .onClick(() => {
                    this.filterProjectKey = "all";
                    this.render();
                }));
            if (lanes.length > 0) menu.addSeparator();
            for (const lane of lanes) {
                menu.addItem(item => item
                    .setTitle(lane.displayName)
                    .setIcon(lane.icon as any)
                    .setChecked(this.filterProjectKey === lane.key)
                    .onClick(() => {
                        this.filterProjectKey = lane.key;
                        this.render();
                    }));
            }
        });
    }

    private openAddTaskForToolbar(target: HTMLElement): void {
        const lanes = this.getVisibleProjectLanes();
        const selected = this.filterProjectKey !== "all"
            ? lanes.find(lane => lane.key === this.filterProjectKey)
            : undefined;
        const projectId = selected?.id || "inbox";
        const projectName = selected?.name || INBOX_PROJECT_NAME;
        const axis = this.getAxis();
        const today = startOfDay(new Date());
        const todayInWindow = getProjectTimelineDayOffset(today, axis.startDate) !== null
            && (() => {
                const off = getProjectTimelineDayOffset(today, axis.startDate) || 0;
                return off >= 0 && off < axis.dayCount;
            })();
        openAddTaskModal({
            app: this.app,
            plugin: this.plugin,
            containerEl: this.windowElement || this.contentEl || document.body,
            t: (key, params) => this.t(key, params),
            refresh: () => this.render(),
            projectName,
            projectId,
            target,
            defaultDate: todayInWindow ? today : startOfDay(this.anchorDate)
        });
    }

    private resetAxisForAnchor(anchor: Date): void {
        this.anchorDate = startOfDay(anchor);
        const base = getProjectTimelineWindow(this.anchorDate, this.scale);
        this.axisStartDate = startOfDay(base.startDate);
        this.axisDayCount = base.dayCount;
        this.axisCache = null;
    }

    private getAxis(): ProjectTimelineAxis {
        if (!this.axisCache
            || this.axisCache.startDate.getTime() !== this.axisStartDate.getTime()
            || this.axisCache.dayCount !== this.axisDayCount
            || this.axisCache.scale !== this.scale) {
            this.axisCache = buildProjectTimelineAxis({
                startDate: this.axisStartDate,
                dayCount: this.axisDayCount,
                scale: this.scale,
                now: new Date()
            });
        }
        return this.axisCache;
    }

    private pageBy(direction: number): void {
        if (this.activeGesture) return;
        const next = shiftProjectTimelineWindow({ startDate: this.axisStartDate, dayCount: this.axisDayCount }, this.scale, direction);
        this.axisStartDate = next.startDate;
        this.axisDayCount = next.dayCount;
        this.axisCache = null;
        this.anchorDate = startOfDay(getProjectTimelineDateAtOffset(next.startDate, Math.floor(next.dayCount / 2)));
        // 日/周窗口无缝平铺：保持 scrollLeft 即看到相邻一页；月窗口跨天数略变时同样保留当前横向视角。
        this.render();
    }

    private goToday(): void {
        if (this.activeGesture) return;
        const today = startOfDay(new Date());
        this.resetAxisForAnchor(today);
        this.render();
        this.centerDateInViewport(today);
    }

    private switchScale(scale: ProjectTimelineScale): void {
        if (this.activeGesture || scale === this.scale) return;
        const previousPixels = this.dayPixels;
        if (this.scrollEl) {
            const visibleTrackWidth = Math.max(120, this.scrollEl.clientWidth - this.sidebarWidth);
            const centerOffset = Math.floor((this.scrollEl.scrollLeft + visibleTrackWidth / 2) / previousPixels);
            this.anchorDate = startOfDay(getProjectTimelineDateAtOffset(this.axisStartDate, centerOffset));
        }
        this.scale = scale;
        this.zoomDayPixels = DAY_PIXELS[scale];
        const next = getProjectTimelineWindow(this.anchorDate, this.scale);
        this.axisStartDate = startOfDay(next.startDate);
        this.axisDayCount = next.dayCount;
        this.axisCache = null;
        this.render();
        this.centerDateInViewport(this.anchorDate);
    }

    private handleTimelineWheel(event: WheelEvent): void {
        if (!event.ctrlKey && !event.metaKey) return;
        if (this.activeGesture) return;
        const scroll = this.scrollEl;
        if (!scroll) return;
        event.preventDefault();
        event.stopPropagation();

        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
        if (!Number.isFinite(delta) || delta === 0) return;
        const oldPixels = this.dayPixels;
        const nextPixels = Math.round(Math.max(MIN_ZOOM_DAY_PIXELS, Math.min(MAX_ZOOM_DAY_PIXELS, oldPixels * Math.pow(ZOOM_WHEEL_BASE, -delta))) * 10) / 10;
        if (Math.abs(nextPixels - oldPixels) < 0.05) return;

        const rect = scroll.getBoundingClientRect();
        const pointerX = event.clientX - rect.left;
        const dayOffset = (scroll.scrollLeft + pointerX - this.sidebarWidth) / oldPixels;
        this.zoomDayPixels = nextPixels;
        this.render();
        if (this.activeDraft) this.updateTimelineDraftGeometry(this.activeDraft);

        const maxScroll = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
        const nextScrollLeft = this.sidebarWidth + dayOffset * nextPixels - pointerX;
        scroll.scrollLeft = Math.max(0, Math.min(maxScroll, Math.round(nextScrollLeft)));
    }

    private centerDateInViewport(day: Date): void {
        const scroll = this.scrollEl;
        if (!scroll) return;
        const offset = getProjectTimelineDayOffset(day, this.axisStartDate);
        if (offset === null) return;
        const visibleTrackWidth = Math.max(0, scroll.clientWidth - this.sidebarWidth);
        const target = offset * this.dayPixels - visibleTrackWidth / 2 + this.dayPixels / 2;
        const maxScroll = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
        scroll.scrollLeft = Math.max(0, Math.min(maxScroll, Math.round(target)));
    }

    private syncToolbar(): void {
        const lanes = this.getVisibleProjectLanes();
        const selected = this.filterProjectKey !== "all"
            ? lanes.find(lane => lane.key === this.filterProjectKey)
            : undefined;
        if (selected && this.projectBtnLabelEl) {
            this.projectBtnLabelEl.textContent = selected.displayName;
        } else {
            if (!selected && this.filterProjectKey !== "all") this.filterProjectKey = "all";
            if (this.projectBtnLabelEl) this.projectBtnLabelEl.textContent = this.t("projectTimeline.allProjects");
        }
        for (const [scale, btn] of this.scaleButtons) {
            const active = scale === this.scale;
            btn.classList.toggle("is-active", active);
            btn.setAttribute("aria-pressed", active ? "true" : "false");
        }
        if (this.completedInputEl) {
            this.completedInputEl.checked = this.showCompleted;
        }
    }

    // ---------------------------------------------------------------- 数据筛选与泳道

    private getVisibleProjectLanes(): ProjectLaneInfo[] {
        const configs = this.plugin.getAvailableProjectConfigs() || [];
        const lanes: ProjectLaneInfo[] = [];
        const seen = new Set<string>();
        for (const cfg of configs) {
            if (!cfg || cfg.isArchived) continue;
            try { if (!this.plugin.isProjectVisible(cfg.id, cfg.name)) continue; } catch (e) { continue; }
            const key = this.getLaneFilterKey(cfg.id, cfg.name);
            if (seen.has(key)) continue;
            seen.add(key);
            let displayName = cfg.name;
            try { displayName = this.plugin.getProjectDisplayName(cfg.name); } catch (e) { }
            let icon = "list-checks";
            try { icon = this.plugin.getProjectIconName(cfg.id, cfg.name) || icon; } catch (e) { }
            let color: string | null = null;
            try { color = this.plugin.getProjectColor(cfg.id, cfg.name); } catch (e) { }
            lanes.push({ key, id: cfg.id, name: cfg.name, displayName, icon, color });
        }
        return lanes;
    }

    private getLaneFilterKey(id: string, name: string): string {
        try { return this.plugin.getProjectFilterKey(id, name); } catch (e) { return `id:${id || name}`; }
    }

    private isEligibleTask(task: DidaTask): boolean {
        if (!task || task.parentId) return false;
        if (!this.plugin.isTaskListItem(task)) return false;
        const completed = task.status === 2 || task.completed === true;
        if (completed && !this.showCompleted) return false;
        if (task.remoteDeleted || task.deletedAt) return false;
        if (isTaskAbandoned(task)) return false;
        if (task.projectClosed === true) return false;
        if (!task.startDate && !task.dueDate) return false;
        try {
            const info = this.plugin.resolveTaskProjectInfo(task);
            if (info?.isArchived) return false;
        } catch (e) { }
        return true;
    }

    private buildTasksByLane(lanes: ProjectLaneInfo[]): Map<string, DidaTask[]> {
        const result = new Map<string, DidaTask[]>();
        for (const lane of lanes) result.set(lane.key, []);

        const laneById = new Map<string, string>();
        const laneByName = new Map<string, string>();
        for (const lane of lanes) {
            if (lane.id && !laneById.has(lane.id)) laneById.set(lane.id, lane.key);
            if (lane.name && !laneByName.has(lane.name)) laneByName.set(lane.name, lane.key);
        }

        const baseTasks = Array.isArray(this.plugin.settings.tasks) ? this.plugin.settings.tasks : [];
        const tasks: DidaTask[] = [...baseTasks];
        if (this.showCompleted) {
            const seen = new Set<string>();
            for (const task of baseTasks) {
                if (!task) continue;
                if (task.didaId) seen.add(`dida:${task.didaId}`);
                if (task.id) seen.add(`id:${task.id}`);
            }
            const cachedCompleted = Array.isArray(this.plugin.settings.completedTasks) ? this.plugin.settings.completedTasks : [];
            for (const task of cachedCompleted) {
                if (!task) continue;
                const didaKey = task.didaId ? `dida:${task.didaId}` : "";
                const idKey = task.id ? `id:${task.id}` : "";
                if ((didaKey && seen.has(didaKey)) || (idKey && seen.has(idKey))) continue;
                if (didaKey) seen.add(didaKey);
                if (idKey) seen.add(idKey);
                tasks.push(task);
            }
        }
        for (const task of tasks) {
            if (!this.isEligibleTask(task)) continue;
            let info: { id: string; name: string } = { id: task.projectId || "inbox", name: task.projectName || INBOX_PROJECT_NAME };
            try { info = this.plugin.resolveTaskProjectInfo(task) || info; } catch (e) { }
            const laneKey = resolveProjectTimelineLaneKey(task, info, laneById, laneByName);
            if (!laneKey || !result.has(laneKey)) continue;
            result.get(laneKey)!.push(task);
        }
        return result;
    }

    // ---------------------------------------------------------------- 渲染

    private render(): void {
        if (!this.isOpen || !this.contentEl) return;
        if (this.activeGesture) {
            this.deferredStoreRender = true;
            return;
        }
        this.renderNow();
    }

    private renderNow(): void {
        if (!this.contentEl || !this.scrollEl || !this.canvasEl || !this.headerRowEl || !this.cornerEl
            || !this.axisHeaderTrackEl || !this.monthBandEl || !this.columnBandEl || !this.projectRowsHostEl) return;

        this.selection.beginRenderRows();
        this.syncToolbar();
        const axis = this.getAxis();
        const dayPixels = this.dayPixels;
        const axisWidth = axis.dayCount * dayPixels;
        const sidebarWidth = this.sidebarWidth;
        const totalWidth = sidebarWidth + axisWidth;
        const lang = this.plugin.getUiLanguage();

        this.canvasEl.style.width = `${totalWidth}px`;
        this.headerRowEl.style.width = `${totalWidth}px`;
        this.axisHeaderTrackEl.style.width = `${axisWidth}px`;
        this.cornerEl.style.width = `${sidebarWidth}px`;
        this.cornerEl.style.flex = `0 0 ${sidebarWidth}px`;
        this.cornerEl.textContent = this.t("projectTimeline.allProjects");
        if (this.projectRowsHostEl) this.projectRowsHostEl.style.width = `${totalWidth}px`;

        // 顶部月份（月刻度时按年份）分段
        const monthSegments: Array<{ key: string; startOffset: number; daySpan: number; startDate: Date; label: string }> = [];
        if (this.scale === "month") {
            let currentYear = -1;
            for (const cell of axis.days) {
                if (cell.year !== currentYear) {
                    currentYear = cell.year;
                    monthSegments.push({ key: `y-${cell.year}-${cell.offset}`, startOffset: cell.offset, daySpan: 1, startDate: cell.date, label: String(cell.year) });
                } else {
                    monthSegments[monthSegments.length - 1].daySpan += 1;
                }
            }
        } else {
            for (const seg of axis.months) {
                monthSegments.push({
                    key: `m-${seg.startOffset}-${seg.year}-${seg.month}`,
                    startOffset: seg.startOffset,
                    daySpan: seg.daySpan,
                    startDate: seg.startDate,
                    label: formatYearMonth(seg.year, seg.month - 1, lang)
                });
            }
        }
        const existingMonths = this.collectKeyedChildren(this.monthBandEl);
        const monthEntries: KeyedNodeEntry[] = [];
        for (const seg of monthSegments) {
            let el = existingMonths.get(seg.key) as HTMLElement | undefined;
            if (!el) el = document.createElement("div");
            el.className = "dida-pt-axis-month";
            el.style.left = `${seg.startOffset * dayPixels}px`;
            el.style.width = `${seg.daySpan * dayPixels}px`;
            if (el.textContent !== seg.label) el.textContent = seg.label;
            monthEntries.push({ key: seg.key, element: el });
        }
        reconcileKeyedChildren(this.monthBandEl, monthEntries);

        // 刻度列行
        const existingCols = this.collectKeyedChildren(this.columnBandEl);
        const colEntries: KeyedNodeEntry[] = [];
        for (const col of axis.columns) {
            const key = `col-${col.startOffset}`;
            let el = existingCols.get(key) as HTMLElement | undefined;
            if (!el) {
                el = document.createElement("div");
                el.createDiv("dida-pt-axis-col-main");
                el.createDiv("dida-pt-axis-col-sub");
            }
            const mainEl = el.firstElementChild as HTMLElement;
            const subEl = el.lastElementChild as HTMLElement;
            el.className = "dida-pt-axis-col";
            el.style.left = `${col.startOffset * dayPixels}px`;
            el.style.width = `${col.daySpan * dayPixels}px`;
            let mainText = "";
            let subText = "";
            let isWeekend = false;
            let isToday = false;
            if (this.scale === "day") {
                const cell = axis.days[col.startOffset];
                if (cell) {
                    mainText = String(cell.day);
                    subText = formatWeekdayNarrow(cell.date, lang);
                    isWeekend = cell.isWeekend;
                    isToday = cell.isToday;
                }
            } else if (this.scale === "week") {
                mainText = formatMonthDay(col.startDate, lang);
                subText = formatWeekdayNarrow(col.startDate, lang);
            } else {
                mainText = formatMonthShort(col.month - 1, lang);
            }
            el.classList.toggle("is-weekend", isWeekend);
            el.classList.toggle("is-today", isToday);
            if (mainEl.textContent !== mainText) mainEl.textContent = mainText;
            if (subEl.textContent !== subText) subEl.textContent = subText;
            colEntries.push({ key, element: el });
        }
        reconcileKeyedChildren(this.columnBandEl, colEntries);

        // 清单泳道行（全部可见泳道都渲染，空泳道方便空白拖选新建；顶部选择器可只看单清单）
        const allLanes = this.getVisibleProjectLanes();
        const displayLanes = this.filterProjectKey === "all"
            ? allLanes
            : allLanes.filter(lane => lane.key === this.filterProjectKey);
        const tasksByLane = this.buildTasksByLane(allLanes);

        const existingRows = this.collectKeyedChildren(this.projectRowsHostEl);
        const rowEntries: KeyedNodeEntry[] = [];
        const renderedBars = new Set<HTMLElement>();
        const renderedTracks = new Set<HTMLElement>();

        if (displayLanes.length === 0) {
            const key = "__empty_projects__";
            let emptyEl = existingRows.get(key) as HTMLElement | undefined;
            if (!emptyEl) emptyEl = document.createElement("div");
            emptyEl.className = "dida-pt-empty-projects";
            emptyEl.style.width = `${totalWidth}px`;
            if (emptyEl.textContent !== this.t("projectTimeline.emptyProjects")) {
                emptyEl.textContent = this.t("projectTimeline.emptyProjects");
            }
            rowEntries.push({ key, element: emptyEl });
        }

        for (const lane of displayLanes) {
            const laneTasks = tasksByLane.get(lane.key) || [];
            const laneLayout = this.buildLaneLayoutForRender(laneTasks);
            const collapsed = this.collapsedLaneKeys.has(lane.key);
            const rowHeight = collapsed ? COLLAPSED_ROW_HEIGHT : Math.max(1, laneLayout.laneCount) * LANE_HEIGHT + 8;

            let rowEl = existingRows.get(lane.key) as HTMLElement | undefined;
            if (!rowEl) rowEl = this.createLaneRowElement(lane.key);
            rowEl.style.width = `${totalWidth}px`;
            rowEl.style.height = `${rowHeight}px`;
            rowEl.dataset.laneKey = lane.key;

            const labelEl = rowEl.firstElementChild as HTMLElement;
            const trackEl = rowEl.lastElementChild as HTMLElement;
            labelEl.style.width = `${sidebarWidth}px`;
            labelEl.style.flex = `0 0 ${sidebarWidth}px`;
            trackEl.style.width = `${axisWidth}px`;
            trackEl.style.flex = `0 0 ${axisWidth}px`;
            trackEl.style.height = `${rowHeight}px`;
            trackEl.dataset.laneKey = lane.key;
            trackEl.dataset.projectId = lane.id;
            trackEl.dataset.projectName = lane.name;

            renderedTracks.add(trackEl);
            this.updateLaneLabel(labelEl, lane, laneLayout.entries.length, collapsed, lang);
            const barEls = this.renderTrackBars(trackEl, lane, laneLayout, collapsed, axis, dayPixels, lang);
            for (const barEl of barEls) renderedBars.add(barEl);

            rowEntries.push({ key: lane.key, element: rowEl });
        }
        reconcileKeyedChildren(this.projectRowsHostEl, rowEntries);
        this.pruneDetachedGestureDisposers(renderedBars, renderedTracks);
        if (this.activeDraft && !this.activeDraft.trackEl.isConnected) this.disposeTimelineDraft();
        this.selection.pruneTaskSelection();

        this.renderActiveGestureOverlay();
        this.syncDetailsAfterRender();
        if (this.contextMenu && !this.findTaskBarElement(this.contextMenu.getTask())) {
            this.closeTaskContextMenu();
        }
    }

    private buildLaneLayoutForRender(tasks: DidaTask[]): ProjectTimelineLaneLayout<DidaTask> {
        return layoutProjectTimelineLanes(tasks);
    }

    private collectKeyedChildren(container: HTMLElement): Map<string, HTMLElement> {
        const map = new Map<string, HTMLElement>();
        for (const child of Array.from(container.children || []) as HTMLElement[]) {
            if (!child.hasAttribute("data-keyed-managed")) continue;
            const key = child.getAttribute("data-keyed-key");
            if (key) map.set(key, child);
        }
        return map;
    }

    private createLaneRowElement(laneKey: string): HTMLElement {
        const row = document.createElement("div");
        row.className = "dida-pt-project-row";

        const label = document.createElement("div");
        label.className = "dida-pt-project-label";
        const chevron = document.createElement("span");
        chevron.className = "dida-pt-label-chevron";
        const icon = document.createElement("span");
        icon.className = "dida-pt-label-icon";
        const name = document.createElement("span");
        name.className = "dida-pt-label-name";
        const count = document.createElement("span");
        count.className = "dida-pt-label-count";
        label.append(chevron, icon, name, count);
        label.dataset.laneKey = laneKey;
        this.labelParts.set(label, { chevron, icon, name, count });
        label.addEventListener("click", () => {
            const key = label.dataset.laneKey || laneKey;
            if (this.collapsedLaneKeys.has(key)) this.collapsedLaneKeys.delete(key);
            else this.collapsedLaneKeys.add(key);
            this.render();
        });

        const track = document.createElement("div");
        track.className = "dida-pt-project-track";
        track.dataset.laneKey = laneKey;
        this.attachTrackBlankDrag(track);

        row.append(label, track);
        return row;
    }

    private updateLaneLabel(labelEl: HTMLElement, lane: ProjectLaneInfo, count: number, collapsed: boolean, lang: string): void {
        const parts = this.labelParts.get(labelEl);
        if (!parts) return;
        const labelSig = JSON.stringify([lane.displayName, count, collapsed, lane.icon, lane.color, lang]);
        labelEl.dataset.laneKey = lane.key;
        if (labelEl.getAttribute("data-label-sig") !== labelSig) {
            setIconElement(parts.chevron, collapsed ? "chevron-right" : "chevron-down");
            setIconElement(parts.icon, lane.icon as any);
            parts.icon.style.color = lane.color || "var(--text-muted)";
            parts.name.textContent = lane.displayName;
            parts.count.textContent = String(count);
            const tip = `${lane.displayName} (${count})`;
            setTooltip(labelEl, tip);
            labelEl.setAttribute("aria-label", tip);
            labelEl.setAttribute("data-label-sig", labelSig);
        }
        labelEl.classList.toggle("is-collapsed", collapsed);
    }

    private renderTrackBars(
        trackEl: HTMLElement,
        lane: ProjectLaneInfo,
        laneLayout: ProjectTimelineLaneLayout<DidaTask>,
        collapsed: boolean,
        axis: ProjectTimelineAxis,
        dayPixels: number,
        lang: string
    ): HTMLElement[] {
        const renderedBarEls: HTMLElement[] = [];
        const existing = this.collectKeyedChildren(trackEl);
        let bgEl = existing.get(TRACK_BG_KEY);
        if (!bgEl) {
            bgEl = document.createElement("div");
            bgEl.className = "dida-pt-track-bg";
        }
        this.updateTrackBackground(bgEl, axis, dayPixels);

        const trackEntries: KeyedNodeEntry[] = [{ key: TRACK_BG_KEY, element: bgEl }];
        if (collapsed) {
            reconcileKeyedChildren(trackEl, trackEntries);
            return renderedBarEls;
        }

        const gesture = this.activeGesture;

        for (const entry of laneLayout.entries) {
            const task = entry.task as DidaTask;
            const taskKey = getDidaTaskTreeKey(task) || task.id;
            if (!taskKey) continue;
            const paint = getCalendarTaskPaintForTask(this.plugin, task);
            const placement = placeProjectTimelineTaskInWindow(task, axis);

            let left = 0;
            let width = 0;
            let continuesBefore = false;
            let continuesAfter = false;
            let spanDayCount = placement?.daySpan || 1;
            const previewSpan = gesture && gesture.isDragging && gesture.kind !== "select"
                ? (gesture.batchPreviewSpans?.get(taskKey)
                    || (gesture.taskKey === taskKey ? gesture.lastPreviewSpan : null))
                : null;
            const isPreviewActive = !!previewSpan;

            if (previewSpan) {
                const previewOffset = getProjectTimelineDayOffset(previewSpan.startDate, axis.startDate) ?? 0;
                const previewStart = Math.max(0, previewOffset);
                const previewEnd = Math.min(axis.dayCount, previewOffset + previewSpan.daySpan);
                left = previewStart * dayPixels + 1;
                width = Math.max(4, (previewEnd - previewStart) * dayPixels - 2);
                continuesBefore = previewOffset < 0;
                continuesAfter = previewOffset + previewSpan.daySpan > axis.dayCount;
                spanDayCount = previewSpan.daySpan;
            } else {
                if (!placement) continue;
                left = placement.visibleStartOffset * dayPixels + 1;
                width = Math.max(4, placement.visibleDaySpan * dayPixels - 2);
                continuesBefore = placement.continuesBefore;
                continuesAfter = placement.continuesAfter;
            }

            let bar = existing.get(taskKey) as HTMLElement | undefined;
            if (!bar || bar === bgEl) {
                bar = this.createBarElement(taskKey);
            }
            const titleSpan = this.barTitleSpans.get(bar)!;
            const top = entry.lane * LANE_HEIGHT + BAR_VERTICAL_OFFSET;
            bar.style.left = `${left}px`;
            bar.style.width = `${width}px`;
            bar.style.top = `${top}px`;
            bar.style.height = `${BAR_HEIGHT}px`;
            bar.dataset.taskKey = taskKey;
            bar.dataset.laneKey = lane.key;

            const isCompleted = task.status === 2 || task.completed === true;
            const barSig = JSON.stringify([
                buildTaskSignature(task),
                isCompleted,
                paint.background,
                paint.text,
                paint.darkBackground,
                paint.darkText,
                isPreviewActive,
                axis.startDate.getTime(),
                axis.dayCount,
                dayPixels,
                lane.key,
                lane.color,
                entry.lane,
                left,
                width,
                top,
                continuesBefore,
                continuesAfter,
                spanDayCount,
                lang
            ]);
            if (bar.getAttribute("data-bar-sig") !== barSig) {
                const rawTitle = (task.title || "").replace(/\s+/g, " ").trim() || this.t("common.untitledTask");
                titleSpan.textContent = rawTitle;
                bar.classList.toggle("is-completed", isCompleted);
                bar.classList.toggle("is-all-day", task.isAllDay === true);
                bar.classList.toggle("is-timed", task.isAllDay !== true);
                bar.classList.toggle("is-continues-before", continuesBefore);
                bar.classList.toggle("is-continues-after", continuesAfter);
                bar.classList.toggle("is-gesture-dragging", isPreviewActive);
                bar.style.setProperty("--dida-pt-bar-bg", paint.background);
                bar.style.setProperty("--dida-pt-bar-text", paint.text);
                bar.style.setProperty("--dida-pt-bar-dark-bg", paint.darkBackground);
                bar.style.setProperty("--dida-pt-bar-dark-text", paint.darkText);

                const spanForTip = previewSpan || getProjectTimelineTaskSpan(task);
                const previewValueForTip = isPreviewActive && gesture?.lastValue && gesture.taskKey === taskKey
                    ? gesture.lastValue
                    : null;
                setTooltip(bar, this.buildBarTooltip(task, spanForTip, rawTitle, previewValueForTip));
                bar.setAttribute("data-bar-sig", barSig);
            }
            trackEntries.push({ key: taskKey, element: bar });
            renderedBarEls.push(bar);
            this.selection.recordRenderedRowKey(taskKey);
        }
        this.reconcileTrackBarsWithoutReordering(trackEl, trackEntries);
        return renderedBarEls;
    }

    /**
     * 任务条全部是绝对定位（位置由 left/top 控制，DOM 顺序不影响布局），
     * 若像普通列表那样用 insertBefore 重排已存在节点，浏览器会取消该节点的 CSS 过渡，
     * 导致改期编辑后被挤开的任务条瞬移。这里只增删节点、不移动已有 bar 节点，保留 left/top/width 过渡。
     */
    private reconcileTrackBarsWithoutReordering(container: HTMLElement, entries: KeyedNodeEntry[]): void {
        const desired = new Set<Element>();
        for (const entry of entries) {
            const element = entry.element;
            if (!element.hasAttribute("data-keyed-managed")) element.setAttribute("data-keyed-managed", "1");
            element.setAttribute("data-keyed-key", entry.key);
            desired.add(element);
            if (element.parentElement !== container) container.appendChild(element);
        }
        for (const child of Array.from(container.children || []) as Element[]) {
            if (child.hasAttribute("data-keyed-managed") && !desired.has(child)) child.remove();
        }
    }

    private updateTrackBackground(bgEl: HTMLElement, axis: ProjectTimelineAxis, dayPixels: number): void {
        const todayKey = axis.todayOffset !== null ? axis.todayOffset : -1;
        const bgSig = `${axis.startDate.getTime()}:${axis.dayCount}:${axis.scale}:${dayPixels}:${todayKey}`;
        if (bgEl.getAttribute("data-bg-sig") === bgSig) return;
        bgEl.setAttribute("data-bg-sig", bgSig);
        bgEl.empty();
        bgEl.style.width = `${axis.dayCount * dayPixels}px`;
        bgEl.style.backgroundImage = "linear-gradient(to right, var(--dida-pt-grid-day-line) 1px, transparent 1px)";
        bgEl.style.backgroundSize = `${dayPixels}px 100%`;

        for (const cell of axis.days) {
            if (cell.isWeekend) {
                const wk = document.createElement("div");
                wk.className = "dida-pt-bg-weekend";
                wk.style.left = `${cell.offset * dayPixels}px`;
                wk.style.width = `${dayPixels}px`;
                bgEl.appendChild(wk);
            }
            if (cell.isToday) {
                const td = document.createElement("div");
                td.className = "dida-pt-bg-today";
                td.style.left = `${cell.offset * dayPixels}px`;
                td.style.width = `${dayPixels}px`;
                bgEl.appendChild(td);
            }
        }
        if (this.scale !== "day") {
            for (const col of axis.columns) {
                if (col.startOffset === 0) continue;
                const line = document.createElement("div");
                line.className = "dida-pt-bg-col-line";
                line.style.left = `${col.startOffset * dayPixels}px`;
                bgEl.appendChild(line);
            }
        }
    }

    private createBarElement(taskKey: string): HTMLElement {
        const bar = document.createElement("div");
        bar.className = "dida-pt-bar";
        bar.dataset.taskKey = taskKey;

        const startHandle = document.createElement("div");
        startHandle.className = "dida-pt-bar-handle dida-pt-bar-handle-start";
        const titleSpan = document.createElement("span");
        titleSpan.className = "dida-pt-bar-title";
        const endHandle = document.createElement("div");
        endHandle.className = "dida-pt-bar-handle dida-pt-bar-handle-due";
        bar.append(startHandle, titleSpan, endHandle);
        this.barTitleSpans.set(bar, titleSpan);

        bar.addEventListener("click", (event) => {
            const target = event.target as HTMLElement | null;
            if (target && target.closest(".dida-pt-bar-handle")) return;
            if (this.activeGesture) return;
            const task = this.findLiveTaskByKey(bar.dataset.taskKey);
            if (task) this.openTaskDetails(bar, task);
        });
        bar.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeGesture) return;
            const task = this.findLiveTaskByKey(bar.dataset.taskKey);
            if (!task) return;
            if (!Platform.isMobile) this.selection.selectFromContextMenu(task);
            this.openTaskContextMenu(task, this.findTaskBarElement(task) || bar, event);
        });

        // 主体移动：桌面 5px 起拖、移动端长按 280ms 起拖（共享手势模块默认阈值一致）
        const disposeBody = attachTaskDrag(bar, {
            allow: (target) => !target.closest(".dida-pt-bar-handle"),
            down: (point) => this.beginBarGesture(bar, "move", point),
            move: (point) => this.moveActiveGesture(point),
            up: (point, dragged) => this.endActiveGesture(point, dragged),
            cancel: () => this.cancelActiveGesture()
        }, this.getGestureSignal());

        const disposeStart = attachTaskDrag(startHandle, {
            allow: () => true,
            threshold: 2,
            longPressMs: 0,
            down: (point) => this.beginBarGesture(bar, "resize-start", point),
            move: (point) => this.moveActiveGesture(point),
            up: (point, dragged) => this.endActiveGesture(point, dragged),
            cancel: () => this.cancelActiveGesture()
        }, this.getGestureSignal());
        const disposeEnd = attachTaskDrag(endHandle, {
            allow: () => true,
            threshold: 2,
            longPressMs: 0,
            down: (point) => this.beginBarGesture(bar, "resize-due", point),
            move: (point) => this.moveActiveGesture(point),
            up: (point, dragged) => this.endActiveGesture(point, dragged),
            cancel: () => this.cancelActiveGesture()
        }, this.getGestureSignal());

        this.barGestureDisposers.set(bar, () => {
            disposeBody();
            disposeStart();
            disposeEnd();
        });
        return bar;
    }

    private attachTrackBlankDrag(trackEl: HTMLElement): void {
        const disposeTrack = attachTaskDrag(trackEl, {
            allow: (target) => !target.closest(".dida-pt-bar"),
            threshold: 5,
            longPressMs: 280,
            touchSlop: 10,
            down: (point, source) => this.beginSelectGesture(trackEl, point, source),
            move: (point) => this.moveActiveGesture(point),
            up: (point, dragged) => this.endActiveGesture(point, dragged),
            cancel: () => this.cancelActiveGesture()
        }, this.getGestureSignal());
        const onDblClick = (event: MouseEvent) => {
            if (this.activeGesture || this.activeDraft) return;
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
            const target = event.target as HTMLElement | null;
            if (target?.closest(".dida-pt-bar")) return;
            event.preventDefault();
            event.stopPropagation();
            this.closeTaskContextMenu();
            this.closeTaskDetailsPopup();
            const day = this.resolvePointerDay(trackEl, event.clientX, true);
            const value = createProjectTimelineDragSchedule(day, day);
            if (!value) return;
            const laneKey = trackEl.dataset.laneKey || "";
            const project = this.getLaneInfoByKey(laneKey);
            this.createTimelineDraft(
                trackEl,
                value,
                trackEl.dataset.projectId || project?.id || "inbox",
                trackEl.dataset.projectName || project?.name || INBOX_PROJECT_NAME,
                { clientY: event.clientY }
            );
        };
        trackEl.addEventListener("dblclick", onDblClick);
        this.trackGestureDisposers.set(trackEl, () => {
            disposeTrack();
            trackEl.removeEventListener("dblclick", onDblClick);
        });
    }

    private createTimelineDraft(
        trackEl: HTMLElement,
        value: TaskScheduleValue,
        projectId: string,
        projectName: string,
        placement: { clientY: number }
    ): void {
        if (!this.isOpen) return;
        if (this.activeDraft) this.disposeTimelineDraft();
        const span = getProjectTimelineTaskSpan(value);
        if (!span) return;
        const laneKey = trackEl.dataset.laneKey || "";
        const project = this.getLaneInfoByKey(laneKey);
        const el = document.createElement("div");
        el.className = "dida-pt-bar dida-pt-bar-draft";
        const metaEl = document.createElement("span");
        metaEl.className = "dida-pt-bar-draft-meta";
        const titleEl = document.createElement("div");
        titleEl.className = "dida-pt-bar-draft-title";
        titleEl.contentEditable = "true";
        titleEl.dataset.placeholder = this.t("taskView.timeBlockDraftPlaceholder");
        el.append(metaEl, titleEl);
        const paint = getCalendarTaskPaintForTask(this.plugin, {
            priority: 0,
            tags: [],
            projectId: projectId || project?.id || "inbox",
            projectName: projectName || project?.name || INBOX_PROJECT_NAME
        });
        el.style.setProperty("--dida-pt-bar-bg", paint.background);
        el.style.setProperty("--dida-pt-bar-text", paint.text);
        el.style.setProperty("--dida-pt-bar-dark-bg", paint.darkBackground);
        el.style.setProperty("--dida-pt-bar-dark-text", paint.darkText);

        const trackRect = trackEl.getBoundingClientRect();
        const maxTop = Math.max(0, (trackEl.clientHeight || trackEl.offsetHeight || BAR_HEIGHT) - BAR_HEIGHT);
        const visualTop = Math.max(0, Math.min(maxTop, placement.clientY - trackRect.top - BAR_HEIGHT / 2));

        const draft: ActiveTimelineDraft = {
            el,
            trackEl,
            titleEl,
            metaEl,
            laneKey,
            projectId: projectId || project?.id || "inbox",
            projectName: projectName || project?.name || INBOX_PROJECT_NAME,
            value,
            visualTop,
            disposeDrag: null,
            disposeListeners: null
        };
        this.activeDraft = draft;
        trackEl.appendChild(el);
        this.updateTimelineDraftGeometry(draft);
        this.bindTimelineDraftDrag(draft);
        draft.disposeListeners = bindInlineTaskDraftListeners({
            doc: this.doc,
            draftEl: el,
            titleEl,
            onCommit: () => this.commitTimelineDraft(),
            onCancel: () => this.disposeTimelineDraft(),
            isBlankSurfaceTarget: (targetEl) => !!targetEl && !!targetEl.closest(".dida-pt-project-track")
        });
        try { titleEl.focus(); } catch (e) { }
    }

    private bindTimelineDraftDrag(draft: ActiveTimelineDraft): void {
        const dispose = attachTaskDrag(draft.el, {
            allow: (target, event) => {
                if (target.closest(".dida-pt-bar-draft-title")) {
                    if (event.type === "touchstart") return true;
                    return !(draft.titleEl.textContent || "").trim();
                }
                return !target.closest("button");
            },
            threshold: 5,
            longPressMs: 280,
            touchSlop: 10,
            down: (point, source) => this.beginDraftMoveGesture(draft, point, source),
            move: (point) => this.moveActiveGesture(point),
            up: (point, dragged) => this.endActiveGesture(point, dragged),
            cancel: () => this.cancelActiveGesture()
        }, this.getGestureSignal());
        draft.disposeDrag = dispose;
    }

    private updateTimelineDraftGeometry(draft: ActiveTimelineDraft): void {
        const span = getProjectTimelineTaskSpan(draft.value);
        if (!span) return;
        const axis = this.getAxis();
        const startOffset = getProjectTimelineDayOffset(span.startDate, axis.startDate);
        if (startOffset === null) return;
        const dayPixels = this.dayPixels;
        draft.el.style.left = `${startOffset * dayPixels + 1}px`;
        draft.el.style.width = `${Math.max(4, span.daySpan * dayPixels - 2)}px`;
        draft.el.style.top = `${draft.visualTop}px`;
        draft.el.style.height = `${BAR_HEIGHT}px`;
        const lang = this.plugin.getUiLanguage();
        draft.metaEl.textContent = span.daySpan > 1
            ? `${formatMonthDay(span.startDate, lang)} → ${formatMonthDay(span.endDate, lang)}`
            : formatMonthDay(span.startDate, lang);
    }

    private disposeTimelineDraft(): void {
        const draft = this.activeDraft;
        if (!draft) return;
        this.activeDraft = null;
        try { draft.disposeDrag?.(); } catch (e) { }
        draft.disposeDrag = null;
        try { draft.disposeListeners?.(); } catch (e) { }
        draft.disposeListeners = null;
        draft.el.remove();
    }

    private commitTimelineDraft(): void {
        const draft = this.activeDraft;
        if (!draft) return;
        const title = (draft.titleEl.textContent || "").replace(/\s+/g, " ").trim();
        if (!title) {
            this.disposeTimelineDraft();
            return;
        }
        const value = draft.value;
        const projectId = draft.projectId;
        const projectName = draft.projectName;
        this.disposeTimelineDraft();
        try {
            const pending = this.plugin.addTask(title, projectName, projectId, true, null, toTaskScheduleInput(value), 0, []);
            this.render();
            void Promise.resolve(pending).catch((error: any) => {
                new Notice(error?.message || this.t("taskView.addTaskFailed"));
            });
        } catch (error: any) {
            new Notice(error?.message || this.t("taskView.addTaskFailed"));
            this.render();
        }
    }

    private buildBarTooltip(
        task: DidaTask,
        span: ProjectTimelineTaskSpan | null,
        rawTitle: string,
        previewValue?: TaskScheduleValue | null
    ): string {
        if (!span) return rawTitle;
        const lang = this.plugin.getUiLanguage();
        const startLabel = formatMonthDay(span.startDate, lang);
        const endLabel = formatMonthDay(span.endDate, lang);
        let text = span.daySpan > 1 ? `${startLabel} → ${endLabel}` : startLabel;
        if (task.isAllDay !== true) {
            const rawStart = previewValue
                ? (previewValue.startDate ? new Date(previewValue.startDate) : null)
                : (task.startDate ? new Date(task.startDate) : null);
            const rawDue = previewValue
                ? (previewValue.dueDate ? new Date(previewValue.dueDate) : null)
                : (task.dueDate ? new Date(task.dueDate) : null);
            const startClock = rawStart && Number.isFinite(rawStart.getTime()) ? this.formatClock(rawStart) : null;
            const dueClock = rawDue && Number.isFinite(rawDue.getTime()) ? this.formatClock(rawDue) : null;
            if (span.daySpan > 1 && startClock && dueClock) {
                text = `${startLabel} ${startClock} → ${endLabel} ${dueClock}`;
            } else if (dueClock) {
                text = `${startLabel} ${dueClock}`;
            }
        }
        return `${rawTitle}\n${text}`;
    }

    private formatClock(date: Date): string {
        return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    }

    // ---------------------------------------------------------------- 手势

    private getTrackForPoint(trackEl: HTMLElement): DOMRect {
        return trackEl.getBoundingClientRect();
    }

    private resolvePointerDay(trackEl: HTMLElement, clientX: number, clampToAxis: boolean): Date {
        const axis = this.getAxis();
        const rect = this.getTrackForPoint(trackEl);
        const rawOffset = Math.floor((clientX - rect.left) / this.dayPixels);
        const offset = clampToAxis ? Math.max(0, Math.min(axis.dayCount - 1, rawOffset)) : rawOffset;
        return getProjectTimelineDateAtOffset(axis.startDate, offset);
    }

    private beginBarGesture(barEl: HTMLElement, kind: "move" | "resize-start" | "resize-due", point: TaskDragPoint): void {
        if (this.activeGesture || !this.isOpen) return;
        const task = this.findLiveTaskByKey(barEl.dataset.taskKey);
        if (!task) return;
        const trackEl = barEl.parentElement as HTMLElement | null;
        if (!trackEl) return;
        this.closeTaskContextMenu();
        const baseSource: TaskScheduleSource = {
            startDate: task.startDate || null,
            dueDate: task.dueDate || null,
            isAllDay: task.isAllDay === true,
            repeatFlag: task.repeatFlag || null
        };
        const taskKey = barEl.dataset.taskKey || "";
        let batchSources: Map<string, TaskScheduleSource> | undefined;
        if (kind === "move" && taskKey && this.selection.isSelected(taskKey)) {
            const selectedTasks = this.selection.getSelectedTasksInRowOrder();
            if (selectedTasks.length > 1) {
                const sources = new Map<string, TaskScheduleSource>();
                for (const selectedTask of selectedTasks) {
                    const key = getDidaTaskTreeKey(selectedTask) || selectedTask.id;
                    if (!key || !getProjectTimelineTaskSpan(selectedTask)) continue;
                    sources.set(key, {
                        startDate: selectedTask.startDate || null,
                        dueDate: selectedTask.dueDate || null,
                        isAllDay: selectedTask.isAllDay === true,
                        repeatFlag: selectedTask.repeatFlag || null
                    });
                }
                if (!sources.has(taskKey)) sources.set(taskKey, baseSource);
                if (sources.size > 1) batchSources = sources;
            }
        }
        const laneKey = trackEl.dataset.laneKey || "";
        const project = this.getLaneInfoByKey(laneKey);
        const initialValue = kind === "move"
            ? moveProjectTimelineTaskSchedule(baseSource, 0)
            : resizeProjectTimelineTaskScheduleByDays(baseSource, kind === "resize-start" ? "start" : "due", 0);
        this.activeGesture = {
            kind,
            taskKey,
            barEl,
            trackEl,
            projectKey: laneKey,
            projectId: project?.id || task.projectId || "inbox",
            projectName: project?.name || task.projectName || INBOX_PROJECT_NAME,
            startClientX: point.x,
            startClientY: point.y,
            startPointerDay: this.resolvePointerDay(trackEl, point.x, true),
            anchorDay: this.resolvePointerDay(trackEl, point.x, true),
            baseSource,
            batchSources,
            lastPoint: point,
            lastValue: initialValue,
            lastPreviewSpan: getProjectTimelineTaskSpan(initialValue || undefined),
            previewEl: null,
            badgeEl: null,
            startLineEl: null,
            endLineEl: null,
            autoScrollTimer: null,
            isDragging: false,
            inputSource: "mouse"
        };
        this.startGestureAutoScroll();
    }

    private beginDraftMoveGesture(draft: ActiveTimelineDraft, point: TaskDragPoint, source: "mouse" | "touch"): void {
        if (this.activeGesture || !this.isOpen || this.activeDraft !== draft) return;
        const startDay = this.resolvePointerDay(draft.trackEl, point.x, false);
        const baseSource: TaskScheduleSource = {
            startDate: draft.value.startDate || null,
            dueDate: draft.value.dueDate || null,
            isAllDay: true,
            repeatFlag: null
        };
        this.activeGesture = {
            kind: "draft-move",
            taskKey: "",
            barEl: draft.el,
            trackEl: draft.trackEl,
            projectKey: draft.laneKey,
            projectId: draft.projectId,
            projectName: draft.projectName,
            startClientX: point.x,
            startClientY: point.y,
            startPointerDay: startDay,
            anchorDay: startDay,
            baseSource,
            baseScheduleValue: draft.value,
            lastPoint: point,
            lastValue: draft.value,
            lastPreviewSpan: getProjectTimelineTaskSpan(draft.value),
            previewEl: null,
            badgeEl: null,
            startLineEl: null,
            endLineEl: null,
            autoScrollTimer: null,
            isDragging: false,
            inputSource: source
        };
        this.startGestureAutoScroll();
    }

    private beginSelectGesture(trackEl: HTMLElement, point: TaskDragPoint, source: "mouse" | "touch"): void {
        if (this.activeGesture || !this.isOpen) return;
        this.closeTaskContextMenu();
        this.closeTaskDetailsPopup();
        const anchorDay = this.resolvePointerDay(trackEl, point.x, true);
        const laneKey = trackEl.dataset.laneKey || "";
        const project = this.getLaneInfoByKey(laneKey);
        const initialValue = createProjectTimelineDragSchedule(anchorDay, anchorDay);
        this.activeGesture = {
            kind: "select",
            taskKey: "",
            barEl: null,
            trackEl,
            projectKey: laneKey,
            projectId: trackEl.dataset.projectId || project?.id || "inbox",
            projectName: trackEl.dataset.projectName || project?.name || INBOX_PROJECT_NAME,
            startClientX: point.x,
            startClientY: point.y,
            startPointerDay: anchorDay,
            anchorDay,
            baseSource: null,
            lastPoint: point,
            lastValue: initialValue,
            lastPreviewSpan: getProjectTimelineTaskSpan(initialValue),
            previewEl: null,
            badgeEl: null,
            startLineEl: null,
            endLineEl: null,
            autoScrollTimer: null,
            isDragging: false,
            inputSource: source
        };
        this.startGestureAutoScroll();
    }

    private getMoveDeltaDays(g: ActiveTimelineGesture, point: TaskDragPoint): number {
        const currentDay = this.resolvePointerDay(g.trackEl, point.x, false);
        return calendarDayDiff(currentDay, g.startPointerDay);
    }

    private updateBatchPreviewSpans(g: ActiveTimelineGesture, point: TaskDragPoint): void {
        if (g.kind !== "move" || !g.batchSources) {
            g.batchPreviewSpans = undefined;
            return;
        }
        const deltaDays = this.getMoveDeltaDays(g, point);
        const spans = new Map<string, ProjectTimelineTaskSpan>();
        g.batchSources.forEach((source, key) => {
            const moved = moveProjectTimelineTaskSchedule(source, deltaDays);
            const span = getProjectTimelineTaskSpan(moved || undefined);
            if (span) spans.set(key, span);
        });
        g.batchPreviewSpans = spans;
    }

    private computeGestureValue(g: ActiveTimelineGesture, point: TaskDragPoint): { value: TaskScheduleValue | null; span: ProjectTimelineTaskSpan | null } {
        const axis = this.getAxis();
        let value: TaskScheduleValue | null = null;
        if ((g.kind === "move" || g.kind === "draft-move") && g.baseSource) {
            const deltaDays = this.getMoveDeltaDays(g, point);
            value = moveProjectTimelineTaskSchedule(g.baseSource, deltaDays);
        } else if ((g.kind === "resize-start" || g.kind === "resize-due") && g.baseSource) {
            const currentDay = this.resolvePointerDay(g.trackEl, point.x, false);
            const deltaDays = calendarDayDiff(currentDay, g.startPointerDay);
            const edge = g.kind === "resize-start" ? "start" : "due";
            value = resizeProjectTimelineTaskScheduleByDays(g.baseSource, edge, deltaDays);
        } else if (g.kind === "select") {
            const currentDay = this.resolvePointerDay(g.trackEl, point.x, true);
            value = createProjectTimelineDragSchedule(g.anchorDay, currentDay);
        }
        const span = getProjectTimelineTaskSpan(value || undefined);
        return { value, span };
    }

    private moveActiveGesture(point: TaskDragPoint): void {
        const g = this.activeGesture;
        if (!g || !this.scrollEl) return;
        g.lastPoint = point;
        if (!g.isDragging) {
            g.isDragging = true;
            // 真正开始拖动后才屏蔽任务条 hover 并关闭详情，避免单击任务条时被提前吞掉 click。
            if (g.kind !== "select") this.windowElement?.addClass("is-task-dragging");
            this.closeTaskDetailsPopup();
        }
        const { value, span } = this.computeGestureValue(g, point);
        g.lastValue = value;
        g.lastPreviewSpan = span;
        this.updateBatchPreviewSpans(g, point);
        this.renderNowDuringGesture();
        if (g.kind === "draft-move" && value && this.activeDraft && this.activeDraft.el === g.barEl) {
            this.activeDraft.value = value;
            this.updateTimelineDraftGeometry(this.activeDraft);
        }
    }

    /** 手势中的预览渲染：只更新 key 对应 DOM 的几何与预览覆盖层，不中断手势元素。 */
    private renderNowDuringGesture(): void {
        if (!this.contentEl || !this.isOpen) return;
        this.renderNow();
    }

    private renderActiveGestureOverlay(): void {
        // 先清掉上一轮临时覆盖元素，再按 activeGesture 重建（元素少、手势帧开销小，且不影响 keyed 任务节点）
        this.clearGestureOverlayElementsOnly();
        const g = this.activeGesture;
        if (!g || !g.isDragging || !g.lastValue || !g.lastPreviewSpan || !this.isOpen) return;

        const axis = this.getAxis();
        const dayPixels = this.dayPixels;
        const span = g.lastPreviewSpan;
        const startOffset = getProjectTimelineDayOffset(span.startDate, axis.startDate) ?? 0;
        const endExclusive = startOffset + span.daySpan;
        let previewTop = g.barEl
            ? Number.parseFloat(g.barEl.style.top || "0") || 0
            : BAR_VERTICAL_OFFSET;
        if (g.kind === "select") {
            const trackRect = g.trackEl.getBoundingClientRect();
            const maxTop = Math.max(0, (g.trackEl.clientHeight || g.trackEl.offsetHeight || BAR_HEIGHT) - BAR_HEIGHT);
            previewTop = Math.max(0, Math.min(maxTop, g.lastPoint.y - trackRect.top - BAR_HEIGHT / 2));
            const visibleStart = Math.max(0, startOffset);
            const visibleEnd = Math.min(axis.dayCount, endExclusive);
            if (visibleEnd > visibleStart) {
                const preview = document.createElement("div");
                preview.className = "dida-pt-select-preview";
                preview.style.left = `${visibleStart * dayPixels + 1}px`;
                preview.style.width = `${Math.max(4, (visibleEnd - visibleStart) * dayPixels - 2)}px`;
                preview.style.top = `${previewTop}px`;
                preview.style.height = `${BAR_HEIGHT}px`;
                preview.textContent = this.formatValueLabel(g.lastValue, span);
                g.trackEl.appendChild(preview);
                g.previewEl = preview;
            }
        }

        const labelText = this.formatValueLabel(g.lastValue, span);
        const badge = document.createElement("div");
        badge.className = "dida-pt-drag-badge";
        badge.textContent = labelText;
        const barTop = previewTop;
        const badgeTop = barTop >= 22 ? barTop - 24 : barTop + BAR_HEIGHT + 2;
        const approxBadgeWidth = Math.min(Math.max(90, labelText.length * 8 + 20), 240);
        const maxLeft = Math.max(4, axis.dayCount * dayPixels - approxBadgeWidth - 4);
        const badgeLeft = Math.max(4, Math.min(maxLeft, startOffset * dayPixels));
        badge.style.left = `${badgeLeft}px`;
        badge.style.top = `${Math.max(0, badgeTop)}px`;
        g.trackEl.appendChild(badge);
        g.badgeEl = badge;

        // 竖向落点参考线（限制在当前可见窗口边界内，避免负坐标产生横向溢出滚动条）
        const startBoundaryOffset = Math.max(0, Math.min(axis.dayCount, startOffset));
        const endBoundaryOffset = Math.max(0, Math.min(axis.dayCount, endExclusive));
        if (endBoundaryOffset > 0) {
            const startLine = document.createElement("div");
            startLine.className = "dida-pt-drop-line dida-pt-drop-line-start";
            startLine.style.left = `${startBoundaryOffset * dayPixels}px`;
            g.trackEl.appendChild(startLine);
            g.startLineEl = startLine;
        }
        if (endBoundaryOffset > 0) {
            const endLine = document.createElement("div");
            endLine.className = "dida-pt-drop-line dida-pt-drop-line-end";
            endLine.style.left = `${endBoundaryOffset * dayPixels}px`;
            g.trackEl.appendChild(endLine);
            g.endLineEl = endLine;
        }
    }

    private formatValueLabel(value: TaskScheduleValue, span: ProjectTimelineTaskSpan): string {
        const lang = this.plugin.getUiLanguage();
        if (value.isAllDay) {
            if (value.startDate) return `${formatMonthDay(span.startDate, lang)} → ${formatMonthDay(span.endDate, lang)}`;
            return formatMonthDay(new Date(value.dueDate as any), lang);
        }
        const due = value.dueDate ? new Date(value.dueDate) : null;
        if (value.startDate) {
            const start = new Date(value.startDate);
            return `${formatMonthDay(start, lang)} ${this.formatClock(start)} → ${formatMonthDay(new Date(value.dueDate as any), lang)} ${due ? this.formatClock(due) : ""}`;
        }
        return due ? `${formatMonthDay(due, lang)} ${this.formatClock(due)}` : "";
    }

    private clearGestureOverlayElementsOnly(): void {
        const g = this.activeGesture;
        if (g) {
            g.previewEl?.remove();
            g.badgeEl?.remove();
            g.startLineEl?.remove();
            g.endLineEl?.remove();
            g.previewEl = null;
            g.badgeEl = null;
            g.startLineEl = null;
            g.endLineEl = null;
        }
        if (this.contentEl) {
            this.contentEl.querySelectorAll(".dida-pt-select-preview, .dida-pt-drag-badge, .dida-pt-drop-line").forEach(el => el.remove());
        }
    }

    private disposeActiveGesturePreview(): void {
        const g = this.activeGesture;
        this.clearGestureOverlayElementsOnly();
        if (g?.barEl) {
            g.barEl.removeAttribute("data-bar-sig");
            g.barEl.classList.remove("is-gesture-dragging");
        }
        if (this.contentEl) {
            this.contentEl.querySelectorAll(".dida-pt-bar.is-gesture-dragging").forEach(el => el.classList.remove("is-gesture-dragging"));
        }
    }

    private endActiveGesture(point: TaskDragPoint, dragged: boolean): void {
        const g = this.activeGesture;
        if (!g) return;
        this.stopGestureAutoScroll();
        // 松手前把最后指针位置纳入计算
        const { value, span } = this.computeGestureValue(g, point);
        g.lastValue = value;
        g.lastPreviewSpan = span;
        this.updateBatchPreviewSpans(g, point);
        const batchDeltaDays = g.kind === "move" && g.batchSources ? this.getMoveDeltaDays(g, point) : 0;
        const batchSources = g.batchSources;

        this.disposeActiveGesturePreview();
        this.activeGesture = null;
        this.windowElement?.removeClass("is-task-dragging");

        if (g.kind === "draft-move") {
            const draft = this.activeDraft;
            this.render();
            this.flushDeferredStoreChanges();
            if (draft && draft.el === g.barEl) {
                if (value) draft.value = value;
                this.updateTimelineDraftGeometry(draft);
                try { draft.titleEl.focus(); } catch (e) { }
            }
            return;
        }

        if (g.kind === "select") {
            this.render();
            this.flushDeferredStoreChanges();
            if (value && (dragged || g.inputSource === "touch")) {
                this.createTimelineDraft(g.trackEl, value, g.projectId, g.projectName, {
                    clientY: point.y
                });
            }
            return;
        }

        if (!dragged || !value) {
            this.render();
            this.flushDeferredStoreChanges();
            return;
        }

        if (batchSources && this.selection.getSelectedTasksInRowOrder().length > 1) {
            void this.selection.applyScheduleToSelectedTasks((task) => {
                const key = getDidaTaskTreeKey(task) || task.id;
                const source = batchSources.get(key);
                if (!source) return undefined;
                return moveProjectTimelineTaskSchedule(source, batchDeltaDays);
            }).catch(() => { });
            this.flushDeferredStoreChanges();
            return;
        }

        const liveTask = this.findLiveTaskByKey(g.taskKey);
        if (liveTask) {
            void this.commitScheduleForTask(liveTask, value).catch(() => { });
        } else {
            this.render();
        }
        this.flushDeferredStoreChanges();
    }

    private cancelActiveGesture(): void {
        if (!this.activeGesture) return;
        const g = this.activeGesture;
        // 先清空引用再清理，保证 cancel 回调重入时不会二次执行
        this.activeGesture = null;
        this.windowElement?.removeClass("is-task-dragging");
        this.getWindow().clearTimeout(g.autoScrollTimer);
        g.autoScrollTimer = null;
        this.disposeActiveGesturePreviewFor(g);
        if (g.kind === "draft-move" && this.activeDraft && g.baseScheduleValue) {
            this.activeDraft.value = g.baseScheduleValue;
        }
        if (this.isOpen) {
            this.render();
            this.flushDeferredStoreChanges();
            if (g.kind === "draft-move" && this.activeDraft) {
                this.updateTimelineDraftGeometry(this.activeDraft);
            }
        }
    }

    private disposeActiveGesturePreviewFor(g: ActiveTimelineGesture): void {
        g.previewEl?.remove();
        g.badgeEl?.remove();
        g.startLineEl?.remove();
        g.endLineEl?.remove();
        g.previewEl = null;
        g.badgeEl = null;
        g.startLineEl = null;
        g.endLineEl = null;
        if (g.barEl) {
            g.barEl.removeAttribute("data-bar-sig");
            g.barEl.classList.remove("is-gesture-dragging");
        }
        if (this.contentEl) {
            this.contentEl.querySelectorAll(".dida-pt-select-preview, .dida-pt-drag-badge, .dida-pt-drop-line").forEach(el => el.remove());
        }
    }

    private startGestureAutoScroll(): void {
        this.stopGestureAutoScroll();
        const tick = () => {
            const g = this.activeGesture;
            const scroll = this.scrollEl;
            if (!g || !scroll || !this.isOpen) {
                this.stopGestureAutoScroll();
                return;
            }
            if (!g.isDragging) {
                g.autoScrollTimer = this.getWindow().setTimeout(tick, 32);
                return;
            }
            const scrollRect = scroll.getBoundingClientRect();
            const viewLeft = scrollRect.left + this.sidebarWidth;
            const viewRight = scrollRect.right;
            const pointX = g.lastPoint.x;
            let speedX = 0;
            if (pointX > viewRight - AUTO_SCROLL_EDGE_PX) {
                const ratio = Math.min(1.5, Math.max(0.2, (pointX - (viewRight - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX));
                speedX = Math.ceil(ratio * 20);
            } else if (pointX < viewLeft + AUTO_SCROLL_EDGE_PX) {
                const ratio = Math.min(1.5, Math.max(0.2, ((viewLeft + AUTO_SCROLL_EDGE_PX) - pointX) / AUTO_SCROLL_EDGE_PX));
                speedX = -Math.ceil(ratio * 20);
            }

            if (speedX !== 0) {
                const dayPixels = this.dayPixels;
                let nextScrollLeft = scroll.scrollLeft + speedX;
                if (nextScrollLeft < 0 && speedX < 0) {
                    // 向左扩展日期轴；先更新 DOM 宽度再补偿 scrollLeft，保持视口内内容不跳动
                    this.axisStartDate = addDays(this.axisStartDate, -AXIS_EXTEND_DAYS);
                    this.axisDayCount += AXIS_EXTEND_DAYS;
                    this.axisCache = null;
                    this.renderNowDuringGesture();
                    nextScrollLeft = scroll.scrollLeft + speedX + AXIS_EXTEND_DAYS * dayPixels;
                } else if (nextScrollLeft + scroll.clientWidth > scroll.scrollWidth - 2 && speedX > 0) {
                    // 向右扩展日期轴
                    this.axisDayCount += AXIS_EXTEND_DAYS;
                    this.axisCache = null;
                    this.renderNowDuringGesture();
                }
                const maxScroll = Math.max(0, scroll.scrollWidth - scroll.clientWidth);
                scroll.scrollLeft = Math.max(0, Math.min(maxScroll, nextScrollLeft));
                this.moveActiveGesture(g.lastPoint);
            }
            if (this.activeGesture) {
                g.autoScrollTimer = this.getWindow().setTimeout(tick, 16);
            }
        };
        const g = this.activeGesture;
        if (g) g.autoScrollTimer = this.getWindow().setTimeout(tick, 32);
    }

    private stopGestureAutoScroll(): void {
        if (this.activeGesture && this.activeGesture.autoScrollTimer !== null) {
            this.getWindow().clearTimeout(this.activeGesture.autoScrollTimer);
            this.activeGesture.autoScrollTimer = null;
        }
    }

    private flushDeferredStoreChanges(): void {
        if (!this.isOpen || this.activeGesture) return;
        const needRender = this.deferredStoreRender || this.deferredStoreChangedKeys.size > 0;
        const changedKeys = new Set(this.deferredStoreChangedKeys);
        this.deferredStoreRender = false;
        this.deferredStoreChangedKeys.clear();
        if (needRender) {
            this.render();
            this.refreshOpenDetailsFromStore({ changedKeys } as unknown as TaskStoreDelta);
        }
    }

    private getLaneInfoByKey(key: string): ProjectLaneInfo | undefined {
        return this.getVisibleProjectLanes().find(lane => lane.key === key);
    }

    private findLiveTaskByKey(taskKey: string | undefined): DidaTask | null {
        if (!taskKey) return null;
        const tasks = Array.isArray(this.plugin.settings.tasks) ? this.plugin.settings.tasks : [];
        return tasks.find(task => task && ((task.didaId && task.didaId === taskKey) || task.id === taskKey)) || null;
    }

    // ---------------------------------------------------------------- 提交与菜单动作

    private resolveIndex(task: DidaTask): number {
        const tasks = Array.isArray(this.plugin.settings.tasks) ? this.plugin.settings.tasks : [];
        return resolveTaskIndex(tasks, task, (task as any).originalIndex);
    }

    private commitScheduleForTask(task: DidaTask, value: TaskScheduleValue | null): Promise<void> {
        const pending = commitTaskScheduleChange(this.plugin, task, value, {
            queue: this.commitQueue,
            resolveIndex: (target) => this.resolveIndex(target),
            render: () => {
                this.render();
                const taskView = this.plugin.getTaskViewSafely();
                if (taskView) void taskView.renderTaskList();
            },
            writeNativeLines: async (liveTask, oldDueDate, newDueDate) => {
                if (liveTask?.didaId && this.plugin.nativeTaskSyncManager?.projectTask) {
                    await this.plugin.nativeTaskSyncManager.projectTask(liveTask, false, true);
                    return;
                }
                await updateNativeTaskScheduleLines(this.plugin, this.app, liveTask, oldDueDate, newDueDate);
            }
        });
        return pending || Promise.resolve();
    }

    private updateTaskSchedule(index: number, value: TaskScheduleValue | null): Promise<void> {
        const tasks = Array.isArray(this.plugin.settings.tasks) ? this.plugin.settings.tasks : [];
        const task = tasks[index];
        if (!task) return Promise.resolve();
        return this.commitScheduleForTask(task, value);
    }

    private async setTaskPriority(index: number, priority: number): Promise<void> {
        const task = this.plugin.settings.tasks?.[index];
        if (!task) return;
        const taskView = this.plugin.getTaskViewSafely();
        task.priority = priority;
        task.updatedAt = new Date().toISOString();
        try { (this.plugin as any).syncTaskStore?.(); } catch (e) { }
        this.render();
        if (taskView) void taskView.renderTaskList();
        await this.plugin.saveSettings();
        if (task.didaId) {
            if (this.plugin.nativeTaskSyncManager?.projectTask) {
                await this.plugin.nativeTaskSyncManager.projectTask(task, false, true);
            } else {
                await updateNativeTaskScheduleLines(this.plugin, this.app, task, task.dueDate || null, task.dueDate || null);
            }
        }
        if (this.plugin.settings.accessToken && task.didaId) {
            setTimeout(() => {
                void this.plugin.updateTaskInDidaList(task).catch(() => { });
            }, 0);
        }
    }

    // ---------------------------------------------------------------- TaskContextMenuHost 与详情

    private getMenuHost(): TaskContextMenuHost {
        const containerEl = this.contentEl || this.windowElement || document.body;
        return {
            app: this.app,
            plugin: this.plugin,
            containerEl,
            pomodoro: this.pomodoro,
            selection: this.selection,
            renderTaskList: () => this.render(),
            resolveTaskOriginalIndex: (task) => this.resolveIndex(task as DidaTask),
            findTaskRowElement: (task) => this.findTaskBarElement(task),
            updateTaskSchedule: (index, value) => this.updateTaskSchedule(index, value),
            setTaskPriority: (index, priority) => this.setTaskPriority(index, priority),
            showAddTaskModal: (projectName, projectId, target, defaultDate, options) => {
                openAddTaskModal({
                    app: this.app,
                    plugin: this.plugin,
                    containerEl,
                    t: (key, params) => this.t(key, params),
                    refresh: () => this.render(),
                    projectName,
                    projectId,
                    target,
                    defaultDate: defaultDate ?? null,
                    heading: options?.heading,
                    onCreated: options?.onCreated
                });
            },
            duplicateTaskFromMenu: (index) => duplicateTaskFromHost(this.plugin, index, () => this.render()),
            deleteTask: async (index) => {
                await this.plugin.deleteTask(index);
                this.render();
            }
        };
    }

    private buildTaskKeyMap(): Map<string, DidaTask> {
        const map = new Map<string, DidaTask>();
        for (const task of this.plugin.settings.tasks || []) {
            if (!task) continue;
            const key = getDidaTaskTreeKey(task);
            if (key) map.set(key, task);
        }
        return map;
    }

    private async updateNativeTaskDueDatesBatch(tasks: DidaTask[]): Promise<void> {
        const taskView = this.plugin.getTaskViewSafely();
        if (taskView) {
            await taskView.updateNativeTaskDueDatesBatch(tasks);
            return;
        }
        if (this.plugin.nativeTaskSyncManager?.projectTasks) {
            const changes = (tasks || [])
                .filter((task) => !!task?.didaId)
                .map((task) => ({ task, title: false, schedule: true }));
            if (changes.length) await this.plugin.nativeTaskSyncManager.projectTasks(changes, false);
            return;
        }
        await updateNativeTaskScheduleLinesBatch(this.plugin, this.app, tasks);
    }

    /** 时间线任务条点击捕获：多选态或带 Ctrl/Cmd/Shift 时交给选择控制器，普通点击仍打开详情。 */
    private handleTimelineTaskClickCapture(event: MouseEvent): void {
        if (!(event.target instanceof Element)) return;
        const bar = event.target.closest<HTMLElement>(".dida-pt-bar[data-task-key]");
        if (!bar) return;
        if (this.contextMenu && event.button === 0) {
            event.preventDefault();
            event.stopPropagation();
            this.closeTaskContextMenu();
            return;
        }
        if (event.target.closest(".dida-pt-bar-handle")) return;
        const task = this.findLiveTaskByKey(bar.dataset.taskKey || "");
        if (!task) return;
        const modifier = event.ctrlKey || event.metaKey || event.shiftKey;
        if (!this.selection.isTaskSelectionActive() && !modifier) return;
        this.selection.handleTaskRowSelectionClick(event, task);
    }

    private openTaskContextMenu(task: DidaTask, barEl: HTMLElement, event: MouseEvent): void {
        this.closeTaskContextMenu();
        const menu = new TaskContextMenu(this.getMenuHost(), task, barEl, () => {
            if (this.contextMenu === menu) this.contextMenu = null;
        });
        this.contextMenu = menu;
        try {
            menu.openAt(event);
        } catch (error) {
            this.closeTaskContextMenu();
            throw error;
        }
    }

    private closeTaskContextMenu(): void {
        const menu = this.contextMenu;
        this.contextMenu = null;
        menu?.close();
    }

    private openTaskDetails(barEl: HTMLElement, task: DidaTask): void {
        if (this.taskDetailsPopup?.isAnchoredTo(barEl) && this.taskDetailsTask && getDidaTaskTreeKey(this.taskDetailsTask) === getDidaTaskTreeKey(task)) {
            this.closeTaskDetailsPopup();
            return;
        }
        const index = this.resolveIndex(task);
        if (index === -1) return;
        const currentTask = this.plugin.settings.tasks[index];
        if (!currentTask) return;

        this.closeTaskDetailsPopup();
        const popup = new TaskDetailsPopup(barEl, {
            onDismiss: () => {
                if (this.taskDetailsPopup === popup) {
                    this.taskDetailsPopup = null;
                    this.taskDetailsTask = null;
                    this.taskDetailsTab = "task-tab";
                    this.render();
                }
            }
        });
        this.taskDetailsPopup = popup;
        // AGENTS §4 #23：必须在 popup 创建之后再赋值 taskDetailsTask
        this.taskDetailsTask = currentTask;
        this.taskDetailsTab = "task-tab";
        this.mountTaskDetails(popup, barEl, currentTask, "task-tab");
        barEl.classList.add("is-details-open");
    }

    private closeTaskDetailsPopup(): void {
        const popup = this.taskDetailsPopup;
        this.taskDetailsPopup = null;
        this.taskDetailsTask = null;
        popup?.close();
        this.contentEl?.querySelectorAll(".dida-pt-bar.is-details-open").forEach(el => el.removeClass("is-details-open"));
    }

    private mountTaskDetails(popup: TaskDetailsPopup, barEl: HTMLElement, task: DidaTask, tab: string): void {
        const panel = new TaskDetailsPanel({
            app: this.app,
            plugin: this.plugin,
            task,
            container: popup.el,
            tab,
            onLayout: () => popup.reposition(),
            onTitleSaved: () => this.render(),
            onCheckItemsChanged: () => this.render(),
            onProjectChanged: () => this.render(),
            onPriorityChange: (target, priority) => {
                const targetIndex = this.resolveIndex(target);
                if (targetIndex !== -1) return this.setTaskPriority(targetIndex, priority);
            },
            onScheduleChange: (targetIndex, value) => this.updateTaskSchedule(targetIndex, value),
            onRequestClose: () => popup.close(),
            onMoreActions: (event) => {
                const liveTask = this.taskDetailsTask || task;
                const bar = this.findTaskBarElement(liveTask) || barEl;
                this.closeTaskDetailsPopup();
                this.openTaskContextMenu(liveTask, bar, event);
            }
        });
        popup.setFlushHandler(() => panel.flush());
        popup.reposition();
    }

    private syncDetailsAfterRender(): void {
        const popup = this.taskDetailsPopup;
        if (!popup) return;
        const current = this.taskDetailsTask;
        const row = this.findTaskBarElement(current);
        this.contentEl?.querySelectorAll(".dida-pt-bar.is-details-open").forEach(el => {
            if (!row || el !== row) el.removeClass("is-details-open");
        });
        if (!row || !row.isConnected) {
            if (!popup.isEditing()) this.closeTaskDetailsPopup();
            return;
        }
        row.classList.add("is-details-open");
        popup.retarget(row);
        popup.reposition();
    }

    private refreshOpenDetailsFromStore(delta: TaskStoreDelta): void {
        const popup = this.taskDetailsPopup;
        const current = this.taskDetailsTask;
        if (!popup || !current) return;
        const key = getDidaTaskTreeKey(current);
        if (!key || !delta.changedKeys?.has(key)) return;
        const liveIndex = this.resolveIndex(current);
        if (liveIndex === -1) {
            if (!popup.isEditing()) this.closeTaskDetailsPopup();
            return;
        }
        const liveTask = this.plugin.settings.tasks[liveIndex];
        if (!liveTask) return;
        this.taskDetailsTask = liveTask;
        const bar = this.findTaskBarElement(liveTask);
        if (!bar) {
            if (!popup.isEditing()) this.closeTaskDetailsPopup();
            return;
        }
        if (popup.isEditing()) {
            popup.retarget(bar);
            return;
        }
        popup.retarget(bar);
        const scrollTop = popup.el.scrollTop;
        popup.el.empty();
        this.mountTaskDetails(popup, bar, liveTask, this.taskDetailsTab);
        popup.el.scrollTop = scrollTop;
        popup.reposition();
    }

    private findTaskBarElement(task: DidaTask | null | undefined): HTMLElement | null {
        if (!task || !this.contentEl) return null;
        const bars = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".dida-pt-bar"));
        const key = getDidaTaskTreeKey(task);
        if (key) {
            const match = bars.find(el => el.getAttribute("data-task-key") === key);
            if (match) return match;
        }
        if (task.id) {
            const match = bars.find(el => el.dataset.taskKey === task.id || el.dataset.taskId === task.id);
            if (match) return match;
        }
        return null;
    }

    private subscribeTaskStore(): void {
        this.unsubscribeTaskStore();
        const store = (this.plugin as any)?.taskStore as TaskStore | undefined;
        if (!store || typeof store.subscribe !== "function") return;
        this.storeUnsubscribe = store.subscribe((delta) => this.handleTaskStoreDelta(delta));
    }

    private unsubscribeTaskStore(): void {
        if (this.storeUnsubscribe) {
            this.storeUnsubscribe();
            this.storeUnsubscribe = null;
        }
    }

    private handleTaskStoreDelta(delta: TaskStoreDelta): void {
        if (this.applyingStoreDelta || !this.isOpen || !this.contentEl) return;
        if (this.activeGesture) {
            this.deferredStoreRender = true;
            for (const key of delta.changedKeys || []) this.deferredStoreChangedKeys.add(key);
            return;
        }
        this.applyingStoreDelta = true;
        try {
            this.renderNow();
            this.refreshOpenDetailsFromStore(delta);
        } finally {
            this.applyingStoreDelta = false;
        }
    }
}

