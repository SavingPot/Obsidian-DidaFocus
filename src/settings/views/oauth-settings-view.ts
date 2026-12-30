import { App, Notice, Platform, Setting } from "obsidian";
import DidaFocusPlugin from "../../main";
import { DidaServiceRegion, OAuthCallbackMode } from "../../types";
import { debounce } from "../../utils";
import { ServiceRegionConfirmModal } from "../../modals/ServiceRegionConfirmModal";
import { AbstractSettingsView } from "./abstract-settings-view";

export class OAuthSettingsView extends AbstractSettingsView {
    constructor(app: App, plugin: DidaFocusPlugin) {
        super(app, plugin);
    }

    private getServiceRegionLabel(region: DidaServiceRegion): string {
        return region === "ticktick"
            ? this.t("settings.oauth.region.ticktick")
            : this.t("settings.oauth.region.dida365");
    }

    private createStep(containerEl: HTMLElement, index: number, title: string, description: string): HTMLElement {
        const step = containerEl.createDiv({ cls: "dida-oauth-step" });
        const head = step.createDiv({ cls: "dida-oauth-step-head" });
        head.createSpan({ cls: "dida-oauth-step-index", text: String(index) });
        head.createSpan({ cls: "dida-oauth-step-title", text: title });
        step.createEl("p", { cls: "dida-oauth-step-desc", text: description });
        return step.createDiv({ cls: "dida-oauth-step-body" });
    }

    private async copyValue(value: string, input?: HTMLInputElement): Promise<void> {
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                await navigator.clipboard.writeText(value);
                new Notice(this.t("settings.oauth.copied"));
                return;
            }
        } catch (e) { }
        try {
            input?.focus();
            input?.select();
            if (typeof document.execCommand === "function" && document.execCommand("copy")) {
                new Notice(this.t("settings.oauth.copied"));
            }
        } catch (e) { }
    }

    private createLinkRow(parent: HTMLElement, value: string, options: { openUrl?: string | null } = {}): HTMLInputElement {
        const row = parent.createDiv({ cls: "dida-oauth-link-row" });
        const input = row.createEl("input", {
            type: "text",
            value
        });
        input.readOnly = true;
        input.addClass("dida-settings-readonly-input");
        input.onclick = () => input.select();

        if (options.openUrl) {
            const openUrl = options.openUrl;
            const openBtn = row.createEl("button", {
                cls: "mod-cta",
                text: this.t("settings.oauth.openDeveloper")
            });
            openBtn.type = "button";
            openBtn.onclick = () => window.open(openUrl, Platform.isMobile ? "_blank" : "_external");
        }

        const copyBtn = row.createEl("button", { text: this.t("settings.oauth.copy") });
        copyBtn.type = "button";
        copyBtn.onclick = () => { void this.copyValue(value, input); };
        return input;
    }

    render(containerEl: HTMLElement): void {
        const oauthContainer = containerEl.createDiv();
        oauthContainer.createEl("h3", { text: this.t("settings.oauth.heading") });
        const serviceConfig = this.plugin.apiClient.getServiceConfig();

        new Setting(oauthContainer)
            .setName(this.t("settings.oauth.region.name"))
            .setDesc(this.t("settings.oauth.region.desc"))
            .addDropdown((dropdown) => dropdown
                .addOption("dida365", this.getServiceRegionLabel("dida365"))
                .addOption("ticktick", this.getServiceRegionLabel("ticktick"))
                .setValue(this.plugin.apiClient.getServiceRegion())
                .onChange(async (value: DidaServiceRegion) => {
                    const region = value === "ticktick" ? "ticktick" : "dida365";
                    const currentRegion = this.plugin.apiClient.getServiceRegion();
                    if (region === currentRegion) return;
                    // 立即恢复下拉框当前值；确认弹窗后再真正切换并重绘。
                    containerEl.empty();
                    this.render(containerEl);
                    new ServiceRegionConfirmModal(
                        this.app,
                        this.plugin,
                        this.getServiceRegionLabel(currentRegion),
                        this.getServiceRegionLabel(region),
                        async () => {
                            this.plugin.apiClient.cleanupOAuthServer();
                            this.plugin.settings.serviceRegion = region;
                            this.plugin.settings.accessToken = "";
                            this.plugin.settings.refreshToken = "";
                            await this.plugin.saveSettings();
                            this.plugin.updateStatusBar(this.t("status.disconnected"));
                            new Notice(this.t("settings.oauth.region.switched", { region: this.getServiceRegionLabel(region) }));
                            containerEl.empty();
                            this.render(containerEl);
                        }
                    ).open();
                }));

        const stepsEl = oauthContainer.createDiv({ cls: "dida-oauth-steps" });

        // 第 1 步：进入开发者后台并创建应用
        const step1 = this.createStep(
            stepsEl,
            1,
            this.t("settings.oauth.step1.title"),
            this.t("settings.oauth.step1.desc")
        );
        this.createLinkRow(step1, serviceConfig.developerUrl, { openUrl: serviceConfig.developerUrl });

        // 第 2 步：应用设置中复制 Client ID / Client Secret
        const step2 = this.createStep(
            stepsEl,
            2,
            this.t("settings.oauth.step2.title"),
            this.t("settings.oauth.step2.desc")
        );
        new Setting(step2)
            .setName(this.t("settings.oauth.clientId.name"))
            .setDesc(this.t("settings.oauth.clientId.desc"))
            .addText((text) => text
                .setPlaceholder(this.t("settings.oauth.clientId.placeholder"))
                .setValue(this.plugin.settings.clientId)
                .onChange(async (value) => {
                    this.plugin.settings.clientId = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(step2)
            .setName(this.t("settings.oauth.clientSecret.name"))
            .setDesc(this.t("settings.oauth.clientSecret.desc"))
            .addText((text) => text
                .setPlaceholder(this.t("settings.oauth.clientSecret.placeholder"))
                .setValue(this.plugin.settings.clientSecret)
                .onChange(async (value) => {
                    this.plugin.settings.clientSecret = value;
                    await this.plugin.saveSettings();
                }));

        // 第 3 步：按需调整回调地址/端口并复制重定向 URI
        const step3 = this.createStep(
            stepsEl,
            3,
            this.t("settings.oauth.step3.title"),
            this.t("settings.oauth.step3.desc")
        );
        new Setting(step3)
            .setName(this.t("settings.oauth.callback.name"))
            .setDesc(this.t("settings.oauth.callback.desc"))
            .addDropdown((dropdown) => dropdown
                .addOption("localhost", "localhost")
                .addOption("ipv4", "127.0.0.1")
                .setValue(this.getCallbackMode())
                .onChange(async (value: OAuthCallbackMode) => {
                    this.plugin.settings.oauthCallbackMode = value === "ipv4" ? "ipv4" : "localhost";
                    await this.plugin.saveSettings();
                    this.updateRedirectUriDisplay(step3);
                    new Notice(this.t("settings.oauth.callback.switched"));
                }));

        new Setting(step3)
            .setName(this.t("settings.oauth.port.name"))
            .setDesc(this.t("settings.oauth.callback.desc"))
            .addText((text) => {
                const debouncedSave = debounce(async (value: string) => {
                    const port = parseInt(value, 10) || 8080;
                    this.plugin.settings.serverPort = port;
                    await this.plugin.saveSettings();
                    this.updateRedirectUriDisplay(step3);
                }, 300);

                text
                    .setPlaceholder("8080")
                    .setValue(this.plugin.settings.serverPort.toString())
                    .onChange(debouncedSave);
            });

        const redirectDiv = step3.createDiv({ cls: "dida-oauth-redirect" });
        redirectDiv.createEl("strong", { text: this.t("settings.oauth.redirectUri") });
        this.createLinkRow(redirectDiv, this.plugin.apiClient.getRedirectUri());
        redirectDiv.createEl("p", {
            cls: "dida-oauth-hint",
            text: Platform.isMobile
                ? this.t("settings.oauth.callbackNote.mobile")
                : this.t("settings.oauth.callbackNote.desktop")
        });

        // 第 4 步：授权
        const step4 = this.createStep(
            stepsEl,
            4,
            this.t("settings.oauth.step4.title"),
            Platform.isMobile
                ? this.t("settings.oauth.step4.descMobile")
                : this.t("settings.oauth.step4.desc")
        );
        const authorized = !!this.plugin.settings.accessToken;
        const authDescription = Platform.isMobile ? this.t("settings.oauth.link.desc") : this.t("settings.oauth.auth.desc");
        const authButtonText = authorized
            ? (Platform.isMobile ? this.t("settings.oauth.link.reauthorize") : this.t("settings.oauth.auth.reauthorize"))
            : (Platform.isMobile ? this.t("settings.oauth.link.button") : this.t("settings.oauth.auth.button"));

        const authSetting = new Setting(step4)
            .setName(Platform.isMobile ? this.t("settings.oauth.link.name") : this.t("settings.oauth.auth.name"))
            .setDesc(authorized ? `${authDescription} ${this.t("settings.oauth.reauthorizeHint")}` : authDescription)
            .addButton((button) => {
                button
                    .setButtonText(authButtonText)
                    .onClick(() => {
                        if (Platform.isMobile) {
                            this.plugin.apiClient.startManualOAuthFlow();
                            return;
                        }
                        this.plugin.apiClient.startOAuthFlow();
                    });
                if (authorized) button.setWarning();
            });

        if (authorized) {
            authSetting.addButton((button) => button
                .setButtonText(this.t("settings.oauth.auth.cancel"))
                .setWarning()
                .onClick(async () => {
                    this.plugin.apiClient.cleanupOAuthServer();
                    this.plugin.settings.accessToken = "";
                    this.plugin.settings.refreshToken = "";
                    await this.plugin.saveSettings();
                    this.plugin.updateStatusBar(this.t("status.disconnected"));
                    new Notice(this.t("settings.oauth.auth.cancelled"));
                    containerEl.empty();
                    this.render(containerEl);
                }));
        }

        if (Platform.isMobile) {
            let manualCode = "";
            new Setting(step4)
                .setName(this.t("settings.oauth.code.name"))
                .setDesc(this.t("settings.oauth.code.desc"))
                .addText((text) => text
                    .setPlaceholder(this.t("settings.oauth.code.placeholder"))
                    .onChange((value) => {
                        manualCode = value.trim();
                    }))
                .addButton((button) => button
                    .setButtonText(this.t("settings.oauth.code.submit"))
                    .onClick(async () => {
                        if (!manualCode) {
                            new Notice(this.t("settings.oauth.code.empty"));
                            return;
                        }
                        await this.plugin.apiClient.handleOAuthCallback(manualCode, this.plugin.apiClient.getRedirectUri());
                        containerEl.empty();
                        this.render(containerEl);
                    }));
        }

        const statusDiv = step4.createDiv({ cls: "dida-settings-status" });
        if (this.plugin.settings.accessToken) {
            statusDiv.addClass("dida-settings-status--success");
            statusDiv.textContent = this.t("settings.oauth.status.authorized");
        } else {
            statusDiv.addClass("dida-settings-status--error");
            statusDiv.textContent = this.t("settings.oauth.status.unauthorized");
        }
        step4.createEl("p", {
            cls: "dida-oauth-hint dida-oauth-failure-hint",
            text: this.t("settings.oauth.failureHint")
        });
    }

    private getCallbackMode(): OAuthCallbackMode {
        return this.plugin.settings.oauthCallbackMode === "ipv4" ? "ipv4" : "localhost";
    }

    private updateRedirectUriDisplay(containerEl: HTMLElement) {
        containerEl.querySelectorAll('input[readonly]').forEach((element) => {
            const input = element as HTMLInputElement;
            if (input.value && input.value.includes("/callback")) {
                input.value = this.plugin.apiClient.getLocalRedirectUri();
            }
        });
    }
}
