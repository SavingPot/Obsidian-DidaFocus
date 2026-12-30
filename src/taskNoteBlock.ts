import { formatDateOnly, getTaskNoteWeekRange, TaskNoteSyncRangeType } from "./taskNotePath";

export const DIDAFOCUS_BLOCK_START_MARKER = "<!-- didafocus:start -->";
export const DIDAFOCUS_BLOCK_END_MARKER = "<!-- didafocus:end -->";
export const DIDAFOCUS_CONFIG_COMMENT_PREFIX = "didafocus:config";
export const DIDAFOCUS_GENERATED_COMMENT_PREFIX = "didafocus:generated";

export interface DidaFocusBlockConfig {
    range: string;
    projects: string[];
    includeCompleted?: boolean;
    tags?: string[];
    titleContains?: string;
    titleRegex?: string;
}

export interface DidaFocusBlockWriteOptions {
    header: string;
    config: DidaFocusBlockConfig;
    isCallout?: boolean;
    /** 可选标题；不传时用范围文字（如 2026-01-01 ~ 2026-01-31）。 */
    title?: string;
}

export interface DidaFocusBlockRange {
    type: TaskNoteSyncRangeType | "all";
    startDate: string;
    endDate: string;
}

export interface ParsedDidaFocusBlock {
    lineIndex: number;
    isCallout: boolean;
    /** 匹配到的块头（如 `> [!todo]` 或 `## Tasks`）。 */
    header: string;
    /** 块头后面的标题（新格式），旧格式为空。 */
    title: string;
    /** 配置注释行索引（块头下一行）。 */
    configLineIndex: number;
    /** 是否使用隐藏配置注释（新格式）；旧内联 JSON 为 false。 */
    hiddenConfig: boolean;
    config: DidaFocusBlockConfig;
    range: DidaFocusBlockRange;
    projectKeys: string[];
    startMarkerIndex: number;
    endMarkerIndex: number;
    insertIndex: number;
    endIndex: number;
    error?: string;
}

interface MatchedDidaFocusHeader {
    header: string;
    isCallout: boolean;
    rest: string;
}

function hiddenConfigText(lines: string[], i: number): string | undefined {
    const header = lines[i]?.trim();
    if (!header || /^(?:> ?)?<!--/.test(header)) return;
    const next = lines[i + 1] || "";
    if (header.startsWith(">") !== next.startsWith(">")) return;
    const pattern = new RegExp(`^(?:> ?)?<!--\\s*${DIDAFOCUS_CONFIG_COMMENT_PREFIX}\\s+(.*?)\\s*-->\\s*$`);
    return next.match(pattern)?.[1];
}

export function parseDidaFocusBlocks(
    lines: string[],
    targetHeader?: string,
    weekStart: "monday" | "sunday" = "monday"
): ParsedDidaFocusBlock[] {
    const blocks: ParsedDidaFocusBlock[] = [];
    const headers = getDidaFocusCandidateHeaders(targetHeader);
    let fence = "";
    for (let i = 0; i < lines.length; i++) {
        const marker = lines[i].match(/^\s*(?:>\s*)*(`{3,}|~{3,})/);
        if (fence) {
            if (marker?.[1].startsWith(fence) && !lines[i].slice(marker[0].length).trim()) fence = "";
            continue;
        }
        if (marker) {
            fence = marker[1];
            continue;
        }
        const hidden = hiddenConfigText(lines, i);
        let declaration: { configText: string; isCallout: boolean; header: string; title: string } | null = null;
        if (hidden !== undefined) {
            const matched = matchDidaFocusHeader(lines[i], headers);
            if (!matched) continue;
            declaration = {
                configText: hidden,
                isCallout: matched.isCallout,
                header: matched.header,
                title: matched.rest
            };
        } else {
            const legacy = extractDidaFocusConfigText(lines[i], headers);
            if (legacy) declaration = legacy;
        }
        if (!declaration) continue;

        const parsed = parseDidaFocusBlockConfig(declaration.configText, weekStart);
        const configLine = hidden !== undefined ? i + 1 : i;
        const markerRange = findManagedMarkerRange(lines, configLine, declaration.isCallout, headers);
        const broken = (markerRange.startMarkerIndex < 0) !== (markerRange.endMarkerIndex < 0);
        blocks.push({
            lineIndex: i,
            isCallout: declaration.isCallout,
            header: declaration.header,
            title: declaration.title,
            configLineIndex: configLine,
            hiddenConfig: hidden !== undefined,
            config: parsed.config,
            range: parsed.range,
            projectKeys: parsed.projectKeys,
            startMarkerIndex: markerRange.startMarkerIndex,
            endMarkerIndex: markerRange.endMarkerIndex,
            insertIndex: markerRange.insertIndex,
            endIndex: markerRange.endIndex,
            error: broken ? "Incomplete didafocus markers" : parsed.error
        });
    }
    return blocks;
}

export function taskLinkId(line: string): string | undefined {
    const match = (line || "").match(/obsidian:\/\/dida-task\?didaId=([^)&\s]+)/);
    if (!match?.[1]) return undefined;
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

// Only rows recorded by the last refresh belong to the filter. A pasted
// checkbox between the markers is still the user's, even if it has a link.
export function collectBlockRows(lines: string[], block: ParsedDidaFocusBlock) {
    const { startMarkerIndex: start, endMarkerIndex: end, isCallout } = block;
    const manualIds = new Set<string>();
    const keep: string[] = [];
    const owned = new Set<string>();
    const ownedLines = new Set<number>();
    const metadata = start >= 0 && start + 1 < end
        ? unquoteManagedLine(lines[start + 1], isCallout).match(new RegExp(`^<!--\\s*${DIDAFOCUS_GENERATED_COMMENT_PREFIX}\\s*(.*?)\\s*-->$`))
        : null;
    const previous = new Set((metadata?.[1] || "").split(/\s+/).filter(Boolean));
    for (let i = block.insertIndex; i < block.endIndex; i++) {
        const row = unquoteManagedLine(lines[i], isCallout);
        const id = taskLinkId(row);
        if (start >= 0 && i > start && i < end) {
            if (i === start + 1 && metadata) continue;
            if (!metadata && !block.hiddenConfig && /^- \[ \] (No pending tasks|无待办任务)$/.test(row)) continue;
            if (/^### \d{4}-\d{2}-\d{2}$/.test(row)) {
                const nextId = taskLinkId(lines[i + 1]);
                if (nextId && (metadata ? previous.has(nextId) : !block.hiddenConfig)) continue;
            }
            if (id && /^- \[[ xX]\] /.test(row) && !owned.has(id) && (metadata ? previous.has(id) : true)) {
                owned.add(id);
                ownedLines.add(i);
                continue;
            }
            keep.push(lines[i]);
        }
        if (id) manualIds.add(id);
    }
    return { manualIds, keep, owned, ownedLines };
}

// Filter results are references, not user-created links. When a task leaves
// a rolling date range it must not become a local deletion candidate.
export function splitTaskLinks(content: string, header: string = "> [!didafocus]") {
    const generated = new Set<string>();
    if (!content.includes(DIDAFOCUS_BLOCK_START_MARKER)) return { manualContent: content, generated };
    const lines = content.split(/\r?\n/);
    for (const block of parseDidaFocusBlocks(lines, header)) {
        if (block.error) continue;
        const rows = collectBlockRows(lines, block);
        for (const id of rows.owned) generated.add(id);
        for (const index of rows.ownedLines) lines[index] = "";
    }
    return { manualContent: lines.join("\n"), generated };
}

export function generatedMarker(ids: string[], isCallout: boolean) {
    return quoteManagedLine(`<!-- ${DIDAFOCUS_GENERATED_COMMENT_PREFIX} ${ids.join(" ")} -->`, isCallout);
}

export function refreshBlockRows(lines: string[], block: ParsedDidaFocusBlock, generated: string[], keep: string[]) {
    const ids = generated.map(taskLinkId).filter(Boolean) as string[];
    const metadata = generatedMarker(ids, block.isCallout);
    const next = replaceDidaFocusBlockContent(lines, block, [metadata, ...generated]);
    const after = (block.startMarkerIndex < 0 ? block.insertIndex : block.startMarkerIndex) + generated.length + 3;
    next.splice(after, 0, ...keep);
    return next;
}

export function replaceDidaFocusBlockContent(
    lines: string[],
    block: ParsedDidaFocusBlock,
    generatedLines: string[]
): string[] {
    const replacement = [
        quoteManagedLine(DIDAFOCUS_BLOCK_START_MARKER, block.isCallout),
        ...generatedLines,
        quoteManagedLine(DIDAFOCUS_BLOCK_END_MARKER, block.isCallout)
    ];

    if (block.startMarkerIndex !== -1 && block.endMarkerIndex !== -1 && block.endMarkerIndex >= block.startMarkerIndex) {
        return [
            ...lines.slice(0, block.startMarkerIndex),
            ...replacement,
            ...lines.slice(block.endMarkerIndex + 1)
        ];
    }

    return [
        ...lines.slice(0, block.insertIndex),
        ...replacement,
        ...lines.slice(block.insertIndex)
    ];
}

export function serializeDidaFocusBlockConfig(config: DidaFocusBlockConfig): string {
    const payload: any = { range: (config.range || "").trim() };
    if (config.includeCompleted === false) payload.includeCompleted = false;
    const projects = Array.isArray(config.projects)
        ? config.projects.map((project) => project.trim()).filter(Boolean)
        : [];
    if (projects.length > 0) payload.projects = projects;
    if (config.tags?.length) payload.tags = config.tags;
    if (config.titleContains) payload.titleContains = config.titleContains;
    if (config.titleRegex) payload.titleRegex = config.titleRegex;
    return JSON.stringify(payload);
}

/** 块头 + 标题（新格式不把 JSON 写在标题里）。 */
export function buildDidaFocusBlockDeclaration(header: string, config: DidaFocusBlockConfig, title?: string): string {
    const headerText = header.trim();
    const resolvedTitle = (title || "").trim() || formatRangeTitle(config.range);
    return resolvedTitle ? `${headerText} ${resolvedTitle}` : headerText;
}

/** 隐藏的配置注释行（callout 里自动加 `> ` 前缀）。 */
export function buildDidaFocusBlockConfigLine(config: DidaFocusBlockConfig, isCallout: boolean): string {
    const json = serializeDidaFocusBlockConfig(config).replace(/--/g, "\\u002d\\u002d");
    return quoteManagedLine(
        `<!-- ${DIDAFOCUS_CONFIG_COMMENT_PREFIX} ${json} -->`,
        isCallout
    );
}

/**
 * 把块的声明改成新格式（标题 + 隐藏 config 注释）。
 * 旧格式的内联 JSON 会被迁移为新格式，标题缺省用范围文字。
 */
export function replaceDidaFocusBlockDeclaration(
    lines: string[],
    block: ParsedDidaFocusBlock,
    header: string,
    config: DidaFocusBlockConfig,
    title?: string
): string[] {
    const headerText = header.trim();
    const nextIsCallout = headerText.startsWith(">");
    const declarationLine = buildDidaFocusBlockDeclaration(headerText, config, title !== undefined ? title : block.title);
    const configLine = buildDidaFocusBlockConfigLine(config, nextIsCallout);
    const before = lines.slice(0, block.lineIndex);
    const body = lines.slice(block.configLineIndex + 1);

    if (block.isCallout !== nextIsCallout) {
        const startIdx = body.findIndex((line) => unquoteManagedLine(line, block.isCallout).trim() === DIDAFOCUS_BLOCK_START_MARKER);
        if (startIdx !== -1) {
            let endIdx = -1;
            for (let i = startIdx; i < body.length; i++) {
                if (unquoteManagedLine(body[i], block.isCallout).trim() === DIDAFOCUS_BLOCK_END_MARKER) {
                    endIdx = i;
                    break;
                }
            }
            if (endIdx !== -1) {
                for (let i = startIdx; i <= endIdx; i++) {
                    body[i] = quoteManagedLine(unquoteManagedLine(body[i], block.isCallout), nextIsCallout);
                }
            }
        }
    }

    return [...before, declarationLine, configLine, ...body];
}

export function insertDidaFocusBlock(
    lines: string[],
    index: number,
    options: DidaFocusBlockWriteOptions
): string[] {
    const boundedIndex = Math.max(0, Math.min(index, lines.length));
    const header = options.header.trim();
    const isCallout = options.isCallout ?? header.startsWith(">");
    const blockLines = [
        buildDidaFocusBlockDeclaration(header, options.config, options.title),
        buildDidaFocusBlockConfigLine(options.config, isCallout),
        quoteManagedLine(DIDAFOCUS_BLOCK_START_MARKER, isCallout),
        quoteManagedLine(DIDAFOCUS_BLOCK_END_MARKER, isCallout)
    ];
    return [
        ...lines.slice(0, boundedIndex),
        ...blockLines,
        ...lines.slice(boundedIndex)
    ];
}

export function extractDidaFocusConfigText(
    line: string,
    headers: string[] = getDidaFocusCandidateHeaders()
): { configText: string; isCallout: boolean; header: string; title: string } | null {
    for (const header of headers) {
        const matched = matchDidaFocusHeader(line, [header]);
        if (!matched) continue;
        if (!matched.rest.startsWith("{")) continue;
        return {
            configText: matched.rest,
            isCallout: matched.isCallout,
            header: matched.header,
            title: ""
        };
    }
    return null;
}

export function parseDidaFocusBlockConfig(
    configText: string,
    weekStart: "monday" | "sunday" = "monday"
): {
    config: DidaFocusBlockConfig;
    range: DidaFocusBlockRange;
    projectKeys: string[];
    error?: string;
} {
    let raw: any;
    try {
        raw = JSON.parse(configText);
    } catch {
        return invalidConfig("Invalid didafocus JSON");
    }

    const rangeText = typeof raw?.range === "string" ? raw.range.trim() : "";
    const range = parseDidaFocusRange(rangeText, weekStart);
    if (!range) return invalidConfig("Invalid didafocus range");

    if (raw.tags !== undefined && (!Array.isArray(raw.tags) || raw.tags.some((tag: unknown) => typeof tag !== "string" || !tag.trim()))) {
        return invalidConfig("Invalid tags");
    }
    if (raw.task_name !== undefined && raw.titleRegex !== undefined) return invalidConfig("Conflicting title filters");
    const titleRegex = raw.task_name !== undefined ? raw.task_name : raw.titleRegex;
    if ((titleRegex !== undefined && typeof titleRegex !== "string") ||
        (raw.titleContains !== undefined && typeof raw.titleContains !== "string") ||
        (raw.titleContains && titleRegex)) return invalidConfig("Invalid title filter");
    if (titleRegex) {
        try { new RegExp(titleRegex, "i"); }
        catch { return invalidConfig("Invalid title regex"); }
    }
    const projects = Array.isArray(raw?.projects)
        ? raw.projects.filter((project: unknown): project is string => typeof project === "string" && project.trim() !== "").map((project: string) => project.trim())
        : [];

    return {
        config: {
            range: rangeText,
            projects,
            ...(raw.tags?.length ? { tags: raw.tags.map((tag: string) => tag.trim()) } : {}),
            ...(raw.titleContains ? { titleContains: raw.titleContains } : {}),
            ...(titleRegex ? { titleRegex } : {}),
            ...(range.type === "all" || raw.includeCompleted === false ? { includeCompleted: false } : {})
        },
        range,
        projectKeys: projects.map((project) => normalizeProjectKey(project))
    };
}

export function parseDidaFocusRange(
    value: string,
    weekStart: "monday" | "sunday" = "monday"
): DidaFocusBlockRange | null {
    if (value === "all") return { type: "all", startDate: "", endDate: "" };
    if (value === "today" || value === "week") {
        const today = formatDateOnly(new Date());
        return value === "today" ? { type: "day", startDate: today, endDate: today }
            : { type: "week", ...getTaskNoteWeekRange(today, weekStart) };
    }
    const trimmed = (value || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed) && isValidDateOnly(trimmed)) {
        return { type: "day", startDate: trimmed, endDate: trimmed };
    }

    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})$/);
    if (!match) return null;

    const start = match[1];
    const end = match[2];
    if (!isValidDateOnly(start) || !isValidDateOnly(end)) return null;
    return start <= end
        ? { type: "custom", startDate: start, endDate: end }
        : { type: "custom", startDate: end, endDate: start };
}

export function quoteCalloutLine(content: string): string {
    return content ? `> ${content}` : ">";
}

export function quoteManagedLine(content: string, isCallout: boolean): string {
    if (!isCallout) return content;
    return quoteCalloutLine(content);
}

function matchDidaFocusHeader(line: string, headers: string[]): MatchedDidaFocusHeader | null {
    const trimmedStart = (line || "").trimStart();
    for (const header of headers) {
        const normalizedHeader = (header || "").trim();
        if (!normalizedHeader || !trimmedStart.startsWith(normalizedHeader)) continue;
        return {
            header: normalizedHeader,
            isCallout: normalizedHeader.startsWith(">"),
            rest: trimmedStart.slice(normalizedHeader.length).trim()
        };
    }
    return null;
}

function formatRangeTitle(range: string): string {
    const trimmed = (range || "").trim();
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})$/);
    if (!match) return trimmed;
    return match[1] === match[2] ? match[1] : `${match[1]} ~ ${match[2]}`;
}

function findManagedMarkerRange(lines: string[], configLineIndex: number, isCallout: boolean, headers: string[]): {
    startMarkerIndex: number;
    endMarkerIndex: number;
    insertIndex: number;
    endIndex: number;
} {
    const blockEnd = findDidaFocusBlockEnd(lines, configLineIndex, isCallout, headers);
    let startMarkerIndex = -1;
    let endMarkerIndex = -1;

    for (let i = configLineIndex + 1; i < blockEnd; i++) {
        const content = unquoteManagedLine(lines[i], isCallout).trim();
        if (content === DIDAFOCUS_BLOCK_START_MARKER) startMarkerIndex = i;
        if (content === DIDAFOCUS_BLOCK_END_MARKER) {
            endMarkerIndex = i;
            break;
        }
    }

    return {
        startMarkerIndex,
        endMarkerIndex,
        insertIndex: configLineIndex + 1,
        endIndex: blockEnd
    };
}

function findDidaFocusBlockEnd(lines: string[], configLineIndex: number, isCallout: boolean, headers: string[]): number {
    for (let i = configLineIndex + 1; i < lines.length; i++) {
        if (hiddenConfigText(lines, i) !== undefined || extractDidaFocusConfigText(lines[i], headers) !== null) return i;
        const trimmed = lines[i].trim();
        if (isCallout && (!trimmed.startsWith(">") || /^>\s*\[!/.test(trimmed))) return i;
        if (!isCallout && /^#{1,6}\s+/.test(trimmed) && !/^### \d{4}-\d{2}-\d{2}$/.test(trimmed)) return i;
    }
    return lines.length;
}

function unquoteManagedLine(line: string, isCallout: boolean): string {
    if (!isCallout) return line;
    return line.replace(/^>\s?/, "");
}

function getDidaFocusCandidateHeaders(targetHeader?: string): string[] {
    const headers = [targetHeader || "", "> [!didafocus]", "> [!todo]"]
        .map((header) => (header || "").trim())
        .filter(Boolean);
    return Array.from(new Set(headers));
}

function normalizeProjectKey(project: string): string {
    const trimmed = project.trim();
    return /^(id|name):/.test(trimmed) ? trimmed : `name:${trimmed}`;
}

function isValidDateOnly(value: string): boolean {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function invalidConfig(error: string): {
    config: DidaFocusBlockConfig;
    range: DidaFocusBlockRange;
    projectKeys: string[];
    error: string;
} {
    return {
        config: { range: "", projects: [] },
        range: { type: "custom", startDate: "1970-01-01", endDate: "1970-01-01" },
        projectKeys: [],
        error
    };
}
