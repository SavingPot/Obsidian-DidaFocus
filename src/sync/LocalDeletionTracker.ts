import { App, normalizePath, TFile } from "obsidian";
import { DidaFocusSettings, DidaTask, NativeTaskLinkRecord, SyncDeletionCandidate } from "../types";
import { parseTaskLine } from "../taskLineFormat";
import { cardTexts, openBoards } from "../editor/CanvasTasks";
import { splitTaskLinks } from "../taskNoteBlock";
import { parseNoteDocument, renderNoteDocument } from "../noteDocument";
import { indexNoteFile, NoteFileIndex, notePathStem, readNoteFileIndex } from "./NoteFileIndex";

interface LocalDeletionHost {
    settings: DidaFocusSettings;
    saveSettings(): Promise<void>;
}

export interface LinkedMarkdownTask {
    didaId: string;
    title: string;
    /** `- [ ]` / `- [x]` 关联任务行的复选框状态；非复选框行（如被移动/改写的列表项）为空。 */
    checkboxState?: " " | "x";
    /** 行内是否带有标准的 Obsidian 完成日期（✅ YYYY-MM-DD），作为非复选框行的显式完成信号。 */
    hasCompletionMarker?: boolean;
}

const DIDA_LINK_PATTERNS = [
    /\[[^\]]*\]\(obsidian:\/\/dida-task\?[^)]*?didaId=([^)&\s]+)[^)]*\)/g,
    /\[[^\]]*\]\(obsidian:\/\/dida-task\/([^)&\s]+)[^)]*\)/g
];

function extractLinkedDidaIds(line: string): string[] {
    const ids: string[] = [];
    for (const pattern of DIDA_LINK_PATTERNS) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(line))) {
            if (!match[1]) continue;
            try {
                ids.push(decodeURIComponent(match[1]));
            } catch (e) {
                ids.push(match[1]);
            }
        }
    }
    return ids;
}

function fallbackLinkedTitle(line: string): string {
    return line
        .replace(/\[[^\]]*\]\(obsidian:\/\/dida-task[^)]*\)/g, " ")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * 收集笔记里仍然存在的 Dida 关联（按 didaId 去重）。
 * 注意：不能只认 `- [ ]` / `- [x]` 任务行 —— 外部插件可能把任务移动 / 改写成编号、项目符号
 * 列表项或普通行（链接仍在行尾），只认任务行会把这种移动误判为「本地任务被删除」。
 */
export function collectLinkedTasksFromContent(content: string): LinkedMarkdownTask[] {
    const result: LinkedMarkdownTask[] = [];
    const seen = new Set<string>();
    let inFence = false;
    let fenceChar = "";
    for (const line of content.split(/\r?\n/)) {
        const fenceMatch = line.trimStart().match(/^(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1][0];
            if (!inFence) {
                inFence = true;
                fenceChar = marker;
            } else if (marker === fenceChar) {
                inFence = false;
                fenceChar = "";
            }
            continue;
        }
        if (inFence) continue;
        const parsed = parseTaskLine(line);
        const taskLine = !!parsed && (parsed.checkbox === " " || parsed.checkbox === "x");
        const ids: string[] = [];
        if (taskLine && parsed?.didaId) ids.push(parsed.didaId);
        for (const id of extractLinkedDidaIds(line)) {
            if (!ids.includes(id)) ids.push(id);
        }
        for (const didaId of ids) {
            if (!didaId || seen.has(didaId)) continue;
            seen.add(didaId);
            const title = (taskLine && parsed?.didaId === didaId ? parsed?.title : "")
                || fallbackLinkedTitle(line)
                || didaId;
            result.push({
                didaId,
                title,
                checkboxState: taskLine && parsed?.didaId === didaId ? (parsed?.checkbox === "x" ? "x" : " ") : undefined,
                hasCompletionMarker: /✅\s*\d{4}-\d{2}-\d{2}/.test(line)
            });
        }
    }
    return result;
}

export class LocalDeletionTracker {
    constructor(private app: App, private host: LocalDeletionHost) { }

    list(): SyncDeletionCandidate[] {
        if (!Array.isArray(this.host.settings.syncDeletionCandidates)) this.host.settings.syncDeletionCandidates = [];
        return this.host.settings.syncDeletionCandidates;
    }

    private linkIndex(): Record<string, NativeTaskLinkRecord> {
        if (!this.host.settings.nativeTaskLinkIndex || typeof this.host.settings.nativeTaskLinkIndex !== "object") {
            this.host.settings.nativeTaskLinkIndex = {};
        }
        return this.host.settings.nativeTaskLinkIndex;
    }

    private findLocalTask(didaId: string): DidaTask | undefined {
        return (this.host.settings.tasks || []).find(task => task.didaId === didaId);
    }

    async scan(noteFiles: NoteFileIndex = new Map()): Promise<number> {
        const detected = new Map<string, SyncDeletionCandidate>();
        const detachedList = Array.isArray(this.host.settings.detachedSyncEntities) ? [...this.host.settings.detachedSyncEntities] : [];
        const detached = new Set(detachedList);
        let detachedChanged = false;
        const existing = new Map(this.list().map(candidate => [candidate.id, candidate]));
        const previousLinkIndex = this.linkIndex();
        const currentLinkIndex: DidaFocusSettings["nativeTaskLinkIndex"] = {};
        const protectedLinks = new Set<string>();
        const migratedLinks = new Set<string>();
        let relinked = false;
        const vault: any = this.app.vault;

        // Unsaved additions veto deletion, including drafts and open boards.
        for (const leaf of this.app.workspace?.getLeavesOfType?.("markdown") || []) {
            const view = leaf.view as any;
            const content = view?.editor?.getValue?.();
            if (typeof content !== "string") continue;
            if (view.getMode && view.getMode() !== "source") continue;
            for (const link of collectLinkedTasksFromContent(content)) protectedLinks.add(link.didaId);
        }
        for (const { texts } of openBoards(this.app)) {
            for (const text of texts) {
                for (const link of collectLinkedTasksFromContent(text)) protectedLinks.add(link.didaId);
            }
        }

        const files: TFile[] = typeof vault.getFiles === "function"
            ? vault.getFiles().filter((file: TFile) => file instanceof TFile && (file.extension === "md" || file.extension === "canvas"))
            : vault.getMarkdownFiles();
        for (const file of files) {
            const rawContent = await this.app.vault.cachedRead(file);
            let content = rawContent;
            if (file.extension === "canvas") {
                try { content = cardTexts(rawContent).join("\n"); }
                catch { continue; }
            } else {
                if (rawContent.startsWith("---") && rawContent.includes("didaNoteId")) {
                    indexNoteFile(noteFiles, file, rawContent);
                }
                const split = splitTaskLinks(rawContent, this.host.settings.taskNoteSyncTargetBlockHeader || "> [!todo]");
                content = split.manualContent;
                for (const id of split.generated) {
                    protectedLinks.add(id);
                    if (previousLinkIndex[id]?.path === file.path) migratedLinks.add(id);
                }
            }
            for (const link of collectLinkedTasksFromContent(content)) {
                const remoteId = link.didaId;
                const key = `task:${remoteId}`;
                if (detached.has(key)) {
                    detached.delete(key);
                    detachedChanged = true;
                }
                const task = this.findLocalTask(remoteId);
                const previous = previousLinkIndex[remoteId];
                currentLinkIndex[remoteId] = previous?.path === file.path ? previous : {
                    remoteId,
                    path: file.path,
                    title: task?.title || link.title || previous?.title || remoteId,
                    lastSeenAt: new Date().toISOString()
                };
            }
        }

        for (const [remoteId, previous] of Object.entries(previousLinkIndex)) {
            const key = `task:${remoteId}`;
            const task = this.findLocalTask(remoteId);
            if (!task || detached.has(key) || currentLinkIndex[remoteId] || protectedLinks.has(remoteId)) continue;
            const file = this.app.vault.getAbstractFileByPath(normalizePath(previous.path));
            detected.set(key, existing.get(key) || {
                id: key,
                entityKind: "task",
                remoteId,
                localId: task.id,
                path: previous.path,
                projectId: task.projectId,
                title: task.title || previous.title,
                reason: file instanceof TFile ? "local_task_line_missing" : "local_file_missing",
                detectedAt: new Date().toISOString()
            });
        }

        for (const record of this.host.settings.didaNoteSyncRecords || []) {
            const key = `note:${record.didaId}`;
            if (detached.has(key)) continue;
            const matches = noteFiles.get(record.didaId) || [];
            if (matches.length) {
                if (matches.length === 1 && record.path !== matches[0].path) {
                    if (!record.localFileStem && record.path) record.localFileStem = notePathStem(record.path);
                    record.path = matches[0].path;
                    relinked = true;
                }
                continue;
            }
            // A file without a verifiable ID at the recorded path may be a
            // damaged note. Keep it out of the remote deletion review.
            if (record.path && this.app.vault.getAbstractFileByPath(normalizePath(record.path)) instanceof TFile) continue;
            detected.set(key, existing.get(key) || {
                id: key,
                entityKind: "note",
                remoteId: record.didaId,
                path: record.path,
                projectId: record.projectId,
                title: record.title,
                reason: "local_file_missing",
                detectedAt: new Date().toISOString()
            });
        }

        for (const task of this.host.settings.tasks || []) {
            if (!task.didaId || !task.hasLink || !task.linkPath) continue;
            const key = `task:${task.didaId}`;
            if (detected.has(key) || detached.has(key) || currentLinkIndex[task.didaId] || protectedLinks.has(task.didaId)) continue;
            const path = normalizePath(task.linkPath);
            const file = this.app.vault.getAbstractFileByPath(path);
            let reason: SyncDeletionCandidate["reason"] | null = null;
            if (!(file instanceof TFile)) {
                reason = "local_file_missing";
            } else {
                const content = await this.app.vault.cachedRead(file);
                const encodedId = encodeURIComponent(task.didaId);
                if (!content.includes(`didaId=${task.didaId}`) && !content.includes(`didaId=${encodedId}`)) reason = "local_task_line_missing";
            }
            if (!reason) continue;
            detected.set(key, existing.get(key) || {
                id: key,
                entityKind: "task",
                remoteId: task.didaId,
                localId: task.id,
                path,
                projectId: task.projectId,
                title: task.title,
                reason,
                detectedAt: new Date().toISOString()
            });
        }

        const nextLinkIndex = { ...previousLinkIndex, ...currentLinkIndex };
        Object.keys(nextLinkIndex).forEach(remoteId => {
            const taskExists = (this.host.settings.tasks || []).some(task => task.didaId === remoteId);
            if ((migratedLinks.has(remoteId) || !taskExists) && !currentLinkIndex[remoteId]) delete nextLinkIndex[remoteId];
        });
        const next = [...detected.values()];
        let changed = relinked || JSON.stringify(this.list()) !== JSON.stringify(next)
            || JSON.stringify(previousLinkIndex) !== JSON.stringify(nextLinkIndex);
        this.host.settings.syncDeletionCandidates = next;
        this.host.settings.nativeTaskLinkIndex = nextLinkIndex;
        if (detachedChanged) {
            this.host.settings.detachedSyncEntities = Array.from(detached);
            changed = true;
        }
        if (changed) await this.host.saveSettings();
        return next.length;
    }

    async seedTaskLinksForFiles(
        entries: Array<{ path: string; links: LinkedMarkdownTask[] }>,
        failedPaths: Set<string> = new Set()
    ): Promise<NativeTaskLinkRecord[]> {
        const index = this.linkIndex();
        const current = new Map<string, { path: string; title: string }>();
        for (const entry of entries) {
            const path = normalizePath(entry.path);
            for (const link of entry.links) {
                if (!link.didaId || current.has(link.didaId)) continue;
                current.set(link.didaId, { path, title: link.title || link.didaId });
            }
        }
        const removed: NativeTaskLinkRecord[] = [];
        const next: Record<string, NativeTaskLinkRecord> = {};
        const now = new Date().toISOString();
        for (const [remoteId, record] of Object.entries(index)) {
            if (!record) continue;
            if (failedPaths.has(normalizePath(record.path)) && !current.has(remoteId)) {
                next[remoteId] = record;
                continue;
            }
            if (!current.has(remoteId)) removed.push(record);
        }
        for (const [remoteId, entry] of current) {
            const previous = index[remoteId];
            if (previous && normalizePath(previous.path) === entry.path && previous.title === entry.title) {
                next[remoteId] = previous;
            } else {
                next[remoteId] = { remoteId, path: entry.path, title: entry.title, lastSeenAt: now };
            }
        }
        const previousKeys = Object.keys(index);
        const nextKeys = Object.keys(next);
        let changed = previousKeys.length !== nextKeys.length;
        if (!changed) {
            changed = nextKeys.some(key => index[key] !== next[key]);
        }
        if (changed) {
            this.host.settings.nativeTaskLinkIndex = next;
            await this.host.saveSettings();
        }
        return removed;
    }

    async synchronizeTaskLinksForFile(filePath: string, links: LinkedMarkdownTask[]): Promise<NativeTaskLinkRecord[]> {
        const index = this.linkIndex();
        const path = normalizePath(filePath);
        const current = new Map<string, LinkedMarkdownTask>();
        for (const link of links) {
            if (link.didaId && !current.has(link.didaId)) current.set(link.didaId, link);
        }
        const previousForPath = new Map<string, NativeTaskLinkRecord>();
        for (const [remoteId, record] of Object.entries(index)) {
            if (!record || normalizePath(record.path) !== path) continue;
            previousForPath.set(remoteId, record);
        }
        const removed: NativeTaskLinkRecord[] = [];
        let changed = false;
        for (const [remoteId, record] of previousForPath) {
            if (!current.has(remoteId)) {
                removed.push(record);
                delete index[remoteId];
                changed = true;
            }
        }
        for (const [remoteId, link] of current) {
            const previous = index[remoteId];
            const title = link.title || previous?.title || remoteId;
            if (!previous) {
                index[remoteId] = { remoteId, path, title, lastSeenAt: new Date().toISOString() };
                changed = true;
                continue;
            }
            if (normalizePath(previous.path) !== path || previous.title !== title) {
                index[remoteId] = { remoteId, path, title, lastSeenAt: new Date().toISOString() };
                changed = true;
            }
        }
        if (changed) await this.host.saveSettings();
        return removed;
    }

    async recordTaskLink(didaId: string, filePath: string, title?: string): Promise<void> {
        if (!didaId) return;
        const index = this.linkIndex();
        const path = normalizePath(filePath);
        const previous = index[didaId];
        const nextTitle = title || previous?.title || didaId;
        if (previous && normalizePath(previous.path) === path && previous.title === nextTitle) return;
        index[didaId] = { remoteId: didaId, path, title: nextTitle, lastSeenAt: new Date().toISOString() };
        await this.host.saveSettings();
    }

    async removeTaskLinksForFile(filePath: string): Promise<NativeTaskLinkRecord[]> {
        const index = this.linkIndex();
        const path = normalizePath(filePath);
        const removed: NativeTaskLinkRecord[] = [];
        for (const [remoteId, record] of Object.entries(index)) {
            if (!record || normalizePath(record.path) !== path) continue;
            removed.push(record);
            delete index[remoteId];
        }
        if (removed.length > 0) await this.host.saveSettings();
        return removed;
    }

    renameTaskLinksForFile(oldPath: string, newPath: string): void {
        const index = this.linkIndex();
        const oldNormalized = normalizePath(oldPath);
        let changed = false;
        for (const record of Object.values(index)) {
            if (!record || normalizePath(record.path) !== oldNormalized) continue;
            record.path = newPath;
            changed = true;
        }
        if (changed) void this.host.saveSettings();
    }

    async upsertTaskDeletionCandidate(
        task: DidaTask,
        record: NativeTaskLinkRecord,
        reason: SyncDeletionCandidate["reason"]
    ): Promise<SyncDeletionCandidate> {
        const remoteId = task.didaId || record.remoteId;
        const id = `task:${remoteId}`;
        const list = this.list();
        let candidate = list.find(item => item.id === id);
        if (candidate) {
            candidate.path = record.path;
            candidate.title = task.title || record.title;
            candidate.projectId = task.projectId;
            candidate.reason = reason;
        } else {
            candidate = {
                id,
                entityKind: "task",
                remoteId,
                localId: task.id,
                path: record.path,
                projectId: task.projectId,
                title: task.title || record.title,
                reason,
                detectedAt: new Date().toISOString()
            };
            list.push(candidate);
        }
        await this.host.saveSettings();
        return candidate;
    }

    async forgetTaskLink(didaId: string): Promise<void> {
        const index = this.linkIndex();
        let changed = false;
        if (index[didaId]) {
            delete index[didaId];
            changed = true;
        }
        const previousCandidates = this.list();
        const nextCandidates = previousCandidates.filter(candidate => !(candidate.entityKind === "task" && candidate.remoteId === didaId));
        if (nextCandidates.length !== previousCandidates.length) {
            this.host.settings.syncDeletionCandidates = nextCandidates;
            changed = true;
        }
        const task = this.findLocalTask(didaId);
        if (task && (task.hasLink || task.linkPath)) {
            task.hasLink = false;
            task.linkPath = undefined;
            changed = true;
        }
        if (changed) await this.host.saveSettings();
    }

    async keepTaskLinkRemoval(didaId: string): Promise<void> {
        const index = this.linkIndex();
        let changed = false;
        if (index[didaId]) {
            delete index[didaId];
            changed = true;
        }
        const previousCandidates = this.list();
        const nextCandidates = previousCandidates.filter(candidate => !(candidate.entityKind === "task" && candidate.remoteId === didaId));
        if (nextCandidates.length !== previousCandidates.length) {
            this.host.settings.syncDeletionCandidates = nextCandidates;
            changed = true;
        }
        const task = this.findLocalTask(didaId);
        if (task && (task.hasLink || task.linkPath)) {
            task.hasLink = false;
            task.linkPath = undefined;
            changed = true;
        }
        if (changed) await this.host.saveSettings();
    }

    async detach(candidate: SyncDeletionCandidate) {
        const key = `${candidate.entityKind}:${candidate.remoteId}`;
        if (!Array.isArray(this.host.settings.detachedSyncEntities)) this.host.settings.detachedSyncEntities = [];
        if (!this.host.settings.detachedSyncEntities.includes(key)) this.host.settings.detachedSyncEntities.push(key);
        if (candidate.entityKind === "note") {
            const matches = (await readNoteFileIndex(this.app)).get(candidate.remoteId) || [];
            if (matches.length === 1) {
                await this.app.vault.process(matches[0], content => {
                    const current = parseNoteDocument(content);
                    return current.frontmatter.didaNoteId === candidate.remoteId
                        ? renderNoteDocument({}, current.body, current.frontmatter)
                        : content;
                });
            }
            this.host.settings.didaNoteSyncRecords = (this.host.settings.didaNoteSyncRecords || []).filter(record => record.didaId !== candidate.remoteId);
        } else {
            const task = (this.host.settings.tasks || []).find(item => item.didaId === candidate.remoteId);
            const file = candidate.path ? this.app.vault.getAbstractFileByPath(normalizePath(candidate.path)) : null;
            if (file instanceof TFile) {
                const content = await this.app.vault.read(file);
                const escapedId = candidate.remoteId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const linkPattern = new RegExp(`\\s*\\[🔗Dida\\]\\(obsidian:\\/\\/dida-task\\?didaId=${escapedId}\\)`, "g");
                await this.app.vault.modify(file, content.replace(linkPattern, ""));
            }
            if (task) {
                task.hasLink = false;
                task.linkPath = undefined;
            }
        }
        await this.complete(candidate.id);
    }

    async complete(candidateId: string) {
        const candidate = this.list().find(item => item.id === candidateId);
        if (candidate?.entityKind === "task" && this.host.settings.nativeTaskLinkIndex) {
            delete this.host.settings.nativeTaskLinkIndex[candidate.remoteId];
        }
        this.host.settings.syncDeletionCandidates = this.list().filter(candidate => candidate.id !== candidateId);
        await this.host.saveSettings();
    }
}
