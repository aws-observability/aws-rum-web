import { ResourceType } from '../../utils/common-utils';

export const defaultIgnore = (entry: PerformanceEntry) =>
    entry.entryType === 'resource' &&
    (!/^https?:/.test(entry.name) ||
        /^(fetch|xmlhttprequest)$/.test(
            (entry as PerformanceResourceTiming).initiatorType
        ));

export type PerformancePluginConfig = {
    /**
     * Server-Timing metric whose description echoes the request's X-Ray
     * Parent or W3C parent-id. For example, set this to 'segment' for
     * Server-Timing: segment;desc="0123456789abcdef". Requires trace header
     * injection and an ignore filter that permits fetch or XHR resources.
     */
    serverTimingSegmentIdMetric?: string;
    eventLimit: number;
    ignore: (event: PerformanceEntry) => any;
    recordAllTypes: ResourceType[];
    sampleTypes: ResourceType[];
    reportAllLCP: boolean;
    reportAllCLS: boolean;
    reportAllINP: boolean;
};

export const defaultPerformancePluginConfig = {
    eventLimit: 10,
    ignore: defaultIgnore,
    recordAllTypes: [
        ResourceType.DOCUMENT,
        ResourceType.SCRIPT,
        ResourceType.STYLESHEET,
        ResourceType.FONT
    ],
    sampleTypes: [ResourceType.IMAGE, ResourceType.OTHER],
    reportAllLCP: false,
    reportAllCLS: false,
    reportAllINP: false
};
