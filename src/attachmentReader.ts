import { Platform, arrayBufferToBase64, requestUrl } from "obsidian";
import type DidaFocusPlugin from "./main";
import { DidaTask } from "./types";
import {
    buildAttachmentMarkdown,
    buildTaskAttachmentUrl,
    getAttachmentApiOrigin,
    inferAttachmentFileType,
    isAttachmentFileTooLarge,
    resolveAttachmentMime,
    resolveAttachmentProjectId,
    resolveAttachmentTaskId,
    TaskAttachmentRef
} from "./taskAttachments";

export type AttachmentLoadResult =
    | { status: "ok"; dataUrl: string; mime: string; size: number }
    | { status: "login-required" }
    | { status: "mobile" }
    | { status: "failed" };

export interface AttachmentUploadFile {
    data: ArrayBuffer;
    fileName: string;
    mimeType?: string;
}

export interface AttachmentContentUpdate {
    content?: string;
    desc?: string;
}

export type AttachmentUploadResult =
    | { status: "ok"; sid: string; fileName: string; fileType: string; markdown: string; metadata: any; contentUpdate?: AttachmentContentUpdate }
    | { status: "login-required" | "mobile" | "failed" | "file-too-large"; message?: string };

type WebviewElement = HTMLElement & {
    partition?: string;
    allowpopups?: boolean;
    getWebContentsId?: () => number;
    executeJavaScript?: (code: string) => Promise<unknown>;
};

type AttachmentFetchPayload = {
    ok?: boolean;
    status?: number;
    contentType?: string;
    base64?: string;
    text?: string;
    error?: string;
};

type ElectronCookie = {
    name?: string;
    value?: string;
    domain?: string;
};

const CACHE_LIMIT = 40;
const WEBVIEW_READY_TIMEOUT_MS = 20000;
const FETCH_TIMEOUT_MS = 30000;
const DEVICE_ID_STORAGE_KEY = "didaFocus.attachmentDeviceId";
const WEB_DEVICE_VERSION = 6430;

function buildFetchScript(url: string, headers: Record<string, string>): string {
    return `(async () => {
        try {
            const response = await fetch(${JSON.stringify(url)}, {
                credentials: "include",
                cache: "no-store",
                headers: ${JSON.stringify(headers)}
            });
            const contentType = response.headers.get("content-type") || "";
            if (!response.ok) {
                let text = "";
                try { text = await response.text(); } catch (error) { }
                return { ok: false, status: response.status, contentType, text: String(text || "").slice(0, 500) };
            }
            const lowerType = contentType.toLowerCase();
            if (lowerType.includes("application/json") || lowerType.includes("text/html")) {
                let text = "";
                try { text = await response.text(); } catch (error) { }
                return { ok: false, status: response.status, contentType, text: String(text || "").slice(0, 500) };
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            let binary = "";
            const chunkSize = 32768;
            for (let offset = 0; offset < bytes.length; offset += chunkSize) {
                binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
            }
            return { ok: true, status: response.status, contentType, base64: btoa(binary) };
        } catch (error) {
            return { ok: false, status: 0, error: String((error && error.message) || error) };
        }
    })()`;
}

function timeoutPromise<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error(message)), ms);
        promise.then(
            value => {
                window.clearTimeout(timer);
                resolve(value);
            },
            error => {
                window.clearTimeout(timer);
                reject(error);
            }
        );
    });
}

function getHeaderValue(headers: Record<string, string> | null | undefined, name: string): string {
    if (!headers) return "";
    const lowerName = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (String(key).toLowerCase() === lowerName) return String(value || "");
    }
    return "";
}

function estimateBase64ByteLength(base64: string): number {
    const clean = String(base64 || "").replace(/\s+/g, "");
    if (!clean) return 0;
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function buildMultipartFileBody(file: AttachmentUploadFile, boundary: string): ArrayBuffer {
    const safeName = (file.fileName || "file").replace(/[\r\n"]/g, "_");
    const mime = file.mimeType || resolveAttachmentMime(file.fileName || "file", "");
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    const encoder = new TextEncoder();
    const headBytes = encoder.encode(head);
    const tailBytes = encoder.encode(tail);
    const fileBytes = new Uint8Array(file.data);
    const body = new Uint8Array(headBytes.byteLength + fileBytes.byteLength + tailBytes.byteLength);
    body.set(headBytes, 0);
    body.set(fileBytes, headBytes.byteLength);
    body.set(tailBytes, headBytes.byteLength + fileBytes.byteLength);
    return body.buffer;
}

function generateObjectId(): string {
    let random = "";
    const chars = "0123456789abcdef";
    try {
        const bytes = new Uint8Array(12);
        if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
            crypto.getRandomValues(bytes);
            random = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        }
    } catch (error) { }
    if (!random) {
        random = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.replace(/[^0-9a-f]/g, "");
    }
    return random.slice(0, 24).padEnd(24, "0");
}

/**
 * Reads Dida task attachments through the user's logged-in Dida web session.
 *
 * Desktop: reads the session cookies from Obsidian's shared WebView partition
 * (`app.getWebviewPartition()`) through Electron and requests the private
 * attachment endpoint via Obsidian `requestUrl`. A hidden `<webview>` page fetch
 * is kept as fallback when Electron's session API is unavailable.
 * Mobile has no shared Electron session partition.
 */
export class DidaAttachmentReader {
    private plugin: DidaFocusPlugin;
    private webview: WebviewElement | null = null;
    private webviewReadyUrl: string | null = null;
    private readyPromise: Promise<WebviewElement> | null = null;
    private readyPromiseUrl: string | null = null;
    private disposed = false;
    private cache = new Map<string, AttachmentLoadResult>();
    private inflight = new Map<string, Promise<AttachmentLoadResult>>();
    private inboxProjectIdPromise: Promise<string> | null = null;

    constructor(plugin: DidaFocusPlugin) {
        this.plugin = plugin;
    }

    dispose(): void {
        this.disposed = true;
        this.inflight.clear();
        this.cache.clear();
        this.destroyWebview();
    }

    async loadAttachment(task: DidaTask, ref: TaskAttachmentRef): Promise<AttachmentLoadResult> {
        if (Platform.isMobile) return { status: "mobile" };
        if (this.disposed) return { status: "failed" };
        let projectId = resolveAttachmentProjectId(task.projectId, this.plugin.settings?.remoteInboxProjectId);
        if (projectId.toLowerCase() === "inbox") {
            const resolved = await this.resolveRemoteInboxProjectId();
            if (resolved) projectId = resolved;
        }
        // Dida private API needs the remote task id (didaId); local task.id is a timestamp id.
        const taskId = resolveAttachmentTaskId(task);
        if (!projectId || !taskId || !ref.sid) return { status: "failed" };
        const region = this.plugin.apiClient?.getServiceRegion?.() || "dida365";
        const cacheKey = `${region}|${projectId}|${taskId}|${ref.sid}`;
        const cached = this.cache.get(cacheKey);
        if (cached) return cached;
        const pending = this.inflight.get(cacheKey);
        if (pending) return pending;

        const promise = this.fetchAttachment(projectId, taskId, ref, region)
            .then(result => {
                if (result.status === "ok") this.remember(cacheKey, result);
                return result;
            })
            .catch(error => {
                console.warn("[DidaFocus] Failed to read task attachment:", error?.message || error);
                return { status: "failed" } as AttachmentLoadResult;
            })
            .finally(() => {
                this.inflight.delete(cacheKey);
            });
        this.inflight.set(cacheKey, promise);
        return promise;
    }

    async uploadAttachment(
        task: DidaTask,
        file: AttachmentUploadFile,
        options: { resolveContentUpdate?: (markdown: string) => AttachmentContentUpdate } = {}
    ): Promise<AttachmentUploadResult> {
        if (Platform.isMobile) return { status: "mobile" };
        if (this.disposed) return { status: "failed" };
        let projectId = resolveAttachmentProjectId(task.projectId, this.plugin.settings?.remoteInboxProjectId);
        if (projectId.toLowerCase() === "inbox") {
            const resolved = await this.resolveRemoteInboxProjectId();
            if (resolved) projectId = resolved;
        }
        const taskId = resolveAttachmentTaskId(task);
        if (!projectId || !taskId) return { status: "failed", message: "Task id missing" };
        if (!file || !(file.data instanceof ArrayBuffer) || file.data.byteLength === 0) {
            return { status: "failed", message: "Empty file" };
        }
        if (isAttachmentFileTooLarge(file.data.byteLength)) {
            return { status: "file-too-large", message: "Attachment exceeds 20 MB" };
        }
        const region = this.plugin.apiClient?.getServiceRegion?.() || "dida365";
        const cookies = await this.getSessionCookies(region);
        if (!cookies || !cookies.some(cookie => cookie.name === "t" && cookie.value)) {
            return { status: "login-required" };
        }
        const cookieHeader = cookies
            .filter(cookie => cookie?.name && cookie?.value)
            .map(cookie => `${cookie.name}=${cookie.value}`)
            .join("; ");
        const csrfToken = cookies.find(cookie => cookie.name === "_csrf_token")?.value || "";
        if (!csrfToken) return { status: "login-required" };
        const apiOrigin = getAttachmentApiOrigin(region);
        const sid = generateObjectId();
        const fileName = file.fileName || "file";
        const mimeType = file.mimeType || resolveAttachmentMime(fileName, "") || "application/octet-stream";
        const fileType = inferAttachmentFileType(fileName, mimeType);
        const markdown = buildAttachmentMarkdown(sid, fileName, fileType);
        const contentUpdate = options.resolveContentUpdate?.(markdown);
        const boundary = `----DidaFocusBoundary${generateObjectId()}`;
        const uploadUrl = `${apiOrigin}/api/v1/attachment/upload/${encodeURIComponent(projectId)}/${encodeURIComponent(taskId)}/${encodeURIComponent(sid)}`;
        const uploadHeaders: Record<string, string> = {
            Accept: "application/json, */*",
            Cookie: cookieHeader,
            "X-Csrftoken": csrfToken,
            ...this.buildWebApiHeaders()
        };
        try {
            const uploadRes = await requestUrl({
                url: uploadUrl,
                method: "POST",
                contentType: `multipart/form-data; boundary=${boundary}`,
                body: buildMultipartFileBody({ ...file, fileName, mimeType }, boundary),
                headers: uploadHeaders,
                throw: false
            });
            const uploadText = uploadRes.text || "";
            if (uploadRes.status < 200 || uploadRes.status >= 300) {
                if (this.isLoginRequiredResponse(uploadRes.status, uploadText, getHeaderValue(uploadRes.headers, "content-type"))) {
                    if (this.hasWebviewFallback()) {
                        return this.uploadAttachmentViaWebview({
                            region, projectId, taskId, file: { ...file, fileName, mimeType }, sid, fileName, mimeType,
                            fileType, markdown, contentUpdate, csrfToken
                        });
                    }
                    return { status: "login-required" };
                }
                return { status: "failed", message: uploadText.slice(0, 200) };
            }
            let uploadData: any = null;
            try {
                uploadData = JSON.parse(uploadText || "{}");
            } catch (error) {
                uploadData = null;
            }
            const metadata: any = {
                id: sid,
                refId: sid,
                projectId,
                taskId,
                fileName,
                fileType,
                size: file.data.byteLength
            };
            if (uploadData && typeof uploadData === "object" && !Array.isArray(uploadData)) {
                for (const [key, value] of Object.entries(uploadData)) {
                    if (key === "id" || key === "taskId" || value === null || value === undefined) continue;
                    metadata[key] = value;
                }
            }
            const updatePayload: any = { id: taskId, projectId };
            if (contentUpdate?.content !== undefined) updatePayload.content = contentUpdate.content;
            if (contentUpdate?.desc !== undefined) updatePayload.desc = contentUpdate.desc;
            const batchPayload = {
                add: [],
                update: (contentUpdate?.content !== undefined || contentUpdate?.desc !== undefined) ? [updatePayload] : [],
                delete: [],
                addAttachments: [{
                    id: taskId,
                    projectId,
                    attachments: [metadata]
                }],
                updateAttachments: [],
                deleteAttachments: []
            };
            const batchRes = await requestUrl({
                url: `${apiOrigin}/api/v2/batch/task`,
                method: "POST",
                contentType: "application/json",
                body: JSON.stringify(batchPayload),
                headers: {
                    Accept: "application/json, */*",
                    Cookie: cookieHeader,
                    "X-Csrftoken": csrfToken,
                    ...this.buildWebApiHeaders()
                },
                throw: false
            });
            const batchText = batchRes.text || "";
            if (batchRes.status < 200 || batchRes.status >= 300) {
                if (this.isLoginRequiredResponse(batchRes.status, batchText, getHeaderValue(batchRes.headers, "content-type"))) {
                    return { status: "login-required" };
                }
                return { status: "failed", message: batchText.slice(0, 200) };
            }
            try {
                const batchData = JSON.parse(batchText || "{}");
                const id2error = batchData?.id2error;
                if (id2error && typeof id2error === "object" && Object.keys(id2error).length > 0) {
                    return { status: "failed", message: JSON.stringify(id2error).slice(0, 200) };
                }
            } catch (error) { }
            const mime = resolveAttachmentMime(fileName, mimeType);
            this.remember(`${region}|${projectId}|${taskId}|${sid}`, {
                status: "ok",
                dataUrl: `data:${mime};base64,${arrayBufferToBase64(file.data)}`,
                mime,
                size: file.data.byteLength
            });
            return {
                status: "ok",
                sid,
                fileName,
                fileType,
                markdown,
                metadata,
                contentUpdate
            };
        } catch (error: any) {
            if (this.hasWebviewFallback()) {
                return this.uploadAttachmentViaWebview({
                    region, projectId, taskId, file: { ...file, fileName, mimeType }, sid, fileName, mimeType,
                    fileType, markdown, contentUpdate, csrfToken
                });
            }
            return { status: "failed", message: error?.message || String(error) };
        }
    }

    private hasWebviewFallback(): boolean {
        const app = this.plugin.app as any;
        return typeof app?.getWebviewPartition === "function";
    }

    private async uploadAttachmentViaWebview(params: {
        region: "dida365" | "ticktick";
        projectId: string;
        taskId: string;
        file: AttachmentUploadFile;
        sid: string;
        fileName: string;
        mimeType: string;
        fileType: string;
        markdown: string;
        contentUpdate?: AttachmentContentUpdate;
        csrfToken: string;
    }): Promise<AttachmentUploadResult> {
        const { region, projectId, taskId, file, sid, fileName, mimeType, fileType, markdown, contentUpdate, csrfToken } = params;
        let webview: WebviewElement;
        try {
            webview = await this.ensureWebview();
        } catch (error) {
            return { status: "login-required" };
        }
        if (typeof webview.executeJavaScript !== "function") return { status: "failed" };
        const apiOrigin = getAttachmentApiOrigin(region);
        const uploadUrl = `${apiOrigin}/api/v1/attachment/upload/${encodeURIComponent(projectId)}/${encodeURIComponent(taskId)}/${encodeURIComponent(sid)}`;
        const batchUrl = `${apiOrigin}/api/v2/batch/task`;
        const payload = {
            uploadUrl,
            batchUrl,
            fileBase64: arrayBufferToBase64(file.data),
            fileName,
            mimeType,
            fileType,
            sid,
            projectId,
            taskId,
            size: file.data.byteLength,
            csrfToken,
            contentUpdate: contentUpdate || {},
            webHeaders: this.buildWebApiHeaders(),
            metadataBase: { id: sid, refId: sid, projectId, taskId, fileName, fileType, size: file.data.byteLength }
        };
        const script = `(async () => {
            const params = ${JSON.stringify(payload)};
            try {
                const binary = atob(params.fileBase64);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const form = new FormData();
                form.append("file", new Blob([bytes], { type: params.mimeType }), params.fileName);
                const headers = Object.assign({}, params.webHeaders, {
                    "X-Csrftoken": params.csrfToken,
                    "Accept": "application/json, */*"
                });
                const upRes = await fetch(params.uploadUrl, {
                    method: "POST",
                    credentials: "include",
                    headers,
                    body: form
                });
                const upText = await upRes.text();
                if (!upRes.ok) {
                    return { stage: "upload", ok: false, status: upRes.status, text: String(upText || "").slice(0, 500) };
                }
                let up = {};
                try { up = JSON.parse(upText || "{}"); } catch (error) { }
                const metadata = Object.assign({}, params.metadataBase, up || {});
                metadata.id = params.sid;
                metadata.refId = params.sid;
                metadata.projectId = params.projectId;
                metadata.taskId = params.taskId;
                metadata.fileName = params.fileName;
                metadata.fileType = params.fileType;
                metadata.size = params.size;
                const update = params.contentUpdate || {};
                const hasUpdate = update.content !== undefined || update.desc !== undefined;
                const updatePayload = { id: params.taskId, projectId: params.projectId };
                if (update.content !== undefined) updatePayload.content = update.content;
                if (update.desc !== undefined) updatePayload.desc = update.desc;
                const batchPayload = {
                    add: [],
                    update: hasUpdate ? [updatePayload] : [],
                    delete: [],
                    addAttachments: [{ id: params.taskId, projectId: params.projectId, attachments: [metadata] }],
                    updateAttachments: [],
                    deleteAttachments: []
                };
                const batchRes = await fetch(params.batchUrl, {
                    method: "POST",
                    credentials: "include",
                    headers: Object.assign({}, headers, { "Content-Type": "application/json" }),
                    body: JSON.stringify(batchPayload)
                });
                const batchText = await batchRes.text();
                return { stage: "batch", ok: batchRes.ok, status: batchRes.status, text: String(batchText || "").slice(0, 500), metadata };
            } catch (error) {
                return { stage: "error", ok: false, status: 0, text: String((error && error.message) || error) };
            }
        })()`;
        let response: any;
        try {
            response = await timeoutPromise(webview.executeJavaScript(script) as Promise<any>, 120000, "attachment upload timeout");
        } catch (error) {
            return { status: "failed" };
        }
        if (response?.ok) {
            try {
                const batchData = JSON.parse(response.text || "{}");
                const id2error = batchData?.id2error;
                if (id2error && typeof id2error === "object" && Object.keys(id2error).length > 0) {
                    return { status: "failed", message: JSON.stringify(id2error).slice(0, 200) };
                }
            } catch (error) { }
            const mime = resolveAttachmentMime(fileName, mimeType);
            this.remember(`${region}|${projectId}|${taskId}|${sid}`, {
                status: "ok",
                dataUrl: `data:${mime};base64,${arrayBufferToBase64(file.data)}`,
                mime,
                size: file.data.byteLength
            });
            return {
                status: "ok",
                sid,
                fileName,
                fileType,
                markdown,
                metadata: response.metadata || {},
                contentUpdate
            };
        }
        if (response?.status === 401 || response?.status === 403 || String(response?.text || "").toLowerCase().includes("user_not_sign_on")) {
            return { status: "login-required" };
        }
        return { status: "failed", message: response?.text || "" };
    }

    async deactivateAttachments(
        task: DidaTask,
        refs: Array<{ sid: string; fileName?: string; isImage?: boolean }>,
        contentUpdate?: AttachmentContentUpdate
    ): Promise<boolean> {
        if (Platform.isMobile || this.disposed) return false;
        const ids = Array.from(new Set((refs || []).map(ref => String(ref?.sid || "").trim()).filter(Boolean)));
        if (ids.length === 0) return false;
        let projectId = resolveAttachmentProjectId(task.projectId, this.plugin.settings?.remoteInboxProjectId);
        if (projectId.toLowerCase() === "inbox") {
            const resolved = await this.resolveRemoteInboxProjectId();
            if (resolved) projectId = resolved;
        }
        const taskId = resolveAttachmentTaskId(task);
        if (!projectId || !taskId) return false;
        const region = this.plugin.apiClient?.getServiceRegion?.() || "dida365";
        const cookies = await this.getSessionCookies(region);
        if (!cookies || !cookies.some(cookie => cookie.name === "t" && cookie.value)) return false;
        const cookieHeader = cookies
            .filter(cookie => cookie?.name && cookie?.value)
            .map(cookie => `${cookie.name}=${cookie.value}`)
            .join("; ");
        const csrfToken = cookies.find(cookie => cookie.name === "_csrf_token")?.value || "";
        if (!csrfToken) return false;
        const bySid = new Map((refs || []).map(ref => [ref.sid, ref]));
        const attachments = ids.map((sid) => {
            const ref = bySid.get(sid);
            const fileName = ref?.fileName || sid;
            const fileType = ref?.isImage ? "IMAGE" : inferAttachmentFileType(fileName, "");
            return {
                id: sid,
                refId: sid,
                projectId,
                taskId,
                fileName,
                fileType,
                status: 1
            };
        });
        const updatePayload: any = { id: taskId, projectId };
        if (contentUpdate?.content !== undefined) updatePayload.content = contentUpdate.content;
        if (contentUpdate?.desc !== undefined) updatePayload.desc = contentUpdate.desc;
        const batchPayload: any = {
            add: [],
            update: (contentUpdate?.content !== undefined || contentUpdate?.desc !== undefined) ? [updatePayload] : [],
            delete: [],
            addAttachments: [],
            updateAttachments: [{ id: taskId, projectId, attachments }],
            deleteAttachments: []
        };
        const apiOrigin = getAttachmentApiOrigin(region);
        try {
            const res = await requestUrl({
                url: `${apiOrigin}/api/v2/batch/task`,
                method: "POST",
                contentType: "application/json",
                body: JSON.stringify(batchPayload),
                headers: {
                    Accept: "application/json, */*",
                    Cookie: cookieHeader,
                    "X-Csrftoken": csrfToken,
                    ...this.buildWebApiHeaders()
                },
                throw: false
            });
            if (res.status >= 200 && res.status < 300) return true;
            if (this.hasWebviewFallback()) {
                return this.batchTaskViaWebview(region, batchPayload, csrfToken);
            }
            return false;
        } catch (error) {
            if (this.hasWebviewFallback()) {
                return this.batchTaskViaWebview(region, batchPayload, csrfToken);
            }
            return false;
        }
    }

    private async batchTaskViaWebview(region: "dida365" | "ticktick", payload: any, csrfToken: string): Promise<boolean> {
        let webview: WebviewElement;
        try {
            webview = await this.ensureWebview();
        } catch (error) {
            return false;
        }
        if (typeof webview.executeJavaScript !== "function") return false;
        const batchUrl = `${getAttachmentApiOrigin(region)}/api/v2/batch/task`;
        const script = `(async () => {
            try {
                const response = await fetch(${JSON.stringify(batchUrl)}, {
                    method: "POST",
                    credentials: "include",
                    headers: Object.assign({}, ${JSON.stringify(this.buildWebApiHeaders())}, {
                        "X-Csrftoken": ${JSON.stringify(csrfToken)},
                        "Accept": "application/json, */*",
                        "Content-Type": "application/json"
                    }),
                    body: ${JSON.stringify(JSON.stringify(payload))}
                });
                const text = await response.text();
                return { ok: response.ok, status: response.status, text: String(text || "").slice(0, 500) };
            } catch (error) {
                return { ok: false, status: 0, text: String((error && error.message) || error) };
            }
        })()`;
        try {
            const result = await timeoutPromise(webview.executeJavaScript(script) as Promise<any>, 30000, "batch task timeout");
            return !!result?.ok;
        } catch (error) {
            return false;
        }
    }

    private async resolveRemoteInboxProjectId(): Promise<string> {
        const cached = typeof this.plugin.settings?.remoteInboxProjectId === "string"
            ? this.plugin.settings.remoteInboxProjectId.trim()
            : "";
        if (cached && cached !== "inbox" && /^inbox/i.test(cached)) return cached;
        if (!this.inboxProjectIdPromise) {
            const syncManager = this.plugin.syncManager as any;
            const resolver = syncManager?.ensureRemoteInboxProjectId;
            if (typeof resolver !== "function") return "";
            this.inboxProjectIdPromise = Promise.resolve()
                .then(() => resolver.call(syncManager))
                .then((value: unknown) => typeof value === "string" ? value.trim() : "")
                .catch(() => "");
        }
        const resolved = await this.inboxProjectIdPromise;
        if (!resolved || resolved.toLowerCase() === "inbox") {
            this.inboxProjectIdPromise = null;
            return "";
        }
        return resolved;
    }

    private remember(key: string, result: AttachmentLoadResult): void {
        this.cache.delete(key);
        this.cache.set(key, result);
        while (this.cache.size > CACHE_LIMIT) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cache.delete(oldest);
        }
    }

    private async fetchAttachment(
        projectId: string,
        taskId: string,
        ref: TaskAttachmentRef,
        region: "dida365" | "ticktick"
    ): Promise<AttachmentLoadResult> {
        let requestResult: AttachmentLoadResult | null = null;
        const cookies = await this.getSessionCookies(region);
        const hasLoginCookie = !!cookies && cookies.some(cookie => cookie.name === "t" && cookie.value);
        if (hasLoginCookie) {
            requestResult = await this.fetchViaRequestUrl(cookies!, projectId, taskId, ref, region);
            if (requestResult.status === "ok") return requestResult;
        }
        const viaWebview = await this.fetchViaWebview(projectId, taskId, ref, region);
        if (viaWebview.status === "ok") return viaWebview;
        if (requestResult && requestResult.status === "login-required") return requestResult;
        if (viaWebview.status === "login-required") return viaWebview;
        if (cookies && !hasLoginCookie) return { status: "login-required" };
        return requestResult || viaWebview;
    }

    private async fetchViaRequestUrl(
        cookies: ElectronCookie[],
        projectId: string,
        taskId: string,
        ref: TaskAttachmentRef,
        region: "dida365" | "ticktick"
    ): Promise<AttachmentLoadResult> {
        const url = buildTaskAttachmentUrl(region, projectId, taskId, ref.sid);
        const cookieHeader = cookies
            .filter(cookie => cookie?.name && cookie?.value)
            .map(cookie => `${cookie.name}=${cookie.value}`)
            .join("; ");
        const headers: Record<string, string> = {
            Accept: "*/*",
            "User-Agent": (typeof navigator !== "undefined" && navigator.userAgent) || "Mozilla/5.0",
            Cookie: cookieHeader,
            ...this.buildWebApiHeaders()
        };
        try {
            const response = await requestUrl({
                url,
                method: "GET",
                headers,
                throw: false
            });
            const contentType = getHeaderValue(response.headers, "content-type");
            if (response.status < 200 || response.status >= 300) {
                if (this.isLoginRequiredResponse(response.status, response.text || "", contentType)) {
                    return { status: "login-required" };
                }
                return { status: "failed" };
            }
            if (/application\s*\/\s*json|text\s*\/\s*html/i.test(contentType)) {
                return { status: this.isLoginRequiredResponse(response.status, response.text || "", contentType) ? "login-required" : "failed" };
            }
            const base64 = arrayBufferToBase64(response.arrayBuffer);
            const mime = resolveAttachmentMime(ref.fileName, contentType);
            return { status: "ok", dataUrl: `data:${mime};base64,${base64}`, mime, size: response.arrayBuffer.byteLength };
        } catch (error) {
            return { status: "failed" };
        }
    }

    private isLoginRequiredResponse(status: number, text: string, contentType?: string): boolean {
        if (status === 401 || status === 403) return true;
        const detail = String(text || "").toLowerCase();
        if (detail.includes("user_not_sign_on")) return true;
        if (status === 200 && String(contentType || "").toLowerCase().includes("text/html")) return true;
        return false;
    }

    private async fetchViaWebview(
        projectId: string,
        taskId: string,
        ref: TaskAttachmentRef,
        region: "dida365" | "ticktick"
    ): Promise<AttachmentLoadResult> {
        let webview: WebviewElement;
        try {
            webview = await this.ensureWebview();
        } catch (error) {
            // Missing partition / webview failure: point the user to the WebView login path.
            return { status: "login-required" };
        }
        if (this.disposed) return { status: "failed" };
        const url = buildTaskAttachmentUrl(region, projectId, taskId, ref.sid);
        let payload: AttachmentFetchPayload;
        try {
            if (typeof webview.executeJavaScript !== "function") return { status: "failed" };
            payload = await timeoutPromise(
                webview.executeJavaScript(buildFetchScript(url, this.buildWebApiHeaders())) as Promise<AttachmentFetchPayload>,
                FETCH_TIMEOUT_MS,
                "attachment fetch timeout"
            );
        } catch (error) {
            return { status: "failed" };
        }
        return this.classifyPayload(payload, ref.fileName);
    }

    private classifyPayload(payload: AttachmentFetchPayload, fileName: string): AttachmentLoadResult {
        if (payload && payload.ok && typeof payload.base64 === "string") {
            const mime = resolveAttachmentMime(fileName, payload.contentType);
            return {
                status: "ok",
                dataUrl: `data:${mime};base64,${payload.base64}`,
                mime,
                size: estimateBase64ByteLength(payload.base64)
            };
        }
        const status = Number(payload?.status || 0);
        const detail = `${payload?.text || ""} ${payload?.error || ""}`.toLowerCase();
        const contentType = String(payload?.contentType || "").toLowerCase();
        if (status === 401 || status === 403 || detail.includes("user_not_sign_on")) {
            return { status: "login-required" };
        }
        if (status === 200 && contentType.includes("text/html")) {
            return { status: "login-required" };
        }
        return { status: "failed" };
    }

    private getServiceWebUrl(): string {
        return this.plugin.apiClient?.getServiceConfig?.()?.webUrl || "https://dida365.com/";
    }

    private buildWebApiHeaders(): Record<string, string> {
        const language = typeof this.plugin.getUiLanguage === "function" ? this.plugin.getUiLanguage() : "zh";
        const timeZone = (() => {
            try {
                return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
            } catch (error) {
                return "UTC";
            }
        })();
        return {
            "X-Device": JSON.stringify({
                platform: "web",
                version: WEB_DEVICE_VERSION,
                id: this.getDeviceId()
            }),
            "X-Tz": timeZone,
            "hl": language === "zh" ? "zh_CN" : "en_US",
            "traceid": generateObjectId()
        };
    }

    private getDeviceId(): string {
        try {
            const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
            if (existing && /^[0-9a-f]{24}$/i.test(existing)) return existing;
            const next = generateObjectId();
            window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, next);
            return next;
        } catch (error) {
            return generateObjectId();
        }
    }

    private async getElectronAsync(): Promise<any | null> {
        if (Platform.isMobile || typeof window === "undefined") return null;
        const sync = (window as any).electron;
        if (sync?.remote?.session) return sync;
        try {
            const mod: any = await import("electron");
            const electron = mod?.ipcRenderer ? mod : (mod?.default || mod);
            if (electron?.remote?.session) return electron;
        } catch (error) { }
        return sync || null;
    }

    private async readCookiesFromSession(session: any, region: "dida365" | "ticktick"): Promise<ElectronCookie[]> {
        const apiOrigin = getAttachmentApiOrigin(region);
        let cookies: ElectronCookie[] = await session.cookies.get({ url: apiOrigin + "/" });
        if (!Array.isArray(cookies)) cookies = [];
        if (!cookies.some(cookie => cookie?.name === "t")) {
            const all: ElectronCookie[] = await session.cookies.get({});
            const hostSuffix = region === "ticktick" ? "ticktick.com" : "dida365.com";
            if (Array.isArray(all)) {
                const filtered = all.filter((cookie) => {
                    const domain = String(cookie?.domain || "").replace(/^\./, "").toLowerCase();
                    return domain === hostSuffix || domain.endsWith("." + hostSuffix);
                });
                if (filtered.length > 0) cookies = filtered;
            }
        }
        return cookies;
    }

    private async getSessionCookies(region: "dida365" | "ticktick"): Promise<ElectronCookie[] | null> {
        let partition = "";
        try {
            const app = this.plugin.app as any;
            partition = typeof app?.getWebviewPartition === "function" ? String(app.getWebviewPartition() || "") : "";
        } catch (error) {
            partition = "";
        }
        if (!partition) return null;
        const electron = await this.getElectronAsync();
        let session: any = null;
        const sessionModule = electron?.remote?.session;
        if (sessionModule && typeof sessionModule.fromPartition === "function") {
            try {
                session = sessionModule.fromPartition(partition);
            } catch (error) {
                session = null;
            }
        }
        if (!session?.cookies?.get) {
            try {
                const webview = await this.ensureWebview();
                const webContentsId = webview.getWebContentsId?.();
                const wc = webContentsId
                    ? electron?.remote?.webContents?.fromId?.(webContentsId)
                    : null;
                session = wc?.session || null;
            } catch (error) {
                session = null;
            }
        }
        if (!session?.cookies?.get) return null;
        try {
            return await this.readCookiesFromSession(session, region);
        } catch (error) {
            return null;
        }
    }

    private ensureWebview(): Promise<WebviewElement> {
        const webUrl = this.getServiceWebUrl();
        if (this.webview && this.webviewReadyUrl === webUrl && this.webview.isConnected) {
            return Promise.resolve(this.webview);
        }
        if (this.readyPromise && this.readyPromiseUrl === webUrl) {
            return this.readyPromise;
        }
        if (this.readyPromise) this.destroyWebview();
        this.readyPromiseUrl = webUrl;
        let promise: Promise<WebviewElement>;
        promise = this.createWebview(webUrl).finally(() => {
            if (this.readyPromise === promise) {
                this.readyPromise = null;
                this.readyPromiseUrl = null;
            }
        });
        this.readyPromise = promise;
        return promise;
    }

    private async prepareSession(partition: string): Promise<void> {
        const syncElectron = !Platform.isMobile && typeof window !== "undefined" ? (window as any).electron : null;
        if (syncElectron?.ipcRenderer?.send) {
            try {
                syncElectron.ipcRenderer.send("create-browser-session", partition, null);
                return;
            } catch (error) { }
        }
        try {
            const mod: any = await import("electron");
            const electron = mod?.ipcRenderer ? mod : (mod?.default || mod);
            electron?.ipcRenderer?.send?.("create-browser-session", partition, null);
        } catch (error) { }
    }

    private async createWebview(webUrl: string): Promise<WebviewElement> {
        const app = this.plugin.app as any;
        let partition = "";
        try {
            partition = typeof app?.getWebviewPartition === "function" ? app.getWebviewPartition() : "";
        } catch (error) {
            partition = "";
        }
        if (!partition) throw new Error("Shared WebView partition is unavailable");
        await this.prepareSession(partition);
        if (this.disposed) throw new Error("Attachment reader disposed");
        if (typeof document === "undefined") throw new Error("Document unavailable");

        return new Promise<WebviewElement>((resolve, reject) => {
            const webview = document.createElement("webview") as WebviewElement;
            let settled = false;
            let timer: number | null = null;
            const settle = (callback: () => void) => {
                if (settled) return;
                settled = true;
                if (timer !== null) {
                    window.clearTimeout(timer);
                    timer = null;
                }
                callback();
            };
            const fail = (error: Error) => settle(() => {
                if (this.webview === webview) this.destroyWebview();
                reject(error);
            });

            webview.addEventListener("dom-ready", () => settle(() => {
                this.webview = webview;
                this.webviewReadyUrl = webUrl;
                resolve(webview);
            }));
            webview.addEventListener("did-fail-load", (event: Event) => {
                const e = event as any;
                if (e?.errorCode === -3 || e?.isMainFrame === false) return;
                fail(new Error(`WebView failed to load: ${e?.errorDescription || e?.errorCode || "unknown"}`));
            });
            webview.addEventListener("destroyed", () => fail(new Error("Attachment WebView destroyed")));
            timer = window.setTimeout(() => fail(new Error("Attachment WebView load timeout")), WEBVIEW_READY_TIMEOUT_MS);

            try {
                webview.setAttribute("aria-hidden", "true");
                webview.setAttribute("data-dida-attachment-webview", "true");
                webview.style.cssText = "position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;opacity:0;pointer-events:none;";
                webview.partition = partition;
                webview.allowpopups = false;
                webview.setAttribute("src", webUrl);
                this.webview = webview;
                (document.body || document.documentElement).appendChild(webview);
            } catch (error: any) {
                fail(new Error(error?.message || "Failed to create attachment WebView"));
            }
        });
    }

    private destroyWebview(): void {
        const webview = this.webview;
        this.webview = null;
        this.webviewReadyUrl = null;
        this.readyPromise = null;
        this.readyPromiseUrl = null;
        if (webview) {
            try {
                webview.remove();
            } catch (error) { }
        }
    }
}
