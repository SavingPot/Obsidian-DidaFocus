import { formatTaskLineFromTask, parseTaskLine } from "./taskLineFormat";
import { DidaTask } from "./types";

interface LineScope {
    quoteDepth: number;
    indent: string;
    indentWidth: number;
    content: string;
}

function getQuoteDepth(prefix: string): number {
    return (prefix.match(/>/g) || []).length;
}

function getIndentWidth(indent: string): number {
    let width = 0;
    for (const character of indent) {
        width += character === "\t" ? 4 - (width % 4) : 1;
    }
    return width;
}

function extractLineScope(line: string): LineScope | null {
    const match = line.match(/^((?:(?:[ \t]*>[ \t]?))*)([ \t]*)(.*)$/);
    if (!match) return null;
    const indent = match[2] || "";
    return {
        quoteDepth: getQuoteDepth(match[1] || ""),
        indent,
        indentWidth: getIndentWidth(indent),
        content: match[3] || ""
    };
}

function isFenceLine(content: string): boolean {
    return /^(`{3,}|~{3,})/.test(content.trimStart());
}

function pickIndentUnit(indents: string[]): string | null {
    let best: string | null = null;
    let bestWidth = Infinity;
    for (const indent of indents) {
        const width = getIndentWidth(indent);
        if (width <= 0 || width >= bestWidth) continue;
        best = indent;
        bestWidth = width;
    }
    return best;
}

function resolveChildIndent(parentIndent: string, existingChildIndent: string | null, indentedTaskIndents: string[]): string {
    if (existingChildIndent) return existingChildIndent;
    if (parentIndent.includes("\t")) return `${parentIndent}\t`;
    const unit = pickIndentUnit(indentedTaskIndents);
    if (parentIndent) {
        if (unit && !unit.includes("\t")) return parentIndent + unit;
        return `${parentIndent}  `;
    }
    return unit || "\t";
}

/**
 * 把新子任务以缩进子行的形式插入到父任务 Markdown 行下面。
 * 父任务不存在、子任务已有链接行或内容未变化时原样返回。
 */
export function insertNativeSubtaskLine(
    content: string,
    parentDidaId: string,
    childTask: DidaTask,
    untitledLabel: string = "无标题任务"
): string {
    if (!content || !parentDidaId || !childTask?.didaId) return content;
    const lines = content.split("\n");
    let inFence = false;
    let parentLine = -1;
    let parentParsed: ReturnType<typeof parseTaskLine> = null;
    const indentedTaskIndents: string[] = [];

    for (let i = 0; i < lines.length; i++) {
        const scope = extractLineScope(lines[i]);
        const fence = scope ? isFenceLine(scope.content) : false;
        if (fence) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !scope) continue;
        const parsed = parseTaskLine(lines[i]);
        if (!parsed) continue;
        if (parsed.didaId === childTask.didaId) return content;
        if (parsed.indent) indentedTaskIndents.push(parsed.indent);
        if (parentLine === -1 && parsed.didaId === parentDidaId) {
            parentLine = i;
            parentParsed = parsed;
        }
    }

    if (parentLine === -1 || !parentParsed) return content;

    const parentQuoteDepth = getQuoteDepth(parentParsed.quotePrefix);
    const parentIndentWidth = getIndentWidth(parentParsed.indent);
    let lastSubtreeLine = parentLine;
    let existingChildIndent: string | null = null;
    let subtreeFence = false;

    for (let i = parentLine + 1; i < lines.length; i++) {
        const scope = extractLineScope(lines[i]);
        if (!scope) break;
        const fence = isFenceLine(scope.content);
        if (subtreeFence) {
            if (scope.content.trim().length > 0) lastSubtreeLine = i;
            if (fence) subtreeFence = false;
            continue;
        }
        if (scope.quoteDepth < parentQuoteDepth) break;
        if (scope.content.trim().length === 0) continue;
        if (scope.quoteDepth === parentQuoteDepth && scope.indentWidth <= parentIndentWidth) break;
        lastSubtreeLine = i;
        if (fence) {
            subtreeFence = true;
            continue;
        }
        if (!existingChildIndent) {
            const parsed = parseTaskLine(lines[i]);
            if (parsed && parsed.indent && getQuoteDepth(parsed.quotePrefix) === parentQuoteDepth) {
                existingChildIndent = parsed.indent;
            }
        }
    }

    const childIndent = resolveChildIndent(parentParsed.indent, existingChildIndent, indentedTaskIndents);
    const childLine = formatTaskLineFromTask(childTask, childIndent, parentParsed.quotePrefix, untitledLabel);
    if (!childLine) return content;
    lines.splice(lastSubtreeLine + 1, 0, childLine);
    return lines.join("\n");
}

/**
 * 从 Markdown 内容中移除指定 didaId 的已链接任务行（跳过代码块）。
 * 未找到对应行时原样返回。
 */
export function removeNativeTaskLine(content: string, didaId: string): string {
    if (!content || !didaId) return content;
    const lines = content.split("\n");
    let inFence = false;
    let changed = false;
    const kept: string[] = [];
    for (const line of lines) {
        const scope = extractLineScope(line);
        const fence = scope ? isFenceLine(scope.content) : false;
        if (fence) {
            inFence = !inFence;
            kept.push(line);
            continue;
        }
        if (!inFence) {
            const parsed = parseTaskLine(line);
            if (parsed && parsed.didaId === didaId) {
                changed = true;
                continue;
            }
        }
        kept.push(line);
    }
    return changed ? kept.join("\n") : content;
}
