import type { DidaServiceRegion } from "./types";

export interface TaskAttachmentRef {
    /** Dida attachment sid (first path segment in `![image](sid/filename)`). */
    sid: string;
    fileName: string;
    alt: string;
    isImage: boolean;
    raw: string;
}

export type TaskAttachmentSegment =
    | { type: "text"; text: string }
    | { type: "attachment"; ref: TaskAttachmentRef };

export const MAX_ATTACHMENT_UPLOAD_BYTES = 20 * 1024 * 1024;

export function isAttachmentFileTooLarge(size: number): boolean {
    return Number.isFinite(size) && size > MAX_ATTACHMENT_UPLOAD_BYTES;
}

const IMAGE_FILE_RE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;
const VIDEO_FILE_RE = /\.(?:avi|m4v|mkv|mov|mp4|mpeg|mpg|webm|wmv)$/i;
const AUDIO_FILE_RE = /\.(?:aac|flac|m4a|mp3|ogg|wav|wma)$/i;
const PACKAGE_FILE_RE = /\.(?:7z|gz|rar|tar|tgz|zip)$/i;
const EXTENSION_MIME: Record<string, string> = {
    avif: "image/avif",
    bmp: "image/bmp",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    png: "image/png",
    svg: "image/svg+xml",
    webp: "image/webp"
};

function safeDecodeURIComponent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch (error) {
        return value;
    }
}

/**
 * Parse Dida task-content attachment references.
 *
 * Dida's app writes uploaded attachments as `![image](<sid>/<fileName>)` (or `![file]`).
 * External image URLs (`https://...`, `data:...`) stay untouched and are ignored here.
 */
export function parseTaskAttachmentSegments(content: string): TaskAttachmentSegment[] {
    const segments: TaskAttachmentSegment[] = [];
    if (!content || typeof content !== "string") return segments;
    const pattern = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
        const alt = match[1] || "";
        const target = match[2] || "";
        let ref: TaskAttachmentRef | null = null;
        if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("//") && !target.startsWith("#")) {
            const slashIndex = target.indexOf("/");
            if (slashIndex > 0) {
                const sid = safeDecodeURIComponent(target.slice(0, slashIndex));
                const rawFileName = target.slice(slashIndex + 1);
                const fileName = safeDecodeURIComponent(rawFileName) || sid;
                if (sid) {
                    ref = {
                        sid,
                        fileName,
                        alt,
                        isImage: alt.trim().toLowerCase() === "image" || IMAGE_FILE_RE.test(fileName),
                        raw: match[0]
                    };
                }
            }
        }
        if (ref) {
            if (match.index > lastIndex) {
                segments.push({ type: "text", text: content.slice(lastIndex, match.index) });
            }
            segments.push({ type: "attachment", ref });
            lastIndex = match.index + match[0].length;
        }
    }
    if (lastIndex < content.length) {
        segments.push({ type: "text", text: content.slice(lastIndex) });
    } else if (segments.length === 0 && content.length > 0) {
        segments.push({ type: "text", text: content });
    }
    return segments;
}

export function parseTaskAttachmentRefs(content: string): TaskAttachmentRef[] {
    const refs: TaskAttachmentRef[] = [];
    const seenSids = new Set<string>();
    for (const segment of parseTaskAttachmentSegments(content)) {
        if (segment.type !== "attachment") continue;
        if (seenSids.has(segment.ref.sid)) continue;
        seenSids.add(segment.ref.sid);
        refs.push(segment.ref);
    }
    return refs;
}

export function inferAttachmentFileType(fileName: string, mimeType?: string | null): string {
    const mime = String(mimeType || "").toLowerCase();
    if (mime.startsWith("image/")) return "IMAGE";
    if (mime.startsWith("video/")) return "VIDEO";
    if (mime.startsWith("audio/")) return "AUDIO";
    if (IMAGE_FILE_RE.test(fileName || "")) return "IMAGE";
    if (VIDEO_FILE_RE.test(fileName || "")) return "VIDEO";
    if (AUDIO_FILE_RE.test(fileName || "")) return "AUDIO";
    if (/\.pdf$/i.test(fileName || "") || mime === "application/pdf") return "PDF";
    if (PACKAGE_FILE_RE.test(fileName || "")) return "PACKAGE";
    const extMatch = /\.([a-z0-9]+)$/i.exec(fileName || "");
    return extMatch?.[1] ? extMatch[1].toUpperCase() : "unknown";
}

export function formatAttachmentFileSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ["K", "M", "G"];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    const rounded = value >= 100 ? value.toFixed(0) : value.toFixed(2);
    return `${rounded.replace(/\.?0+$/, "")} ${units[unitIndex]}`;
}

export function getAttachmentFileIconName(fileName: string): string {
    const ext = (/\.([a-z0-9]+)$/i.exec(fileName || "")?.[1] || "").toLowerCase();
    if (["md", "markdown", "txt", "pdf", "doc", "docx", "rtf", "json", "yaml", "yml", "csv", "xls", "xlsx", "ppt", "pptx"].includes(ext)) return "file-text";
    if (["zip", "rar", "7z", "tar", "gz", "tgz"].includes(ext)) return "file-archive";
    if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "file-audio";
    if (["mp4", "mov", "mkv", "webm", "avi", "m4v"].includes(ext)) return "file-video";
    if (["js", "ts", "tsx", "jsx", "py", "java", "kt", "go", "rs", "c", "cpp", "h", "css", "html", "xml", "sh"].includes(ext)) return "file-code";
    return "file";
}

export function buildAttachmentMarkdown(sid: string, fileName: string, fileType: string): string {
    const label = String(fileType || "").toUpperCase().includes("IMAGE") || IMAGE_FILE_RE.test(fileName || "")
        ? "image"
        : "file";
    return `![${label}](${sid}/${encodeURIComponent(fileName || "file")})`;
}

export function appendAttachmentMarkdown(content: string, markdown: string): string {
    const current = content || "";
    if (!current) return markdown;
    return `${current.replace(/[ \t\r\n]+$/, "")}\n\n${markdown}`;
}

/**
 * Dida's web/app markdown parser only treats a line containing exactly one
 * `![image](sid/file)` as an attachment block. Keep attachments isolated as
 * their own blocks (blank-line separated) so multiple images render in Dida.
 */
export function normalizeAttachmentLayout(content: string): string {
    if (!content || typeof content !== "string") return content || "";
    const segments = parseTaskAttachmentSegments(content);
    if (!segments.some(segment => segment.type === "attachment")) return content;
    let result = "";
    let lastWasAttachment = false;
    for (const segment of segments) {
        if (segment.type === "attachment") {
            if (result && !result.endsWith("\n")) {
                result += "\n\n";
            }
            result += segment.ref.raw;
            lastWasAttachment = true;
            continue;
        }
        if (lastWasAttachment && segment.text && !/^[\r\n]/.test(segment.text)) {
            // An attachment must occupy the whole line; keep text on a separate block.
            result += "\n\n";
        }
        result += segment.text;
        lastWasAttachment = false;
    }
    return result;
}

export function insertAttachmentMarkdownAt(
    content: string,
    markdown: string,
    start: number,
    end: number = start
): string {
    const current = content || "";
    const safeStart = Math.max(0, Math.min(current.length, Number.isFinite(start) ? start : current.length));
    const safeEnd = Math.max(safeStart, Math.min(current.length, Number.isFinite(end) ? end : safeStart));
    const before = current.slice(0, safeStart);
    const after = current.slice(safeEnd);
    const prefix = before && !before.endsWith("\n") ? "\n" : "";
    const suffix = after && !after.startsWith("\n") ? "\n" : "";
    return `${before}${prefix}${markdown}${suffix}${after}`;
}

export function getAttachmentApiOrigin(region: DidaServiceRegion): string {
    return region === "ticktick" ? "https://api.ticktick.com" : "https://api.dida365.com";
}

export function buildTaskAttachmentUrl(
    region: DidaServiceRegion,
    projectId: string,
    taskId: string,
    attachmentSid: string
): string {
    return `${getAttachmentApiOrigin(region)}/api/v1/attachment/${encodeURIComponent(projectId)}/${encodeURIComponent(taskId)}/${encodeURIComponent(attachmentSid)}?action=download`;
}

/**
 * Private attachment API expects the real Inbox project id (`inbox<accountId>`),
 * not the plugin's displayed/normalized `inbox` id.
 */
export function resolveAttachmentProjectId(projectId: string | null | undefined, cachedRemoteInboxId?: string | null): string {
    const raw = typeof projectId === "string" ? projectId.trim() : "";
    const cached = typeof cachedRemoteInboxId === "string" ? cachedRemoteInboxId.trim() : "";
    if (raw && !/^inbox/i.test(raw)) return raw;
    if (raw && raw.toLowerCase() !== "inbox") return raw;
    if (cached && cached.toLowerCase() !== "inbox" && /^inbox/i.test(cached)) return cached;
    return raw || "inbox";
}

export function resolveAttachmentTaskId(task: { id?: string | null; didaId?: string | null } | null | undefined): string {
    const didaId = typeof task?.didaId === "string" ? task.didaId.trim() : "";
    const id = typeof task?.id === "string" ? task.id.trim() : "";
    return didaId || id;
}

export function resolveAttachmentMime(fileName: string, contentType?: string | null): string {
    const normalizedType = String(contentType || "").split(";")[0].trim().toLowerCase();
    if (normalizedType.startsWith("image/")) return normalizedType;
    const extMatch = /\.([a-z0-9]+)$/i.exec(fileName || "");
    const ext = extMatch?.[1]?.toLowerCase() || "";
    const inferred = EXTENSION_MIME[ext];
    if (inferred && (!normalizedType || normalizedType === "application/octet-stream" || normalizedType === "binary/octet-stream")) {
        return inferred;
    }
    return normalizedType || inferred || "application/octet-stream";
}
