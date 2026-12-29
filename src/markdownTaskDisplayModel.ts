import { ParsedTaskLine, rruleToTasksRepeat } from "./taskLineFormat";
import { getTaskPriorityClassName } from "./taskViewModel";

export type MarkdownTaskMetaKind = "date" | "time" | "priority" | "repeat" | "project";

export interface MarkdownTaskMetaItem {
    kind: MarkdownTaskMetaKind;
    text: string;
    icon: string;
    className?: string;
    ariaLabel?: string;
}

function parseDate(value: string | null | undefined): Date | null {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

function formatDateLabel(date: Date): string {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatClock(date: Date): string {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 把 Markdown 行解析出的字段转成展示用 meta 列表；只用于显示，不参与回写。 */
export function buildMarkdownTaskMetaItems(parsed: ParsedTaskLine): MarkdownTaskMetaItem[] {
    const items: MarkdownTaskMetaItem[] = [];
    const dueDate = parseDate(parsed.dueDate);
    const startDate = parseDate(parsed.startDate);
    if (dueDate) {
        items.push({ kind: "date", icon: "calendar", text: formatDateLabel(dueDate) });
    }
    if (!parsed.isAllDay && dueDate) {
        const start = startDate || dueDate;
        const sameMoment = start.getTime() === dueDate.getTime();
        items.push({
            kind: "time",
            icon: "clock",
            text: sameMoment ? formatClock(dueDate) : `${formatClock(start)}–${formatClock(dueDate)}`
        });
    }
    if (parsed.priority) {
        const priorityLabel = parsed.priority === 5 ? "high" : parsed.priority === 3 ? "medium" : "low";
        items.push({
            kind: "priority",
            icon: "flag",
            text: "",
            className: getTaskPriorityClassName(parsed.priority),
            ariaLabel: priorityLabel
        });
    }
    if (parsed.repeatFlag) {
        items.push({
            kind: "repeat",
            icon: "repeat",
            text: rruleToTasksRepeat(parsed.repeatFlag) || parsed.repeatFlag
        });
        return appendProject(items, parsed);
    }
    return appendProject(items, parsed);
}

function appendProject(items: MarkdownTaskMetaItem[], parsed: ParsedTaskLine): MarkdownTaskMetaItem[] {
    if (parsed.projectName) {
        items.push({ kind: "project", icon: "folder", text: parsed.projectName });
    }
    return items;
}
