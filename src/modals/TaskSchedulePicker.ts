import { App, Platform, setTooltip } from "obsidian";
import DidaFocusPlugin from "../main";
import { setIconElement, translateRepeatFlag, attachBackdropDismiss } from "../utils";
import { getVisibleViewport } from "../viewport";
import { LAYER_Z, LayerHandle, layerManagerFor, TogglePopupController } from "../layerManager";
import { formatMonthDay, formatWeekdayShort, MessageKey, MessageParams, ResolvedLanguage, translateDefault, weekdayDate } from "../i18n";
import { renderScheduleCalendar } from "./ScheduleCalendar";
import {
    clearTaskSchedule,
    createTaskScheduleState,
    findNearestScheduleTimeOption,
    getScheduleTimeOptions,
    setTaskScheduleAllDay,
    setTaskScheduleEndDate,
    setTaskScheduleEndMinutes,
    setTaskScheduleMode,
    setTaskScheduleSingleDate,
    setTaskScheduleStartDate,
    setTaskScheduleStartMinutes,
    TaskScheduleMode,
    TaskScheduleState,
    TaskScheduleStateOptions,
    TaskScheduleValue,
    taskScheduleStateToValue
} from "../taskSchedule";
import { CompactRepeatSettings } from "./CompactRepeatSettings";
import { getTimeGridDay } from "../timeGrid";
import { createTaskReminder, describeReminder, filterTaskRemindersForSchedule, getReminderPresetOptions, normalizeTaskReminders, parseReminderTriggerInfo } from "../taskReminders";
import type { ReminderPreset } from "../taskReminders";
import type { TaskReminder } from "../taskReminders";

export interface TaskSchedulePickerOptions extends TaskScheduleStateOptions {
    dateOnly?: boolean;
    plugin?: DidaFocusPlugin | null;
    /** 允许以「未设置日期」状态打开（目前用于日期筛选为「不限」时的新建任务弹窗）。 */
    allowUnscheduled?: boolean;
    /** 显示「提醒」行（需要宿主支持把 reminders 写回任务）。 */
    showReminders?: boolean;
    /** 任务已有的提醒，用于回填提醒行。 */
    reminders?: TaskReminder[];
}

export interface TaskScheduleActions {
    primaryLabel: string;
    onSubmit: (value: TaskScheduleValue) => void | boolean | Promise<void | boolean>;
    /** 取消：由调用方决定关闭弹窗还是返回上一级菜单。 */
    onCancel: () => void;
    /** 点「清除」直接按提交处理（清空即生效），不再需要再点主按钮。新建任务等「清除只改表单」的宿主不要传。 */
    clearSubmits?: boolean;
}

type PickerPopoverKind = "calendar" | "time" | "reminder";

export class ScopedPopup {
    static activePopup: ScopedPopup | null = null;
    private static toggleController = new TogglePopupController();
    triggerElement: HTMLElement | null;
    scopeElement: HTMLElement | null;
    overlay: HTMLElement | null = null;
    container: HTMLElement | null = null;
    layer: LayerHandle | null = null;
    extraClass: string;
    withOverlay: boolean;
    onClose: (() => void) | null;
    disposers: Array<() => void> = [];

    constructor(triggerElement: HTMLElement | null, scopeElement: HTMLElement | null = null, extraClass: string = "", withOverlay: boolean = false, onClose: (() => void) | null = null) {
        this.triggerElement = triggerElement;
        this.scopeElement = scopeElement;
        this.extraClass = extraClass;
        this.withOverlay = withOverlay;
        this.onClose = onClose;
    }

    /** 关闭弹层前要清理的宿主资源（例如挂在 body 上的日期 / 时间浮层）。 */
    addDisposer(dispose: () => void): void {
        this.disposers.push(dispose);
    }

    private toggleKey() {
        return this.triggerElement || this;
    }

    open(render: (container: HTMLElement) => void): void {
        const key = this.toggleKey();
        if (!ScopedPopup.toggleController.shouldOpen(key)) return;
        ScopedPopup.activePopup = this;
        const doc = this.triggerElement?.ownerDocument || this.scopeElement?.ownerDocument || document;
        if (this.withOverlay) this.overlay = doc.body.createDiv("dida-calendar-overlay dida-schedule-popup-layer");
        this.container = doc.body.createDiv(`dida-calendar-popup dida-schedule-popup-layer ${this.extraClass}`.trim());
        try {
            render(this.container);
            this.position();
            // 与右键菜单遮罩同一套「点按关闭」行为（见 attachBackdropDismiss）。
            if (this.overlay) attachBackdropDismiss(this.overlay, () => this.close());
            this.container.onclick = event => event.stopPropagation();
            // 整层（遮罩 + 容器）登记到浮层管理器：外部点按 / Esc / 滚动 / 缩放 /
            // 窗口失焦 / 页面隐藏都由管理器统一派发；内部嵌套的日期/时间浮层、
            // 重复设置面板是更高层，点在它们里面不会误关本层。
            this.layer = layerManagerFor(doc).open({
                kind: "picker",
                name: "schedule-picker",
                zIndex: LAYER_Z.picker,
                elements: () => [this.container, this.overlay],
                anchors: () => [this.triggerElement],
                outsidePointer: "dismiss",
                escape: "dismiss",
                scroll: () => this.position(),
                resize: () => this.position(),
                closeOnWindowBlur: true,
                closeOnVisibilityHidden: true,
                onDismiss: (reason) => {
                    if (reason === "outside") ScopedPopup.toggleController.markDismissed(key);
                    this.close();
                }
            });
            ScopedPopup.toggleController.setActive(key, () => this.close());
        } catch (error) {
            this.close();
            throw error;
        }
    }

    private getScopeRect(): DOMRect {
        const explicit = this.scopeElement;
        const inferred = this.triggerElement?.closest(".workspace-leaf-content, .dida-timeline-custom-window, .modal") as HTMLElement | null;
        const win = (explicit || inferred)?.ownerDocument?.defaultView || window;
        return (explicit || inferred)?.getBoundingClientRect() || new DOMRect(0, 0, win.innerWidth, win.innerHeight);
    }

    position(): void {
        if (!this.container) return;
        // 触发元素被列表重建 / 多选操作条移除后 getBoundingClientRect 全为 0，
        // 会把浮层甩到宿主左上角；已经定位过的浮层保持原地不动。
        if (this.triggerElement && !this.triggerElement.isConnected && this.container.style.left) return;
        const scope = this.getScopeRect();
        const doc = this.container.ownerDocument || document;
        const win = doc.defaultView || window;
        const vp = getVisibleViewport(doc, win);
        const visibleLeft = Math.max(scope.left, vp.left);
        const visibleTop = Math.max(scope.top, vp.top);
        const visibleRight = Math.min(scope.right, vp.right);
        const visibleBottom = Math.min(scope.bottom, vp.bottom);
        const hasVisibleRect = visibleRight > visibleLeft && visibleBottom > visibleTop;
        const areaLeft = hasVisibleRect ? visibleLeft : vp.left;
        const areaTop = hasVisibleRect ? visibleTop : vp.top;
        const areaRight = hasVisibleRect ? visibleRight : vp.right;
        const areaBottom = hasVisibleRect ? visibleBottom : vp.bottom;
        const areaWidth = Math.max(0, areaRight - areaLeft);
        const areaHeight = Math.max(0, areaBottom - areaTop);
        this.container.setCssStyles({
            maxWidth: `${Math.max(160, areaWidth - 16)}px`,
            maxHeight: `${Math.max(120, areaHeight - 16)}px`
        });
        if (this.overlay) {
            this.overlay.setCssStyles({
                top: `${scope.top}px`,
                left: `${scope.left}px`,
                width: `${scope.width}px`,
                height: `${scope.height}px`
            });
        }

        const popup = this.container.getBoundingClientRect();
        const margin = 8;
        let left = areaLeft + Math.max(margin, (areaWidth - popup.width) / 2);
        let top = areaTop + Math.max(margin, (areaHeight - popup.height) / 2);
        if (this.triggerElement) {
            const trigger = this.triggerElement.getBoundingClientRect();
            left = trigger.right - popup.width;
            top = trigger.bottom + 6;
            if (top + popup.height > areaBottom - margin) top = trigger.top - popup.height - 6;
        }
        left = Math.max(areaLeft + margin, Math.min(left, areaRight - popup.width - margin));
        top = Math.max(areaTop + margin, Math.min(top, areaBottom - popup.height - margin));
        this.container.setCssStyles({ left: `${left}px`, top: `${top}px` });
    }

    close(): void {
        const wasOpen = !!(this.container || this.overlay || this.layer);
        if (this.layer) {
            this.layer.dispose();
            this.layer = null;
        }
        const disposers = this.disposers;
        this.disposers = [];
        disposers.forEach(dispose => dispose());
        this.overlay?.remove();
        this.container?.remove();
        this.overlay = null;
        this.container = null;
        if (ScopedPopup.activePopup === this) ScopedPopup.activePopup = null;
        ScopedPopup.toggleController.clearActive(this.toggleKey());
        if (wasOpen) this.onClose?.();
    }
}

export class TaskSchedulePicker {
    app: App;
    plugin: DidaFocusPlugin | null;
    state: TaskScheduleState;
    dateOnly: boolean;
    root: HTMLElement | null = null;
    calendar: HTMLElement | null = null;
    dateModeButton: HTMLButtonElement | null = null;
    rangeModeButton: HTMLButtonElement | null = null;
    /** 时间段模式的两行：开始 / 结束，下面跟「全天」开关。 */
    rangeRows: HTMLElement | null = null;
    startRow: HTMLElement | null = null;
    endRow: HTMLElement | null = null;
    startDateButton: HTMLButtonElement | null = null;
    endDateButton: HTMLButtonElement | null = null;
    startTimeButton: HTMLButtonElement | null = null;
    endTimeButton: HTMLButtonElement | null = null;
    allDayButton: HTMLButtonElement | null = null;
    /** 挂在 body 上的日期 / 时间浮层，同一时间只开一个。 */
    popoverEl: HTMLElement | null = null;
    popoverKind: PickerPopoverKind | null = null;
    popoverLayer: LayerHandle | null = null;
    activeFieldButton: HTMLButtonElement | null = null;
    /** 时间段模式下，日历点击改的是「开始」还是「结束」。 */
    activeEnd: "start" | "end" = "start";
    repeatButton: HTMLButtonElement | null = null;
    repeatLabel: HTMLElement | null = null;
    /** 日期模式下的「时间」行：点开时间浮层选具体时刻；不选即为全天。 */
    dateTimeRow: HTMLButtonElement | null = null;
    dateTimeLabel: HTMLElement | null = null;
    dateTimeClearButton: HTMLElement | null = null;
    repeatClearButton: HTMLElement | null = null;
    /** 提醒行：点开多选浮层；只有宿主显式开启时才渲染。 */
    showReminders: boolean;
    reminderRow: HTMLButtonElement | null = null;
    reminderLabel: HTMLElement | null = null;
    reminderClearButton: HTMLElement | null = null;
    /** 用户是否在本次选择器里改动过提醒；改动过就按用户结果原样提交，不再自动补全。 */
    private remindersTouched = false;
    private unsubscribeChinaHolidays: (() => void) | null = null;

    constructor(app: App, options: TaskSchedulePickerOptions) {
        this.app = app;
        this.plugin = options.plugin || null;
        this.state = createTaskScheduleState(options);
        this.dateOnly = options.dateOnly === true;
        this.showReminders = options.showReminders === true && !this.dateOnly;
        if (this.showReminders) this.state.reminders = normalizeTaskReminders(options.reminders);
        if (this.dateOnly) {
            this.state.isAllDay = true;
            this.state.mode = "date";
            this.state.startDate = new Date(this.state.endDate);
        }
        // 原本没有日期时，打开「设置日期和时间」默认选中今天；新建任务在「不限」筛选下除外。
        if (!this.state.isScheduled && !options.startDate && !options.dueDate && options.allowUnscheduled !== true) {
            this.state.isScheduled = true;
        }
    }

    private t(key: MessageKey, params?: MessageParams): string {
        return this.plugin ? this.plugin.t(key, params) : translateDefault(key, params);
    }

    private getLanguage(): ResolvedLanguage {
        return this.plugin ? this.plugin.getUiLanguage() : "en";
    }

    /** 「今天」按日视图的逻辑日计算（早于 timeBlockStartHour 时算前一天）。 */
    private getLogicalToday(): Date {
        const startHour = this.plugin?.settings?.timeBlockStartHour || 0;
        return getTimeGridDay(new Date(), startHour);
    }

    render(container: HTMLElement): void {
        this.root = container.createDiv("dida-task-schedule-picker");
        if (!this.dateOnly) this.renderModeAndDates(this.root);
        this.calendar = this.root.createDiv("dida-task-schedule-calendar");
        this.renderCalendar();
        this.updateVisibility();
        if (this.plugin && typeof this.plugin.onChinaHolidaysUpdated === "function") {
            this.unsubscribeChinaHolidays?.();
            this.unsubscribeChinaHolidays = this.plugin.onChinaHolidaysUpdated(() => this.renderCalendar());
        }
    }

    /**
     * 顶部：单一日期 / 时间段切换；时间段模式下是两行「开始 / 结束」
     * （日期 + 时刻），下面一行「全天」开关。时间段模式不显示内嵌日历，
     * 点日期 / 时刻框时在浮层里选择。
     */
    private renderModeAndDates(container: HTMLElement): void {
        const controls = container.createDiv("dida-task-schedule-controls");
        // iOS 风格分段控件：浅灰底 + 选中项白色胶囊
        const modeSwitch = controls.createDiv("dida-schedule-mode-switch");
        modeSwitch.setAttribute("role", "tablist");
        this.dateModeButton = modeSwitch.createEl("button", {
            text: this.t("schedule.dateMode"),
            cls: "dida-schedule-mode-btn",
            attr: { role: "tab", "aria-selected": "false" }
        });
        this.dateModeButton.onclick = () => this.switchMode("date");
        this.rangeModeButton = modeSwitch.createEl("button", {
            text: this.t("schedule.timed"),
            cls: "dida-schedule-mode-btn",
            attr: { role: "tab", "aria-selected": "false" }
        });
        this.rangeModeButton.onclick = () => this.switchMode("range");

        this.rangeRows = controls.createDiv("dida-task-schedule-range");

        this.startRow = this.rangeRows.createDiv("dida-task-schedule-range-row");
        this.startRow.createSpan({ cls: "dida-task-schedule-range-label", text: this.t("schedule.start") });
        this.startDateButton = this.startRow.createEl("button", { cls: "dida-task-schedule-date-btn" });
        this.startDateButton.onclick = () => {
            this.activeEnd = "start";
            if (this.activeFieldButton === this.startDateButton) this.closePopover();
            else this.openCalendarPopover(this.startDateButton!);
        };
        this.startTimeButton = this.createTimeButton(this.startRow, () => {
            if (this.startTimeButton) this.toggleTimePopover(this.startTimeButton, "start");
        });

        this.endRow = this.rangeRows.createDiv("dida-task-schedule-range-row");
        this.endRow.createSpan({ cls: "dida-task-schedule-range-label", text: this.t("schedule.endDate") });
        this.endDateButton = this.endRow.createEl("button", { cls: "dida-task-schedule-date-btn" });
        this.endDateButton.onclick = () => {
            this.activeEnd = "end";
            if (this.activeFieldButton === this.endDateButton) this.closePopover();
            else this.openCalendarPopover(this.endDateButton!);
        };
        this.endTimeButton = this.createTimeButton(this.endRow, () => {
            if (this.endTimeButton) this.toggleTimePopover(this.endTimeButton, "end");
        });

        const allDayRow = this.rangeRows.createDiv("dida-task-schedule-allday-row");
        allDayRow.createSpan({ cls: "dida-task-schedule-range-label", text: this.t("schedule.allDay") });
        this.allDayButton = allDayRow.createEl("button", {
            cls: "dida-schedule-switch",
            attr: { role: "switch", "aria-checked": "false", "aria-label": this.t("schedule.allDay") }
        });
        this.allDayButton.onclick = () => {
            setTaskScheduleAllDay(this.state, !this.state.isAllDay);
            this.closePopover();
            this.updateVisibility();
        };
    }

    private switchMode(mode: TaskScheduleMode): void {
        this.closePopover();
        setTaskScheduleMode(this.state, mode);
        this.activeEnd = "start";
        this.updateVisibility();
    }

    private createTimeButton(parent: HTMLElement, toggle: () => void): HTMLButtonElement {
        const button = parent.createEl("button", { cls: "dida-task-schedule-time-btn" });
        button.onclick = toggle;
        return button;
    }

    private formatDateLabel(day: Date): string {
        return formatMonthDay(day, this.getLanguage());
    }

    private formatTime(minutes: number): string {
        if (minutes >= 1440) return "24:00";
        const hour = Math.floor(minutes / 60);
        const minute = minutes % 60;
        return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    }

    /** 解析手动输入的时刻：支持 22:00 / 2200 / 930 / 9 等写法，非法返回 null。 */
    private parseTimeInput(raw: string): number | null {
        const text = raw.trim();
        if (!text) return null;
        let hour: number;
        let minute: number;
        if (text.includes(":")) {
            const parts = text.split(":");
            if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[0]) || !/^\d{1,2}$/.test(parts[1])) return null;
            hour = Number(parts[0]);
            minute = Number(parts[1]);
        } else if (/^\d{1,4}$/.test(text)) {
            if (text.length <= 2) {
                hour = Number(text);
                minute = 0;
            } else {
                hour = Number(text.slice(0, -2));
                minute = Number(text.slice(-2));
            }
        } else {
            return null;
        }
        if (hour === 24 && minute === 0) return 1440;
        if (hour > 23 || minute > 59) return null;
        return hour * 60 + minute;
    }

    /** 把时刻写回状态；日期模式下写入后同时取消「全天」。 */
    private applyTimeSelection(which: "start" | "end", minutes: number): void {
        if (this.state.mode === "date") {
            setTaskScheduleEndMinutes(this.state, minutes);
            setTaskScheduleAllDay(this.state, false);
        } else if (which === "start") {
            setTaskScheduleStartMinutes(this.state, minutes);
        } else {
            setTaskScheduleEndMinutes(this.state, minutes);
        }
    }

    /** 重复行文案 + 已设置状态（已设置时图标与文字用强调色）。 */
    private updateRepeatVisuals(): void {
        if (this.repeatLabel) this.repeatLabel.textContent = this.getRepeatLabel();
        this.repeatButton?.toggleClass("is-set", !!this.state.repeatFlag);
        this.repeatClearButton?.toggleClass("is-visible", !!this.state.repeatFlag);
    }

    /** 日期模式「时间」行：只在日期模式出现；选了具体时刻后显示时间并高亮。 */
    private updateDateTimeVisuals(): void {
        if (!this.dateTimeRow) return;
        const visible = !this.dateOnly && this.state.mode === "date";
        this.dateTimeRow.setCssStyles({ display: visible ? "" : "none" });
        const hasTime = visible && this.state.isScheduled && !this.state.isAllDay;
        if (this.dateTimeLabel) this.dateTimeLabel.textContent = hasTime ? this.formatTime(this.state.endMinutes) : this.t("schedule.time");
        this.dateTimeRow.toggleClass("is-set", hasTime);
        this.dateTimeClearButton?.toggleClass("is-visible", hasTime);
        this.dateTimeRow.disabled = !this.state.isScheduled;
    }

    /** 提醒行文案：没有提醒显示「提醒」，单条显示具体档位，多条显示数量。 */
    private updateReminderVisuals(): void {
        if (!this.reminderRow) return;
        const reminders = this.state.reminders;
        if (this.reminderLabel) {
            this.reminderLabel.textContent = reminders.length === 0
                ? this.t("reminder.title")
                : reminders.length === 1
                    ? describeReminder(reminders[0], { isAllDay: this.state.isAllDay, translate: (key, params) => this.t(key, params) })
                    : this.t("reminder.count", { count: reminders.length });
        }
        this.reminderRow.toggleClass("is-set", reminders.length > 0);
        this.reminderClearButton?.toggleClass("is-visible", reminders.length > 0);
        this.reminderRow.disabled = !this.state.isScheduled;
    }

    private getReminderPresets(): ReminderPreset[] {
        const isRange = this.state.mode === "range";
        const allowEnd = isRange && !this.state.isAllDay;
        const presets = getReminderPresetOptions(this.state.isAllDay, isRange).slice();
        // 远端 / 历史数据里不在预设档位里的提醒（例如 RELATED=END 的提前提醒）也列出来，方便取消；
        // 但时间点/全天任务上的 RELATED=END 已经无效，不再列出来，直接由状态清洗掉。
        for (const reminder of this.state.reminders) {
            const info = parseReminderTriggerInfo(reminder.trigger);
            if (!info) continue;
            if (info.relatedEnd && !allowEnd) continue;
            if (!presets.some(preset => preset.offsetMs === info.offsetMs && preset.relatedEnd === info.relatedEnd)) {
                presets.unshift({ offsetMs: info.offsetMs, relatedEnd: info.relatedEnd });
            }
        }
        return presets;
    }

    private hasReminderPreset(preset: ReminderPreset): boolean {
        return this.state.reminders.some(reminder => {
            const info = parseReminderTriggerInfo(reminder.trigger);
            return !!info && info.offsetMs === preset.offsetMs && info.relatedEnd === preset.relatedEnd;
        });
    }

    private toggleReminderPreset(preset: ReminderPreset, popover: HTMLElement): void {
        if (this.hasReminderPreset(preset)) {
            this.state.reminders = this.state.reminders.filter(reminder => {
                const info = parseReminderTriggerInfo(reminder.trigger);
                return !info || info.offsetMs !== preset.offsetMs || info.relatedEnd !== preset.relatedEnd;
            });
        } else {
            this.state.reminders = this.state.reminders.concat(createTaskReminder(preset.offsetMs, preset.relatedEnd));
        }
        this.remindersTouched = true;
        this.updateReminderVisuals();
        this.renderReminderList(popover);
    }

    private renderReminderList(popover: HTMLElement): void {
        popover.empty();
        const list = popover.createDiv("dida-schedule-time-list dida-schedule-reminder-list");
        for (const preset of this.getReminderPresets()) {
            const reminder = createTaskReminder(preset.offsetMs, preset.relatedEnd);
            const item = list.createEl("button", { cls: "dida-schedule-time-item" });
            item.createSpan({
                cls: "dida-schedule-time-item-label",
                text: describeReminder(reminder, { isAllDay: this.state.isAllDay, translate: (key, params) => this.t(key, params) })
            });
            if (this.hasReminderPreset(preset)) {
                item.addClass("is-selected");
                const check = item.createSpan({ cls: "dida-schedule-time-item-check" });
                setIconElement(check, "check");
            }
            item.onclick = () => this.toggleReminderPreset(preset, popover);
        }
        if (this.state.reminders.length > 0) {
            const clearRow = list.createEl("button", { cls: "dida-schedule-time-item dida-schedule-reminder-clear" });
            clearRow.createSpan({ cls: "dida-schedule-time-item-label", text: this.t("schedule.clearReminder") });
            clearRow.onclick = () => {
                this.state.reminders = [];
                this.remindersTouched = true;
                this.updateReminderVisuals();
                this.renderReminderList(popover);
            };
        }
        if (!this.state.isAllDay) {
            const customRow = list.createDiv({ cls: "dida-schedule-reminder-custom" });
            const input = customRow.createEl("input", {
                cls: "dida-schedule-reminder-custom-input",
                attr: {
                    type: "text",
                    inputmode: "numeric",
                    placeholder: this.t("reminder.customPlaceholder"),
                    "aria-label": this.t("reminder.customPlaceholder")
                }
            });
            const addButton = customRow.createEl("button", {
                text: this.t("reminder.customAdd"),
                cls: "dida-schedule-reminder-custom-add"
            });
            const addCustom = () => {
                const minutes = Math.round(Number(input.value));
                if (!Number.isFinite(minutes) || minutes <= 0) {
                    input.focus();
                    return;
                }
                const preset: ReminderPreset = { offsetMs: -minutes * 60 * 1000, relatedEnd: false };
                if (!this.hasReminderPreset(preset)) {
                    this.state.reminders = this.state.reminders.concat(createTaskReminder(preset.offsetMs, false));
                }
                this.remindersTouched = true;
                this.updateReminderVisuals();
                this.renderReminderList(popover);
            };
            addButton.onclick = addCustom;
            input.addEventListener("keydown", event => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                addCustom();
            });
        }
    }

    private openReminderPopover(anchor: HTMLButtonElement): void {
        if (this.activeFieldButton === anchor) {
            this.closePopover();
            return;
        }
        this.openPopover(anchor, "dida-schedule-time-popover dida-schedule-reminder-popover", "reminder", popover => this.renderReminderList(popover));
    }

    /** 重复按钮的文案：显示具体规则（每日 / 每周三 / 法定工作日…），没有规则时显示「重复」。 */
    private getRepeatLabel(): string {
        const flag = this.state.repeatFlag;
        if (!flag) return this.t("repeat.title");
        if (/FREQ=WEEKLY/i.test(flag) && !/BYDAY=/i.test(flag)) {
            const weekday = formatWeekdayShort(weekdayDate(this.state.startDate.getDay()), this.getLanguage());
            return this.t("repeat.display.weeklyOn", { days: weekday });
        }
        const display = translateRepeatFlag(flag, this.getLanguage());
        return display ? display.label : this.t("repeat.set");
    }

    private updateVisibility(): void {
        if (!this.root) return;
        // 切到时间点 / 全天 / 取消排期时，清掉已不再适用的「结束时」提醒，避免只隐藏不禁用。
        const currentReminders = this.state.reminders;
        const validReminders = filterTaskRemindersForSchedule(currentReminders, taskScheduleStateToValue(this.state));
        if (validReminders.length !== currentReminders.length) this.state.reminders = validReminders;
        this.root.toggleClass("is-unscheduled", !this.state.isScheduled);
        const isRange = this.state.mode === "range";

        if (this.dateModeButton) {
            this.dateModeButton.toggleClass("is-active", !isRange);
            this.dateModeButton.setAttribute("aria-selected", isRange ? "false" : "true");
        }
        if (this.rangeModeButton) {
            this.rangeModeButton.toggleClass("is-active", isRange);
            this.rangeModeButton.setAttribute("aria-selected", isRange ? "true" : "false");
        }

        this.root.toggleClass("is-allday", this.state.isAllDay);
        this.rangeRows?.setCssStyles({ display: isRange ? "flex" : "none" });
        if (this.startDateButton) this.startDateButton.setText(this.formatDateLabel(this.state.startDate));
        if (this.endDateButton) this.endDateButton.setText(this.formatDateLabel(this.state.endDate));
        if (this.startTimeButton) this.startTimeButton.setText(this.formatTime(this.state.startMinutes));
        if (this.endTimeButton) this.endTimeButton.setText(this.formatTime(this.state.endMinutes));

        const showTime = isRange && !this.state.isAllDay;
        this.startTimeButton?.setCssStyles({ display: showTime ? "" : "none" });
        this.endTimeButton?.setCssStyles({ display: showTime ? "" : "none" });

        if (this.allDayButton) {
            this.allDayButton.toggleClass("is-on", this.state.isAllDay);
            this.allDayButton.setAttribute("aria-checked", this.state.isAllDay ? "true" : "false");
        }

        this.calendar?.setCssStyles({ display: isRange ? "none" : "" });

        if (this.repeatButton) {
            this.repeatButton.disabled = !this.state.isScheduled;
        }
        this.updateRepeatVisuals();
        this.updateDateTimeVisuals();
        this.updateReminderVisuals();
        this.renderCalendar();
    }

    /** 用通用的 renderScheduleCalendar 画内联日历 / 浮层日历。 */
    private renderCalendar(): void {
        if (this.calendar) this.renderCalendarInto(this.calendar);
        if (this.popoverEl && this.popoverKind === "calendar") {
            this.renderCalendarInto(this.popoverEl);
            if (this.activeFieldButton) this.positionPopover(this.activeFieldButton, "calendar");
        }
    }

    private renderCalendarInto(container: HTMLElement): void {
        renderScheduleCalendar(container, {
            year: this.state.displayYear,
            month: this.state.displayMonth,
            language: this.getLanguage(),
            t: (key, params) => this.t(key, params),
            isScheduled: this.state.isScheduled,
            mode: this.state.mode,
            startDate: this.state.startDate,
            endDate: this.state.endDate,
            activeEnd: this.activeEnd,
            onSelectDay: (date) => this.selectCalendarDay(date),
            onShiftMonth: (delta) => this.shiftMonth(delta),
            onShowToday: () => this.showTodayMonth(),
            onQuickSelect: (date) => this.selectQuickDay(date),
            repeatFlag: this.state.repeatFlag,
            repeatAnchor: this.state.endDate,
            today: this.getLogicalToday()
        });
    }

    /** 快捷日期（今天 / 明天 / 后天 / 下周）：跳到目标月份并选中当天。 */
    private selectQuickDay(date: Date): void {
        this.state.displayYear = date.getFullYear();
        this.state.displayMonth = date.getMonth();
        this.selectCalendarDay(date);
    }

    private selectCalendarDay(date: Date): void {
        if (this.state.mode === "date") {
            setTaskScheduleSingleDate(this.state, date);
        } else if (this.activeEnd === "start") {
            setTaskScheduleStartDate(this.state, date);
        } else {
            setTaskScheduleEndDate(this.state, date);
        }
        this.updateVisibility();
        if (this.state.mode === "range") this.closePopover();
    }

    private shiftMonth(delta: number): void {
        this.state.displayMonth += delta;
        if (this.state.displayMonth < 0) {
            this.state.displayMonth = 11;
            this.state.displayYear--;
        }
        if (this.state.displayMonth > 11) {
            this.state.displayMonth = 0;
            this.state.displayYear++;
        }
        this.renderCalendar();
    }

    private showTodayMonth(): void {
        this.selectQuickDay(this.getLogicalToday());
    }

    private toggleTimePopover(anchor: HTMLButtonElement, which: "start" | "end"): void {
        if (this.activeFieldButton === anchor) this.closePopover();
        else this.openTimePopover(anchor, which);
    }

    private openCalendarPopover(anchor: HTMLButtonElement): void {
        this.openPopover(anchor, "dida-schedule-calendar-popover", "calendar", popover => this.renderCalendarInto(popover));
    }

    private openTimePopover(anchor: HTMLButtonElement, which: "start" | "end"): void {
        this.openPopover(anchor, "dida-schedule-time-popover", "time", popover => this.renderTimeList(popover, which));
        // 桌面端打开即可直接键入时刻；移动端不自动聚焦，避免一开浮层就弹键盘。
        if (Platform.isMobileApp) return;
        const input = this.popoverEl?.querySelector<HTMLInputElement>(".dida-schedule-time-input");
        input?.focus();
        input?.select();
    }

    /**
     * body 级浮层：定位在锚点（日期 / 时刻框）下方，点外面或 Esc 关闭。
     * 同一个 picker 同一时间只保留一个浮层。
     */
    private openPopover(anchor: HTMLButtonElement, className: string, kind: PickerPopoverKind, build: (popover: HTMLElement) => void): void {
        this.closePopover();
        const doc = anchor.ownerDocument || document;
        const popover = doc.body.createDiv(className);
        this.popoverEl = popover;
        this.popoverKind = kind;
        this.activeFieldButton = anchor;
        anchor.addClass("is-active");
        build(popover);
        this.positionPopover(anchor, kind);

        // 浮层单独一层（z 略高于宿主选择器）：点锚点按钮不自动关闭（交给按钮 click 开关），
        // 点浮层外 / Esc / 滚动 / 缩放 / 失焦 / 页面隐藏由浮层管理器统一派发。
        this.popoverLayer = layerManagerFor(doc).open({
            kind: "pickerPopover",
            name: `schedule-${kind}-popover`,
            zIndex: LAYER_Z.pickerPopover,
            elements: () => [this.popoverEl],
            anchors: () => [this.activeFieldButton],
            outsidePointer: "dismiss",
            escape: "dismiss",
            scroll: "dismiss",
            shouldIgnoreScroll: () => {
                const active = doc.activeElement as HTMLElement | null;
                const popover = this.popoverEl;
                return !!(active && popover && popover.contains(active));
            },
            resize: () => {
                if (this.activeFieldButton && this.popoverKind) {
                    this.positionPopover(this.activeFieldButton, this.popoverKind);
                }
            },
            closeOnWindowBlur: true,
            closeOnVisibilityHidden: true,
            onDismiss: () => this.closePopover()
        });
    }

    private positionPopover(anchor: HTMLButtonElement, kind: PickerPopoverKind): void {
        const popover = this.popoverEl;
        if (!popover) return;
        const doc = popover.ownerDocument || document;
        const win = doc.defaultView || window;
        const vp = getVisibleViewport(doc, win);
        const margin = 8;
        const rect = anchor.getBoundingClientRect();
        const availableWidth = Math.max(120, vp.width - margin * 2);
        const width = kind === "calendar"
            ? Math.min(280, availableWidth)
            : Math.min(Math.max(rect.width, 120), availableWidth);
        const maxHeight = Math.max(120, Math.floor(vp.height - margin * 2));
        popover.setCssStyles({
            width: `${width}px`,
            maxHeight: `${maxHeight}px`,
            overflowY: kind === "calendar" ? "auto" : ""
        });
        const height = Math.min(popover.offsetHeight || (kind === "calendar" ? 300 : 280), maxHeight);
        const maxLeft = Math.max(vp.left + margin, vp.right - width - margin);
        const left = Math.min(Math.max(vp.left + margin, rect.left), maxLeft);
        let top = rect.bottom + 6;
        if (top + height > vp.bottom - margin) {
            const above = rect.top - height - 6;
            top = above >= vp.top + margin ? above : Math.max(vp.top + margin, vp.bottom - margin - height);
        }
        top = Math.max(vp.top + margin, Math.min(top, Math.max(vp.top + margin, vp.bottom - margin - height)));
        popover.setCssStyles({ left: `${left}px`, top: `${top}px` });
    }

    private renderTimeList(popover: HTMLElement, which: "start" | "end"): void {
        const current = which === "start" ? this.state.startMinutes : this.state.endMinutes;
        const limit = which === "start" || this.state.mode === "date" ? 1425 : 1440;

        // 顶部输入框：像原版一样支持键盘直接键入时刻，回车确认。
        const inputRow = popover.createDiv("dida-schedule-time-input-row");
        const input = inputRow.createEl("input", {
            cls: "dida-schedule-time-input",
            attr: {
                type: "text",
                placeholder: "HH:mm",
                inputmode: "numeric",
                maxlength: "5",
                autocomplete: "off",
                spellcheck: "false",
                "aria-label": this.t("schedule.time")
            }
        });
        if (this.state.mode !== "date" || !this.state.isAllDay) input.value = this.formatTime(current);
        input.addEventListener("input", () => {
            const cleaned = input.value.replace(/[^\d:]/g, "");
            if (cleaned !== input.value) input.value = cleaned;
            input.removeClass("is-invalid");
        });
        input.addEventListener("keydown", event => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            const minutes = this.parseTimeInput(input.value);
            if (minutes === null || minutes > limit) {
                input.addClass("is-invalid");
                return;
            }
            this.applyTimeSelection(which, minutes);
            this.updateVisibility();
            this.closePopover();
        });

        const list = popover.createDiv("dida-schedule-time-list");
        const startHour = this.plugin?.settings?.timeBlockStartHour || 0;
        const timeOptions = getScheduleTimeOptions(startHour, limit >= 1440);
        for (const minutes of timeOptions) {
            const item = list.createEl("button", { cls: "dida-schedule-time-item" });
            item.dataset.minutes = String(minutes);
            item.createSpan({ cls: "dida-schedule-time-item-label", text: this.formatTime(minutes) });
            // 日期模式下「全天」= 不设置具体时刻：只有一个勾，且全天时整个列表都不勾。
            const selected = this.state.mode === "date"
                ? !this.state.isAllDay && minutes === this.state.endMinutes
                : minutes === current;
            if (selected) {
                item.addClass("is-selected");
                const check = item.createSpan({ cls: "dida-schedule-time-item-check" });
                setIconElement(check, "check");
            }
            item.onclick = () => {
                this.applyTimeSelection(which, minutes);
                this.updateVisibility();
                this.closePopover();
            };
        }
        // 打开时定位到已选时刻附近：15:24 这类不在 15 分钟刻度上的时间也要滚过去，
        // 不能只在存在精确命中的列表项时才滚动。
        if (this.state.mode !== "date" || !this.state.isAllDay) {
            this.scrollTimeListToMinutes(list, current);
        }
    }

    /** 把时刻列表滚到离目标分钟最近的一项（精确时刻不在刻度上时取最近的刻度）。 */
    private scrollTimeListToMinutes(list: HTMLElement, minutes: number): void {
        const items = Array.from(list.querySelectorAll<HTMLElement>(".dida-schedule-time-item"));
        const offsets = items
            .map(item => Number(item.dataset.minutes))
            .filter(value => Number.isFinite(value));
        const target = findNearestScheduleTimeOption(offsets, minutes);
        if (target === null) return;
        const targetItem = items.find(item => Number(item.dataset.minutes) === target);
        if (targetItem) list.scrollTop = Math.max(0, targetItem.offsetTop - 6);
    }

    private createScheduleClearButton(row: HTMLButtonElement, labelKey: MessageKey, onClear: () => void): HTMLElement {
        const label = this.t(labelKey);
        const clear = row.createSpan({
            cls: "dida-task-schedule-field-clear",
            attr: { role: "button", tabindex: "0", "aria-label": label }
        });
        setIconElement(clear, "x");
        setTooltip(clear, label);
        const activate = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            onClear();
        };
        clear.addEventListener("click", activate);
        clear.addEventListener("keydown", event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            activate(event);
        });
        return clear;
    }

    private closePopover(): void {
        if (this.popoverLayer) {
            this.popoverLayer.dispose();
            this.popoverLayer = null;
        }
        this.popoverEl?.remove();
        this.popoverEl = null;
        this.popoverKind = null;
        this.activeFieldButton?.removeClass("is-active");
        this.activeFieldButton = null;
    }

    /** 关闭整个 picker 时清理挂在 body 上的浮层。 */
    dispose(): void {
        this.unsubscribeChinaHolidays?.();
        this.unsubscribeChinaHolidays = null;
        this.closePopover();
    }

    /** 提交值：用户动过提醒时显式带上；没动过则留 undefined，交给自动提醒设置补齐。 */
    private buildSubmitValue(): TaskScheduleValue {
        const value = taskScheduleStateToValue(this.state);
        if (this.showReminders && this.remindersTouched) {
            value.reminders = this.state.reminders.slice();
        }
        return value;
    }

    renderActions(container: HTMLElement, actions: TaskScheduleActions): void {
        const footer = container.createDiv("dida-calendar-buttons dida-task-schedule-actions");

        // 时间：日期模式下也能设置具体时刻（复用重复行样式，已设置时文字与图标变蓝）
        const timeRow = footer.createEl("button", { cls: "dida-task-schedule-repeat-row dida-task-schedule-time-row" });
        const timeIcon = timeRow.createSpan({ cls: "dida-task-schedule-repeat-icon" });
        setIconElement(timeIcon, "clock");
        this.dateTimeLabel = timeRow.createSpan({ cls: "dida-task-schedule-repeat-label" });
        const timeChevron = timeRow.createSpan({ cls: "dida-task-schedule-repeat-chevron" });
        setIconElement(timeChevron, "chevron-right");
        this.dateTimeClearButton = this.createScheduleClearButton(timeRow, "schedule.clearTime", () => {
            setTaskScheduleAllDay(this.state, true);
            this.closePopover();
            this.updateVisibility();
        });
        this.dateTimeRow = timeRow;
        timeRow.onclick = () => {
            if (this.activeFieldButton === timeRow) this.closePopover();
            else this.openTimePopover(timeRow, "end");
        };
        this.updateDateTimeVisuals();

        // 提醒：与滴答原版一致，放在「时间」和「重复」之间，点开多选浮层（可同时保留多条）。
        if (this.showReminders) {
            const reminderRow = footer.createEl("button", { cls: "dida-task-schedule-repeat-row dida-task-schedule-reminder-row" });
            const reminderIcon = reminderRow.createSpan({ cls: "dida-task-schedule-repeat-icon" });
            setIconElement(reminderIcon, "bell");
            this.reminderLabel = reminderRow.createSpan({ cls: "dida-task-schedule-repeat-label" });
            const reminderChevron = reminderRow.createSpan({ cls: "dida-task-schedule-repeat-chevron" });
            setIconElement(reminderChevron, "chevron-right");
            this.reminderClearButton = this.createScheduleClearButton(reminderRow, "schedule.clearReminder", () => {
                this.state.reminders = [];
                this.remindersTouched = true;
                this.closePopover();
                this.updateReminderVisuals();
            });
            this.reminderRow = reminderRow;
            reminderRow.onclick = () => {
                if (!this.state.isScheduled) return;
                this.openReminderPopover(reminderRow);
            };
            this.updateReminderVisuals();
        }

        // 重复：整行按钮（左图标 + 文案 + 右箭头）
        const repeatRow = footer.createEl("button", { cls: "dida-task-schedule-repeat-row" });
        const repeatIcon = repeatRow.createSpan({ cls: "dida-task-schedule-repeat-icon" });
        setIconElement(repeatIcon, "repeat");
        this.repeatLabel = repeatRow.createSpan({ cls: "dida-task-schedule-repeat-label" });
        const repeatChevron = repeatRow.createSpan({ cls: "dida-task-schedule-repeat-chevron" });
        setIconElement(repeatChevron, "chevron-right");
        this.repeatClearButton = this.createScheduleClearButton(repeatRow, "schedule.clearRepeat", () => {
            this.state.repeatFlag = null;
            this.updateRepeatVisuals();
            this.renderCalendar();
        });
        this.repeatButton = repeatRow;
        repeatRow.onclick = () => new CompactRepeatSettings(this.app, this.plugin, rule => {
            this.state.repeatFlag = rule;
            this.updateRepeatVisuals();
            this.renderCalendar();
        }, repeatRow, { initialFlag: this.state.repeatFlag, baseDate: this.state.startDate }).show();
        if (this.dateOnly) repeatRow.setCssStyles({ display: "none" });
        repeatRow.disabled = !this.state.isScheduled;
        this.updateRepeatVisuals();

        // 主要动作：清除（红字）/ 确定（实心强调色）
        const mainRow = footer.createDiv("dida-task-schedule-main");
        const clearButton = mainRow.createEl("button", { text: this.t("schedule.clear"), cls: "dida-task-schedule-clear" });
        clearButton.onclick = async () => {
            clearTaskSchedule(this.state);
            if (this.showReminders) this.remindersTouched = true;
            this.updateVisibility();
            if (!actions.clearSubmits) return;
            // 点清除即清空并生效（与点主按钮提交清空后的值等价），不再要求二次确认。
            clearButton.disabled = true;
            try {
                const result = await actions.onSubmit(this.buildSubmitValue());
                if (result === false) clearButton.disabled = false;
            } catch (error) {
                clearButton.disabled = false;
                throw error;
            }
        };
        const primary = mainRow.createEl("button", { text: actions.primaryLabel, cls: "mod-cta dida-task-schedule-primary" });
        primary.onclick = async () => {
            primary.disabled = true;
            try {
                const result = await actions.onSubmit(this.buildSubmitValue());
                if (result === false) primary.disabled = false;
            } catch (error) {
                primary.disabled = false;
                throw error;
            }
        };

        // 取消：主按钮下方居中的文字小按钮
        const extraRow = footer.createDiv("dida-task-schedule-extra");
        const cancelButton = extraRow.createEl("button", { text: this.t("common.cancel"), cls: "dida-task-schedule-cancel" });
        cancelButton.onclick = () => actions.onCancel();
    }
}
