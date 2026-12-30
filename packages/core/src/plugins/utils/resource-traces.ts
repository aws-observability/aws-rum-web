import { ResourceEvent } from '../../events/resource-event';
import { XRayTraceEvent } from '../../events/xray-trace-event';
import { InternalPluginContext } from '../types';

// Plugins for a single monitor share one context. Only an opted-in resource
// observer registers a tracker, before either HTTP plugin sends requests.
export const resourceTraces = new WeakMap<
    InternalPluginContext,
    ResourceTraces
>();

const MAX_REQUESTS = 64;
const MAX_AGE_MS = 30000;
const MAX_URL_LENGTH = 4096;

type RequestTrace = {
    start: number;
    url: string;
    initiator: string;
    traceId?: string;
};

export class ResourceTraces {
    private readonly pending = new Map<string, RequestTrace>();

    constructor(private readonly metric: string) {}

    track(initiator: string, trace: XRayTraceEvent) {
        const segment = trace.subsegments![0];
        const start = performance.now();
        this.expire(start);
        const existing = this.pending.get(segment.id);
        if (existing) {
            // A repeated ID cannot identify either request.
            existing.traceId = undefined;
            return;
        }
        const url = segment.http?.request?.url;
        if (!url || url.length > MAX_URL_LENGTH) {
            return;
        }
        try {
            const href = new URL(url, document.baseURI).href;
            if (href.length > MAX_URL_LENGTH) {
                return;
            }
            if (this.pending.size >= MAX_REQUESTS) {
                this.pending.delete(this.pending.keys().next().value as string);
            }
            this.pending.set(segment.id, {
                start,
                url: href,
                initiator,
                traceId: trace.trace_id
            });
        } catch {
            // A URL that cannot be resolved must not interrupt the request.
        }
    }

    discardDuplicates(entries: PerformanceEntryList) {
        this.expire(performance.now());
        if (!this.pending.size || entries.length < 2) {
            return;
        }
        const seen = new Set<string>();
        for (const entry of entries) {
            if (entry.entryType !== 'resource') {
                continue;
            }
            const id = this.getId(entry as PerformanceResourceTiming);
            if (id && this.pending.has(id)) {
                if (seen.has(id)) {
                    this.pending.delete(id);
                }
                seen.add(id);
            }
        }
    }

    attach(entry: PerformanceResourceTiming, event: ResourceEvent) {
        const id = this.getId(entry);
        const request = id && this.pending.get(id);
        if (
            request &&
            request.traceId &&
            request.initiator === entry.initiatorType &&
            request.url === entry.name &&
            request.start <= entry.startTime &&
            performance.now() - request.start < MAX_AGE_MS
        ) {
            this.pending.delete(id);
            event.trace_id = request.traceId;
            event.segment_id = id;
        }
    }

    private getId(
        entry: PerformanceResourceTiming & { deliveryType?: string }
    ) {
        // Local and revalidated cache hits can replay the original echo.
        // Resource Timing reports 0 and 300 bytes respectively.
        if (
            !(entry.transferSize > 300) ||
            entry.deliveryType ||
            entry.workerStart
        ) {
            return;
        }
        let id: string | undefined;
        for (const metric of entry.serverTiming ?? []) {
            if (metric.name === this.metric) {
                if (id !== undefined) {
                    return;
                }
                id = metric.description;
            }
        }
        return id;
    }

    private expire(now: number) {
        for (const [id, request] of this.pending) {
            if (now - request.start < MAX_AGE_MS) {
                break;
            }
            this.pending.delete(id);
        }
    }
}
