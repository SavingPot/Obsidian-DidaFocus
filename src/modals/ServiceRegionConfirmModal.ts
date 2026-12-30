import { App, Modal } from "obsidian";
import type DidaFocusPlugin from "../main";

export class ServiceRegionConfirmModal extends Modal {
    constructor(
        app: App,
        private plugin: DidaFocusPlugin,
        private fromLabel: string,
        private toLabel: string,
        private onConfirm: () => void | Promise<void>
    ) {
        super(app);
    }

    onOpen() {
        const content = this.contentEl;
        content.empty();
        content.createEl("h3", { text: this.plugin.t("settings.oauth.region.confirmTitle") });
        content.createEl("p", {
            text: this.plugin.t("settings.oauth.region.confirmDesc", {
                from: this.fromLabel,
                to: this.toLabel
            })
        });
        const footer = content.createDiv({ cls: "dida-modal-actions-row" });
        footer.createEl("button", { text: this.plugin.t("common.cancel") })
            .addEventListener("click", () => this.close());
        const confirm = footer.createEl("button", {
            text: this.plugin.t("settings.oauth.region.confirmButton")
        });
        confirm.addClass("mod-warning");
        confirm.addEventListener("click", () => {
            this.close();
            void this.onConfirm();
        });
    }

    onClose() {
        this.contentEl.empty();
    }
}
