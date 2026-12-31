/**
 * DidaFocus 浮层管理器（body 级自定义浮层统一调度）。
 *
 * 目标：把散落在各浮层里的「全局监听 + z-index 魔法数 + body:has(...) 提权」
 * 收敛到一处，并显式处理与 Obsidian 宿主层（原生 Menu / Modal / Suggestion / Tooltip）的关系：
 *
 * 1. 全局监听只挂一份（首个层登记时懒挂载，最后一个层释放后全部卸载）：
 *    pointerdown / keydown / scroll / resize / visibilitychange / blur。
 * 2. 栈按 z-index 升序、同值按登记顺序；Esc 只派发给栈顶（存在原生菜单 / 建议浮层时整体让给 Obsidian）。
 * 3. 外部点按先做命中归属：点在某个已登记层（或其锚点）内时，只关闭比它更高的层；
 *    点在所有层之外才从栈顶向下逐层派发「外部点按」。
 * 4. z-index 槽位集中在本文件 LAYER_Z；登记时写入层主元素内联样式，
 *    并在 body 上维护 `dida-layer-open` 与 `--dida-layer-top-z`，供 CSS 统一提权
 *    `.tooltip` 和 Obsidian 原生 `.menu`（替代多条 body:has(...) 规则）。
 *
 * 本文件不依赖 obsidian，便于在 Node 下直接单测。
 */

import { acquireViewportSync, ensureFocusedElementVisible, ViewportChangeInfo } from "./viewport";

/** DidaFocus 层 z-index 槽位（唯一来源）。 */
export const LAYER_Z = {
    details: 900,
    composer: 940,
    backdrop: 949,
    menu: 950,
    submenu: 951,
    confirm: 952,
    picker: 1000,
    pickerPopover: 1001,
    repeatOverlay: 10000,
    repeatContainer: 10001
} as const;

/** Obsidian 宿主层的语义 z-index（与 Obsidian app.css 的 --layer-* 令牌一致）。 */
export const HOST_LAYER_Z = {
    modal: 50,
    notice: 60,
    menu: 65,
    tooltip: 70
} as const;

/**
 * Obsidian 宿主浮层的外层容器选择器（点按落在其中时可按需豁免）。
 * `.suggestion-bg` 是移动端底部选择框（.menu.mod-sheet）的遮罩兄弟节点，同属宿主菜单浮层。
 */
export const HOST_OVERLAY_SELECTOR = ".menu, .modal-container, .suggestion-container, .suggestion-bg";

/** 会抢占 Esc 的宿主浮层（存在时 DidaFocus 不处理 Esc，交给 Obsidian 自己关闭）。 */
export const HOST_ESCAPE_SELECTOR = ".menu, .suggestion-container";

/** 有 DidaFocus 层打开时挂在 body 上的 class。 */
export const LAYER_OPEN_BODY_CLASS = "dida-layer-open";

/** 当前最高 DidaFocus 层 z-index 的 CSS 变量。 */
export const LAYER_TOP_Z_CSS_VAR = "--dida-layer-top-z";

export type LayerKind =
    | "details"
    | "composer"
    | "menu"
    | "submenu"
    | "backdrop"
    | "confirm"
    | "picker"
    | "pickerPopover"
    | "repeat";

export type LayerDismissReason =
    | "outside"
    | "escape"
    | "scroll"
    | "resize"
    | "blur"
    | "hidden"
    | "api";

export type LayerPointerPolicy =
    | "dismiss"
    | "ignore"
    | ((event: PointerEvent, layer: LayerHandle) => void);

export type LayerEscapePolicy =
    | "dismiss"
    | "ignore"
    | ((event: KeyboardEvent, layer: LayerHandle) => void);

export type LayerViewportPolicy =
    | "dismiss"
    | "ignore"
    | ((event: Event, layer: LayerHandle) => void);

export interface LayerConfig {
    kind: LayerKind;
    /** 调试标识（默认取 kind）。 */
    name?: string;
    /** 层主元素的 z-index 槽位（取 LAYER_Z.*），登记时写入内联样式。 */
    zIndex: number;
    /**
     * 层内所有参与命中测试的元素（动态求值）。
     * 第一项是主元素，登记时写入 zIndex；其余元素（如遮罩）只参与命中测试。
     */
    elements: () => Array<Element | null | undefined>;
    /** 锚点元素：点按 / 滚动它们与层内一致，不算「层外」。 */
    anchors?: () => Array<Element | null | undefined>;
    /** 额外豁免的外部点按目标（宿主层之外的静态区域，如视图顶栏）。 */
    ignoreOutsideTarget?: (target: Element) => boolean;
    /** 把 Obsidian 宿主浮层（.menu / .modal-container / .suggestion-container）里的点按视为豁免。 */
    ignoreHostOverlayTargets?: boolean;
    /** 外部 pointerdown 策略（默认 "dismiss"）。 */
    outsidePointer?: LayerPointerPolicy;
    /** Esc 策略（仅栈顶层收到；默认 "dismiss"）。 */
    escape?: LayerEscapePolicy;
    /** 消费 Esc 时调用 preventDefault。 */
    escapePreventDefault?: boolean;
    /** 滚动策略（默认 "ignore"）。 */
    scroll?: LayerViewportPolicy;
    /** 某一层是否忽略本次滚动（如同步刷新重建列表触发的补偿滚动）。 */
    shouldIgnoreScroll?: () => boolean;
    /** 缩放策略（默认 "ignore"）。 */
    resize?: LayerViewportPolicy;
    /** 窗口失焦时关闭。 */
    closeOnWindowBlur?: boolean;
    /** 页面隐藏（visibilitychange → hidden）时关闭。 */
    closeOnVisibilityHidden?: boolean;
    /**
     * 管理器请求关闭时的清理回调（真正移除 DOM / 触发业务 onClose）。
     * 管理器不会自动把层弹出栈：层应在清理时调用 handle.dispose()
     * （带渐隐动画的层可保留到 DOM 移除再 dispose）。
     */
    onDismiss: (reason: LayerDismissReason) => void;
}

export interface LayerHandle {
    readonly id: number;
    readonly kind: LayerKind;
    readonly name: string;
    readonly zIndex: number;
    readonly active: boolean;
    /** 重新写入主元素 z-index（元素被替换后调用）。 */
    refresh(): void;
    /** 从栈中移除并解绑（不触发 onDismiss）。 */
    dispose(): void;
}

export interface LayerEnv {
    document: Document | null;
    window: Window | null;
}

export type TogglePopupKey = string | object;

/**
 * 可开关浮层的统一状态机（所有点击开关弹层共用）。
 *
 * 解决「pointerdown 先关闭浮层，同一次点击的 click 又打开」这个反复出现的问题：
 * - 开启前调用 `shouldOpen(key)`：同 key 已打开则关闭并返回 false；不同 key 会先关闭旧层再返回 true。
 * - 浮层创建成功后 `setActive(key, close)` 登记当前实例；由控制器负责关闭时不会触发重开抑制。
 * - 触发元素无法挂为 layer 锚点（原生 Menu / DOM 重绘）时，外部点按关闭走 `markDismissed(key)`，
 *   下一次同 key click 在窗口内被 `shouldOpen` 吞掉，避免关掉又重开。
 * - 正常点击开关、选择提交后主动关闭只调用 `clearActive`，不抑制下一次正常打开。
 */
export class TogglePopupController {
    private active: { key: TogglePopupKey; close: () => void } | null = null;
    private dismissed: { key: TogglePopupKey; at: number } | null = null;
    private closingActive = false;

    constructor(private readonly reopenWindowMs: number = 400) {}

    isOpen(key: TogglePopupKey): boolean {
        return !!this.active && this.active.key === key;
    }

    /** 返回 true 表示调用方应继续创建并打开新浮层；false 表示本次点击已用于关闭或抑制重开。 */
    shouldOpen(key: TogglePopupKey): boolean {
        if (this.active && this.active.key === key) {
            this.closeActive();
            return false;
        }
        if (this.consumeDismissed(key)) return false;
        if (this.active) this.closeActive();
        return true;
    }

    setActive(key: TogglePopupKey, close: () => void): void {
        this.active = { key, close };
    }

    clearActive(key?: TogglePopupKey): void {
        if (key === undefined || (this.active && this.active.key === key)) this.active = null;
    }

    /** 浮层因外部点按等被动关闭时记录抑制，避免同一次点按的 click 再重开。 */
    markDismissed(key: TogglePopupKey, at: number = Date.now()): void {
        if (this.active && this.active.key === key) this.active = null;
        if (this.closingActive) return;
        this.dismissed = { key, at };
    }

    consumeDismissed(key: TogglePopupKey, now: number = Date.now()): boolean {
        const record = this.dismissed;
        if (!record) return false;
        this.dismissed = null;
        return record.key === key && now - record.at >= 0 && now - record.at < this.reopenWindowMs;
    }

    closeActive(): void {
        const active = this.active;
        if (!active) return;
        this.active = null;
        this.closingActive = true;
        try {
            active.close();
        } finally {
            this.closingActive = false;
        }
    }
}

type LayerEnvGetter = () => LayerEnv;

interface LayerRecord {
    id: number;
    config: LayerConfig;
    active: boolean;
    handle: LayerHandle;
}

interface AttachedListeners {
    doc: Document;
    win: Window | null;
    onPointerDown: (event: PointerEvent) => void;
    onKeyDown: (event: KeyboardEvent) => void;
    onScroll: (event: Event) => void;
    onBlur: (event: Event) => void;
    onVisibilityChange: () => void;
    releaseViewport: (() => void) | null;
}

function defaultEnv(): LayerEnv {
    if (typeof document === "undefined") return { document: null, window: null };
    const win = typeof window !== "undefined" ? window : document.defaultView;
    return { document, window: win };
}

function isElementCandidate(target: EventTarget | null): target is Element {
    if (!target) return false;
    const candidate = target as unknown as Element;
    return typeof candidate.contains === "function" && typeof candidate.closest === "function";
}

function resolveTargetElement(target: EventTarget | null): Element | null {
    if (isElementCandidate(target)) return target;
    if (target && typeof (target as Node).parentElement !== "undefined") {
        const parent = (target as Node).parentElement;
        if (isElementCandidate(parent)) return parent;
    }
    return null;
}

export function isHostOverlayTarget(target: Element | null | undefined): boolean {
    if (!target || typeof target.closest !== "function") return false;
    return !!target.closest(HOST_OVERLAY_SELECTOR);
}

export function isHostEscapeOwnerOpen(doc: Document | null | undefined): boolean {
    if (!doc || typeof doc.querySelector !== "function") return false;
    return !!doc.querySelector(HOST_ESCAPE_SELECTOR);
}

function applyLayerZIndex(config: LayerConfig): void {
    const elements = config.elements() || [];
    for (const el of elements) {
        if (!el) continue;
        const style = (el as HTMLElement).style;
        if (style && typeof style === "object" && "zIndex" in style) {
            style.zIndex = String(config.zIndex);
        }
        // 只有主元素（第一项）写 z-index；其余元素（如遮罩）保留自身 CSS 层级
        break;
    }
}

export class LayerManager {
    private readonly layers: LayerRecord[] = [];
    private readonly env: LayerEnvGetter;
    private nextId = 0;
    private listeners: AttachedListeners | null = null;
    /** 已提权过的宿主原生菜单 / 移动端底部选择框遮罩：栈顶变化时要跟着重新提权。 */
    private readonly elevatedHostMenus = new Set<HTMLElement>();
    private readonly elevatedHostMenuBackdrops = new Set<HTMLElement>();
    /** 提权前的内联 z-index，全部自定义层关闭后原样还回去。 */
    private readonly hostMenuOriginalZ = new WeakMap<HTMLElement, string>();
    private readonly hostBackdropOriginalZ = new WeakMap<HTMLElement, string>();

    constructor(env?: LayerEnvGetter) {
        this.env = env || defaultEnv;
    }

    open(config: LayerConfig): LayerHandle {
        const id = ++this.nextId;
        applyLayerZIndex(config);
        const record: LayerRecord = {
            id,
            config,
            active: true,
            handle: null as unknown as LayerHandle
        };
        const handle: LayerHandle = {
            id,
            kind: config.kind,
            name: config.name || config.kind,
            zIndex: config.zIndex,
            get active() {
                return record.active;
            },
            refresh: () => {
                if (!record.active) return;
                applyLayerZIndex(config);
                this.syncBodyState();
            },
            dispose: () => {
                this.remove(record);
            }
        };
        record.handle = handle;
        this.layers.push(record);
        this.ensureListeners();
        this.syncBodyState();
        return handle;
    }

    /** 当前打开（仍在栈中）的层数量。 */
    size(): number {
        return this.layers.length;
    }

    hasOpenLayers(): boolean {
        return this.layers.length > 0;
    }

    /** 栈中最高层的 z-index；无层时返回 0。 */
    topZIndex(): number {
        let top = 0;
        for (const layer of this.layers) {
            if (layer.active && layer.config.zIndex > top) top = layer.config.zIndex;
        }
        return top;
    }

    /** 刷新所有层的主元素 z-index 与 body 状态（元素整体重建后调用）。 */
    refreshAll(): void {
        for (const layer of this.layers) applyLayerZIndex(layer.config);
        this.syncBodyState();
    }

    /**
     * 把插件打开的原生 Menu（桌面菜单 / 移动端底部选择框）压到最高自定义浮层之上。
     * Obsidian 的 `.menu` 默认 z-index 是 `--layer-menu`(65)，低于详情浮层（900）等自定义层；
     * CSS 里有 `body.dida-layer-open .menu` 规则，这里再把内联 z-index 写到菜单元素上，
     * 这样即使移动端样式表未命中（或 body 类尚未生效）选择器也不会被详情浮层盖住。
     * 菜单会登记下来，之后栈顶变化（打开更高层）时自动重新提权。
     * 移动端的 `.suggestion-bg` 遮罩是菜单的前一个兄弟节点，一并压到自定义层之上。
     */
    elevateHostMenuElement(menuEl: HTMLElement | null | undefined): void {
        if (!menuEl) return;
        const topZ = this.topZIndex();
        if (topZ <= HOST_LAYER_Z.menu) return;
        if (!this.hostMenuOriginalZ.has(menuEl)) {
            this.hostMenuOriginalZ.set(menuEl, menuEl.style.zIndex || "");
        }
        this.elevatedHostMenus.add(menuEl);
        const sibling = menuEl.previousElementSibling as HTMLElement | null;
        if (sibling && sibling.classList && typeof sibling.classList.contains === "function"
            && sibling.classList.contains("suggestion-bg")) {
            if (!this.hostBackdropOriginalZ.has(sibling)) {
                this.hostBackdropOriginalZ.set(sibling, sibling.style.zIndex || "");
            }
            this.elevatedHostMenuBackdrops.add(sibling);
        }
        this.applyHostMenuElevation();
    }

    /**
     * 栈顶变化后重新提权已登记的宿主菜单。
     * 若只在打开菜单时写一次内联 z-index，之后打开的高层（选择器 / 重复面板 / 行内菜单）
     * 会把原生菜单重新盖住——手机端任务详情里打开优先级菜单后，再打开日期选择器即属此类。
     */
    private applyHostMenuElevation(): void {
        const topZ = this.topZIndex();
        const elevated = topZ > HOST_LAYER_Z.menu;
        for (const menu of Array.from(this.elevatedHostMenus)) {
            if ((menu as { isConnected?: boolean }).isConnected === false) {
                this.elevatedHostMenus.delete(menu);
                continue;
            }
            menu.style.zIndex = elevated ? String(topZ + 1) : (this.hostMenuOriginalZ.get(menu) || "");
        }
        for (const backdrop of Array.from(this.elevatedHostMenuBackdrops)) {
            if ((backdrop as { isConnected?: boolean }).isConnected === false) {
                this.elevatedHostMenuBackdrops.delete(backdrop);
                continue;
            }
            backdrop.style.zIndex = elevated ? String(topZ) : (this.hostBackdropOriginalZ.get(backdrop) || "");
        }
    }

    /** 主动关闭栈顶（走与 Esc 相同的策略）。返回是否消费。 */
    dismissTop(reason: LayerDismissReason = "api"): boolean {
        const top = this.topLayer();
        if (!top) return false;
        this.dismiss(top, reason);
        return true;
    }

    /** 释放全部层（插件卸载 / 视图销毁兜底）。 */
    disposeAll(): void {
        for (const layer of this.layers.slice().reverse()) {
            this.remove(layer);
        }
    }

    /** 栈层（升序：z-index → 登记顺序）。 */
    private orderedLayers(): LayerRecord[] {
        return this.layers
            .map((record, index) => ({ record, index }))
            .sort((a, b) => {
                const diff = a.record.config.zIndex - b.record.config.zIndex;
                return diff !== 0 ? diff : a.index - b.index;
            })
            .map((item) => item.record);
    }

    private topLayer(): LayerRecord | null {
        const ordered = this.orderedLayers();
        return ordered.length > 0 ? ordered[ordered.length - 1] : null;
    }

    private dismiss(layer: LayerRecord, reason: LayerDismissReason): void {
        if (!layer.active) return;
        layer.config.onDismiss(reason);
    }

    private layerContainsTarget(
        layer: LayerRecord,
        target: Element | null,
        includeAnchors: boolean
    ): boolean {
        if (!target) return false;
        const elements = layer.config.elements() || [];
        for (const el of elements) {
            if (el && el.contains(target)) return true;
        }
        if (includeAnchors && layer.config.anchors) {
            const anchors = layer.config.anchors() || [];
            for (const el of anchors) {
                if (el && el.contains(target)) return true;
            }
        }
        return false;
    }

    private remove(record: LayerRecord): void {
        if (!record.active) return;
        record.active = false;
        const index = this.layers.indexOf(record);
        if (index >= 0) this.layers.splice(index, 1);
        this.syncBodyState();
        if (this.layers.length === 0) this.detachListeners();
    }

    private ensureListeners(): void {
        if (this.listeners) return;
        const { document: doc, window: win } = this.env();
        if (!doc) return;
        const attached: AttachedListeners = {
            doc,
            win,
            onPointerDown: (event: PointerEvent) => this.handlePointerDown(event),
            onKeyDown: (event: KeyboardEvent) => this.handleKeyDown(event),
            onScroll: (event: Event) => this.handleScroll(event),
            onBlur: () => this.handleWindowBlur(),
            onVisibilityChange: () => this.handleVisibilityChange(),
            releaseViewport: null
        };
        doc.addEventListener("pointerdown", attached.onPointerDown, true);
        doc.addEventListener("keydown", attached.onKeyDown, true);
        doc.addEventListener("visibilitychange", attached.onVisibilityChange);
        if (win) {
            win.addEventListener("scroll", attached.onScroll, true);
            win.addEventListener("blur", attached.onBlur);
        }
        attached.releaseViewport = acquireViewportSync(doc, win, (info) => this.handleViewportChange(info));
        this.listeners = attached;
    }

    private detachListeners(): void {
        const attached = this.listeners;
        if (!attached) return;
        attached.doc.removeEventListener("pointerdown", attached.onPointerDown, true);
        attached.doc.removeEventListener("keydown", attached.onKeyDown, true);
        attached.doc.removeEventListener("visibilitychange", attached.onVisibilityChange);
        if (attached.win) {
            attached.win.removeEventListener("scroll", attached.onScroll, true);
            attached.win.removeEventListener("blur", attached.onBlur);
        }
        attached.releaseViewport?.();
        attached.releaseViewport = null;
        this.listeners = null;
    }

    private handlePointerDown(event: PointerEvent): void {
        if (this.layers.length === 0) return;
        const targetEl = resolveTargetElement(event.target);
        const topDown = this.orderedLayers().reverse();
        // 点在某个层（或其锚点）内：只关闭比它更高的层，它自己与更低的层保持打开。
        let ownerIndex = -1;
        if (targetEl) {
            for (let i = 0; i < topDown.length; i++) {
                if (this.layerContainsTarget(topDown[i], targetEl, true)) {
                    ownerIndex = i;
                    break;
                }
            }
        }
        const outsideLayers = ownerIndex === -1 ? topDown : topDown.slice(0, ownerIndex);
        for (const layer of outsideLayers) {
            if (!layer.active) continue;
            const config = layer.config;
            if (config.ignoreHostOverlayTargets && isHostOverlayTarget(targetEl)) continue;
            if (targetEl && config.ignoreOutsideTarget && config.ignoreOutsideTarget(targetEl)) continue;
            const policy = config.outsidePointer ?? "dismiss";
            if (policy === "ignore") continue;
            if (typeof policy === "function") {
                policy(event, layer.handle);
                continue;
            }
            this.dismiss(layer, "outside");
        }
    }

    private handleKeyDown(event: KeyboardEvent): void {
        if ((event.key !== "Escape" && event.key !== "Esc") || event.isComposing) return;
        if (this.layers.length === 0) return;
        // 原生菜单 / 建议浮层在最上层时让 Obsidian 自己消费 Esc
        if (isHostEscapeOwnerOpen(this.env().document)) return;
        const top = this.topLayer();
        if (!top) return;
        const policy = top.config.escape ?? "dismiss";
        if (policy === "ignore") return;
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
        if (top.config.escapePreventDefault) event.preventDefault();
        if (typeof policy === "function") {
            policy(event, top.handle);
            return;
        }
        this.dismiss(top, "escape");
    }

    private handleScroll(event: Event): void {
        if (this.layers.length === 0) return;
        const targetEl = resolveTargetElement(event.target);
        const topDown = this.orderedLayers().reverse();
        for (const layer of topDown) {
            if (!layer.active) continue;
            if (this.layerContainsTarget(layer, targetEl, true)) continue;
            if (layer.config.shouldIgnoreScroll?.()) continue;
            const policy = layer.config.scroll ?? "ignore";
            if (policy === "ignore") continue;
            if (typeof policy === "function") {
                policy(event, layer.handle);
                continue;
            }
            this.dismiss(layer, "scroll");
        }
    }

    /**
     * 窗口缩放 / 软键盘弹出收起（visualViewport 变化）统一走层策略：
     * 输入型浮层用回调重定位，未声明 resize 策略（ignore）的层不受影响；
     * visualViewport 只是滚动（iOS 为露出输入框平移页面）时不按 resize 关闭层。
     */
    private handleViewportChange(info: ViewportChangeInfo): void {
        if (this.layers.length === 0) return;
        const topDown = this.orderedLayers().reverse();
        const event = info as unknown as Event;
        for (const layer of topDown) {
            if (!layer.active) continue;
            const policy = layer.config.resize ?? "ignore";
            if (policy === "ignore") continue;
            if (typeof policy === "function") {
                policy(event, layer.handle);
                continue;
            }
            if (info.reason === "visual-scroll") continue;
            this.dismiss(layer, "resize");
        }
        this.keepFocusedLayerFieldVisible(info);
    }

    private keepFocusedLayerFieldVisible(info: ViewportChangeInfo): void {
        const { document: doc } = this.env();
        if (!doc) return;
        const active = (doc as unknown as { activeElement?: Element | null }).activeElement;
        if (!active) return;
        const inLayer = this.layers.some(
            (layer) => layer.active && this.layerContainsTarget(layer, active, false)
        );
        if (!inLayer) return;
        ensureFocusedElementVisible(doc, info.viewport, active as HTMLElement);
    }

    private handleWindowBlur(): void {
        if (this.layers.length === 0) return;
        const topDown = this.orderedLayers().reverse();
        for (const layer of topDown) {
            if (layer.active && layer.config.closeOnWindowBlur) this.dismiss(layer, "blur");
        }
    }

    private handleVisibilityChange(): void {
        if (this.layers.length === 0) return;
        const doc = this.env().document;
        if (!doc || doc.visibilityState !== "hidden") return;
        const topDown = this.orderedLayers().reverse();
        for (const layer of topDown) {
            if (layer.active && layer.config.closeOnVisibilityHidden) this.dismiss(layer, "hidden");
        }
    }

    private syncBodyState(): void {
        const doc = this.env().document;
        const body = doc?.body;
        if (!body) return;
        const classList = body.classList;
        const style = body.style;
        const topZ = this.topZIndex();
        const active = this.layers.length > 0 && topZ > HOST_LAYER_Z.tooltip;
        if (classList && typeof classList.add === "function") {
            if (active) classList.add(LAYER_OPEN_BODY_CLASS);
            else classList.remove(LAYER_OPEN_BODY_CLASS);
        }
        if (style && typeof style.setProperty === "function") {
            if (active) style.setProperty(LAYER_TOP_Z_CSS_VAR, String(topZ));
            else style.removeProperty(LAYER_TOP_Z_CSS_VAR);
        }
        this.applyHostMenuElevation();
    }
}

/** 插件内共用的单例。 */
export const layerManager = new LayerManager();
/** 每个文档一个管理器：手机端侧边栏是独立 WebView（body.is-sidebar-web-view），
 *  浮层、外部点按与 z-index 提权都必须在锚点所在文档里生效，不能都写到主窗口。 */
const documentLayerManagers = new WeakMap<Document, LayerManager>();

/** 取某个文档对应的浮层管理器；主文档仍复用单例。 */
export function layerManagerFor(doc?: Document | null): LayerManager {
    const target = doc || (typeof document !== "undefined" ? document : null);
    if (!target) return layerManager;
    if (typeof document !== "undefined" && target === document) return layerManager;
    let manager = documentLayerManagers.get(target);
    if (!manager) {
        manager = new LayerManager(() => ({ document: target, window: target.defaultView }));
        documentLayerManagers.set(target, manager);
    }
    return manager;
}
