import { App, Notice } from 'obsidian';
import DidaFocusPlugin from '../main';
import { formatMonthShort, formatWeekdayShort, resolveUiLocale } from '../i18n';
import { resolveTaskIndex } from '../taskIndex';
import { getDidaTaskTreeKey } from '../taskTree';
import { isTaskAbandoned } from '../taskStatus';
import { DidaTask, INBOX_PROJECT_NAME } from '../types';
import { debounce, setIconElement, setTextWithIcon, translateRepeatFlag } from '../utils';
import { AddTaskModal } from './AddTaskModal';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { TaskScheduleValue } from '../taskSchedule';
import { getCalendarDateKey } from '../calendarMonth';
import { CalendarTaskPaint, getCalendarTaskPaint } from '../calendarColor';
import { isPointTimeGridTask } from '../timeGrid';
import { TaskDetailsPanel, TaskDetailsPopup } from '../views/TaskDetailsPanel';
import { TaskContextMenu, TaskContextMenuHost, TaskContextMenuSelection } from '../views/TaskContextMenu';
import { PomodoroController } from '../views/PomodoroController';
import { duplicateTaskFromHost } from '../views/taskDuplicate';
import { openAddTaskModal } from './addTaskModalHost';
import { TaskStore, TaskStoreDelta, buildTaskSignature } from '../taskStore';
import { createTaskCheckbox, renderTaskTitleElement } from '../taskPresenter';
import { KeyedNodeEntry, reconcileKeyedChildren } from '../domReconciler';
import { getTaskCheckItemsProgress, getTaskParentLabel, getTaskPathLabel, isTaskAllDay } from '../taskViewModel';
import { updateTaskPriorityFromHost, updateTaskScheduleFromHost } from '../taskHostActions';
import { captureReorderRects, playReorderRects } from '../reorderAnimation';

export class TimelineViewModal {
    app: App;
    plugin: DidaFocusPlugin;
    currentDate: Date;
    selectedDate: Date;
    isCalendarExpanded: boolean;
    displayYear: number;
    displayMonth: number;
    windowElement: HTMLElement | null;
    overlayElement: HTMLElement | null;
    contentEl: HTMLElement | null;
    eventCleanupHandlers: (() => void)[];
    private taskDetailsPopup: TaskDetailsPopup | null = null;
    private taskDetailsTask: DidaTask | null = null;
    private taskDetailsTab = "task-tab";
    private contextMenu: TaskContextMenu | null = null;
    private pomodoro: PomodoroController;
    private timelineShellKey = "";
    private pendingScrollToToday = false;
    private storeUnsubscribe: (() => void) | null = null;
    private applyingStoreDelta = false;

    constructor(app: App, plugin: DidaFocusPlugin) {
        this.app = app;
        this.plugin = plugin;
        this.currentDate = new Date();
        this.selectedDate = new Date();
        this.isCalendarExpanded = false;
        this.displayYear = new Date().getFullYear();
        this.displayMonth = new Date().getMonth();
        this.windowElement = null;
        this.overlayElement = null;
        this.contentEl = null;
        this.eventCleanupHandlers = [];
        this.handleKeydown = this.handleKeydown.bind(this);
        const taskView = typeof (plugin as any).getTaskViewSafely === "function"
            ? plugin.getTaskViewSafely()
            : null;
        this.pomodoro = taskView?.pomodoro ?? new PomodoroController({
            app,
            plugin,
            t: (key, params) => plugin.t(key, params),
            getLanguage: () => plugin.getUiLanguage()
        });
    }

    open() {
        this.selectedDate = new Date();
        this.pendingScrollToToday = true;
        this.createCustomWindow();
        this.subscribeTaskStore();
        this.renderTimelineView();
        document.addEventListener("keydown", this.handleKeydown);
    }

    async close() {
        this.unsubscribeTaskStore();
        this.closeTaskContextMenu();
        if (this.taskDetailsPopup) {
            this.taskDetailsPopup.close();
            this.taskDetailsPopup = null;
        }
        this.taskDetailsTask = null;
        if (this.windowElement) {
            this.windowElement.remove();
            this.windowElement = null;
        }
        if (this.overlayElement) {
            this.overlayElement.remove();
            this.overlayElement = null;
        }
        this.contentEl = null;
        document.removeEventListener("keydown", this.handleKeydown);

        if (this.eventCleanupHandlers) {
            this.eventCleanupHandlers.forEach(h => h());
            this.eventCleanupHandlers = [];
        }
    }

    handleKeydown(e: KeyboardEvent) {
        if (e.key === "Escape" || e.key === "Esc") {
            if (this.contextMenu) return;
            this.close();
        }
    }

    createCustomWindow() {
        this.overlayElement = document.body.createDiv("dida-timeline-custom-window-overlay");
        this.overlayElement.onclick = () => this.close();

        this.windowElement = document.body.createDiv("dida-timeline-custom-window dida-agenda-window");
        const header = this.windowElement.createDiv("dida-timeline-custom-window-header");

        const title = header.createEl("h2", {
            cls: "dida-timeline-custom-window-title"
        });
        setTextWithIcon(title, this.plugin.t("timeline.title"), "calendar-check");

        const actions = header.createDiv("dida-agenda-header-actions");
        const todayBtn = actions.createEl("button", {
            cls: "dida-agenda-today-btn",
            text: this.plugin.t("timeline.today")
        });
        todayBtn.onclick = (e) => {
            e.stopPropagation();
            this.scrollToAgendaToday("smooth");
        };
        const closeBtn = actions.createEl("button", {
            cls: "dida-timeline-custom-window-close"
        });
        setIconElement(closeBtn, "x");
        closeBtn.onclick = () => this.close();

        this.contentEl = this.windowElement.createDiv("dida-timeline-custom-window-content");
        this.windowElement.onclick = (e) => e.stopPropagation();
    }

    private getTimelineShellKey(): string {
        return JSON.stringify([
            this.plugin.getUiLanguage(),
            !!this.windowElement
        ]);
    }

    /** 日程视图外壳（日期分组列表容器 + 悬浮按钮）只建一次，日期分组与任务行按 key 增量协调。 */
    renderTimelineView() {
        if (!this.contentEl) return;
        const container = this.contentEl;
        const shellKey = this.getTimelineShellKey();
        let agendaList = container.querySelector<HTMLElement>(".dida-agenda-list");
        let reorderSnapshot = null;
        if (this.timelineShellKey !== shellKey || !agendaList) {
            container.empty();
            const timelineContainer = container.createDiv("dida-timeline-container dida-agenda-container");
            agendaList = timelineContainer.createDiv("dida-agenda-list");
            this.renderFloatingActionButton(container);
            this.timelineShellKey = shellKey;
        } else {
            reorderSnapshot = captureReorderRects(container, ".dida-agenda-row", ["data-task-key"]);
        }
        this.renderAgendaList(agendaList);
        playReorderRects(container, reorderSnapshot);
        this.syncTimelineDetailsAfterRender();
        this.syncTaskActiveHighlight();
        if (this.contextMenu && !this.findTimelineRowElement(this.contextMenu.getTask())) {
            this.closeTaskContextMenu();
        }
        if (this.pendingScrollToToday) {
            this.pendingScrollToToday = false;
            this.scrollToAgendaToday("auto");
        }
    }

    private scrollToAgendaToday(behavior: ScrollBehavior = "smooth"): void {
        if (!this.contentEl) return;
        const todayKey = getCalendarDateKey(new Date());
        const target = this.contentEl.querySelector<HTMLElement>(
            `.dida-agenda-day[data-agenda-date-key="${todayKey}"]`
        );
        if (!target) return;
        const containerRect = this.contentEl.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const top = Math.max(0, this.contentEl.scrollTop + targetRect.top - containerRect.top - 8);
        try {
            this.contentEl.scrollTo({ top, behavior });
        } catch (e) {
            this.contentEl.scrollTop = top;
        }
    }

    private syncTimelineDetailsAfterRender(): void {
        const popup = this.taskDetailsPopup;
        if (!popup) return;
        const anchor = popup.getAnchorElement();
        if (!anchor.isConnected) {
            popup.close();
            return;
        }
        popup.reposition();
    }

    /** 详情浮层指向的任务行加深卡片底色并描边。 */
    private syncTaskActiveHighlight(): void {
        if (!this.contentEl) return;
        const detailsTask = this.taskDetailsTask;
        const menuTask = this.contextMenu?.getTask() || null;
        const matches = (el: HTMLElement, task: DidaTask | null): boolean => {
            if (!task) return false;
            const key = getDidaTaskTreeKey(task);
            if (key && el.getAttribute("data-task-key") === key) return true;
            const id = task.id || "";
            return !!id && el.getAttribute("data-task-id") === id;
        };
        this.contentEl.querySelectorAll<HTMLElement>(".dida-agenda-row").forEach((el) => {
            el.classList.toggle("is-task-active", matches(el, detailsTask) || matches(el, menuTask));
        });
    }

    getTasksForDate(date: Date): DidaTask[] {
        const tasks = this.plugin.settings.tasks || [];
        const target = new Date(date);
        target.setHours(0, 0, 0, 0);

        // 日程视图按设计始终显示已完成任务，不受“在日历中显示已完成任务”开关影响；
        // 该开关只作用于日历（日/周/月/年）和时间段视图。
        return tasks.filter(t => {
            if (isTaskAbandoned(t)) return false;
            const startValue = t.startDate || t.dueDate;
            const dueValue = t.dueDate || t.startDate;
            if (!startValue || !dueValue) return false;
            const start = new Date(startValue);
            const due = new Date(dueValue);
            if (Number.isNaN(start.getTime()) || Number.isNaN(due.getTime())) return false;
            start.setHours(0, 0, 0, 0);
            due.setHours(0, 0, 0, 0);
            const from = Math.min(start.getTime(), due.getTime());
            const to = Math.max(start.getTime(), due.getTime());
            // 跨天时间段在区间内的每一天都出现。
            return target.getTime() >= from && target.getTime() <= to;
        });
    }

    isAllDayTask(task: DidaTask): boolean {
        return isTaskAllDay(task);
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

    private buildKeyedSection(
        existing: Map<string, HTMLElement>,
        kind: string,
        key: string,
        sectionClass: string,
        listClass: string
    ): { section: HTMLElement; list: HTMLElement } {
        const composite = `${kind}::${key}`;
        let section = existing.get(composite);
        const isNew = !section;
        if (!section) {
            section = document.createElement("div");
            existing.set(composite, section);
        }
        section.className = sectionClass;
        let list = isNew ? null : section.querySelector<HTMLElement>(`.${listClass}`);
        if (!list) list = section.createDiv(listClass);
        return { section, list };
    }

    private collectAgendaDays(): { date: Date; key: string; tasks: DidaTask[] }[] {
        const days = new Map<string, { date: Date; key: string; tasks: DidaTask[] }>();
        const ensureDay = (date: Date) => {
            const dayStart = new Date(date);
            dayStart.setHours(0, 0, 0, 0);
            const key = getCalendarDateKey(dayStart);
            let entry = days.get(key);
            if (!entry) {
                entry = { date: dayStart, key, tasks: [] };
                days.set(key, entry);
            }
            return entry;
        };
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        ensureDay(today);

        const tasks = this.plugin.settings.tasks || [];
        tasks.forEach(task => {
            if (isTaskAbandoned(task)) return;
            const startValue = task.startDate || task.dueDate;
            const dueValue = task.dueDate || task.startDate;
            if (!startValue || !dueValue) return;
            const start = new Date(startValue);
            const due = new Date(dueValue);
            if (Number.isNaN(start.getTime()) || Number.isNaN(due.getTime())) return;
            start.setHours(0, 0, 0, 0);
            due.setHours(0, 0, 0, 0);
            const from = Math.min(start.getTime(), due.getTime());
            const to = Math.max(start.getTime(), due.getTime());
            const cursor = new Date(from);
            cursor.setHours(0, 0, 0, 0);
            let guard = 0;
            while (cursor.getTime() <= to && guard < 3660) {
                ensureDay(cursor).tasks.push(task);
                cursor.setDate(cursor.getDate() + 1);
                guard++;
            }
        });

        return Array.from(days.values()).sort((a, b) => a.date.getTime() - b.date.getTime());
    }

    private sortAgendaTasks(tasks: DidaTask[], date: Date): DidaTask[] {
        return tasks.slice().sort((a, b) => {
            const aAllDay = this.isAllDayTask(a);
            const bAllDay = this.isAllDayTask(b);
            if (aAllDay !== bAllDay) return aAllDay ? -1 : 1;
            if (!aAllDay) {
                const aTime = this.getAgendaTaskTimeInfo(a, date).sortMs;
                const bTime = this.getAgendaTaskTimeInfo(b, date).sortMs;
                if (aTime !== bTime) return aTime - bTime;
            }
            return 0;
        });
    }

    private getAgendaTaskTimeInfo(task: DidaTask, date: Date): {
        allDay: boolean;
        point: boolean;
        railLabel: string;
        rangeLabel: string;
        sortMs: number;
    } {
        const language = this.plugin.getUiLanguage();
        const locale = resolveUiLocale(language);
        const allDayLabel = this.plugin.t("schedule.allDay");
        const dayStart = new Date(date);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(dayStart);
        dayEnd.setDate(dayEnd.getDate() + 1);
        if (this.isAllDayTask(task)) {
            return { allDay: true, point: false, railLabel: allDayLabel, rangeLabel: allDayLabel, sortMs: dayStart.getTime() };
        }

        const rawStart = task.startDate ? new Date(task.startDate) : null;
        const rawDue = task.dueDate ? new Date(task.dueDate) : null;
        const validStart = rawStart && !Number.isNaN(rawStart.getTime()) ? rawStart : null;
        const validDue = rawDue && !Number.isNaN(rawDue.getTime()) ? rawDue : null;
        const refDue = validDue || validStart;
        if (!refDue) {
            return { allDay: true, point: false, railLabel: allDayLabel, rangeLabel: allDayLabel, sortMs: dayStart.getTime() };
        }
        const formatClock = (value: Date, endOfDay = false) => {
            if (endOfDay) return "24:00";
            return value.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
        };
        const isRange = !!validStart && !!validDue && validStart.getTime() < validDue.getTime();
        if (!isRange) {
            const label = formatClock(refDue);
            return { allDay: false, point: true, railLabel: label, rangeLabel: label, sortMs: refDue.getTime() };
        }

        const clippedStartMs = Math.max(validStart!.getTime(), dayStart.getTime());
        const clippedEndMs = Math.min(validDue!.getTime(), dayEnd.getTime());
        if (clippedEndMs <= clippedStartMs) {
            const label = formatClock(refDue);
            return { allDay: false, point: true, railLabel: label, rangeLabel: label, sortMs: refDue.getTime() };
        }
        const startLabel = formatClock(new Date(clippedStartMs));
        const endIsDayEnd = clippedEndMs >= dayEnd.getTime();
        const endLabel = formatClock(new Date(clippedEndMs), endIsDayEnd);
        return {
            allDay: false,
            point: false,
            railLabel: startLabel,
            rangeLabel: `${startLabel}–${endLabel}`,
            sortMs: clippedStartMs
        };
    }

    private getAgendaTaskPaint(task: DidaTask): CalendarTaskPaint {
        try {
            const pluginAny = this.plugin as any;
            const taskView = typeof pluginAny.getTaskViewSafely === "function"
                ? pluginAny.getTaskViewSafely()
                : null;
            if (taskView && typeof taskView.getTaskPaint === "function") {
                return taskView.getTaskPaint(task);
            }
        } catch (e) { }
        const settings: any = this.plugin.settings || {};
        const pluginAny = this.plugin as any;
        return getCalendarTaskPaint(task, settings.calendarColorMode, {
            catalog: settings.tagCatalog || [],
            getProjectColor: (item) => {
                try {
                    const info = typeof pluginAny.resolveTaskProjectInfo === "function"
                        ? pluginAny.resolveTaskProjectInfo(item as DidaTask)
                        : null;
                    return typeof pluginAny.getProjectColor === "function"
                        ? pluginAny.getProjectColor(info?.id, info?.name)
                        : null;
                } catch (e) {
                    return null;
                }
            }
        });
    }

    private renderAgendaList(list: HTMLElement): void {
        const existing = this.collectKeyedChildren(list);
        const entries: KeyedNodeEntry[] = [];
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayKey = getCalendarDateKey(today);
        const language = this.plugin.getUiLanguage();
        this.collectAgendaDays().forEach((day) => {
            const composite = `day::${day.key}`;
            let dayEl = existing.get(composite);
            if (!dayEl) {
                dayEl = document.createElement("div");
                existing.set(composite, dayEl);
            }
            this.renderAgendaDay(dayEl, day, today, todayKey, language);
            entries.push({ key: day.key, kind: "day", element: dayEl });
        });
        reconcileKeyedChildren(list, entries);
    }

    private renderAgendaDay(
        dayEl: HTMLElement,
        day: { date: Date; key: string; tasks: DidaTask[] },
        today: Date,
        todayKey: string,
        language: ReturnType<DidaFocusPlugin["getUiLanguage"]>
    ): void {
        dayEl.className = "dida-agenda-day";
        dayEl.setAttribute("data-agenda-date-key", day.key);
        dayEl.classList.toggle("is-today", day.key === todayKey);

        let header = dayEl.querySelector<HTMLElement>(".dida-agenda-day-header");
        if (!header) header = dayEl.createDiv("dida-agenda-day-header");
        header.empty();
        header.createEl("span", {
            cls: "dida-agenda-day-number",
            text: String(day.date.getDate())
        });
        header.createEl("span", {
            cls: "dida-agenda-day-weekday",
            text: formatWeekdayShort(day.date, language)
        });
        if (day.date.getFullYear() !== today.getFullYear() || day.date.getMonth() !== today.getMonth()) {
            const monthText = formatMonthShort(day.date.getMonth(), language);
            header.createEl("span", {
                cls: "dida-agenda-day-month",
                text: day.date.getFullYear() !== today.getFullYear()
                    ? `${day.date.getFullYear()} ${monthText}`
                    : monthText
            });
        }

        let body = dayEl.querySelector<HTMLElement>(".dida-agenda-day-body");
        if (!body) body = dayEl.createDiv("dida-agenda-day-body");
        let tasksEl = body.querySelector<HTMLElement>(".dida-agenda-day-tasks");
        if (!tasksEl) tasksEl = body.createDiv("dida-agenda-day-tasks");

        const sorted = this.sortAgendaTasks(day.tasks, day.date);
        if (sorted.length === 0) {
            this.renderAgendaEmpty(tasksEl);
            return;
        }
        this.renderAgendaRows(tasksEl, sorted, day.date);
    }

    private renderAgendaEmpty(container: HTMLElement): void {
        const existing = this.collectKeyedChildren(container);
        let emptyEl = existing.get("agenda-empty::state");
        if (!emptyEl) {
            emptyEl = document.createElement("div");
            existing.set("agenda-empty::state", emptyEl);
        }
        emptyEl.className = "dida-agenda-empty-state";
        emptyEl.empty();
        emptyEl.createEl("p", { text: this.plugin.t("timeline.noTasksToday") });
        reconcileKeyedChildren(container, [{ key: "state", kind: "agenda-empty", element: emptyEl }]);
    }

    private buildAgendaRowSignature(task: DidaTask, date: Date): string {
        const dateKey = getCalendarDateKey(date);
        const pathLabel = getTaskPathLabel(task, this.plugin.settings.tasks || [], this.plugin.t("common.untitledTask"));
        const parentLabel = getTaskParentLabel(task, this.plugin.settings.tasks || [], this.plugin.t("common.untitledTask"));
        const paint = this.getAgendaTaskPaint(task);
        return JSON.stringify([
            buildTaskSignature(task),
            dateKey,
            pathLabel,
            parentLabel,
            this.plugin.getUiLanguage(),
            paint.background,
            paint.text,
            paint.darkBackground,
            paint.darkText,
            paint.swatch
        ]);
    }

    private renderAgendaRows(container: HTMLElement, tasks: DidaTask[], date: Date): void {
        const existing = this.collectKeyedChildren(container);
        const entries: KeyedNodeEntry[] = [];
        tasks.forEach((task) => {
            const taskKey = getDidaTaskTreeKey(task) || task.id;
            const composite = `row::${taskKey}`;
            let item = existing.get(composite);
            if (!item) {
                item = document.createElement("div");
                existing.set(composite, item);
            }
            const signature = this.buildAgendaRowSignature(task, date);
            if (item.getAttribute("data-render-signature") !== signature) {
                this.renderAgendaTaskRow(item, task, date);
                item.setAttribute("data-render-signature", signature);
            }
            entries.push({ key: taskKey, kind: "row", element: item });
        });
        reconcileKeyedChildren(container, entries);
    }

    private renderAgendaTaskRow(item: HTMLElement, task: DidaTask, date: Date): void {
        const timeInfo = this.getAgendaTaskTimeInfo(task, date);
        const paint = this.getAgendaTaskPaint(task);
        const completed = task.status === 2;
        item.className = completed
            ? "dida-timeline-task-item dida-agenda-row is-completed"
            : "dida-timeline-task-item dida-agenda-row";
        item.empty();
        item.setAttribute("data-task-id", task.id);
        item.setAttribute("data-task-key", getDidaTaskTreeKey(task) || task.id);
        item.style.setProperty("--dida-agenda-card-bg", paint.background);
        item.style.setProperty("--dida-agenda-card-text", paint.text);
        item.style.setProperty("--dida-agenda-card-dark-bg", paint.darkBackground);
        item.style.setProperty("--dida-agenda-card-dark-text", paint.darkText);

        const timeCol = item.createDiv("dida-agenda-time");
        timeCol.textContent = timeInfo.railLabel;

        const railCell = item.createDiv("dida-agenda-rail");
        const cb = createTaskCheckbox(task, {
            onChange: debounce(async (_checked, checkbox) => {
                const idx = this.findTimelineTaskIndex(task);
                if (idx !== -1) {
                    const pending = this.plugin.toggleTask(idx);
                    item.classList.toggle("is-completed", checkbox.checked);
                    await pending;
                }
            }, 200)
        });
        railCell.appendChild(cb);

        const card = item.createDiv("dida-agenda-card");
        if (paint.swatch) {
            card.addClass("has-accent");
            card.style.setProperty("--dida-agenda-card-accent", paint.swatch);
        }
        card.onclick = () => {
            this.toggleTimelineTaskDetails(item, task);
        };

        const timeEl = card.createDiv("dida-agenda-card-time");
        timeEl.textContent = timeInfo.rangeLabel;

        const pathLabel = getTaskPathLabel(task, this.plugin.settings.tasks || [], this.plugin.t("common.untitledTask"));
        renderTaskTitleElement(card, task, {
            completedClass: "dida-agenda-card-title",
            titleClass: "dida-agenda-card-title",
            clickable: true,
            fallbackTitle: this.plugin.t("common.untitledTask"),
            ariaLabel: pathLabel
        });

        const parentLabel = getTaskParentLabel(task, this.plugin.settings.tasks || [], this.plugin.t("common.untitledTask"));
        if (parentLabel) {
            card.createEl("span", {
                cls: "dida-agenda-parent-label",
                text: `↳ ${parentLabel}`
            });
        }

        let metaRow: HTMLElement | null = null;
        const ensureMetaRow = (): HTMLElement => {
            if (!metaRow) metaRow = card.createDiv("dida-agenda-card-meta");
            return metaRow;
        };

        if (task.repeatFlag && task.repeatFlag.trim() !== "") {
            const repeatText = translateRepeatFlag(task.repeatFlag, this.plugin.getUiLanguage());
            if (repeatText) {
                const rDiv = document.createElement("div");
                rDiv.className = "dida-task-repeat-rule";
                setTextWithIcon(rDiv, repeatText.label, repeatText.icon, { textFirst: true });
                rDiv.addClass("dida-repeat-inline-meta");
                ensureMetaRow().appendChild(rDiv);
            }
        }

        const progress = getTaskCheckItemsProgress(task);
        if (progress.total > 0) {
            const subSpan = ensureMetaRow().createEl("span", { cls: "dida-subtask-count" });
            setTextWithIcon(subSpan, `${progress.done}/${progress.total}`, "list-todo");
            subSpan.addClass("dida-task-count-base", "dida-task-count-sub");
            subSpan.setAttribute("aria-label", this.plugin.t("timeline.checkItemsHint"));
            subSpan.onclick = (e) => {
                e.stopPropagation();
                this.toggleTimelineTaskDetails(item, task, "check-items-tab");
            };
        }

        if (task.didaId) {
            const allTasks = this.plugin.settings.tasks || [];
            const childTasks = allTasks.filter(t => t.parentId === task.didaId && !isTaskAbandoned(t));
            if (childTasks.length > 0) {
                const completedChilds = childTasks.filter(t => t.status === 2).length;
                const childSpan = ensureMetaRow().createEl("span", { cls: "dida-child-task-count" });
                childSpan.addClass("dida-task-count-base", "dida-task-count-child", "dida-child-task-count-static");
                childSpan.empty();
                const branchIcon = childSpan.createSpan({ cls: "dida-child-task-count-icon" });
                setIconElement(branchIcon, "git-branch");
                childSpan.createSpan({
                    cls: "dida-child-task-count-label",
                    text: `${completedChilds}/${childTasks.length}`
                });
                childSpan.setAttribute("aria-label", this.plugin.t("timeline.subtaskCount"));
            }
        }

        const delBtn = card.createEl("button", { cls: "dida-task-delete dida-agenda-delete" });
        setIconElement(delBtn, "x");
        delBtn.onclick = (e) => {
            e.stopPropagation();
            e.preventDefault();
            new DeleteConfirmModal(this.windowElement, {
                message: this.plugin.t("timeline.deleteConfirm", { title: task.title }),
                cancelLabel: this.plugin.t("common.cancel"),
                confirmLabel: this.plugin.t("common.delete"),
                anchorRect: delBtn.getBoundingClientRect(),
                onConfirm: async () => {
                    const idx = this.findTimelineTaskIndex(task);
                    if (idx === -1) return;
                    await this.plugin.deleteTask(idx);
                    this.renderTimelineView();
                }
            }).open();
        };
    }

    private findTimelineTaskIndex(task: DidaTask): number {
        return resolveTaskIndex(this.plugin.settings.tasks, task, (task as any).originalIndex);
    }

    renderFloatingActionButton(container: HTMLElement) {
        const fab = container.createDiv("dida-timeline-fab");
        setIconElement(fab, "plus");
        fab.onclick = () => {
            this.showAddTaskModal(fab);
        };
    }

    showAddTaskModal(triggerElement: HTMLElement | null = null) {
        const projects = this.plugin.getAvailableProjectConfigs().map(project => ({ id: project.id, name: project.name }));
        new AddTaskModal(this.app, (title, project, schedule, extras) => {
            const pending = this.plugin.addTask(
                title,
                project.name,
                project.id,
                true,
                null,
                schedule,
                extras?.priority || 0,
                extras?.tags || []
            );
            // addTask 在首个 await 前同步加入任务；先绘制最近事项视图并关窗，保存与远端创建继续后台执行
            this.renderTimelineView();
            void pending.catch((error: any) => {
                new Notice(error?.message || this.plugin.t("taskView.addTaskFailed"));
            });
        }, {
            plugin: this.plugin,
            projects: projects.length > 0 ? projects : [{ id: "inbox", name: INBOX_PROJECT_NAME }],
            defaultProjectId: "inbox",
            defaultDate: this.selectedDate,
            triggerElement,
            scopeElement: this.windowElement
        }).open();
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
        if (this.applyingStoreDelta || !this.contentEl) return;
        this.applyingStoreDelta = true;
        try {
            this.renderTimelineView();
            this.refreshOpenDetailsFromStore(delta);
        } finally {
            this.applyingStoreDelta = false;
        }
    }

    private refreshOpenDetailsFromStore(delta: TaskStoreDelta): void {
        const popup = this.taskDetailsPopup;
        const current = this.taskDetailsTask;
        if (!popup || !current) return;
        const key = getDidaTaskTreeKey(current);
        if (!key || !delta.changedKeys.has(key)) return;
        const liveIndex = this.findTimelineTaskIndex(current);
        if (liveIndex === -1) return;
        const liveTask = this.plugin.settings.tasks[liveIndex];
        if (!liveTask) return;
        this.taskDetailsTask = liveTask;
        const row = this.findTimelineRowElement(liveTask);
        if (!row) {
            if (!popup.isEditing()) popup.close();
            return;
        }
        if (popup.isEditing()) {
            popup.retarget(row);
            return;
        }
        popup.retarget(row);
        const scrollTop = popup.el.scrollTop;
        popup.el.empty();
        this.mountTimelineTaskDetails(popup, row, liveTask, this.taskDetailsTab);
        popup.el.scrollTop = scrollTop;
        popup.reposition();
    }

    private findTimelineRowElement(task: DidaTask | null | undefined): HTMLElement | null {
        if (!task || !this.contentEl) return null;
        const key = getDidaTaskTreeKey(task);
        const rows = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".dida-timeline-task-item"));
        if (key) {
            const match = rows.find(el => el.getAttribute("data-task-key") === key);
            if (match) return match;
        }
        if (task.id) {
            const match = rows.find(el => el.getAttribute("data-task-id") === task.id);
            if (match) return match;
        }
        return null;
    }

    private mountTimelineTaskDetails(popup: TaskDetailsPopup, item: HTMLElement, task: DidaTask, tab: string): void {
        const panel = new TaskDetailsPanel({
            app: this.app,
            plugin: this.plugin,
            task,
            container: popup.el,
            tab,
            onLayout: () => popup.reposition(),
            onPriorityChange: (target, priority) => this.setTimelineTaskPriority(target, priority),
            onScheduleChange: (index, value) => this.updateTimelineTaskSchedule(index, value),
            onRequestClose: () => popup.close(),
            onMoreActions: (event) => {
                const liveTask = this.taskDetailsTask || task;
                const row = this.findTimelineRowElement(liveTask) || item;
                popup.close();
                if (liveTask && row) this.openTaskContextMenu(liveTask, row, event);
            }
        });
        popup.setFlushHandler(() => panel.flush());
        popup.reposition();
    }

    private openTaskContextMenu(task: DidaTask, item: HTMLElement, event: MouseEvent): void {
        this.closeTaskContextMenu();
        const menu = new TaskContextMenu(this.getMenuHost(), task, item, () => {
            if (this.contextMenu === menu) this.contextMenu = null;
            this.syncTaskActiveHighlight();
        });
        this.contextMenu = menu;
        this.syncTaskActiveHighlight();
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
        this.syncTaskActiveHighlight();
    }

    private getMenuHost(): TaskContextMenuHost {
        const containerEl = this.contentEl || this.windowElement || document.body;
        const selection: TaskContextMenuSelection = {
            isTaskSelectionActive: () => false,
            getSelectedTasksInRowOrder: () => [],
            applyScheduleToSelectedTasks: () => { },
            applyPriorityToSelectedTasks: () => { },
            moveSelectedTasksToProject: () => { },
            setSelectedTasksSchedule: () => { },
            deleteSelectedTasks: () => null,
            toggleSelectedTasksCompletion: () => { },
            exitTaskSelection: () => { }
        };
        return {
            app: this.app,
            plugin: this.plugin,
            containerEl,
            pomodoro: this.pomodoro,
            selection,
            renderTaskList: () => this.renderTimelineView(),
            resolveTaskOriginalIndex: (task) => this.findTimelineTaskIndex(task as DidaTask),
            findTaskRowElement: (task) => this.findTimelineRowElement(task),
            updateTaskSchedule: (index, value) => this.updateTimelineTaskSchedule(index, value),
            setTaskPriority: (index, priority) => this.updateTimelineTaskPriority(index, priority),
            showAddTaskModal: (projectName, projectId, target, defaultDate, options) => {
                openAddTaskModal({
                    app: this.app,
                    plugin: this.plugin,
                    containerEl,
                    t: (key, params) => this.plugin.t(key, params),
                    refresh: () => this.renderTimelineView(),
                    projectName,
                    projectId,
                    target,
                    defaultDate: defaultDate ?? null,
                    heading: options?.heading,
                    onCreated: options?.onCreated
                });
            },
            duplicateTaskFromMenu: (index) => duplicateTaskFromHost(this.plugin, index, () => this.renderTimelineView()),
            deleteTask: async (index) => {
                await this.plugin.deleteTask(index);
                this.renderTimelineView();
            }
        };
    }

    private async updateTimelineTaskPriority(index: number, priority: number): Promise<void> {
        const task = this.plugin.settings.tasks?.[index];
        if (!task) return;
        const pending = updateTaskPriorityFromHost(this.plugin, index, priority);
        this.renderTimelineView();
        await pending;
    }

    toggleTimelineTaskDetails(item: HTMLElement, task: DidaTask, tab: string = "task-tab") {
        if (this.taskDetailsPopup?.isAnchoredTo(item)) {
            this.taskDetailsPopup.close();
            return;
        }
        const taskIndex = this.findTimelineTaskIndex(task);
        const currentTask = taskIndex !== -1 ? this.plugin.settings.tasks[taskIndex] : null;
        if (!currentTask) return;

        this.taskDetailsPopup?.close();
        const popup = new TaskDetailsPopup(item, {
            onDismiss: () => {
                if (this.taskDetailsPopup === popup) {
                    this.taskDetailsPopup = null;
                    this.taskDetailsTask = null;
                    this.taskDetailsTab = "task-tab";
                }
                this.syncTaskActiveHighlight();
            }
        });
        this.taskDetailsPopup = popup;
        this.taskDetailsTask = currentTask;
        this.taskDetailsTab = tab;
        this.mountTimelineTaskDetails(popup, item, currentTask, tab);
        this.syncTaskActiveHighlight();
    }

    private async setTimelineTaskPriority(task: DidaTask, priority: number) {
        const index = this.plugin.settings.tasks.findIndex(t => t.didaId === task.didaId || t.id === task.id);
        if (index === -1) return;
        await updateTaskPriorityFromHost(this.plugin, index, priority);
    }

    async updateTimelineTaskSchedule(index: number, value: TaskScheduleValue | null) {
        const taskView = this.plugin.getTaskViewSafely();
        if (taskView) {
            await taskView.updateTaskSchedule(index, value);
            return;
        }
        await updateTaskScheduleFromHost(this.plugin, index, value);
    }
}
