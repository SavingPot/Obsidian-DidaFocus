import assert from "node:assert/strict";
import {
    appendAttachmentMarkdown,
    buildAttachmentMarkdown,
    buildTaskAttachmentUrl,
    getAttachmentApiOrigin,
    formatAttachmentFileSize,
    getAttachmentFileIconName,
    inferAttachmentFileType,
    insertAttachmentMarkdownAt,
    isAttachmentFileTooLarge,
    MAX_ATTACHMENT_UPLOAD_BYTES,
    normalizeAttachmentLayout,
    parseTaskAttachmentRefs,
    parseTaskAttachmentSegments,
    resolveAttachmentMime,
    resolveAttachmentProjectId,
    resolveAttachmentTaskId
} from "../src/taskAttachments";

const content = [
    "Intro",
    "![image](6b2cb36a437ec8d83f4ed7f9/642226561244391821.jpg)",
    "![caption](abc123/pic%20one.png)",
    "![file](def456/report.pdf)",
    "![image](https://example.com/a.png)",
    "![image](6b2cb36a437ec8d83f4ed7f9/642226561244391821.jpg)",
    "![image](not-a-dida-ref)"
].join("\n");

const refs = parseTaskAttachmentRefs(content);
assert.deepEqual(refs.map(ref => ref.sid), ["6b2cb36a437ec8d83f4ed7f9", "abc123", "def456"]);
assert.equal(refs[0].fileName, "642226561244391821.jpg");
assert.equal(refs[0].isImage, true);
assert.equal(refs[1].fileName, "pic one.png");
assert.equal(refs[1].isImage, true);
assert.equal(refs[2].fileName, "report.pdf");
assert.equal(refs[2].isImage, false);
assert.deepEqual(parseTaskAttachmentRefs(""), []);

assert.equal(
    buildTaskAttachmentUrl("dida365", "proj1", "task1", "att1"),
    "https://api.dida365.com/api/v1/attachment/proj1/task1/att1?action=download"
);
assert.equal(
    buildTaskAttachmentUrl("ticktick", "proj two", "task/1", "att1"),
    "https://api.ticktick.com/api/v1/attachment/proj%20two/task%2F1/att1?action=download"
);

assert.equal(resolveAttachmentMime("photo.JPG", "application/octet-stream"), "image/jpeg");
assert.equal(resolveAttachmentMime("image.png", "image/webp; charset=binary"), "image/webp");
assert.equal(resolveAttachmentMime("report.pdf", ""), "application/octet-stream");

assert.equal(getAttachmentApiOrigin("dida365"), "https://api.dida365.com");
assert.equal(getAttachmentApiOrigin("ticktick"), "https://api.ticktick.com");

assert.equal(resolveAttachmentProjectId("inbox", "inbox12345"), "inbox12345");
assert.equal(resolveAttachmentProjectId("inbox", ""), "inbox");
assert.equal(resolveAttachmentProjectId("inbox12345", ""), "inbox12345");
assert.equal(resolveAttachmentProjectId("project-1", "inbox12345"), "project-1");
assert.equal(resolveAttachmentProjectId("", "inbox12345"), "inbox12345");

assert.equal(resolveAttachmentTaskId({ id: "local-timestamp", didaId: "remote-dida-id" }), "remote-dida-id");
assert.equal(resolveAttachmentTaskId({ id: "local-timestamp" }), "local-timestamp");
assert.equal(resolveAttachmentTaskId({ didaId: "remote-dida-id" }), "remote-dida-id");

const segments = parseTaskAttachmentSegments("before ![image](abc/pic.png) after");
assert.equal(segments.length, 3);
assert.equal(segments[0].type, "text");
assert.equal(segments[1].type, "attachment");
assert.equal(segments[2].type, "text");
assert.equal((segments[1] as any).ref.sid, "abc");

assert.equal(buildAttachmentMarkdown("sid1", "my pic.png", "IMAGE"), "![image](sid1/my%20pic.png)");
assert.equal(buildAttachmentMarkdown("sid2", "doc.pdf", "PDF"), "![file](sid2/doc.pdf)");
assert.equal(inferAttachmentFileType("pic.PNG", ""), "IMAGE");
assert.equal(inferAttachmentFileType("x.bin", "image/webp"), "IMAGE");
assert.equal(inferAttachmentFileType("doc.pdf", "application/pdf"), "PDF");

assert.equal(appendAttachmentMarkdown("", "m"), "m");
assert.equal(appendAttachmentMarkdown("a", "m"), "a\n\nm");
assert.equal(appendAttachmentMarkdown("a\n", "m"), "a\n\nm");
assert.equal(insertAttachmentMarkdownAt("ab", "m", 1, 1), "a\nm\nb");
assert.equal(insertAttachmentMarkdownAt("", "m", 0, 0), "m");

assert.equal(
    normalizeAttachmentLayout("\n![image](a/1.png)\n![image](b/2.png)\n\n\n\n123"),
    "\n![image](a/1.png)\n![image](b/2.png)\n\n\n\n123"
);
assert.equal(
    normalizeAttachmentLayout("hello![image](a/1.png)world"),
    "hello\n\n![image](a/1.png)\n\nworld"
);
assert.equal(
    normalizeAttachmentLayout("![image](a/1.png)\n\n\n![image](b/2.png)"),
    "![image](a/1.png)\n\n\n![image](b/2.png)"
);
assert.equal(
    normalizeAttachmentLayout("plain text\nline 2"),
    "plain text\nline 2"
);

assert.equal(MAX_ATTACHMENT_UPLOAD_BYTES, 20 * 1024 * 1024);
assert.equal(isAttachmentFileTooLarge(MAX_ATTACHMENT_UPLOAD_BYTES), false);
assert.equal(isAttachmentFileTooLarge(MAX_ATTACHMENT_UPLOAD_BYTES + 1), true);

assert.equal(formatAttachmentFileSize(8305), "8.11 K");
assert.equal(formatAttachmentFileSize(512), "512 B");
assert.equal(formatAttachmentFileSize(20 * 1024 * 1024), "20 M");
assert.equal(getAttachmentFileIconName("USAGE.md"), "file-text");
assert.equal(getAttachmentFileIconName("archive.zip"), "file-archive");
assert.equal(getAttachmentFileIconName("script.ts"), "file-code");
assert.equal(getAttachmentFileIconName("blob.bin"), "file");

console.log("task attachment tests passed");
