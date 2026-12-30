import type { MessageKey, MessageParams } from "./i18n";
import { formatTaskLine, parseTaskLine } from "./taskLineFormat";
import type { DidaTask } from "./types";

/**
 * 原生 Markdown 行回写宿主：只需要 `app.vault`、防重入标记与翻译函数。
 * `plugin`（`DidaFocusPlugin`）天然满足结构，无需打开 TaskView 即可回写带 Dida 链接的行。
 */
export interface NativeTaskScheduleLineHost {
    _isUpdatingNativeTaskStatus?: boolean;
    t(key: MessageKey, params?: MessageParams): string;
}

export interface NativeScheduleVaultLike {
    getMarkdownFiles(): any[];
    read(file: any): Promise<string>;
    modify(file: any, content: string): Promise<unknown>;
}

type VaultApp = { vault: NativeScheduleVaultLike };

/**
 * 模块级共享异步互斥链：所有经过本模块的单任务与批量 vault 回写都排队执行。
 * 不同任务的改期队列可以并行 save/推远端，但读-改-写同一文件必须串行，否则后写会基于旧快照覆盖先写的行。
 */
let nativeScheduleVaultChain: Promise<unknown> = Promise.resolve();

/** 按宿主统计尚未完成的回写任务数并保存首个未完成调用前的 guard 原值，确保互斥交接间隙 guard 也不掉回 false。 */
const activeGuardByHost = new WeakMap<NativeTaskScheduleLineHost, { count: number; prev: boolean | undefined }>();

function runGuardedVaultWrite(
    host: NativeTaskScheduleLineHost,
    work: () => Promise<void>
): Promise<void> {
    // 每次调用在入队前保存 prev（首个未完成调用时记录宿主原始 guard），同步置 true 覆盖排队等待期
    let entry = activeGuardByHost.get(host);
    if (!entry) {
        entry = { count: 0, prev: host._isUpdatingNativeTaskStatus };
        activeGuardByHost.set(host, entry);
    }
    entry.count++;
    host._isUpdatingNativeTaskStatus = true;

    const job = async () => {
        host._isUpdatingNativeTaskStatus = true;
        try {
            await work();
        } catch (e) { }
        finally {
            entry.count--;
            if (entry.count <= 0) {
                // 最后一份写完才在 finally 恢复最初保存的 prev
                host._isUpdatingNativeTaskStatus = entry.prev;
                activeGuardByHost.delete(host);
            } else {
                host._isUpdatingNativeTaskStatus = true;
            }
        }
    };

    const next = nativeScheduleVaultChain.catch(() => undefined).then(job);
    nativeScheduleVaultChain = next.then(() => undefined, () => undefined);
    return next;
}

/**
 * 把任务最新排期回写到 vault 里所有绑定该 didaId 的原生任务行（保留链接、标题等其余字段）。
 * 跨自然日时 `formatTaskLine` 会写成 `📅 start → due`（定时带 `[HH:mm - HH:mm]`），单日保持旧格式。
 * 每次轮到自己执行时才重新 `read` 最新文件内容；`_isUpdatingNativeTaskStatus` 保存原值 prev 并在 finally 恢复。
 */
export function updateNativeTaskScheduleLines(
    host: NativeTaskScheduleLineHost,
    app: VaultApp,
    task: DidaTask,
    _oldDueDate?: string | null,
    newDueDate?: string | null
): Promise<void> {
    return runGuardedVaultWrite(host, async () => {
        for (const file of app.vault.getMarkdownFiles()) {
            try {
                const lines = (await app.vault.read(file)).split("\n");
                let updated = false;
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    const parsed = parseTaskLine(line);
                    if (parsed && parsed.didaId === task.didaId) {
                        lines[i] = formatTaskLine(line, {
                            startDate: task.startDate || null,
                            dueDate: newDueDate || null,
                            isAllDay: task.isAllDay,
                            priority: task.priority || 0,
                            repeatFlag: task.repeatFlag || null
                        }, host.t("common.untitledTask"));
                        updated = updated || lines[i] !== line;
                        continue;
                    }
                    if (line.includes(`[🔗Dida](obsidian://dida-task?didaId=${task.didaId})`)) {
                        lines[i] = formatTaskLine(line, {
                            startDate: task.startDate || null,
                            dueDate: newDueDate || null,
                            isAllDay: task.isAllDay,
                            priority: task.priority || 0,
                            repeatFlag: task.repeatFlag || null
                        });
                        updated = updated || lines[i] !== line;
                    }
                }
                if (updated) {
                    await app.vault.modify(file, lines.join("\n"));
                }
            } catch (e) { }
        }
    });
}

/** 一次扫描 vault 回写多个任务的原生行（与单任务回写共用同一模块级互斥链与 guard prev 恢复）。 */
export function updateNativeTaskScheduleLinesBatch(
    host: NativeTaskScheduleLineHost,
    app: VaultApp,
    tasks: DidaTask[]
): Promise<void> {
    if (!tasks || !tasks.some(task => task?.didaId)) {
        return Promise.resolve();
    }
    return runGuardedVaultWrite(host, async () => {
        const tasksByDidaId = new Map<string, DidaTask>();
        for (const task of tasks || []) {
            if (task?.didaId && !tasksByDidaId.has(task.didaId)) tasksByDidaId.set(task.didaId, task);
        }
        if (!tasksByDidaId.size) return;

        for (const file of app.vault.getMarkdownFiles()) {
            try {
                const lines = (await app.vault.read(file)).split("\n");
                let updated = false;
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    const parsed = parseTaskLine(line);
                    const didaId = (parsed && parsed.didaId)
                        || (line.match(/\[🔗Dida\]\(obsidian:\/\/dida-task\?didaId=([^)]+)\)/) || [])[1];
                    const task = didaId ? tasksByDidaId.get(didaId) : undefined;
                    if (!task) continue;
                    lines[i] = formatTaskLine(line, {
                        startDate: task.startDate || null,
                        dueDate: task.dueDate || null,
                        isAllDay: task.isAllDay,
                        priority: task.priority || 0,
                        repeatFlag: task.repeatFlag || null
                    }, host.t("common.untitledTask"));
                    if (lines[i] !== line) updated = true;
                }
                if (updated) {
                    await app.vault.modify(file, lines.join("\n"));
                }
            } catch (e) { }
        }
    });
}
