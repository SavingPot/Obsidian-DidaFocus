import { setTooltip } from "obsidian";
import type DidaFocusPlugin from "../main";
import { formatRelativeDayLabel } from "../relativeDate";
import { summarizeTaskReminders } from "../taskReminders";
import { setIconElement } from "../utils";

export interface DetailFieldOptions {
    minHeight?: number;
}

export function detailPriorityLabel(plugin: DidaFocusPlugin, priority: number): string {
    if (priority === 5) return plugin.t("taskView.priorityHigh");
    if (priority === 3) return plugin.t("taskView.priorityMedium");
    if (priority === 1) return plugin.t("taskView.priorityLow");
    return plugin.t("taskView.priorityNone");
}

export function applyDetailPriorityButtonState(plugin: DidaFocusPlugin, button: HTMLElement, priority: number) {
    button.classList.remove("dida-priority-high", "dida-priority-medium", "dida-priority-low");
    if (priority === 5) button.classList.add("dida-priority-high");
    else if (priority === 3) button.classList.add("dida-priority-medium");
    else if (priority === 1) button.classList.add("dida-priority-low");
    button.setAttribute("aria-label", detailPriorityLabel(plugin, priority));
}

/**
 * 详情面板/关联任务弹窗共用的自动增高文本域。
 * 同步撑开高度，避免重建后先按单行绘制一帧再跳成多行。
 */
export function createDetailField(
    parent: HTMLElement,
    value: string,
    placeholder: string,
    title: boolean = false,
    options: DetailFieldOptions = {}
): HTMLTextAreaElement {
    const field = parent.createEl("textarea", {
        cls: title ? "dida-task-detail-title-input" : "dida-task-detail-textarea"
    });
    field.setAttribute("aria-label", placeholder);
    field.rows = 1;
    field.value = value || "";
    field.placeholder = placeholder;
    if (title) field.spellcheck = false;
    const minHeight = options.minHeight ?? (title ? 24 : 32);
    const grow = () => {
        field.style.height = "auto";
        field.style.height = `${Math.max(minHeight, field.scrollHeight)}px`;
    };
    field.addEventListener("input", grow);
    grow();
    return field;
}

export interface DetailScheduleLike {
    startDate?: string | Date | null;
    dueDate?: string | Date | null;
    isAllDay?: boolean;
    reminders?: any[] | null;
}

/** 详情面板/关联任务弹窗共用的日期标签渲染（含跨天范围、全天设置与提醒摘要）。 */
export function renderTaskDetailDateChip(
    plugin: DidaFocusPlugin,
    chip: HTMLElement,
    schedule: DetailScheduleLike,
    status: number
): void {
    chip.empty();
    chip.removeClass("overdue", "today", "is-empty");
    const dueValue = schedule.dueDate || schedule.startDate;
    const dueDate = dueValue ? new Date(dueValue) : null;
    if (!dueDate || Number.isNaN(dueDate.getTime())) {
        chip.textContent = plugin.t("taskView.setDate");
        chip.addClass("is-empty");
        return;
    }
    const timeLabel = `${String(dueDate.getHours()).padStart(2, "0")}:${String(dueDate.getMinutes()).padStart(2, "0")}`;
    const dayLabel = formatRelativeDayLabel(dueValue, {
        language: plugin.getUiLanguage(),
        translate: (key, params) => plugin.t(key, params),
        style: plugin.settings.relativeDateStyle === "days" ? "days" : "weekday"
    });
    const startDate = schedule.startDate ? new Date(schedule.startDate) : null;
    const isCrossDay = !!startDate
        && !Number.isNaN(startDate.getTime())
        && startDate.toDateString() !== dueDate.toDateString();
    chip.textContent = isCrossDay
        ? `${startDate!.getMonth() + 1}/${startDate!.getDate()}–${dueDate.getMonth() + 1}/${dueDate.getDate()}`
        : schedule.isAllDay
            ? (plugin.settings.hideAllDayTimeRange ? dayLabel : `${dayLabel} · ${plugin.t("schedule.allDay")}`)
            : `${dayLabel} ${timeLabel}`;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const compareDay = new Date(dueDate);
    compareDay.setHours(0, 0, 0, 0);
    if (status !== 2 && compareDay.getTime() < todayStart.getTime()) {
        chip.addClass("overdue");
    } else if (compareDay.getTime() === todayStart.getTime()) {
        chip.addClass("today");
    }
    const reminderSummary = summarizeTaskReminders(schedule.reminders, {
        isAllDay: schedule.isAllDay === true,
        translate: (key, params) => plugin.t(key, params)
    });
    if (reminderSummary) {
        const bell = chip.createSpan({ cls: "dida-task-detail-reminder-icon" });
        setIconElement(bell, "bell");
        setTooltip(chip, reminderSummary);
    }
}
