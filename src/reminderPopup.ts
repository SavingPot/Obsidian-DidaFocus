import { setIconElement } from "./utils";

export interface ReminderPopupContent {
    title: string;
    detail: string;
    /** 卡片顶部的小标题（例如「提醒」），用于和正文形成层级。 */
    kicker: string;
    closeLabel: string;
    /** 卡片被关闭时调用（用于停止循环提醒音）。 */
    onDismiss?: () => void;
}

let reminderStackEl: HTMLElement | null = null;

function getReminderStack(): HTMLElement {
    if (reminderStackEl && reminderStackEl.isConnected) return reminderStackEl;
    reminderStackEl = document.body.createDiv({
        cls: "dida-reminder-stack",
        attr: { role: "region", "aria-live": "assertive", "aria-label": "Reminders" }
    });
    return reminderStackEl;
}

function removeStackIfEmpty(): void {
    if (!reminderStackEl) return;
    if (reminderStackEl.querySelector(".dida-reminder-card")) return;
    reminderStackEl.remove();
    reminderStackEl = null;
}

/**
 * 右下角常驻提醒卡片：不会自动消失，只有点右上角关闭才移除。
 * 多条提醒按时间顺序向上堆叠。
 */
export function showReminderPopup(content: ReminderPopupContent): () => void {
    if (typeof document === "undefined" || !document.body) return () => { };
    const stack = getReminderStack();
    const card = stack.createDiv({ cls: "dida-reminder-card", attr: { role: "alert" } });

    const header = card.createDiv({ cls: "dida-reminder-card-header" });
    const icon = header.createDiv({ cls: "dida-reminder-card-icon" });
    setIconElement(icon, "bell");
    header.createDiv({ cls: "dida-reminder-card-kicker", text: content.kicker });

    let dismissed = false;
    const dismiss = () => {
        if (dismissed) return;
        dismissed = true;
        card.remove();
        removeStackIfEmpty();
        try {
            content.onDismiss?.();
        } catch (e) { }
    };

    const closeButton = header.createEl("button", {
        cls: "dida-reminder-card-close",
        attr: { type: "button", "aria-label": content.closeLabel }
    });
    setIconElement(closeButton, "x");
    closeButton.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
    });

    const body = card.createDiv({ cls: "dida-reminder-card-body" });
    body.createDiv({ cls: "dida-reminder-card-title", text: content.title });
    const detailRow = body.createDiv({ cls: "dida-reminder-card-detail" });
    const detailIcon = detailRow.createSpan({ cls: "dida-reminder-card-detail-icon" });
    setIconElement(detailIcon, "clock");
    detailRow.createSpan({ text: content.detail });
    return dismiss;
}

/** 插件卸载 / 重载时清空所有提醒卡片。 */
export function clearReminderPopups(): void {
    reminderStackEl?.remove();
    reminderStackEl = null;
}
