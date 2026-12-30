import { DidaFocusSettings, SyncProjectionOperation } from "../types";

interface ProjectionQueueHost {
    settings: DidaFocusSettings;
    saveSettings(): Promise<void>;
}

export class PersistentProjectionQueue {
    constructor(private host: ProjectionQueueHost) { }

    list(): SyncProjectionOperation[] {
        if (!Array.isArray(this.host.settings.pendingSyncProjections)) this.host.settings.pendingSyncProjections = [];
        return this.host.settings.pendingSyncProjections;
    }

    enqueueTask(remoteId: string, path: string | undefined, payload: Record<string, unknown>) {
        const id = `task:${remoteId}`;
        const existing = this.list().find(operation => operation.id === id);
        if (existing) {
            existing.path = path || existing.path;
            existing.payload = { ...(existing.payload || {}), ...payload };
            existing.lastError = undefined;
            return;
        }
        this.list().push({
            id,
            entityKind: "task",
            remoteId,
            path,
            operation: "update",
            payload,
            createdAt: new Date().toISOString(),
            attempts: 0
        });
    }

    remove(operations: SyncProjectionOperation | SyncProjectionOperation[]) {
        const completed = new Set(Array.isArray(operations) ? operations : [operations]);
        this.host.settings.pendingSyncProjections = this.list().filter((item) => !completed.has(item));
    }

    markFailed(operations: SyncProjectionOperation | SyncProjectionOperation[], error: unknown) {
        const failed = Array.isArray(operations) ? operations : [operations];
        for (const operation of failed) {
            operation.attempts += 1;
            operation.lastError = error instanceof Error ? error.message : String(error);
        }
    }
}
