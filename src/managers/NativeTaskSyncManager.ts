import type { TFile } from "obsidian";
import type DidaFocusPlugin from "../main";
import { cardTexts, updateCards } from "../editor/CanvasTasks";
import { formatLinkedTaskLine, formatTaskLine, normalizeTaskTags, parseLinkedTaskLine, parseTaskLine, TaskLineMetadata } from "../taskLineFormat";
import { TaskLinkIndex } from "../sync/TaskLinkIndex";
import type { DidaTask } from "../types";

type LinkCounts = Map<string, { rows: NativeTask[]; checked: number }>;

export interface NativeTask {
    id: string;
    title: string;
    isCompleted: boolean;
    didaId: string | null;
    filePath: string;
    lineNumber: number;
    originalLine: string;
    indent: string;
    parentLineNumber: number | null;
    hasLink: boolean;
    taskDate: string | null;
    startDate: string | null;
    dueDate: string | null;
    isAllDay: boolean;
    priority: number;
    repeatFlag: string | null;
    tags: string[];
    hasTagsSection: boolean;
}

type ReferenceUpdates = ReadonlyMap<string, number | null | TaskLineMetadata>;

export class NativeTaskSyncManager {
    plugin: DidaFocusPlugin;
    taskRegex: RegExp;
    isOnline: boolean;
    private snapshots = new WeakMap<TFile, LinkCounts>();
    readonly links: TaskLinkIndex;
    private pending = new Map<string, number>();
    private edits = new Map<string, { timer: number; patch: Partial<DidaTask> }>();
    private writes: Promise<number> = Promise.resolve(0);

    constructor(plugin: DidaFocusPlugin) {
        this.plugin = plugin;
        this.links = new TaskLinkIndex((plugin as any)?.app || ({} as any),
            () => plugin?.settings?.taskNoteSyncTargetBlockHeader || "> [!todo]");
        this.taskRegex = /^(\s*)-\s*\[([ x])\]\s*(.+?)(\s*\[🔗Dida\]\(obsidian:\/\/dida-task\?didaId=([a-zA-Z0-9]+)\))?$/gm;
        this.isOnline = navigator.onLine;
        this.setupNetworkListeners();
    }

    dispose() {
        for (const timer of this.pending.values()) window.clearTimeout(timer);
        this.pending.clear();
        for (const edit of this.edits.values()) window.clearTimeout(edit.timer);
        this.edits.clear();
    }

    private linkedCounts(file: TFile, content: string) {
        const counts: LinkCounts = new Map();
        if (!content.includes("obsidian://dida-task?")) return counts;
        const texts = file.extension === "canvas" ? cardTexts(content) : [content];
        for (const row of texts.flatMap((text) => this.detectNativeTasks(text, file.path))) {
            if (!row.didaId) continue;
            const entry = counts.get(row.didaId) || { rows: [], checked: 0 };
            entry.rows.push(row);
            if (row.isCompleted) entry.checked++;
            counts.set(row.didaId, entry);
        }
        return counts;
    }

    remember(file: TFile, content: string) {
        this.snapshots.set(file, this.linkedCounts(file, content));
    }

    async seed(file: TFile) {
        // file-open can arrive while the source editor still contains an empty document.
        const before = this.snapshots.get(file);
        const editor = file.extension === "md" ? this.plugin.taskNoteSyncManager?.editorFor?.(file) : undefined;
        const content = editor?.getValue() || await this.plugin.app.vault.cachedRead(file);
        if (before === this.snapshots.get(file)) this.remember(file, content);
    }

    // Only an actual checkbox transition is an edit. Pasting, moving or
    // removing a reference must never toggle a task based on a stale copy.
    observe(file: TFile, content: string, editorChange = false) {
        const before = this.snapshots.get(file);
        const after = this.linkedCounts(file, content);
        this.snapshots.set(file, after);
        if (!before || !this.plugin.settings.enableNativeTaskSync) return;
        for (const [id, next] of after) {
            const old = before.get(id);
            if (!old || next.rows.length !== old.rows.length) continue;
            if (editorChange) {
                const changed = next.rows.filter((row, i) => row.originalLine !== old.rows[i].originalLine);
                if (changed.length === 1) this.queueEdit(id, old.rows[next.rows.indexOf(changed[0])], changed[0]);
            }
            if (next.checked === old.checked) continue;
            const status = next.checked > old.checked ? 2 : 0;
            window.clearTimeout(this.pending.get(id));
            this.pending.set(id, window.setTimeout(() => {
                this.pending.delete(id);
                if (this.plugin.settings.enableNativeTaskSync) {
                    void this.plugin.applyLinkedStatus(id, status).catch((error) => console.warn("[DidaFocus] checkbox sync failed", error));
                }
            }, 300));
        }
    }

    private queueEdit(id: string, old: NativeTask, next: NativeTask) {
        const patch: Partial<DidaTask> = {};
        if (old.title !== next.title) patch.title = next.title;
        if (old.priority !== next.priority) patch.priority = next.priority;
        if (old.startDate !== next.startDate || old.dueDate !== next.dueDate || old.isAllDay !== next.isAllDay) {
            Object.assign(patch, { startDate: next.startDate, dueDate: next.dueDate, isAllDay: next.isAllDay });
        }
        if (old.repeatFlag !== next.repeatFlag) patch.repeatFlag = next.repeatFlag || "";
        if (!Object.keys(patch).length) return;
        const previous = this.edits.get(id);
        window.clearTimeout(previous?.timer);
        const merged = { ...previous?.patch, ...patch };
        const timer = window.setTimeout(() => {
            this.edits.delete(id);
            const task = this.plugin.settings.tasks.find((item) => item.didaId === id);
            if (task && this.plugin.settings.enableNativeTaskSync) {
                void Promise.resolve(this.plugin.saveLinkedTask?.(task, merged))
                    .catch((error) => console.warn("[DidaFocus] task edit failed", error));
            }
        }, 650);
        this.edits.set(id, { timer, patch: merged });
    }

    projectStatuses(statuses: Map<string, number | null>) {
        return this.project(statuses);
    }

    projectTask(task: DidaTask, title = true, schedule = true) {
        return this.projectTasks([{ task, title, schedule }], false);
    }

    projectTasks(changes: { task: DidaTask; title: boolean; schedule: boolean; tags?: boolean }[], requireAll = true) {
        const updates = new Map<string, TaskLineMetadata>();
        for (const { task, title, schedule, tags } of changes) {
            if (!task.didaId) continue;
            const metadata: TaskLineMetadata = {};
            if (title) metadata.title = (task.title || "").replace(/[\r\n]+/g, " ");
            if (schedule) Object.assign(metadata, {
                startDate: task.startDate || null,
                dueDate: task.dueDate || null,
                isAllDay: task.isAllDay,
                priority: task.priority || 0,
                repeatFlag: task.repeatFlag || null,
                projectName: task.projectName
            });
            if (tags) metadata.tags = normalizeTaskTags(task.tags);
            const previous = updates.get(task.didaId);
            updates.set(task.didaId, previous ? { ...previous, ...metadata } : metadata);
        }
        return this.project(updates, requireAll);
    }

    projectTags(tasks: DidaTask[]) {
        return this.projectTasks((tasks || []).map((task) => ({ task, title: false, schedule: false, tags: true })), false);
    }

    private project(updates: ReferenceUpdates, requireAll = false) {
        if (!updates.size) return Promise.resolve(0);
        const run = () => this.writeReferences(updates, requireAll);
        this.writes = this.writes.then(run, run);
        return this.writes;
    }

    unlink(id: string) {
        return this.project(new Map([[id, { didaId: null }]]));
    }

    private transformReferences(content: string, file: TFile, updates: ReferenceUpdates) {
        const lines = content.split(/\r?\n/);
        const changes: Array<{ from: { line: number; ch: number }; to: { line: number; ch: number }; text: string }> = [];
        let fence = "";
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fenceMatch = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})/);
            if (fence) {
                if (fenceMatch?.[1].startsWith(fence) && !line.slice(fenceMatch[0].length).trim()) fence = "";
                continue;
            }
            if (fenceMatch) {
                fence = fenceMatch[1];
                continue;
            }
            const taskParsed = parseTaskLine(line);
            const linked = taskParsed?.didaId ? taskParsed : parseLinkedTaskLine(line);
            if (!linked?.didaId) continue;
            const id = linked.didaId;
            const update = updates.get(id);
            if (update === undefined) continue;
            const checkbox = typeof update === "number";
            if (checkbox) {
                if (!taskParsed) continue;
                if (this.pending.has(id) || taskParsed.checkbox === (update === 2 ? "x" : " ")) continue;
                const start = line.indexOf("[") + 1;
                const end = start + 1;
                const text = update === 2 ? "x" : " ";
                if (text === line.slice(start, end)) continue;
                lines[i] = line.slice(0, start) + text + line.slice(end);
                changes.push({ from: { line: i, ch: start }, to: { line: i, ch: end }, text });
                continue;
            }
            const lineEnd = line.replace(/\r$/, "").length;
            let text: string;
            if (update?.didaId === null) {
                text = line.slice(0, lineEnd).replace(/[ \t]*\[[^\]]*Dida[^\]]*\]\(obsidian:\/\/dida-task\?didaId=[a-zA-Z0-9]+(?:\)|[^)]*\))/, "");
            } else {
                const metadata: TaskLineMetadata = update ? { ...update } : { didaId: null, disconnected: true };
                if (!line.includes("^[")) delete metadata.projectName;
                text = taskParsed
                    ? formatTaskLine(line.slice(0, lineEnd), metadata, this.plugin.t("common.untitledTask"))
                    : formatLinkedTaskLine(line.slice(0, lineEnd), metadata, this.plugin.t("common.untitledTask"));
            }
            if (text === line.slice(0, lineEnd)) continue;
            lines[i] = text + (line.endsWith("\r") ? "\r" : "");
            changes.push({ from: { line: i, ch: 0 }, to: { line: i, ch: lineEnd }, text });
        }
        return { changes, updated: lines.join("\n") };
    }

    private async writeReferences(updates: ReferenceUpdates, requireAll: boolean) {
        const { vault } = this.plugin.app;
        const editorFor = (file: TFile) => this.plugin.taskNoteSyncManager?.editorFor?.(file);
        let count = 0;
        let failure: Error | undefined;
        for (const file of await this.links.find(new Set(updates.keys()))) {
            try {
                if (file.extension === "canvas") {
                    const changed = await updateCards(this.plugin.app, file,
                        (text) => this.transformReferences(text, file, updates).updated,
                        (content) => this.remember(file, content));
                    if (changed) {
                        // Live boards save asynchronously. Ignore our checkbox changes,
                        // but keep observing unrelated edits made before Canvas saves.
                        const snapshot = this.snapshots.get(file);
                        for (const [id, row] of snapshot || []) {
                            const status = updates.get(id);
                            if (typeof status === "number" && !this.pending.has(id)) {
                                row.checked = status === 2 ? row.rows.length : 0;
                            }
                        }
                        count++;
                    }
                    continue;
                }
                const source = editorFor(file);
                const content = source?.getValue() ?? await vault.cachedRead(file);
                if (!content.includes("obsidian://dida-task?")) continue;
                const { changes, updated } = this.transformReferences(content, file, updates);
                if (!changes.length) continue;
                const editor = editorFor(file);
                if (editor) {
                    if (editor.getValue() !== content) throw new Error("Editor changed during task update");
                    this.remember(file, updated);
                    editor.transaction({ changes });
                } else {
                    const saved = await vault.process(file, (current: string) => {
                        if (current !== content || editorFor(file)) return current;
                        this.remember(file, updated);
                        return updated;
                    });
                    if (saved !== updated) throw new Error("File changed during task update");
                }
                count += changes.length;
            } catch (error) {
                failure = new Error(`${file.path}: ${error instanceof Error ? error.message : error}`);
                console.warn("[DidaFocus] could not update task references", failure);
            }
        }
        // Queue batches are idempotent. Retry the batch; unchanged rows are skipped.
        if (requireAll && failure) throw failure;
        return count;
    }

    setupNetworkListeners() {
        window.addEventListener("online", () => {
            this.isOnline = true;
        });
        window.addEventListener("offline", () => {
            this.isOnline = false;
        });
    }

    checkNetworkConnection(): boolean {
        return this.isOnline;
    }

    getNetworkStatus(): boolean {
        return this.isOnline;
    }

    detectNativeTasks(content: string, filePath: string): NativeTask[] {
        var tasks: NativeTask[] = [],
            lines = content.split(/\r?\n/);
        let inCodeBlock = false,
            codeBlockLang = "";
        let taskStack: Array<{ task: NativeTask; indentWidth: number; quotePrefix: string }> = [];

        for (let i = 0; i < lines.length; i++) {
            var line = lines[i],
                codeBlockMatch = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})/);

            if (codeBlockMatch) {
                taskStack = this.retainTaskScopeForContinuation(taskStack, line);
                if (inCodeBlock && codeBlockMatch[1].startsWith(codeBlockLang) && !line.slice(codeBlockMatch[0].length).trim()) {
                    inCodeBlock = false;
                    codeBlockLang = "";
                } else if (!inCodeBlock) {
                    inCodeBlock = true;
                    codeBlockLang = codeBlockMatch[1];
                }
            } else if (!inCodeBlock) {
                if (line.includes("`")) {
                    let inlineCodeMatch = line.match(/^(\s*)-\s*\[([ x])\]\s*(.+)$/);
                    if (inlineCodeMatch && inlineCodeMatch[3].match(/^`[^`]*`$/)) {
                        taskStack = this.retainTaskScopeForContinuation(taskStack, line);
                        continue;
                    }
                }

                const parsed = parseTaskLine(line);
                if (parsed) {
                    const taskDate = parsed.dueDate ? parsed.dueDate.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || null : null;
                    if (parsed.title && parsed.title.length !== 0) {
                        var id = this.generateTaskId(filePath, i, parsed.title);
                        const indentWidth = this.getIndentWidth(parsed.indent);
                        const quoteDepth = (prefix: string) => (prefix.match(/>/g) || []).length;
                        const currentQuoteDepth = quoteDepth(parsed.quotePrefix);
                        while (taskStack.length > 0) {
                            const candidate = taskStack[taskStack.length - 1];
                            const candidateQuoteDepth = quoteDepth(candidate.quotePrefix);
                            if (candidateQuoteDepth > currentQuoteDepth
                                || (candidateQuoteDepth === currentQuoteDepth && candidate.indentWidth >= indentWidth)) {
                                taskStack.pop();
                                continue;
                            }
                            break;
                        }
                        const parentCandidate = taskStack[taskStack.length - 1];
                        const parentTask = parentCandidate && quoteDepth(parentCandidate.quotePrefix) === currentQuoteDepth
                            ? parentCandidate.task
                            : null;
                        const nativeTask: NativeTask = {
                            id: id,
                            title: parsed.title,
                            isCompleted: parsed.checkbox === "x",
                            didaId: parsed.didaId,
                            filePath: filePath,
                            lineNumber: i,
                            originalLine: line,
                            indent: parsed.indent,
                            parentLineNumber: parentTask?.lineNumber ?? null,
                            hasLink: !!parsed.didaId,
                            taskDate: taskDate,
                            startDate: parsed.startDate,
                            dueDate: parsed.dueDate,
                            isAllDay: parsed.isAllDay,
                            priority: parsed.priority,
                            repeatFlag: parsed.repeatFlag,
                            tags: parsed.tags,
                            hasTagsSection: parsed.hasTagsSection
                        };
                        tasks.push(nativeTask);
                        taskStack.push({ task: nativeTask, indentWidth, quotePrefix: parsed.quotePrefix });
                    } else if (line.trim().length > 0) {
                        taskStack = this.retainTaskScopeForContinuation(taskStack, line);
                    }
                } else if (line.trim().length > 0) {
                    taskStack = this.retainTaskScopeForContinuation(taskStack, line);
                }
            }
        }
        return tasks;
    }

    private retainTaskScopeForContinuation(
        taskStack: Array<{ task: NativeTask; indentWidth: number; quotePrefix: string }>,
        line: string
    ): Array<{ task: NativeTask; indentWidth: number; quotePrefix: string }> {
        const match = line.match(/^((?:(?:[ \t]*>[ \t]?))*)([ \t]*)/);
        if (!match) return [];

        const quoteDepth = (prefix: string) => (prefix.match(/>/g) || []).length;
        const currentQuoteDepth = quoteDepth(match[1] || "");
        const currentIndentWidth = this.getIndentWidth(match[2] || "");
        for (let index = taskStack.length - 1; index >= 0; index--) {
            const candidate = taskStack[index];
            if (quoteDepth(candidate.quotePrefix) !== currentQuoteDepth) continue;
            if (currentIndentWidth > candidate.indentWidth) return taskStack.slice(0, index + 1);
        }
        return [];
    }

    findParentTask(content: string, filePath: string, lineNumber: number): NativeTask | null {
        const tasks = this.detectNativeTasks(content, filePath);
        const task = tasks.find((candidate) => candidate.lineNumber === lineNumber);
        if (!task || task.parentLineNumber === null) return null;
        return tasks.find((candidate) => candidate.lineNumber === task.parentLineNumber) || null;
    }

    private getIndentWidth(indent: string): number {
        let width = 0;
        for (const character of indent) {
            width += character === "\t" ? 4 - (width % 4) : 1;
        }
        return width;
    }

    generateTaskId(filePath: string, lineNumber: number, title: string): string {
        return (filePath + `:${lineNumber}:` + title).replace(/[^a-zA-Z0-9]/g, "_");
    }
}
