import type { MessageKey, MessageParams } from "./i18n";
import type { TaskScheduleValue } from "./taskSchedule";
import type { DidaTask } from "./types";

/**
 * 任务提醒（与滴答官方一致）：一条提醒 = `{ id, trigger }`。
 *
 * 官方 App 的 Trigger 默认相对「开始时间」（没有 startDate 时用 dueDate 兜底），
 * 并用 `;RELATED=END` 明确表示相对「结束时间」：
 * - `TRIGGER:PT0S`                          准时（开始时刻）
 * - `TRIGGER:-PT15M`                        开始前 15 分钟
 * - `TRIGGER:-P1D`                          开始前 1 天
 * - `TRIGGER;RELATED=END:PT0S`              结束时准时
 * - `TRIGGER;RELATED=END:-PT15M`            结束前 15 分钟
 * - `TRIGGER:PT9H` / `TRIGGER:P0DT9H0M0S`   全天任务当天 09:00（以当天 0 点为基准）
 */
export interface TaskReminder {
    id: string;
    trigger: string;
}

export interface ReminderTriggerInfo {
    /** 相对基准时间（开始时间，或 RELATED=END 时的结束时间）的毫秒偏移。 */
    offsetMs: number;
    /** true = 相对结束时间（`TRIGGER;RELATED=END:...`）；官方默认 false = 相对开始时间。 */
    relatedEnd: boolean;
}

export interface ReminderPreset {
    offsetMs: number;
    relatedEnd: boolean;
}

export const REMINDER_MINUTE_MS = 60 * 1000;
export const REMINDER_HOUR_MS = 60 * REMINDER_MINUTE_MS;
export const REMINDER_DAY_MS = 24 * REMINDER_HOUR_MS;

const TRIGGER_PREFIX = "TRIGGER:";
const TRIGGER_END_PREFIX = "TRIGGER;RELATED=END:";
// 与官方 App 的 TriggerParser 一致：支持 RELATED=END/START，以及 Y/M/W/D/H/M/S 单位。
const TRIGGER_PATTERN = /^TRIGGER(?:;RELATED=(END|START))?:\s*([+-])?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

/** 解析 trigger 为结构化信息（偏移 + 是否相对结束时间）；无法识别返回 null。 */
export function parseReminderTriggerInfo(trigger: unknown): ReminderTriggerInfo | null {
    if (typeof trigger !== "string") return null;
    const match = TRIGGER_PATTERN.exec(trigger.trim());
    if (!match) return null;
    const relatedEnd = (match[1] || "").toUpperCase() === "END";
    const sign = match[2] === "-" ? -1 : 1;
    const years = Number(match[3] || 0);
    const months = Number(match[4] || 0);
    const weeks = Number(match[5] || 0);
    const days = Number(match[6] || 0);
    const hours = Number(match[7] || 0);
    const minutes = Number(match[8] || 0);
    const seconds = Number(match[9] || 0);
    if (![years, months, weeks, days, hours, minutes, seconds].every((value) => Number.isFinite(value))) return null;
    // 官方 Trigger.l()：年按 365 天、月按 30 天、周按 7 天折算。
    const offsetMs = years * 365 * REMINDER_DAY_MS
        + months * 30 * REMINDER_DAY_MS
        + weeks * 7 * REMINDER_DAY_MS
        + days * REMINDER_DAY_MS
        + hours * REMINDER_HOUR_MS
        + minutes * REMINDER_MINUTE_MS
        + Math.round(seconds * 1000);
    return { offsetMs: sign * offsetMs, relatedEnd };
}

/** 只要偏移量时使用的便捷函数（不区分 RELATED=END）。 */
export function parseReminderTrigger(trigger: unknown): number | null {
    return parseReminderTriggerInfo(trigger)?.offsetMs ?? null;
}

/** 把偏移格式化成滴答/官方 App 使用的 trigger 字符串。 */
export function formatReminderTrigger(offsetMs: number, relatedEnd: boolean = false): string {
    const rounded = Math.round(Number(offsetMs) || 0);
    const sign = rounded < 0 ? "-" : "";
    let remaining = Math.abs(rounded);
    const days = Math.floor(remaining / REMINDER_DAY_MS);
    remaining -= days * REMINDER_DAY_MS;
    const hours = Math.floor(remaining / REMINDER_HOUR_MS);
    remaining -= hours * REMINDER_HOUR_MS;
    const minutes = Math.floor(remaining / REMINDER_MINUTE_MS);
    remaining -= minutes * REMINDER_MINUTE_MS;
    const seconds = Math.round(remaining / 1000);
    const datePart = days > 0 ? `${days}D` : "";
    const timePart = [
        hours > 0 ? `${hours}H` : "",
        minutes > 0 ? `${minutes}M` : "",
        seconds > 0 ? `${seconds}S` : ""
    ].join("");
    const prefix = relatedEnd ? TRIGGER_END_PREFIX : TRIGGER_PREFIX;
    if (!datePart && !timePart) return `${prefix}${sign}PT0S`;
    if (!timePart) return `${prefix}${sign}P${datePart}`;
    return `${prefix}${sign}P${datePart}T${timePart}`;
}

function createReminderId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function createTaskReminder(offsetMs: number, relatedEnd: boolean = false, id?: string): TaskReminder {
    return {
        id: id || createReminderId(),
        trigger: formatReminderTrigger(offsetMs, relatedEnd)
    };
}

/** 远端/历史数据里的 reminders 可能是字符串（官方 OpenAPI）或 `{ id, trigger }`（私有接口）；统一清洗。 */
export function normalizeTaskReminders(value: unknown): TaskReminder[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const result: TaskReminder[] = [];
    for (const entry of value) {
        if (!entry || (typeof entry !== "object" && typeof entry !== "string")) continue;
        const rawTrigger = typeof entry === "string" ? entry : (entry as any).trigger;
        const info = parseReminderTriggerInfo(rawTrigger);
        if (!info) continue;
        const normalizedTrigger = formatReminderTrigger(info.offsetMs, info.relatedEnd);
        if (seen.has(normalizedTrigger)) continue;
        seen.add(normalizedTrigger);
        const rawId = typeof entry === "object" ? (entry as any).id : undefined;
        result.push({
            id: typeof rawId === "string" && rawId.trim() ? rawId : createReminderId(),
            trigger: normalizedTrigger
        });
    }
    return result;
}

/** 官方 OpenAPI（open/v1）的 reminders 是 `["TRIGGER:..."]` 字符串数组。 */
export function serializeTaskRemindersForDida(value: unknown): string[] {
    return normalizeTaskReminders(value).map(reminder => reminder.trigger);
}

export interface ReminderScheduleShape {
    startDate?: string | Date | null;
    dueDate?: string | Date | null;
    isAllDay?: boolean;
}

/**
 * 「结束时」提醒是否适用于当前日程：只对非全天、开始与结束时刻不同（真正时间段）的任务有效。
 * 时间点任务（无 startDate、start == due，或全天）没有独立的结束时刻，RELATED=END 会与准时提醒落在同一时刻。
 */
export function scheduleSupportsEndReminders(schedule: ReminderScheduleShape | null | undefined): boolean {
    if (!schedule || schedule.isAllDay === true) return false;
    if (!schedule.startDate || !schedule.dueDate) return false;
    const start = new Date(schedule.startDate);
    const due = new Date(schedule.dueDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(due.getTime())) return false;
    return due.getTime() > start.getTime();
}

/** 按日程清洗提醒：时间点/全天任务自动丢弃「结束时」类提醒，其余提醒与 id 原样保留。 */
export function filterTaskRemindersForSchedule(
    reminders: unknown,
    schedule: ReminderScheduleShape | null | undefined
): TaskReminder[] {
    const normalized = normalizeTaskReminders(reminders);
    if (normalized.length === 0) return [];
    if (scheduleSupportsEndReminders(schedule)) return normalized;
    return normalized.filter(reminder => {
        const info = parseReminderTriggerInfo(reminder.trigger);
        return !!info && !info.relatedEnd;
    });
}

export interface AutoReminderSettings {
    autoReminderOnPointTime?: boolean;
    autoReminderOnRangeStart?: boolean;
    autoReminderOnRangeEnd?: boolean;
}

/**
 * 把「日期/时间选择结果 + 已有提醒 + 自动提醒设置」合成最终提醒列表。
 * - `value.reminders` 已给出（用户在日期选择器里动过提醒，或调用方显式指定）时原样采用；
 * - 否则已有提醒优先保留，不覆盖用户/云端配置；
 * - 没有提醒且时间是具体时刻时，按设置自动补：
 *   - 时间点 / 时间段开始：开始时准时提醒（`TRIGGER:PT0S`，相对开始时间）
 *   - 时间段结束：结束时提醒（`TRIGGER;RELATED=END:PT0S`，相对结束时间）
 */
export function resolveTaskRemindersForSchedule(
    value: TaskScheduleValue | null | undefined,
    existing: unknown,
    settings?: AutoReminderSettings | null
): TaskReminder[] {
    if (!value || !value.dueDate) return [];
    if (value.reminders !== undefined) return filterTaskRemindersForSchedule(value.reminders, value);
    const current = filterTaskRemindersForSchedule(existing, value);
    if (current.length > 0) return current;
    if (value.isAllDay) return [];
    const due = new Date(value.dueDate);
    if (Number.isNaN(due.getTime())) return [];
    const start = value.startDate ? new Date(value.startDate) : null;
    const hasValidStart = !!start && !Number.isNaN(start.getTime());
    const presets: ReminderPreset[] = [];
    if (hasValidStart) {
        if (settings?.autoReminderOnRangeStart) presets.push({ offsetMs: 0, relatedEnd: false });
        if (settings?.autoReminderOnRangeEnd) presets.push({ offsetMs: 0, relatedEnd: true });
    } else if (settings?.autoReminderOnPointTime) {
        presets.push({ offsetMs: 0, relatedEnd: false });
    }
    const seen = new Set<string>();
    const result: TaskReminder[] = [];
    for (const preset of presets) {
        const trigger = formatReminderTrigger(preset.offsetMs, preset.relatedEnd);
        if (seen.has(trigger)) continue;
        seen.add(trigger);
        result.push(createTaskReminder(preset.offsetMs, preset.relatedEnd));
    }
    return result;
}

/** 日程选择器里可选的提醒档位（全部相对开始时间；时间段额外提供「结束时」）。 */
export function getReminderPresetOptions(isAllDay: boolean, isRange: boolean = false): ReminderPreset[] {
    if (isAllDay) {
        return [
            { offsetMs: 9 * REMINDER_HOUR_MS, relatedEnd: false },
            { offsetMs: 12 * REMINDER_HOUR_MS, relatedEnd: false },
            { offsetMs: 18 * REMINDER_HOUR_MS, relatedEnd: false },
            { offsetMs: -15 * REMINDER_HOUR_MS, relatedEnd: false }
        ];
    }
    const startRelative: ReminderPreset[] = [
        { offsetMs: 0, relatedEnd: false },
        { offsetMs: -5 * REMINDER_MINUTE_MS, relatedEnd: false },
        { offsetMs: -15 * REMINDER_MINUTE_MS, relatedEnd: false },
        { offsetMs: -30 * REMINDER_MINUTE_MS, relatedEnd: false },
        { offsetMs: -1 * REMINDER_HOUR_MS, relatedEnd: false },
        { offsetMs: -2 * REMINDER_HOUR_MS, relatedEnd: false },
        { offsetMs: -1 * REMINDER_DAY_MS, relatedEnd: false }
    ];
    if (!isRange) return startRelative;
    // 时间段：准时（开始）→ 结束时 → 提前…
    return [startRelative[0], { offsetMs: 0, relatedEnd: true }, ...startRelative.slice(1)];
}

/** 兼容旧调用：只要偏移量列表（不含 RELATED=END 的额外项）。 */
export function getReminderPresetOffsets(isAllDay: boolean): number[] {
    return getReminderPresetOptions(isAllDay, false).map(preset => preset.offsetMs);
}

function pad2(value: number): string {
    return String(value).padStart(2, "0");
}

function formatClock(minutesInDay: number): string {
    const hours = Math.floor(minutesInDay / 60);
    const minutes = minutesInDay % 60;
    return `${pad2(hours)}:${pad2(minutes)}`;
}

export type ReminderTranslate = (key: MessageKey, params?: MessageParams) => string;

function formatDuration(offsetMs: number, t: ReminderTranslate): string {
    const totalMinutes = Math.max(1, Math.round(Math.abs(offsetMs) / REMINDER_MINUTE_MS));
    if (totalMinutes % 1440 === 0) {
        return t("reminder.duration.days", { count: totalMinutes / 1440 });
    }
    if (totalMinutes % 60 === 0) {
        return t("reminder.duration.hours", { count: totalMinutes / 60 });
    }
    if (totalMinutes > 60) {
        return t("reminder.duration.hoursMinutes", {
            hours: Math.floor(totalMinutes / 60),
            minutes: totalMinutes % 60
        });
    }
    return t("reminder.duration.minutes", { count: totalMinutes });
}

export interface ReminderDescriptionOptions {
    isAllDay?: boolean;
    translate: ReminderTranslate;
}

/** 提醒的菜单/列表文案：与官方 App 的 Trigger 文案口径一致。 */
export function describeReminder(reminder: TaskReminder | null | undefined, options: ReminderDescriptionOptions): string {
    const t = options.translate;
    const info = reminder ? parseReminderTriggerInfo(reminder.trigger) : null;
    if (!info) return t("reminder.title");
    const { offsetMs, relatedEnd } = info;
    if (options.isAllDay) {
        if (relatedEnd && offsetMs === 0) return t("reminder.atEnd");
        const totalMinutes = Math.round(offsetMs / REMINDER_MINUTE_MS);
        const dayOffset = Math.floor(totalMinutes / 1440);
        const minutesInDay = ((totalMinutes % 1440) + 1440) % 1440;
        const time = formatClock(minutesInDay);
        if (dayOffset === 0) return t("reminder.sameDayAt", { time });
        if (dayOffset < 0) return t("reminder.daysBeforeAt", { days: -dayOffset, time });
        return t("reminder.daysAfterAt", { days: dayOffset, time });
    }
    if (offsetMs === 0) return relatedEnd ? t("reminder.atEnd") : t("reminder.onTime");
    const duration = formatDuration(offsetMs, t);
    if (relatedEnd) {
        return offsetMs < 0
            ? t("reminder.beforeEnd", { duration })
            : t("reminder.afterEnd", { duration });
    }
    return offsetMs < 0 ? t("reminder.before", { duration }) : t("reminder.after", { duration });
}

/**
 * 提醒实际触发时间：与官方 App `ew9.f()` 一致——
 * 普通提醒相对开始时间（没有 startDate 时用 dueDate 兜底）；RELATED=END 相对结束时间。
 */
export function getTaskReminderFireTime(
    task: Pick<DidaTask, "dueDate" | "startDate">,
    reminder: TaskReminder
): number | null {
    const info = parseReminderTriggerInfo(reminder.trigger);
    if (!info) return null;
    const baseValue = info.relatedEnd
        ? (task.dueDate || task.startDate)
        : (task.startDate || task.dueDate);
    if (!baseValue) return null;
    const base = new Date(baseValue);
    if (Number.isNaN(base.getTime())) return null;
    return base.getTime() + info.offsetMs;
}

/** 用于列表/详情展示的提醒摘要（多条时显示数量，避免挤占日期行）。 */
export function summarizeTaskReminders(
    reminders: unknown,
    options: ReminderDescriptionOptions
): string {
    const normalized = normalizeTaskReminders(reminders);
    if (normalized.length === 0) return "";
    if (normalized.length === 1) return describeReminder(normalized[0], options);
    return options.translate("reminder.count", { count: normalized.length });
}
