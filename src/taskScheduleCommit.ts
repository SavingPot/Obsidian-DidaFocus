import { resolveTaskIndex } from "./taskIndex";
import { applyTaskScheduleValueToTask } from "./taskHostActions";
import type { AutoReminderSettings } from "./taskReminders";
import type { TaskScheduleValue } from "./taskSchedule";
import type { DidaTask } from "./types";

/**
 * 改期提交编排（供项目时间线等无专属保存链路的宿主复用，也是单测入口）：
 * - **同步阶段（不等任何 Promise）**：`resolveTaskIndex` 定位实时任务 → `applyTaskScheduleValueToTask` 写内存
 *   （保留 repeatFlag 与未显式改动的提醒）→ `syncTaskStore` → 调用方 `render()`；
 * - **本地链 localChain（按任务 key 串行，决定返回给调用方的 Promise）**：只等前一次本地持久化，不等前一次远端。
 *   每次本地执行 `await saveSettings()` → 原生 Markdown 行回写（读最新内存任务字段）后立即 resolve；
 * - **远端链 remoteChain（按任务 key 串行）**：每次远端等「自己的 local 成功」且「上一次 background 完成」后才执行。
 *   因此远端不会交叉或乱序（旧响应防护也仍在 TaskSyncService 内兜底），但前一次远端挂起不会阻塞后续 save/native。
 * - **失败与删除语义**：
 *   - `saveSettings` 或 `writeNativeLines` 失败时返回的 Promise reject、本次远端跳过；local/remote 链内部尾部均吞错，后续任务不卡死；
 *   - 远端失败走插件内部队列/catch 语义（捕获不外溢），返回 Promise 早已 settle；
 *   - 执行 local 或 remote 时若 `resolveTaskIndex` 已找不到该任务（例如中途被删除），返回 null 直接跳过对应阶段，
 *     绝不回退到旧 `targetTask` 或旧数组下标去写原生行/发幽灵 POST。
 *   - 同步内存与 render 在入队前完成，因此即使某次 `saveSettings()` 永不 resolve，用户后续拖拽依然立即更新界面。
 */

export interface TaskScheduleCommitHost {
    settings: {
        tasks: DidaTask[];
        accessToken?: string;
    } & AutoReminderSettings;
    formatDidaDateTime(date: Date): string;
    saveSettings(): Promise<void>;
    updateTaskInDidaList(task: DidaTask): Promise<unknown>;
    syncTaskStore?(): void;
}

function runLocalJobSafely(job: () => Promise<void>): Promise<void> {
    try { return Promise.resolve(job()); } catch (error) { return Promise.reject(error); }
}

export class TaskScheduleCommitQueue {
    private localChains = new Map<string, Promise<void>>();
    private remoteChains = new Map<string, Promise<void>>();

    /**
     * 每个 key 维护两条独立链：
     * - `localPromise` 只排在前一次 `local` 之后，完成即返回给调用方（不等待远端）；
     * - 内部 `remoteTail` 排在前一次 `background` 之后、且在本项 `localPromise` 成功时才执行 `backgroundJob`；
     *   即使本次 `localJob` 失败跳过本次远端，`remoteTail` 仍排在前一次远端之后，保证后续远端不会插队。
     */
    enqueueLocalThenBackground(
        taskKey: string,
        localJob: () => Promise<void>,
        backgroundJob: () => Promise<void>
    ): Promise<void> {
        const prevLocal = this.localChains.get(taskKey);
        const localPromise: Promise<void> = prevLocal
            ? prevLocal.then(() => localJob(), () => localJob())
            : runLocalJobSafely(localJob);

        const settledLocal = localPromise.then(() => undefined, () => undefined);
        this.localChains.set(taskKey, settledLocal);
        void settledLocal.then(() => {
            if (this.localChains.get(taskKey) === settledLocal) this.localChains.delete(taskKey);
        });

        const localSucceeded = localPromise.then(() => true, () => false);
        const prevRemote = this.remoteChains.get(taskKey) || Promise.resolve();
        const remoteTail: Promise<void> = prevRemote
            .then(() => localSucceeded)
            .then((ok) => {
                if (!ok) return;
                return Promise.resolve().then(() => backgroundJob()).catch(() => undefined);
            })
            .then(() => undefined, () => undefined);

        this.remoteChains.set(taskKey, remoteTail);
        void remoteTail.then(() => {
            if (this.remoteChains.get(taskKey) === remoteTail) this.remoteChains.delete(taskKey);
        });

        return localPromise;
    }

    enqueue(taskKey: string, job: () => Promise<void>): Promise<void> {
        return this.enqueueLocalThenBackground(taskKey, job, async () => { });
    }
}

export interface TaskScheduleCommitOptions {
    queue?: TaskScheduleCommitQueue;
    resolveIndex?: (task: DidaTask) => number;
    /** 内存更新后立即同步调用（在首个 await 之前）。 */
    render?: () => void;
    /** 在 saveSettings 之后 await；应回写带 Dida 链接的原生行。 */
    writeNativeLines?: (task: DidaTask, oldDueDate: string | null, newDueDate: string | null) => Promise<void> | void;
}

const defaultCommitQueue = new TaskScheduleCommitQueue();

export function getTaskScheduleCommitKey(task: DidaTask | null | undefined): string {
    if (!task) return "";
    return task.didaId || task.id || "";
}

/**
 * 提交一次任务排期改动。返回的 Promise 在 saveSettings + 原生行回写完成后 resolve（不等待后台远端），
 * 若 save/native 失败则 reject 且不推远端；内存与 `render()` 已在返回前同步完成。初始任务找不到时返回 null。
 */
export function commitTaskScheduleChange(
    host: TaskScheduleCommitHost,
    task: DidaTask,
    value: TaskScheduleValue | null,
    options: TaskScheduleCommitOptions = {}
): Promise<void> | null {
    if (!host || !task) return null;
    const tasks = host.settings?.tasks;
    if (!Array.isArray(tasks)) return null;
    const index = options.resolveIndex
        ? options.resolveIndex(task)
        : resolveTaskIndex(tasks, task);
    if (index < 0 || index >= tasks.length || !tasks[index]) return null;

    const targetTask = tasks[index];
    const oldDate = applyTaskScheduleValueToTask(host, targetTask, value);
    try { host.syncTaskStore?.(); } catch (e) { }
    options.render?.();

    const key = getTaskScheduleCommitKey(targetTask) || `index:${index}`;
    const queue = options.queue || defaultCommitQueue;
    // 异步阶段只按身份（id/didaId）定位实时任务，不传 originalIndex 兜底，避免任务删除/换位后误命中其他任务；
    // 找不到时返回 null，由 local/background 各自跳过，绝不回退到 targetTask。
    const resolveLiveCurrent = (): DidaTask | null => {
        const currentTasks = host.settings?.tasks || [];
        const liveIndex = resolveTaskIndex(currentTasks, targetTask);
        return liveIndex !== -1 ? currentTasks[liveIndex] || null : null;
    };

    return queue.enqueueLocalThenBackground(key, async () => {
        if (!resolveLiveCurrent()) return;
        await host.saveSettings();
        const afterSave = resolveLiveCurrent();
        if (!afterSave) return;
        if (afterSave.didaId && options.writeNativeLines) {
            await options.writeNativeLines(afterSave, oldDate, afterSave.dueDate || null);
        }
    }, async () => {
        const current = resolveLiveCurrent();
        if (!current) return;
        if (host.settings?.accessToken && current.didaId) {
            try {
                await host.updateTaskInDidaList(current);
            } catch (e) { }
        }
    });
}
