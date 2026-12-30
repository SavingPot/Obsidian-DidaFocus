import { DidaTask } from "./types";
import { addDays } from "./dateUtils";
import { calendarDayDiff } from "./relativeDate";

export interface ParsedTaskLine {
    quotePrefix: string;
    indent: string;
    checkbox: string;
    title: string;
    didaId: string | null;
    startDate: string | null;
    dueDate: string | null;
    isAllDay: boolean;
    priority: number;
    repeatFlag: string | null;
    disconnected: boolean;
    projectName: string | null;
    tags: string[];
    hasTagsSection: boolean;
}

export interface TaskLineMetadata {
    checkbox?: " " | "x";
    title?: string;
    didaId?: string | null;
    startDate?: string | null;
    dueDate?: string | null;
    isAllDay?: boolean;
    priority?: number;
    repeatFlag?: string | null;
    disconnected?: boolean;
    projectName?: string | null;
    tags?: string[];
}

const DIDA_LINK_RE = /\[[^\]]*Dida[^\]]*\]\(obsidian:\/\/dida-task\?didaId=([a-zA-Z0-9]+)\)/;
const ANY_DIDA_LINK_RE = /\s*\[[^\]]*Dida[^\]]*\]\(obsidian:\/\/dida-task\?didaId=[a-zA-Z0-9]+\)\s*/g;
const TIME_RANGE_RE = /\[(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\]/;
const DUE_DATE_RE = /📅\s*(\d{4}-\d{2}-\d{2})/;
const DUE_DATE_RANGE_RE = /📅\s*(\d{4}-\d{2}-\d{2})\s*→\s*(\d{4}-\d{2}-\d{2})/;
const REPEAT_RE = /🔁\s*((?:every\s+.*?|(?:RRULE|ERULE|LUNAR):.*?))(?=\s+(?:📅|🔴|🟡|🔵|⚪|🚩|🏷️?|🗑️|\^)|$)/i;
const PRIORITY_RE = /🔴|🟡|🔵|⚪/g;
const DISCONNECTED_RE = /(?:^|\s)🗑️(?=\s|$)/;
const PROJECT_RE = /(?:^|\s)\^\[([^\]]+)\]/;
const TAGS_SECTION_RE = /🏷\uFE0F?(?:\s+#[^\s#]+)*/;
const TAG_TOKEN_RE = /#[^\s#]+/g;
const TAGS_MARKER = "🏷️";

export function normalizeTaskTags(tags?: string[] | null): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    (Array.isArray(tags) ? tags : []).forEach((tag) => {
        const clean = String(tag ?? "").trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        result.push(clean);
    });
    return result;
}

export function areTaskTagsEqual(a?: string[] | null, b?: string[] | null): boolean {
    const left = normalizeTaskTags(a).sort();
    const right = normalizeTaskTags(b).sort();
    return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function encodeTagToken(tag: string): string {
    // 只转义会破坏行格式的字符，中文等可读字符原样保留为 Obsidian 标签
    return tag.replace(/[%#\s()[\]]/g, (ch) => encodeURIComponent(ch));
}

function decodeTagToken(token: string): string {
    const raw = token.startsWith("#") ? token.slice(1) : token;
    try {
        return decodeURIComponent(raw);
    } catch (e) {
        return raw;
    }
}

export function parseTaskLine(line: string): ParsedTaskLine | null {
    const match = line.match(/^((?:(?:[ \t]*>[ \t]?))*)([ \t]*)-\s*\[([ xX])\]\s*(.*)$/);
    if (!match) return null;

    const quotePrefix = match[1] || "";
    const indent = match[2] || "";
    const checkbox = match[3].toLowerCase() === "x" ? "x" : " ";
    let body = match[4] || "";

    const linkMatch = body.match(DIDA_LINK_RE);
    const didaId = linkMatch ? linkMatch[1] : null;

    const timeRangeMatch = body.match(TIME_RANGE_RE);
    const dueDateMatch = body.match(DUE_DATE_RE);
    const dueDateRangeMatch = body.match(DUE_DATE_RANGE_RE);
    const repeatMatch = body.match(REPEAT_RE);
    const projectMatch = body.match(PROJECT_RE);
    const tagsMatch = body.match(TAGS_SECTION_RE);

    const priority = parsePriority(body);
    const repeatFlag = repeatMatch ? tasksRepeatToRRule(repeatMatch[1].trim()) : null;
    const disconnected = DISCONNECTED_RE.test(body);
    const projectName = projectMatch ? projectMatch[1] : null;
    const hasTagsSection = !!tagsMatch;
    const tags = tagsMatch
        ? normalizeTaskTags(Array.from(tagsMatch[0].matchAll(TAG_TOKEN_RE)).map(m => decodeTagToken(m[0])))
        : [];

    let startDate: string | null = null;
    let dueDate: string | null = null;
    let isAllDay = true;

    const bareDates = Array.from(body.matchAll(/\d{4}-\d{2}-\d{2}/g)).map(m => m[0]);
    let dueDay: string | null;
    let startDay: string | null;
    if (dueDateRangeMatch) {
        startDay = dueDateRangeMatch[1];
        dueDay = dueDateRangeMatch[2];
    } else {
        dueDay = dueDateMatch ? dueDateMatch[1] : (bareDates.length >= 1 ? bareDates[bareDates.length - 1] : null);
        startDay = bareDates.length >= 2 ? bareDates[0] : dueDay;
    }

    if (timeRangeMatch && dueDay) {
        const sh = parseInt(timeRangeMatch[1], 10);
        const sm = parseInt(timeRangeMatch[2], 10);
        const eh = parseInt(timeRangeMatch[3], 10);
        const em = parseInt(timeRangeMatch[4], 10);
        const startBase = startDay || dueDay;
        const dueBase = dueDay || startBase;
        startDate = makeLocalDateTime(startBase, sh, sm);
        dueDate = makeLocalDateTime(dueBase, eh, em);
        isAllDay = false;
    } else {
        if (dueDay) {
            dueDate = makeLocalDateTime(dueDay, 0, 0);
            startDate = startDay && startDay !== dueDay ? makeLocalDateTime(startDay, 0, 0) : dueDate;
        }
        isAllDay = true;
    }

    let title = body
        .replace(ANY_DIDA_LINK_RE, " ")
        .replace(TIME_RANGE_RE, " ")
        .replace(DUE_DATE_RANGE_RE, " ")
        .replace(DUE_DATE_RE, " ")
        .replace(TAGS_SECTION_RE, " ")
        .replace(REPEAT_RE, " ")
        .replace(PRIORITY_RE, " ")
        .replace(DISCONNECTED_RE, " ")
        .replace(PROJECT_RE, " ")
        .replace(/\s+\d{4}-\d{2}-\d{2}\s*/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    return { quotePrefix, indent, checkbox, title, didaId, startDate, dueDate, isAllDay, priority, repeatFlag, disconnected, projectName, tags, hasTagsSection };
}

/**
 * 解析带 Dida 链接的行，兼容被外部插件改写后的编号 / 项目符号列表项（如 `1. 标题 [🔗Dida](...)`）。
 * 这类行没有复选框，仅用于字段（标题 / 日期 / 优先级等）反向同步，不用于状态判断。
 */
export function parseLinkedTaskLine(line: string): ParsedTaskLine | null {
    const parsed = parseTaskLine(line);
    if (parsed?.didaId) return parsed;
    if (!line || !line.includes("obsidian://dida-task")) return null;
    const listMatch = line.match(/^((?:(?:[ \t]*>[ \t]?))*)([ \t]*)(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (!listMatch) return null;
    const body = (listMatch[3] || "")
        .replace(/✅\s*\d{4}-\d{2}-\d{2}/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!body.includes("obsidian://dida-task")) return null;
    const synthesized = parseTaskLine(`${listMatch[1] || ""}${listMatch[2] || ""}- [ ] ${body}`);
    return synthesized?.didaId ? synthesized : null;
}

function resolveMetadataStartDate(parsed: ParsedTaskLine, metadata: TaskLineMetadata): string | null {
    if (metadata.startDate !== undefined) return metadata.startDate;
    if (metadata.dueDate === undefined) return parsed.startDate;
    if (!metadata.dueDate) return null;
    const prevDue = parsed.dueDate ? new Date(parsed.dueDate) : null;
    const nextDue = new Date(metadata.dueDate);
    const prevStart = parsed.startDate ? new Date(parsed.startDate) : null;
    if (!prevDue || !prevStart || !Number.isFinite(prevDue.getTime()) || !Number.isFinite(prevStart.getTime()) || !Number.isFinite(nextDue.getTime())) {
        return parsed.startDate;
    }
    const prevDueDay = formatDateOnly(parsed.dueDate);
    const prevStartDay = formatDateOnly(parsed.startDate);
    if (prevDueDay && prevDueDay === prevStartDay) {
        // 单日行只改 dueDate：开始日按相同自然日差平移，避免旧开始日把新截止日拼成跨日范围
        return formatLocalDateTime(addDays(prevStart, calendarDayDiff(nextDue, prevDue)));
    }
    return parsed.startDate;
}

function mergeTaskLineMetadata(parsed: ParsedTaskLine, metadata: TaskLineMetadata): ParsedTaskLine {
    const mergedTags = metadata.tags !== undefined ? normalizeTaskTags(metadata.tags) : parsed.tags;
    return {
        ...parsed,
        ...metadata,
        checkbox: metadata.checkbox !== undefined ? metadata.checkbox : parsed.checkbox,
        title: metadata.title !== undefined ? metadata.title : parsed.title,
        didaId: metadata.didaId !== undefined ? metadata.didaId : parsed.didaId,
        startDate: resolveMetadataStartDate(parsed, metadata),
        dueDate: metadata.dueDate !== undefined ? metadata.dueDate : parsed.dueDate,
        isAllDay: metadata.isAllDay !== undefined ? metadata.isAllDay : parsed.isAllDay,
        priority: metadata.priority !== undefined ? metadata.priority : parsed.priority,
        repeatFlag: metadata.repeatFlag !== undefined ? metadata.repeatFlag : parsed.repeatFlag,
        disconnected: metadata.disconnected !== undefined ? metadata.disconnected : parsed.disconnected,
        projectName: metadata.projectName !== undefined ? metadata.projectName : parsed.projectName,
        tags: mergedTags,
        hasTagsSection: metadata.tags !== undefined ? mergedTags.length > 0 : parsed.hasTagsSection
    };
}

export function formatTaskLine(line: string, metadata: TaskLineMetadata, untitledLabel: string = "无标题任务"): string {
    const parsed = parseTaskLine(line);
    if (!parsed) return line;
    return buildTaskLine(mergeTaskLineMetadata(parsed, metadata), untitledLabel);
}

/** 更新带 Dida 链接的普通列表行（编号 / 项目符号）的字段，保留列表标记与完成日期。 */
export function formatLinkedTaskLine(line: string, metadata: TaskLineMetadata, untitledLabel: string = "无标题任务"): string {
    const parsedTask = parseTaskLine(line);
    if (parsedTask) return formatTaskLine(line, metadata, untitledLabel);
    const parsed = parseLinkedTaskLine(line);
    if (!parsed) return line;
    const listMatch = line.match(/^((?:(?:[ \t]*>[ \t]?))*)([ \t]*)([-*+]|\d+[.)])\s+(.*)$/);
    if (!listMatch) return line;
    const doneSuffix = (line.match(/(\s*✅\s*\d{4}-\d{2}-\d{2})\s*$/) || [])[1] || "";
    const merged = mergeTaskLineMetadata(parsed, metadata);
    return `${listMatch[1] || ""}${listMatch[2] || ""}${listMatch[3]} ${buildTaskLineBody(merged, untitledLabel)}${doneSuffix}`.trimEnd();
}

export function formatTaskLineFromTask(task: DidaTask, indent: string = "", quotePrefix: string = "", untitledLabel: string = "无标题任务", options: { omitZeroPriority?: boolean } = {}): string {
    const tags = normalizeTaskTags(task.tags);
    return buildTaskLine({
        quotePrefix,
        indent,
        checkbox: task.status === 2 ? "x" : " ",
        title: (task.title || "").replace(/\r?\n/g, " ").trim() || untitledLabel,
        didaId: task.didaId || task.id || null,
        startDate: task.startDate || null,
        dueDate: task.dueDate || null,
        isAllDay: task.isAllDay === true,
        priority: options.omitZeroPriority && !task.priority ? undefined as any : (task.priority || 0),
        repeatFlag: task.repeatFlag || null,
        disconnected: false,
        projectName: task.projectName || null,
        tags,
        hasTagsSection: tags.length > 0
    }, untitledLabel);
}

export function applyParsedLineToTask(task: DidaTask, parsed: ParsedTaskLine) {
    task.title = parsed.title;
    task.startDate = parsed.startDate as any;
    task.dueDate = parsed.dueDate as any;
    task.isAllDay = parsed.isAllDay;
    task.priority = parsed.priority;
    task.repeatFlag = parsed.repeatFlag as any;
    if (parsed.hasTagsSection) task.tags = parsed.tags.slice();
}

export function makeLocalDateTime(date: string, hour: number, minute: number): string {
    const [year, month, day] = date.split("-").map(v => parseInt(v, 10));
    const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
    return formatLocalDateTime(dt);
}

export function formatDateOnly(value: string | null | undefined): string | null {
    if (!value) return null;
    const date = new Date(value);
    if (isNaN(date.getTime())) return null;
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function buildTaskLineBody(parts: ParsedTaskLine, untitledLabel: string = "无标题任务"): string {
    const title = (parts.title || "").trim() || untitledLabel;
    const link = parts.didaId ? ` [🔗Dida](obsidian://dida-task?didaId=${parts.didaId})` : "";
    const disconnected = parts.disconnected && !parts.didaId ? " 🗑️" : "";
    const project = parts.projectName ? ` ^[${parts.projectName}]` : "";
    const metadata = formatMetadata(parts);
    return `${title}${link}${metadata}${project}${disconnected}`;
}

function buildTaskLine(parts: ParsedTaskLine, untitledLabel: string = "无标题任务"): string {
    const checkbox = parts.checkbox.toLowerCase() === "x" ? "x" : " ";
    return `${parts.quotePrefix || ""}${parts.indent}- [${checkbox}] ${buildTaskLineBody(parts, untitledLabel)}`.trimEnd();
}

function formatMetadata(parts: ParsedTaskLine): string {
    const out: string[] = [];
    const startDay = formatDateOnly(parts.startDate);
    const dueDay = formatDateOnly(parts.dueDate);

    if (!parts.isAllDay && parts.startDate && parts.dueDate) {
        out.push(`[${formatTime(parts.startDate)} - ${formatTime(parts.dueDate)}]`);
    }
    if (dueDay) out.push(startDay && startDay !== dueDay ? `📅 ${startDay} → ${dueDay}` : `📅 ${dueDay}`);

    const priority = formatPriority(parts.priority);
    if (priority) out.push(priority);

    const repeat = rruleToTasksRepeat(parts.repeatFlag);
    if (repeat) out.push(`🔁 ${repeat}`);

    const tags = normalizeTaskTags(parts.tags);
    if (tags.length > 0) {
        out.push(`${TAGS_MARKER} ${tags.map(tag => `#${encodeTagToken(tag)}`).join(" ")}`);
    } else if (parts.hasTagsSection) {
        out.push(TAGS_MARKER);
    }

    return out.length > 0 ? " " + out.join(" ") : "";
}

function formatLocalDateTime(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    const h = String(date.getHours()).padStart(2, "0");
    const min = String(date.getMinutes()).padStart(2, "0");
    const s = String(date.getSeconds()).padStart(2, "0");
    const offset = date.getTimezoneOffset();
    const oh = String(Math.abs(Math.floor(offset / 60))).padStart(2, "0");
    const om = String(Math.abs(offset % 60)).padStart(2, "0");
    const tz = (offset <= 0 ? "+" : "-") + oh + om;
    return `${y}-${m}-${d}T${h}:${min}:${s}${tz}`;
}

function formatTime(value: string): string {
    const date = new Date(value);
    if (isNaN(date.getTime())) return "00:00";
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function parsePriority(text: string): number {
    if (/🔴/.test(text)) return 5;
    if (/🟡/.test(text)) return 3;
    if (/🔵/.test(text)) return 1;
    if (/⚪/.test(text)) return 0;
    return 0;
}

function formatPriority(priority?: number): string {
    if (priority === 5) return "🔴";
    if (priority === 3) return "🟡";
    if (priority === 1) return "🔵";
    if (priority === 0) return "⚪";
    return "";
}

export function tasksRepeatToRRule(text: string): string | null {
    const trimmed = text.trim();
    // 原样保留带滴答扩展键/ERULE/LUNAR 的规则，避免往返时丢失 TT_SKIP、CYCLE 等信息
    if (/^(RRULE|ERULE|LUNAR):/i.test(trimmed)) return trimmed;
    const normalized = trimmed.toLowerCase();
    const match = normalized.match(/^every\s+(?:(\d+)\s+)?(day|days|week|weeks|month|months|year|years)\b/);
    if (!match) return null;
    const interval = parseInt(match[1] || "1", 10) || 1;
    const unit = match[2];
    if (unit.startsWith("day")) return `RRULE:FREQ=DAILY;INTERVAL=${interval}`;
    if (unit.startsWith("week")) return `RRULE:FREQ=WEEKLY;INTERVAL=${interval}`;
    if (unit.startsWith("month")) return `RRULE:FREQ=MONTHLY;INTERVAL=${interval}`;
    if (unit.startsWith("year")) return `RRULE:FREQ=YEARLY;INTERVAL=${interval}`;
    return null;
}

export function rruleToTasksRepeat(rrule: string | null | undefined): string | null {
    if (!rrule) return null;
    const trimmed = rrule.trim();
    // ERULE/LUNAR 与带 TT_SKIP/TT_WORKDAY 扩展键的 RRULE 在行里原样保存，保证可无损回读
    if (!/^RRULE:/i.test(trimmed)) {
        if (/^(ERULE|LUNAR):/i.test(trimmed)) return trimmed;
        return /^FREQ=/i.test(trimmed) ? `RRULE:${trimmed}` : null;
    }
    if (/[;:]TT_(SKIP|WORKDAY)=/i.test(trimmed)) return trimmed;
    const rules: Record<string, string> = {};
    const raw = trimmed.substring(6);
    raw.split(";").forEach(part => {
        const [key, value] = part.split("=");
        if (key && value) rules[key] = value;
    });
    const interval = parseInt(rules.INTERVAL || "1", 10) || 1;
    const unit = rules.FREQ === "DAILY" ? "day" : rules.FREQ === "WEEKLY" ? "week" : rules.FREQ === "MONTHLY" ? "month" : rules.FREQ === "YEARLY" ? "year" : null;
    if (!unit) return null;
    return interval === 1 ? `every ${unit}` : `every ${interval} ${unit}s`;
}
