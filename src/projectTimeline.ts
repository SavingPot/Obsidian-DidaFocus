import { addDays, startOfDay } from "./dateUtils";
import { calendarDayDiff } from "./relativeDate";
import { shiftTaskScheduleDates, TaskScheduleSource, TaskScheduleValue } from "./taskSchedule";
import type { TaskScheduleInput } from "./types";

export type ProjectTimelineScale = "day" | "week" | "month";

export type ProjectTimelineResizeEdge = "start" | "due";

/** 日刻度单页自然日数（窗口以锚定日为中心，翻页按此步长无缝平铺）。 */
export const PROJECT_TIMELINE_DAY_PAGE_DAYS = 28;
/** 周刻度单页周数（每页 56 个自然日）。 */
export const PROJECT_TIMELINE_WEEK_PAGE_WEEKS = 8;
/** 月刻度单页月数（窗口覆盖 3 个完整自然月，中间月为锚定月）。 */
export const PROJECT_TIMELINE_MONTH_PAGE_MONTHS = 3;

export interface ProjectTimelineDayCell {
    /** 当地 0 点。 */
    date: Date;
    /** 相对窗口首日的自然日偏移（0 起）。 */
    offset: number;
    year: number;
    /** 1–12。 */
    month: number;
    /** 1–31。 */
    day: number;
    /** 0（周日）～6（周六）。 */
    weekday: number;
    isWeekend: boolean;
    isToday: boolean;
    /** 周一为一周起点。 */
    isWeekStart: boolean;
    isMonthStart: boolean;
}

export interface ProjectTimelineAxisSegment {
    /** 段首日当地 0 点（含）。 */
    startDate: Date;
    /** 段末日当地 0 点（含）。 */
    endDate: Date;
    startOffset: number;
    /** 含首尾的段内自然日数。 */
    daySpan: number;
}

export interface ProjectTimelineMonthSegment extends ProjectTimelineAxisSegment {
    year: number;
    /** 1–12。 */
    month: number;
}

export interface ProjectTimelineColumn extends ProjectTimelineAxisSegment {
    scale: ProjectTimelineScale;
    year: number;
    /** 1–12，取段首所在月。 */
    month: number;
}

export interface ProjectTimelineAxis {
    scale: ProjectTimelineScale;
    /** 窗口首日当地 0 点（含）。 */
    startDate: Date;
    /** 窗口末日当地 0 点（含）；`dayCount` 为空窗口时为 null。 */
    endDate: Date | null;
    dayCount: number;
    days: ProjectTimelineDayCell[];
    /** 与窗口相交的月份标题段（按时间顺序）。 */
    months: ProjectTimelineMonthSegment[];
    /** 刻度列：日模式每天一列，周模式每周一列（首列可从非周一开始），月模式每月一列。 */
    columns: ProjectTimelineColumn[];
    /** 今天在窗口内的自然日偏移，不在窗口内为 null。 */
    todayOffset: number | null;
}

export interface ProjectTimelineAxisOptions {
    startDate: Date;
    dayCount: number;
    scale: ProjectTimelineScale;
    /** 计算「今天」标记的基准时间，默认当前时间。 */
    now?: Date;
}

export interface ProjectTimelineTaskSpan {
    /** 起始自然日当地 0 点（含）。 */
    startDate: Date;
    /** 结束自然日当地 0 点（含，全天与定时任务都含结束日）。 */
    endDate: Date;
    /** 含首尾的自然日数。 */
    daySpan: number;
    isAllDay: boolean;
    /** 非全天且只有截止日期或起止时刻相同的单点时间任务。 */
    isPoint: boolean;
}

export interface ProjectTimelineTaskPlacement extends ProjectTimelineTaskSpan {
    /** 未裁剪起始日相对窗口首日的偏移（可为负）。 */
    startOffset: number;
    /** 未裁剪结束日相对窗口首日的偏移（含，可大于 dayCount - 1）。 */
    endOffset: number;
    visibleStartOffset: number;
    /** 裁剪后结束偏移（含）。 */
    visibleEndOffset: number;
    visibleDaySpan: number;
    continuesBefore: boolean;
    continuesAfter: boolean;
}

export interface ProjectTimelineLaneEntry<T = TaskScheduleSource> {
    task: T;
    span: ProjectTimelineTaskSpan;
    /** 0 起的泳道下标；同一泳道内任意两个任务条不占同一个自然日。 */
    lane: number;
}

export interface ProjectTimelineLaneLayout<T = TaskScheduleSource> {
    /** 按开始自然日升序排列的条目；无有效日期的任务不在其中。 */
    entries: ProjectTimelineLaneEntry<T>[];
    /** 实际使用的泳道数（空列表为 0，UI 行高请取 `Math.max(1, laneCount)`）。 */
    laneCount: number;
}

export interface ProjectTimelineDragDeltaInput {
    clientX: number;
    startClientX: number;
    scrollLeft?: number;
    startScrollLeft?: number;
    pixelsPerDay?: number;
}

function parseValidDate(value: string | Date | null | undefined): Date | null {
    if (value === null || value === undefined || value === "") return null;
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function daysInMonth(year: number, monthIndex: number): number {
    return new Date(year, monthIndex + 1, 0).getDate();
}

/** 当地周一 0 点（周日归到刚过去的周一）。 */
export function startOfProjectTimelineWeek(date: Date): Date {
    const day = startOfDay(date);
    return addDays(day, -((day.getDay() + 6) % 7));
}

/** 当地当月 1 日 0 点。 */
export function startOfProjectTimelineMonth(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
}

/** 按当地日历月平移，日号超出目标月天数时钳到月末（如 1/31 + 1 月 = 2 月末）。 */
export function addProjectTimelineMonths(date: Date, months: number): Date {
    const result = new Date(date.getTime());
    const dayOfMonth = result.getDate();
    result.setDate(1);
    result.setMonth(result.getMonth() + months);
    result.setDate(Math.min(dayOfMonth, daysInMonth(result.getFullYear(), result.getMonth())));
    return result;
}

function monthSpanDayCount(startDate: Date, months: number): number {
    const endExclusive = addProjectTimelineMonths(startDate, months);
    return Math.max(1, calendarDayDiff(endExclusive, startDate));
}

/**
 * 某页窗口的首日（当地 0 点）：
 * - day：锚定日往前 14 天（28 天窗口近似以锚定日为中心），每页 28 天；
 * - week：锚定周往前 4 周（56 天窗口，锚定周居中），每页 8 周；
 * - month：锚定月往前 1 个月（3 个完整自然月窗口，锚定月居中），每页 3 个月。
 */
export function getProjectTimelinePageStart(anchor: Date, scale: ProjectTimelineScale, pageOffset: number = 0): Date {
    const offset = Number.isFinite(pageOffset) ? Math.trunc(pageOffset) : 0;
    if (scale === "month") {
        const monthStart = startOfProjectTimelineMonth(anchor);
        return addProjectTimelineMonths(monthStart, offset * PROJECT_TIMELINE_MONTH_PAGE_MONTHS - 1);
    }
    if (scale === "week") {
        const weekStart = startOfProjectTimelineWeek(anchor);
        return addDays(weekStart, offset * PROJECT_TIMELINE_WEEK_PAGE_WEEKS * 7 - 28);
    }
    return addDays(startOfDay(anchor), offset * PROJECT_TIMELINE_DAY_PAGE_DAYS - Math.floor(PROJECT_TIMELINE_DAY_PAGE_DAYS / 2));
}

/** 以 anchor 为中心（月模式按 3 个整月）生成一页日期轴，pageOffset 为相对该页的翻页偏移。 */
export function getProjectTimelineWindow(
    anchor: Date,
    scale: ProjectTimelineScale,
    pageOffset: number = 0,
    now: Date = new Date()
): ProjectTimelineAxis {
    const startDate = getProjectTimelinePageStart(anchor, scale, pageOffset);
    let dayCount: number;
    if (scale === "month") {
        dayCount = monthSpanDayCount(startDate, PROJECT_TIMELINE_MONTH_PAGE_MONTHS);
    } else if (scale === "week") {
        dayCount = PROJECT_TIMELINE_WEEK_PAGE_WEEKS * 7;
    } else {
        dayCount = PROJECT_TIMELINE_DAY_PAGE_DAYS;
    }
    return buildProjectTimelineAxis({ startDate, dayCount, scale, now });
}

/** 在已有窗口基础上按页平移（direction 传 ±1 表示上一页/下一页），窗口保持无缝平铺。 */
export function shiftProjectTimelineWindow(
    window: { startDate: Date; dayCount: number },
    scale: ProjectTimelineScale,
    pageOffset: number
): { startDate: Date; endDate: Date; dayCount: number } {
    const baseStart = startOfDay(window.startDate);
    const offset = Number.isFinite(pageOffset) ? Math.trunc(pageOffset) : 0;
    if (scale === "month") {
        const startDate = addProjectTimelineMonths(startOfProjectTimelineMonth(baseStart), offset * PROJECT_TIMELINE_MONTH_PAGE_MONTHS);
        const dayCount = monthSpanDayCount(startDate, PROJECT_TIMELINE_MONTH_PAGE_MONTHS);
        return { startDate, endDate: addDays(startDate, dayCount - 1), dayCount };
    }
    const currentCount = Math.max(1, Math.floor(window.dayCount));
    const dayCount = currentCount;
    const startDate = addDays(baseStart, offset * currentCount);
    return { startDate, endDate: addDays(startDate, dayCount - 1), dayCount };
}

/** 按指定窗口起点与自然日数生成完整日期轴；startDate 无效或 dayCount 非法时返回空窗口（dayCount = 0）。 */
export function buildProjectTimelineAxis(options: ProjectTimelineAxisOptions): ProjectTimelineAxis {
    const { scale } = options;
    const startDate = startOfDay(options.startDate);
    const dayCount = Number.isFinite(options.dayCount) ? Math.max(0, Math.floor(options.dayCount)) : 0;
    if (!Number.isFinite(startDate.getTime()) || dayCount === 0) {
        return { scale, startDate, endDate: null, dayCount: 0, days: [], months: [], columns: [], todayOffset: null };
    }

    const nowDay = startOfDay(options.now || new Date());
    const todayKey = Number.isFinite(nowDay.getTime()) ? nowDay.getTime() : NaN;
    const days: ProjectTimelineDayCell[] = [];
    for (let offset = 0; offset < dayCount; offset++) {
        const date = addDays(startDate, offset);
        const weekday = date.getDay();
        days.push({
            date,
            offset,
            year: date.getFullYear(),
            month: date.getMonth() + 1,
            day: date.getDate(),
            weekday,
            isWeekend: weekday === 0 || weekday === 6,
            isToday: date.getTime() === todayKey,
            isWeekStart: weekday === 1,
            isMonthStart: date.getDate() === 1
        });
    }

    const endDate = days[dayCount - 1].date;
    const todayCell = days.find(cell => cell.isToday);
    const todayOffset = todayCell ? todayCell.offset : null;

    const months: ProjectTimelineMonthSegment[] = [];
    const columns: ProjectTimelineColumn[] = [];

    for (let i = 0; i < days.length; i++) {
        const cell = days[i];
        if (i === 0 || cell.isMonthStart) {
            months.push({
                year: cell.year,
                month: cell.month,
                startDate: cell.date,
                endDate: cell.date,
                startOffset: cell.offset,
                daySpan: 1
            });
        } else {
            const last = months[months.length - 1];
            last.endDate = cell.date;
            last.daySpan += 1;
        }

        const startsColumn = i === 0
            || (scale === "day")
            || (scale === "week" && cell.isWeekStart)
            || (scale === "month" && cell.isMonthStart);
        if (startsColumn) {
            columns.push({
                scale,
                year: cell.year,
                month: cell.month,
                startDate: cell.date,
                endDate: cell.date,
                startOffset: cell.offset,
                daySpan: 1
            });
        } else {
            const last = columns[columns.length - 1];
            last.endDate = cell.date;
            last.daySpan += 1;
        }
    }

    return { scale, startDate, endDate, dayCount, days, months, columns, todayOffset };
}

/** 日期相对窗口起点的自然日偏移（按当地日历日，跨 DST 无误差）；无效日期返回 null。 */
export function getProjectTimelineDayOffset(date: Date | string | null | undefined, windowStart: Date): number | null {
    const parsed = parseValidDate(date);
    const base = startOfDay(windowStart);
    if (!parsed || !Number.isFinite(base.getTime())) return null;
    return calendarDayDiff(parsed, base);
}

/** 窗口起点加 dayOffset 个自然日后的当地 0 点（用 addDays 走本地日历，跨 DST 安全）。 */
export function getProjectTimelineDateAtOffset(windowStart: Date, dayOffset: number): Date {
    return addDays(startOfDay(windowStart), Number.isFinite(dayOffset) ? Math.trunc(dayOffset) : 0);
}

/**
 * 任务的自然日跨度（本地模型全天/时间段的结束日均按「含结束日」处理）：
 * - 只有 dueDate（含单点时间）：单日；
 * - 全天范围：`startOfDay(startDate)` ～ `startOfDay(dueDate)`（含结束日，12/30～01/03 为 5 天）；
 * - 定时跨日：按起止各自所在自然日（如 12/30 20:00～01/02 08:00 跨 4 个自然日）；
 * - 无有效日期返回 null。
 */
export function getProjectTimelineTaskSpan(task: TaskScheduleSource | null | undefined): ProjectTimelineTaskSpan | null {
    if (!task) return null;
    const start = parseValidDate(task.startDate);
    const due = parseValidDate(task.dueDate);
    if (!start && !due) return null;

    const isAllDay = task.isAllDay === true;
    const anchor = due || start!;
    const endDay = startOfDay(due || start!);
    let startDay = start ? startOfDay(start) : startOfDay(anchor);
    if (startDay.getTime() > endDay.getTime()) startDay = new Date(endDay.getTime());

    const daySpan = calendarDayDiff(endDay, startDay) + 1;
    const isPoint = !isAllDay && !!due && (!start || start.getTime() === due.getTime());
    return {
        startDate: startDay,
        endDate: endDay,
        daySpan: Math.max(1, daySpan),
        isAllDay,
        isPoint
    };
}

/**
 * 把任务跨度放入可见窗口并做自然日裁剪。返回 null 表示无有效日期、窗口非法或任务与窗口无交集。
 * `visibleStartOffset` / `visibleDaySpan` 可直接乘每日像素宽度得到长条 left / width。
 */
export function placeProjectTimelineTaskInWindow(
    task: TaskScheduleSource | null | undefined,
    window: { startDate: Date; dayCount: number } | null | undefined
): ProjectTimelineTaskPlacement | null {
    const span = getProjectTimelineTaskSpan(task);
    if (!span || !window) return null;
    const windowStart = startOfDay(window.startDate);
    const dayCount = Math.floor(window.dayCount);
    if (!Number.isFinite(windowStart.getTime()) || !Number.isFinite(dayCount) || dayCount < 1) return null;

    const startOffset = calendarDayDiff(span.startDate, windowStart);
    const endOffset = calendarDayDiff(span.endDate, windowStart);
    if (endOffset < 0 || startOffset > dayCount - 1) return null;

    const visibleStartOffset = Math.max(0, startOffset);
    const visibleEndOffset = Math.min(dayCount - 1, endOffset);
    return {
        ...span,
        startOffset,
        endOffset,
        visibleStartOffset,
        visibleEndOffset,
        visibleDaySpan: visibleEndOffset - visibleStartOffset + 1,
        continuesBefore: startOffset < 0,
        continuesAfter: endOffset > dayCount - 1
    };
}

/**
 * 单个清单（泳道行）内的泳道分配：
 * - 按开始自然日升序、结束自然日升序稳定排序；
 * - 贪心分配第一个不与已有条目共占自然日的泳道（首尾相接的不同自然日可共用泳道）；
 * - 泳道基于完整跨度而非窗口裁剪结果，横向滚动时泳道号保持稳定。
 */
export function layoutProjectTimelineLanes<T extends TaskScheduleSource>(
    tasks: readonly T[] | null | undefined
): ProjectTimelineLaneLayout<T> {
    const withSpan = (Array.isArray(tasks) ? tasks : [])
        .map((task, index) => ({ task, span: getProjectTimelineTaskSpan(task), index }))
        .filter((item): item is { task: T; span: ProjectTimelineTaskSpan; index: number } => item.span !== null)
        .sort((a, b) => a.span.startDate.getTime() - b.span.startDate.getTime()
            || a.span.endDate.getTime() - b.span.endDate.getTime()
            || a.index - b.index);

    const laneEndDays: number[] = [];
    const entries: ProjectTimelineLaneEntry<T>[] = withSpan.map(item => {
        const startMs = item.span.startDate.getTime();
        let lane = -1;
        for (let i = 0; i < laneEndDays.length; i++) {
            if (startMs > laneEndDays[i]) {
                lane = i;
                break;
            }
        }
        if (lane === -1) {
            lane = laneEndDays.length;
            laneEndDays.push(item.span.endDate.getTime());
        } else {
            laneEndDays[lane] = item.span.endDate.getTime();
        }
        return { task: item.task, span: item.span, lane };
    });

    return { entries, laneCount: laneEndDays.length };
}

/**
 * 整体移动：按自然日平移，复用 `shiftTaskScheduleDates` 保留原时刻、全天标记与 `repeatFlag`；
 * 单点（start == due 或只有 due）仍返回 due-only。无效输入返回 null。
 */
export function moveProjectTimelineTaskSchedule(
    source: TaskScheduleSource | null | undefined,
    deltaDays: number
): TaskScheduleValue | null {
    if (!source || !Number.isFinite(deltaDays)) return null;
    const days = Math.round(deltaDays);
    const result = shiftTaskScheduleDates(source, days);
    if (!result || !result.dueDate || !Number.isFinite(result.dueDate.getTime())) return null;
    if (result.startDate && !Number.isFinite(result.startDate.getTime())) return null;
    return result;
}

function atClockTimeOf(day: Date, clockSource: Date): Date {
    const result = startOfDay(day);
    result.setHours(clockSource.getHours(), clockSource.getMinutes(), clockSource.getSeconds(), clockSource.getMilliseconds());
    return result;
}

/**
 * 左右缩放：只改起止自然日并保留原有时刻（`start` 侧取原 start 时刻，无 start 时取 due 时刻；`due` 侧取原 due 时刻）。
 * - `edge = "start"`：开始日改为目标日（不晚于原结束日），结束日不变；
 * - `edge = "due"`：结束日改为目标日（不早于原开始日），开始日不变；
 * - 结果起止在同一天时：全天恢复 due-only；原本为非全天真实区间且 `startClock < dueClock` 的保留当日
 *   原开始/结束时刻（不降级成 due-only）；原本 due-only/单点或跨午夜时刻无法同日保序时才恢复 due-only；
 * - 全天返回当地 0 点日期，`isAllDay` 与 `repeatFlag` 保留；无效日期返回 null。
 */
export function resizeProjectTimelineTaskSchedule(
    source: TaskScheduleSource | null | undefined,
    edge: ProjectTimelineResizeEdge,
    targetDate: Date | string
): TaskScheduleValue | null {
    if (!source) return null;
    const target = parseValidDate(targetDate);
    const rawStart = parseValidDate(source.startDate);
    const rawDue = parseValidDate(source.dueDate);
    const dueBase = rawDue || rawStart;
    if (!target || !dueBase) return null;

    const targetDay = startOfDay(target);
    const origEndDay = startOfDay(dueBase);
    let origStartDay = rawStart ? startOfDay(rawStart) : new Date(origEndDay.getTime());
    if (origStartDay.getTime() > origEndDay.getTime()) origStartDay = new Date(origEndDay.getTime());

    let startDay = origStartDay;
    let endDay = origEndDay;
    if (edge === "start") {
        startDay = targetDay.getTime() > origEndDay.getTime() ? origEndDay : targetDay;
    } else {
        endDay = targetDay.getTime() < origStartDay.getTime() ? origStartDay : targetDay;
    }

    const isAllDay = source.isAllDay === true;
    const repeatFlag = source.repeatFlag || null;
    const startClock = rawStart || dueBase;
    if (startDay.getTime() === endDay.getTime()) {
        const canKeepSameDayClockOrder = !isAllDay
            && !!rawStart && !!rawDue
            && rawStart.getTime() < rawDue.getTime()
            && (startClock.getHours() * 60 + startClock.getMinutes()) < (dueBase.getHours() * 60 + dueBase.getMinutes());
        if (canKeepSameDayClockOrder) {
            return {
                startDate: atClockTimeOf(startDay, startClock),
                dueDate: atClockTimeOf(endDay, dueBase),
                isAllDay: false,
                repeatFlag
            };
        }
        return {
            startDate: null,
            dueDate: isAllDay ? startOfDay(endDay) : atClockTimeOf(endDay, dueBase),
            isAllDay,
            repeatFlag
        };
    }

    return {
        startDate: isAllDay ? startOfDay(startDay) : atClockTimeOf(startDay, startClock),
        dueDate: isAllDay ? startOfDay(endDay) : atClockTimeOf(endDay, dueBase),
        isAllDay,
        repeatFlag
    };
}

/** 按自然日位移缩放（内部用 addDays 作用于被拖把手所在日，再换算成目标日）。 */
export function resizeProjectTimelineTaskScheduleByDays(
    source: TaskScheduleSource | null | undefined,
    edge: ProjectTimelineResizeEdge,
    deltaDays: number
): TaskScheduleValue | null {
    if (!source || !Number.isFinite(deltaDays)) return null;
    const span = getProjectTimelineTaskSpan(source);
    if (!span) return null;
    const handleDay = edge === "start" ? span.startDate : span.endDate;
    const targetDay = addDays(handleDay, Math.round(deltaDays));
    return resizeProjectTimelineTaskSchedule(source, edge, targetDay);
}

/**
 * 空白区域拖选新建范围（默认全天）：正反方向拖选均可，自动取两日的较早/较晚者。
 * 同一天只拖选一天时返回 due-only 全天（`startDate: null`）；无效日期返回 null。
 */
export function createProjectTimelineDragSchedule(
    startDay: Date | string,
    endDay: Date | string,
    repeatFlag: string | null = null
): TaskScheduleValue | null {
    const aDate = parseValidDate(startDay);
    const bDate = parseValidDate(endDay);
    if (!aDate || !bDate) return null;
    const a = startOfDay(aDate);
    const b = startOfDay(bDate);
    const from = a.getTime() <= b.getTime() ? a : b;
    const to = a.getTime() <= b.getTime() ? b : a;
    return {
        startDate: from.getTime() === to.getTime() ? null : from,
        dueDate: to,
        isAllDay: true,
        repeatFlag: repeatFlag || null
    };
}

/**
 * 解析任务所属泳道 key：当原始 `task.projectId` 为空但 `projectName` 有值时优先按名称匹配 `laneByName`，
 * 避免 `resolveTaskProjectInfo` 把 `projectId` 兜底成 `"inbox"` 后将本地清单任务误放进收集箱。
 */
export function resolveProjectTimelineLaneKey(
    task: { projectId?: string | null; projectName?: string | null },
    resolvedInfo: { id: string; name: string },
    laneById: Map<string, string>,
    laneByName: Map<string, string>
): string | undefined {
    const rawId = (task.projectId || "").trim();
    const rawName = (task.projectName || "").trim();
    if (!rawId && rawName) {
        const byName = laneByName.get(rawName) || laneByName.get(task.projectName || "");
        if (byName) return byName;
    }
    return (resolvedInfo.id && laneById.get(resolvedInfo.id)) || (resolvedInfo.name && laneByName.get(resolvedInfo.name)) || undefined;
}

/** 转成新建弹窗 `defaultSchedule` 所需的字符串日期 `TaskScheduleInput`。 */
export function toTaskScheduleInput(value: TaskScheduleValue | null | undefined): TaskScheduleInput | null {
    if (!value) return null;
    const start = value.startDate ? new Date(value.startDate) : null;
    const due = value.dueDate ? new Date(value.dueDate) : null;
    return {
        startDate: start && Number.isFinite(start.getTime()) ? start.toISOString() : null,
        dueDate: due && Number.isFinite(due.getTime()) ? due.toISOString() : null,
        isAllDay: value.isAllDay === true,
        repeatFlag: value.repeatFlag || null,
        ...(value.reminders !== undefined ? { reminders: value.reminders } : {})
    };
}

/**
 * 横向拖拽位移像素：指针位移 + 容器滚动位移（自动滚动时 clientX 不动而 scrollLeft 增加，内容相对指针仍在移动）。
 */
export function getProjectTimelineDragDeltaPx(input: ProjectTimelineDragDeltaInput): number {
    if (!input || !Number.isFinite(input.clientX) || !Number.isFinite(input.startClientX)) return 0;
    const scrollLeft = Number.isFinite(input.scrollLeft) ? input.scrollLeft! : 0;
    const startScrollLeft = Number.isFinite(input.startScrollLeft) ? input.startScrollLeft! : 0;
    return (input.clientX - input.startClientX) + (scrollLeft - startScrollLeft);
}

/** 横向拖拽吸附的自然日位移（四舍五入为整数天）；pixelsPerDay 非正数或非法时返回 0。 */
export function getProjectTimelineDragDeltaDays(input: ProjectTimelineDragDeltaInput): number {
    const pixelsPerDay = input?.pixelsPerDay;
    if (!Number.isFinite(pixelsPerDay) || pixelsPerDay! <= 0) return 0;
    return Math.round(getProjectTimelineDragDeltaPx(input) / pixelsPerDay!);
}
