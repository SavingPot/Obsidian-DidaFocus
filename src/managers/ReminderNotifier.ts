import type DidaFocusPlugin from "../main";
import type { DidaTask } from "../types";
import { describeReminder, filterTaskRemindersForSchedule, getTaskReminderFireTime } from "../taskReminders";
import type { TaskReminder } from "../taskReminders";
import { showReminderPopup } from "../reminderPopup";
import { playReminderSound } from "../reminderSound";

/** 兜底扫描间隔：精确提醒由 scheduleTimer 到点触发，这里只负责补漏。 */
const REMINDER_TICK_MS = 30 * 1000;
/** 单次 setTimeout 的上限，超长等待分段调度，避免超过平台定时器上限。 */
const REMINDER_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** 启动 / 休眠唤醒后只补发最近 5 分钟内的提醒，避免打开 Obsidian 时被旧提醒刷屏。 */
const REMINDER_CATCH_UP_MS = 5 * 60 * 1000;
/** 已触发记录的保留时长：超过后清理，防止 data.json 无限增长。 */
const FIRED_REMINDER_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

/** 请求系统通知权限（桌面端支持时）；用户开启「系统通知」时调用。 */
export async function requestSystemNotificationPermission(): Promise<boolean> {
    try {
        if (typeof Notification === "undefined") return false;
        if (Notification.permission === "granted") return true;
        if (Notification.permission === "denied") return false;
        const result = await Notification.requestPermission();
        return result === "granted";
    } catch (e) {
        return false;
    }
}

function formatClock(timestamp: number): string {
    const date = new Date(timestamp);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatReminderMoment(timestamp: number, now: Date): string {
    const date = new Date(timestamp);
    const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
    return sameDay ? formatClock(timestamp) : `${date.getMonth() + 1}/${date.getDate()} ${formatClock(timestamp)}`;
}

/**
 * 本地提醒调度：滴答自身仍会按云端规则提醒，这里只在用户开启
 * 「在 Obsidian 内也触发提醒」时于 Obsidian 里弹出常驻提醒卡片，
 * 并可按设置播放提示音 / 发送系统通知。
 *
 * 任务日期/提醒都来自 `settings.tasks`，不依赖同步是否刚跑完；重复任务在
 * 完成后由 RepeatTaskManager 生成下一次副本，因此这里直接用当前到期时间即可。
 */
export class ReminderNotifier {
    private plugin: DidaFocusPlugin;
    private timer: number | null = null;
    private startTimer: number | null = null;
    private scheduleTimer: number | null = null;
    private started = false;
    private ticking = false;
    /** 持有系统通知引用，避免对象被 GC 后通知提前消失。 */
    private systemNotifications: Set<Notification> = new Set();

    constructor(plugin: DidaFocusPlugin) {
        this.plugin = plugin;
    }

    start(): void {
        if (this.started) return;
        if (typeof window === "undefined") return;
        this.started = true;
        // 启动后稍等片刻再首轮扫描，避免插件加载时与同步抢资源、也避免加载即弹窗。
        this.startTimer = window.setTimeout(() => {
            this.startTimer = null;
            void this.tick().finally(() => this.reschedule());
        }, 3000);
        this.timer = window.setInterval(() => {
            void this.tick().finally(() => this.reschedule());
        }, REMINDER_TICK_MS);
        this.reschedule();
    }

    stop(): void {
        this.started = false;
        if (this.startTimer !== null) {
            window.clearTimeout(this.startTimer);
            this.startTimer = null;
        }
        if (this.timer !== null) {
            window.clearInterval(this.timer);
            this.timer = null;
        }
        if (this.scheduleTimer !== null) {
            window.clearTimeout(this.scheduleTimer);
            this.scheduleTimer = null;
        }
        for (const notification of this.systemNotifications) {
            try {
                notification.close();
            } catch (e) { }
        }
        this.systemNotifications.clear();
    }

    /** 计算下一条尚未触发的提醒时间（毫秒时间戳）；没有则返回 null。 */
    getNextReminderFireTime(now: Date = new Date()): number | null {
        if (!this.plugin.settings?.enableObsidianReminders) return null;
        const nowMs = now.getTime();
        const fired = this.plugin.settings.firedReminderKeys || {};
        let earliest: number | null = null;
        for (const task of this.plugin.settings.tasks || []) {
            if (this.shouldSkipTask(task)) continue;
            const baseValue = task.dueDate || task.startDate;
            if (!baseValue) continue;
            const baseMs = new Date(baseValue).getTime();
            if (!Number.isFinite(baseMs)) continue;
            for (const reminder of filterTaskRemindersForSchedule(task.reminders, task)) {
                const fireAt = getTaskReminderFireTime(task, reminder);
                if (fireAt === null || fireAt <= nowMs) continue;
                const key = `${task.id}:${baseMs}:${reminder.trigger}`;
                if (fired[key] !== undefined) continue;
                if (earliest === null || fireAt < earliest) earliest = fireAt;
            }
        }
        return earliest;
    }

    /** 按最早的下一条提醒重新安排精确触发定时器（任务/提醒保存后也会调用）。 */
    reschedule(now: Date = new Date()): void {
        if (!this.started || typeof window === "undefined") return;
        if (this.scheduleTimer !== null) {
            window.clearTimeout(this.scheduleTimer);
            this.scheduleTimer = null;
        }
        const nowMs = now.getTime();
        const nextAt = this.getNextReminderFireTime(now);
        if (nextAt === null) return;
        const delay = Math.max(0, Math.min(nextAt - nowMs, REMINDER_MAX_TIMEOUT_MS));
        this.scheduleTimer = window.setTimeout(() => {
            this.scheduleTimer = null;
            void this.tick().finally(() => this.reschedule());
        }, delay);
    }

    /** 扫描到期的提醒并弹提醒卡片；可被测试直接调用。 */
    async tick(now: Date = new Date()): Promise<void> {
        if (this.ticking) return;
        if (!this.plugin.settings?.enableObsidianReminders) return;
        this.ticking = true;
        try {
            const nowMs = now.getTime();
            const fired: Record<string, number> = { ...(this.plugin.settings.firedReminderKeys || {}) };
            let dirty = false;
            for (const key of Object.keys(fired)) {
                const firedAt = Number(fired[key]);
                if (!Number.isFinite(firedAt) || firedAt < nowMs - FIRED_REMINDER_RETENTION_MS) {
                    delete fired[key];
                    dirty = true;
                }
            }

            for (const task of this.plugin.settings.tasks || []) {
                if (this.shouldSkipTask(task)) continue;
                const baseValue = task.dueDate || task.startDate;
                if (!baseValue) continue;
                const baseMs = new Date(baseValue).getTime();
                if (!Number.isFinite(baseMs)) continue;
                for (const reminder of filterTaskRemindersForSchedule(task.reminders, task)) {
                    const fireAt = getTaskReminderFireTime(task, reminder);
                    if (fireAt === null || fireAt > nowMs) continue;
                    if (nowMs - fireAt > REMINDER_CATCH_UP_MS) continue;
                    const key = `${task.id}:${baseMs}:${reminder.trigger}`;
                    if (fired[key] !== undefined) continue;
                    fired[key] = fireAt;
                    dirty = true;
                    this.notify(task, reminder, fireAt, now);
                }
            }

            if (dirty) {
                this.plugin.settings.firedReminderKeys = fired;
                try {
                    await this.plugin.saveSettings();
                } catch (error) {
                    console.warn("[DidaFocus] failed to persist fired reminder records", error);
                }
            }
        } finally {
            this.ticking = false;
        }
    }

    private shouldSkipTask(task: DidaTask): boolean {
        if (!task) return true;
        if (task.completed === true) return true;
        if (task.status === 2) return true;
        if (task.abandoned === true) return true;
        if (task.deletedAt) return true;
        return false;
    }

    private notify(task: DidaTask, reminder: TaskReminder, fireAt: number, now: Date): void {
        const title = (task.title || "").trim() || this.plugin.t("common.untitledTask");
        const reminderLabel = describeReminder(reminder, {
            isAllDay: task.isAllDay === true,
            translate: (key, params) => this.plugin.t(key, params)
        });
        const detail = `${reminderLabel} · ${formatReminderMoment(fireAt, now)}`;
        let stopSound: (() => void) | null = null;
        let cardShown = false;
        try {
            showReminderPopup({
                title,
                detail,
                kicker: this.plugin.t("reminder.title"),
                closeLabel: this.plugin.t("reminder.popupClose"),
                onDismiss: () => stopSound?.()
            });
            cardShown = true;
        } catch (error) {
            console.warn("[DidaFocus] failed to show reminder card", error);
        }
        try {
            const canLoop = cardShown && typeof document !== "undefined" && !!document.body;
            stopSound = playReminderSound(this.plugin.app, this.plugin.settings, {
                loop: canLoop && this.plugin.settings.reminderSoundLoopUntilDismissed === true
            });
        } catch (error) {
            console.warn("[DidaFocus] failed to play reminder sound", error);
        }
        this.notifySystem(title, detail);
    }

    private notifySystem(title: string, body: string): void {
        if (!this.plugin.settings?.reminderSystemNotificationEnabled) return;
        try {
            if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
            const notification = new Notification(title, {
                body,
                // 已经播放了自己的提醒音时，避免系统通知再响一次。
                silent: this.plugin.settings.reminderSoundEnabled !== false
            } as NotificationOptions);
            this.systemNotifications.add(notification);
            const cleanup = () => {
                this.systemNotifications.delete(notification);
            };
            notification.onclose = cleanup;
            notification.onerror = cleanup;
            notification.onclick = () => {
                try {
                    window.focus();
                } catch (e) { }
                try {
                    notification.close();
                } catch (e) { }
                cleanup();
            };
        } catch (error) {
            console.warn("[DidaFocus] failed to show system notification", error);
        }
    }
}
