import { DidaTask } from "./types";
import { areTaskTagsEqual, normalizeTaskTags, ParsedTaskLine, rruleToTasksRepeat, tasksRepeatToRRule } from "./taskLineFormat";
import { filterTaskRemindersForSchedule } from "./taskReminders";

export interface MarkdownTaskFieldChanges {
    title: boolean;
    schedule: boolean;
    priority: boolean;
    repeat: boolean;
    tags: boolean;
    changed: boolean;
}

function parseDateValue(value: unknown): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value as any);
    return Number.isFinite(date.getTime()) ? date : null;
}

function isSameLocalMinute(left: Date, right: Date): boolean {
    return left.getFullYear() === right.getFullYear()
        && left.getMonth() === right.getMonth()
        && left.getDate() === right.getDate()
        && left.getHours() === right.getHours()
        && left.getMinutes() === right.getMinutes();
}

export function canonicalRepeatFlag(flag?: string | null): string {
    const raw = (flag || "").trim();
    if (!raw) return "";
    const rrule = tasksRepeatToRRule(raw) || raw;
    return (rruleToTasksRepeat(rrule) || rrule).trim().toLowerCase();
}

function areSchedulesEqual(task: DidaTask, parsed: ParsedTaskLine): boolean {
    const taskScheduled = !!(task.startDate || task.dueDate);
    const parsedScheduled = !!(parsed.startDate || parsed.dueDate);
    if (!taskScheduled && !parsedScheduled) return true;
    if (taskScheduled !== parsedScheduled) return false;
    if ((task.isAllDay === true) !== (parsed.isAllDay === true)) return false;

    const taskDue = parseDateValue(task.dueDate);
    const parsedDue = parseDateValue(parsed.dueDate);
    if (!taskDue || !parsedDue || !isSameLocalMinute(taskDue, parsedDue)) return false;

    const taskStart = parseDateValue(task.startDate) || taskDue;
    const parsedStart = parseDateValue(parsed.startDate) || parsedDue;
    return isSameLocalMinute(taskStart, parsedStart);
}

export function applyParsedLineFieldChanges(task: DidaTask, parsed: ParsedTaskLine): MarkdownTaskFieldChanges {
    const title = !!parsed.title && parsed.title !== (task.title || "");
    const schedule = !areSchedulesEqual(task, parsed);
    const priority = (task.priority || 0) !== (parsed.priority || 0);
    const repeat = canonicalRepeatFlag(task.repeatFlag) !== canonicalRepeatFlag(parsed.repeatFlag);
    const tags = !areTaskTagsEqual(task.tags, parsed.tags);

    if (title) task.title = parsed.title;
    if (schedule) {
        if (!parsed.startDate && !parsed.dueDate) {
            task.startDate = null as any;
            task.dueDate = null as any;
            task.isAllDay = false;
            task.reminders = [];
        } else {
            task.startDate = parsed.startDate as any;
            task.dueDate = parsed.dueDate as any;
            task.isAllDay = parsed.isAllDay;
            task.reminders = filterTaskRemindersForSchedule(task.reminders, parsed);
        }
    }
    if (priority) task.priority = parsed.priority;
    if (repeat) task.repeatFlag = parsed.repeatFlag || undefined;
    if (tags) task.tags = normalizeTaskTags(parsed.tags);

    return {
        title,
        schedule,
        priority,
        repeat,
        tags,
        changed: title || schedule || priority || repeat || tags
    };
}
