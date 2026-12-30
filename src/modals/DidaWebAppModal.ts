import { App, Modal, Platform, setTooltip } from "obsidian";
import type DidaFocusPlugin from "../main";
import { setIconElement, setTextWithIcon } from "../utils";

type WebviewElement = HTMLElement & {
    allowpopups?: boolean;
    partition?: string;
    src?: string;
    canGoBack?: () => boolean;
    canGoForward?: () => boolean;
    goBack?: () => void;
    goForward?: () => void;
    reload?: () => void;
    stop?: () => void;
    isLoading?: () => boolean;
    loadURL?: (url: string) => Promise<unknown>;
    getURL?: () => string;
    getWebContentsId?: () => number;
    executeJavaScript?: (code: string) => Promise<unknown>;
};

const STRIP_BLANK_TARGET_SCRIPT =
    'document.querySelectorAll(\'[target="_blank"]\').forEach(function(el){ el.removeAttribute("target"); });';

/**
 * 滴答清单网页版独立浮窗：原生 Modal（黑色遮罩 + Esc scope + 点遮罩最小化）内嵌 `<webview>`。
 *
 * `<webview>` 复用 `app.getWebviewPartition()`（与 Web Viewer / Canvas 链接卡片同一 session），
 * 因此登录 Cookie 与 Web Viewer 共享，且不要求用户开启 Web Viewer 核心插件。
 * 仅桌面端使用；移动端由 `openDidaWebApp` 走原有分支。
 */
export class DidaWebAppModal extends Modal {
    private plugin: DidaFocusPlugin;
    private url: string;
    private currentUrl: string;
    private onClosed: () => void;
    private webviewEl: WebviewElement | null = null;
    private backBtn: HTMLButtonElement | null = null;
    private forwardBtn: HTMLButtonElement | null = null;
    private reloadBtn: HTMLButtonElement | null = null;
    private statusEl: HTMLElement | null = null;
    private errorEl: HTMLElement | null = null;
    private isLoading = false;
    private webContentsConfigured = false;
    private webContents: any = null;
    private beforeInputHandler: ((event: any, input: any) => void) | null = null;
    private initialFocusDone = false;
    private disposed = false;
    private minimized = false;

    constructor(app: App, plugin: DidaFocusPlugin, url: string, onClosed: () => void) {
        super(app);
        this.plugin = plugin;
        this.url = url;
        this.currentUrl = url;
        this.onClosed = onClosed;
        (this as any).bgOpacity = "1";
    }

    onOpen() {
        this.containerEl.addClass("dida-webapp-modal-container");
        this.modalEl.addClass("dida-webapp-modal");
        this.bindBackdropMinimize();
        this.setTitle(this.plugin.t("cmd.ribbonWebApp"));

        const headerEl = this.titleEl.parentElement;
        if (headerEl) {
            headerEl.addClass("dida-webapp-header");
            setTextWithIcon(this.titleEl, this.plugin.t("cmd.ribbonWebApp"), "globe", {
                iconClass: "dida-webapp-title-icon",
                textClass: "dida-webapp-title-text"
            });

            const navEl = headerEl.createDiv("dida-webapp-nav");
            headerEl.insertBefore(navEl, this.titleEl);
            this.backBtn = this.createHeaderButton(navEl, "arrow-left", this.plugin.t("webApp.back"), () => {
                try {
                    if (this.webviewEl?.canGoBack?.()) this.webviewEl.goBack?.();
                } catch (e) { }
            });
            this.forwardBtn = this.createHeaderButton(navEl, "arrow-right", this.plugin.t("webApp.forward"), () => {
                try {
                    if (this.webviewEl?.canGoForward?.()) this.webviewEl.goForward?.();
                } catch (e) { }
            });
            this.reloadBtn = this.createHeaderButton(navEl, "rotate-cw", this.plugin.t("webApp.reload"), () => {
                this.handleReloadClick();
            });

            this.statusEl = headerEl.createDiv("dida-webapp-status");
            this.statusEl.setText(this.plugin.t("webApp.loading"));
            this.statusEl.style.display = "none";
            headerEl.insertBefore(this.statusEl, this.titleEl);

            const externalBtn = this.createHeaderButton(headerEl, "external-link", this.plugin.t("webApp.openExternal"), () => {
                window.open(this.getCurrentUrl(), "_external");
            });
            externalBtn.addClass("dida-webapp-external-btn");
            this.createHeaderButton(headerEl, "minus", this.plugin.t("webApp.minimize"), () => {
                this.minimize();
            }).addClass("dida-webapp-minimize-btn");
        }

        this.contentEl.addClass("dida-webapp-content");
        const doc = this.modalEl.ownerDocument || document;
        const webview = doc.createElement("webview") as unknown as WebviewElement;
        this.webviewEl = webview;
        webview.addClass("dida-webapp-frame");
        webview.style.backgroundColor = "#ffffff";
        webview.allowpopups = true;

        const partition = this.getWebviewPartition();
        if (partition) webview.partition = partition;
        this.prepareSessionSync(partition);

        this.bindWebviewEvents(webview);

        this.errorEl = this.contentEl.createDiv("dida-webapp-error");
        this.errorEl.style.display = "none";
        const errorTitle = this.errorEl.createDiv("dida-webapp-error-title");
        setTextWithIcon(errorTitle, this.plugin.t("webApp.loadFailed"), "alert-circle");
        const errorDesc = this.errorEl.createDiv("dida-webapp-error-desc");
        errorDesc.setText(this.plugin.t("webApp.loadFailedDesc"));
        const actionsEl = this.errorEl.createDiv("dida-webapp-error-actions");
        const retryBtn = actionsEl.createEl("button", {
            cls: "mod-cta dida-webapp-error-btn",
            text: this.plugin.t("webApp.retry")
        });
        retryBtn.type = "button";
        retryBtn.onclick = () => this.retryLoad();
        const errorExternalBtn = actionsEl.createEl("button", {
            cls: "dida-webapp-error-btn",
            text: this.plugin.t("webApp.openExternal")
        });
        errorExternalBtn.type = "button";
        errorExternalBtn.onclick = () => window.open(this.getCurrentUrl(), "_external");

        this.setLoading(true);
        this.updateNavButtons();
        webview.setAttribute("src", this.url);
        this.contentEl.appendChild(webview);
    }

    onClose() {
        this.disposed = true;
        if (this.webContents && this.beforeInputHandler) {
            try {
                if (!this.webContents.isDestroyed?.()) {
                    this.webContents.removeListener("before-input-event", this.beforeInputHandler);
                }
            } catch (e) { }
        }
        this.beforeInputHandler = null;
        this.webContents = null;
        if (this.webviewEl) {
            try {
                this.webviewEl.remove();
            } catch (e) { }
            this.webviewEl = null;
        }
        this.backBtn = null;
        this.forwardBtn = null;
        this.reloadBtn = null;
        this.statusEl = null;
        this.errorEl = null;
        this.onClosed();
    }

    focusWebview() {
        try {
            this.webviewEl?.focus();
        } catch (e) { }
    }

    private bindBackdropMinimize() {
        this.containerEl.querySelector(".modal-bg")?.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopImmediatePropagation();
            this.minimize();
        }, true);
    }

    minimize() {
        if (this.disposed || this.minimized) return;
        this.minimized = true;
        this.containerEl.addClass("dida-webapp-is-minimized");
        try {
            this.app.keymap.popScope(this.scope);
        } catch (e) { }
        try {
            this.webviewEl?.blur();
        } catch (e) { }
    }

    restore() {
        if (this.disposed) return;
        if (!this.minimized) {
            this.focusWebview();
            return;
        }
        this.minimized = false;
        this.containerEl.removeClass("dida-webapp-is-minimized");
        try {
            this.app.keymap.pushScope(this.scope);
        } catch (e) { }
        this.focusWebview();
    }

    private createHeaderButton(
        parent: HTMLElement,
        icon: string,
        tooltip: string,
        onClick: () => void
    ): HTMLButtonElement {
        const btn = parent.createEl("button", { cls: "clickable-icon dida-webapp-nav-btn" });
        btn.type = "button";
        setIconElement(btn, icon);
        setTooltip(btn, tooltip);
        btn.setAttribute("aria-label", tooltip);
        btn.onclick = (event) => {
            event.preventDefault();
            onClick();
        };
        return btn;
    }

    private bindWebviewEvents(webview: WebviewElement) {
        webview.addEventListener("dom-ready", () => {
            if (this.disposed) return;
            this.configureWebContents();
            this.stripBlankTargets();
            if (!this.initialFocusDone) {
                this.initialFocusDone = true;
                this.focusWebview();
            }
            this.updateNavButtons();
        });
        webview.addEventListener("did-start-navigation", (event: Event) => {
            const e = event as any;
            if (!e?.isMainFrame) return;
            if (typeof e.url === "string" && /^https?:\/\//i.test(e.url)) {
                this.currentUrl = e.url;
            }
            this.hideError();
            this.setLoading(true);
        });
        webview.addEventListener("did-redirect-navigation", (event: Event) => {
            const e = event as any;
            if (e?.isMainFrame && typeof e.url === "string" && /^https?:\/\//i.test(e.url)) {
                this.currentUrl = e.url;
            }
        });
        webview.addEventListener("did-navigate", (event: Event) => {
            const e = event as any;
            if (e?.isMainFrame && typeof e.url === "string" && /^https?:\/\//i.test(e.url)) {
                this.currentUrl = e.url;
            }
            this.updateNavButtons();
        });
        webview.addEventListener("did-navigate-in-page", (event: Event) => {
            const e = event as any;
            if (e?.isMainFrame && typeof e.url === "string" && /^https?:\/\//i.test(e.url)) {
                this.currentUrl = e.url;
            }
            this.stripBlankTargets();
            this.updateNavButtons();
        });
        webview.addEventListener("did-finish-load", () => {
            this.setLoading(false);
            this.stripBlankTargets();
            this.updateNavButtons();
        });
        webview.addEventListener("did-stop-loading", () => {
            this.setLoading(false);
            this.updateNavButtons();
        });
        webview.addEventListener("did-fail-load", (event: Event) => {
            const e = event as any;
            if (e?.errorCode === -3 || !e?.isMainFrame) return;
            this.setLoading(false);
            this.showError();
        });
        webview.addEventListener("destroyed", () => {
            this.setLoading(false);
            this.updateNavButtons();
        });
    }

    private handleReloadClick() {
        const webview = this.webviewEl;
        if (!webview || this.disposed) return;
        try {
            if (this.isLoading && typeof webview.stop === "function") {
                webview.stop();
                this.setLoading(false);
            } else if (typeof webview.reload === "function") {
                this.hideError();
                webview.reload();
            }
        } catch (e) {
            this.retryLoad();
        }
    }

    private retryLoad() {
        const webview = this.webviewEl;
        if (!webview || this.disposed) return;
        this.hideError();
        this.setLoading(true);
        const target = this.currentUrl || this.url;
        try {
            if (typeof webview.loadURL === "function") {
                const pending = webview.loadURL(target);
                if (pending && typeof (pending as any).catch === "function") {
                    (pending as Promise<unknown>).catch(() => { });
                }
            } else {
                webview.setAttribute("src", target);
            }
        } catch (e) {
            this.setLoading(false);
            this.showError();
        }
    }

    private setLoading(loading: boolean) {
        this.isLoading = loading;
        if (this.statusEl) {
            this.statusEl.style.display = loading ? "" : "none";
        }
        if (this.reloadBtn) {
            this.reloadBtn.toggleClass("dida-webapp-is-loading", loading);
            setIconElement(this.reloadBtn, loading ? "loader-2" : "rotate-cw");
            const tooltip = this.plugin.t(loading ? "webApp.stopLoading" : "webApp.reload");
            setTooltip(this.reloadBtn, tooltip);
            this.reloadBtn.setAttribute("aria-label", tooltip);
        }
    }

    private updateNavButtons() {
        if (this.backBtn) {
            let canBack = false;
            try { canBack = !!this.webviewEl?.canGoBack?.(); } catch (e) { }
            this.backBtn.disabled = !canBack;
        }
        if (this.forwardBtn) {
            let canForward = false;
            try { canForward = !!this.webviewEl?.canGoForward?.(); } catch (e) { }
            this.forwardBtn.disabled = !canForward;
        }
    }

    private showError() {
        if (this.webviewEl) this.webviewEl.style.display = "none";
        if (this.errorEl) this.errorEl.style.display = "flex";
    }

    private hideError() {
        if (this.errorEl) this.errorEl.style.display = "none";
        if (this.webviewEl) this.webviewEl.style.display = "flex";
    }

    private getCurrentUrl(): string {
        try {
            const current = this.webviewEl?.getURL?.();
            if (current && /^https?:\/\//i.test(current)) return current;
        } catch (e) { }
        return this.currentUrl || this.url;
    }

    private stripBlankTargets() {
        try {
            const result = this.webviewEl?.executeJavaScript?.(STRIP_BLANK_TARGET_SCRIPT);
            if (result && typeof result.catch === "function") result.catch(() => { });
        } catch (e) { }
    }

    private getWebviewPartition(): string | null {
        try {
            const partition = (this.app as any).getWebviewPartition?.();
            return typeof partition === "string" && partition.length > 0 ? partition : null;
        } catch (e) {
            return null;
        }
    }

    private getElectronSync(): any | null {
        if (Platform.isMobile || typeof window === "undefined") return null;
        return (window as any).electron || null;
    }

    private async getElectronAsync(): Promise<any | null> {
        if (Platform.isMobile) return null;
        const sync = this.getElectronSync();
        if (sync) return sync;
        try {
            const mod: any = await import("electron");
            return mod?.ipcRenderer ? mod : (mod?.default || mod);
        } catch (e) {
            return null;
        }
    }

    private prepareSessionSync(partition: string | null) {
        const electron = this.getElectronSync();
        if (electron?.ipcRenderer && partition) {
            try {
                electron.ipcRenderer.send("create-browser-session", partition, null);
                return;
            } catch (e) { }
        }
        void this.prepareSessionAsync(partition);
    }

    private async prepareSessionAsync(partition: string | null) {
        if (!partition || this.disposed) return;
        try {
            const electron = await this.getElectronAsync();
            if (this.disposed || !electron?.ipcRenderer) return;
            electron.ipcRenderer.send("create-browser-session", partition, null);
        } catch (e) {
            console.warn("[DidaFocus] Failed to prepare web session:", e);
        }
    }

    private configureWebContents() {
        if (this.webContentsConfigured || this.disposed || !this.webviewEl) return;
        const electron = this.getElectronSync();
        if (electron?.remote?.webContents) {
            this.attachWebContents(electron);
            return;
        }
        void this.getElectronAsync().then((loaded) => {
            if (this.disposed || this.webContentsConfigured || !loaded?.remote?.webContents) return;
            this.attachWebContents(loaded);
        }).catch(() => { });
    }

    private attachWebContents(electron: any) {
        const webview = this.webviewEl;
        if (!webview || this.webContentsConfigured || this.disposed) return;
        try {
            const id = webview.getWebContentsId?.();
            if (!id) return;
            const wc = electron.remote.webContents.fromId(id);
            if (!wc || wc.isDestroyed?.()) return;
            this.webContentsConfigured = true;
            this.webContents = wc;
            const view = this.modalEl.ownerDocument?.defaultView || window;
            const keymap = (this.app as any).keymap;
            this.beforeInputHandler = (event: any, input: any) => {
                if (!input || input.type !== "keyDown" || this.disposed) return;
                try {
                    if (wc.isDestroyed?.()) return;
                    if (input.key === "Escape") event?.preventDefault?.();
                    keymap?.onKeyEvent?.(new view.KeyboardEvent("keydown", {
                        code: input.code,
                        key: input.key,
                        shiftKey: !!input.shift,
                        altKey: !!input.alt,
                        ctrlKey: !!input.control,
                        metaKey: !!input.meta,
                        repeat: !!input.isAutoRepeat
                    }));
                    wc.setIgnoreMenuShortcuts?.(input.key === "Escape");
                } catch (e) { }
            };
            wc.on("before-input-event", this.beforeInputHandler);
        } catch (e) {
            console.warn("[DidaFocus] Failed to attach webview key forwarding:", e);
        }
    }
}
