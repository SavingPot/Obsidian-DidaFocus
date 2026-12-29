import { App, Modal, Setting } from "obsidian";
import DidaFocusPlugin from "../main";
import { MessageKey, MessageParams } from "../i18n";
import { SyncDeletionCandidate } from "../types";

export class SyncDeletionReviewModal extends Modal {
    constructor(
        app: App,
        private plugin: DidaFocusPlugin,
        private candidate: SyncDeletionCandidate,
        private resolveCandidate: (action: "delete_remote" | "detach") => Promise<void>,
        private closed?: () => void
    ) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        const t = (key: MessageKey, params?: MessageParams) => this.plugin.t(key, params);
        const isTask = this.candidate.entityKind === "task";
        contentEl.empty();
        contentEl.createEl("h2", { text: t("modal.deletionReview.title") });
        contentEl.createEl("p", {
            text: isTask
                ? t("modal.deletionReview.taskDetected", { title: this.candidate.title })
                : t("modal.deletionReview.detected", {
                    kind: t("modal.deletionReview.kindNote"),
                    title: this.candidate.title
                })
        });
        if (this.candidate.path) contentEl.createEl("p", { text: this.candidate.path, cls: "setting-item-description" });
        contentEl.createEl("p", { text: t(isTask ? "modal.deletionReview.taskSafety" : "modal.deletionReview.safety") });
        new Setting(contentEl)
            .addButton(button => button.setButtonText(t(isTask ? "modal.deletionReview.keepTask" : "modal.deletionReview.detach")).onClick(async () => {
                await this.resolveCandidate("detach");
                this.close();
            }))
            .addButton(button => button.setWarning().setButtonText(t(isTask ? "modal.deletionReview.deleteTask" : "modal.deletionReview.deleteRemote")).onClick(async () => {
                await this.resolveCandidate("delete_remote");
                this.close();
            }));
    }

    onClose() {
        this.contentEl.empty();
        this.closed?.();
    }
}
