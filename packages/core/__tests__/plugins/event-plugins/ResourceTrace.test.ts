import { FetchPlugin } from '@aws-rum/web-core/plugins/event-plugins/FetchPlugin';
import { ResourcePlugin } from '@aws-rum/web-core/plugins/event-plugins/ResourcePlugin';
import { XhrPlugin } from '@aws-rum/web-core/plugins/event-plugins/XhrPlugin';
import { HttpEvent } from '@aws-rum/web-core/events/http-event';
import { XRayTraceEvent } from '@aws-rum/web-core/events/xray-trace-event';
import {
    HTTP_EVENT_TYPE,
    PERFORMANCE_RESOURCE_EVENT_TYPE,
    XRAY_TRACE_EVENT_TYPE
} from '@aws-rum/web-core/plugins/utils/constant';
import {
    doMockPerformanceObserver,
    resourceTiming
} from '@aws-rum/web-core/test-utils/mock-data';
import {
    mockFetch,
    record,
    xRayOnContext
} from '@aws-rum/web-core/test-utils/test-utils';
import * as random from '@aws-rum/web-core/utils/random';
import mock from 'xhr-mock';

const path = '/api?item=1';
const url = new URL(path, document.baseURI).href;
const httpConfig = { addXRayTraceIdHeader: true, recordAllRequests: true };
const performanceConfig = {
    ignore: () => false,
    serverTimingSegmentIdMetric: 'segment'
};

const timing = (segment: string, overrides = {}) => ({
    ...resourceTiming,
    name: url,
    initiatorType: 'fetch',
    startTime: performance.now(),
    duration: 5,
    transferSize: 320,
    serverTiming: [
        {
            name: 'segment',
            description: segment,
            duration: 0,
            toJSON: jest.fn()
        }
    ],
    ...overrides
});

const events = <T>(type: string) =>
    record.mock.calls.filter(([t]) => t === type).map(([, data]) => data as T);
const requests = () => events<HttpEvent>(HTTP_EVENT_TYPE);
const resources = () => events<object>(PERFORMANCE_RESOURCE_EVENT_TYPE);
const traces = () => events<XRayTraceEvent>(XRAY_TRACE_EVENT_TYPE);
const expectUnpaired = (event: object) => {
    expect(event).not.toHaveProperty('segment_id');
    expect(event).not.toHaveProperty('trace_id');
};

describe('Resource trace correlation', () => {
    const originalFetch = window.fetch;
    let resource: ResourcePlugin;
    let fetchPlugin: FetchPlugin;
    let xhrPlugin: XhrPlugin;

    beforeEach(() => {
        jest.spyOn(performance, 'now').mockReturnValue(100);
        let sequence = 0;
        jest.spyOn(random, 'getRandomValues').mockImplementation((bytes) =>
            bytes.fill(++sequence)
        );
        doMockPerformanceObserver([]);
        mock.setup();
        window.fetch = mockFetch;
        mockFetch.mockClear();
        record.mockClear();
        resource = new ResourcePlugin(performanceConfig);
        fetchPlugin = new FetchPlugin(httpConfig);
        xhrPlugin = new XhrPlugin(httpConfig);
    });

    afterEach(() => {
        resource.disable();
        fetchPlugin.disable();
        xhrPlugin.disable();
        mock.teardown();
        window.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    const load = (context = { ...xRayOnContext }) => {
        resource.load(context);
        fetchPlugin.load(context);
        xhrPlugin.load(context);
    };

    test('joins a fetch response to its HTTP and X-Ray events without recording the URL', async () => {
        load({
            ...xRayOnContext,
            config: { ...xRayOnContext.config, recordResourceUrl: false }
        });
        await fetch(path);
        const header = mockFetch.mock.calls[0][1]!.headers as Record<
            string,
            string
        >;
        const id = header['X-Amzn-Trace-Id'].split('Parent=')[1].split(';')[0];
        resource.recordPerformanceEntries([timing(id)]);
        const ids = { segment_id: id, trace_id: traces()[0].trace_id };
        expect(traces()[0].subsegments![0].id).toBe(id);
        expect(requests()[0]).toMatchObject(ids);
        expect(resources()[0]).toMatchObject(ids);
        expect(resources()[0]).not.toHaveProperty('targetUrl');
        expect(resources()[0]).not.toHaveProperty('serverTiming');
    });

    test('joins an XHR error response using the W3C parent ID', async () => {
        load({
            ...xRayOnContext,
            config: { ...xRayOnContext.config, enableW3CTraceId: true }
        });
        let parent = '';
        mock.get(url, (req, res) => {
            parent = req.header('traceparent')!.split('-')[2];
            return res.status(404).body('missing');
        });
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url);
        await new Promise((resolve) => {
            xhr.onloadend = resolve;
            xhr.send();
        });
        resource.recordPerformanceEntries([
            timing(parent, { initiatorType: 'xmlhttprequest' })
        ]);
        const ids = { segment_id: parent, trace_id: traces()[0].trace_id };
        expect(traces()[0].error).toBe(true);
        expect(traces()[0].subsegments![0].id).toBe(parent);
        expect(requests()[0]).toMatchObject({
            ...ids,
            response: { status: 404 }
        });
        expect(resources()[0]).toMatchObject(ids);
    });

    test('concurrent requests to the same URL need distinct echoes, independent of order', async () => {
        load();
        await Promise.all([fetch(path), fetch(path), fetch(path)]);
        const [first, second] = requests();
        resource.recordPerformanceEntries([
            { ...resourceTiming, entryType: 'navigation' },
            timing(second.segment_id!),
            timing('', { serverTiming: [] }),
            timing(first.segment_id!)
        ]);
        expect(resources()[0]).toMatchObject({ trace_id: second.trace_id });
        expectUnpaired(resources()[1]);
        expect(resources()[2]).toMatchObject({ trace_id: first.trace_id });
        resource.recordPerformanceEntries([timing(first.segment_id!)]);
        expectUnpaired(resources()[3]);
    });

    test.each([
        ['buffered entry predating the request', { startTime: 0 }],
        ['local cache', { transferSize: 0 }],
        ['revalidated response', { transferSize: 300 }],
        ['cached delivery', { deliveryType: 'cache' }],
        ['service worker', { workerStart: 1 }],
        ['wrong URL', { name: url + '2' }],
        ['wrong initiator', { initiatorType: 'xmlhttprequest' }],
        ['unavailable timing', { serverTiming: undefined }],
        [
            'unknown ID',
            { serverTiming: [{ name: 'segment', description: 'bad' }] }
        ]
    ])('leaves a resource unpaired for %s', async (_, fields) => {
        load();
        await fetch(path);
        resource.recordPerformanceEntries([
            timing(requests()[0].segment_id!, fields)
        ]);
        expectUnpaired(resources()[0]);
    });

    test('rejects multiple metrics or multiple resources claiming a single ID', async () => {
        load();
        await Promise.all([fetch(path), fetch(path)]);
        const [a, b] = requests().map((event) => event.segment_id!);
        resource.recordPerformanceEntries([
            timing(a, {
                serverTiming: [
                    ...timing(a).serverTiming,
                    ...timing(b).serverTiming
                ]
            }),
            timing(b),
            timing(b)
        ]);
        expect(resources()).toHaveLength(3);
        resources().forEach(expectUnpaired);
    });

    test('skips URLs that cannot be resolved or exceed the storage bound', async () => {
        load();
        const paths = [
            'http://[',
            '/' + 'a'.repeat(4096),
            '/' + 'é'.repeat(1024)
        ];
        for (const input of paths) {
            await fetch(input);
        }
        const names = [
            paths[0],
            ...paths.slice(1).map((p) => new URL(p, url).href)
        ];
        expect(requests()).toHaveLength(3);
        resource.recordPerformanceEntries(
            requests().map((request, i) =>
                timing(request.segment_id!, { name: names[i] })
            )
        );
        expect(resources()).toHaveLength(3);
        resources().forEach(expectUnpaired);
    });

    test('a reused subsegment ID cannot identify either of two requests', async () => {
        jest.spyOn(random, 'getRandomValues').mockImplementation((bytes) =>
            bytes.fill(1)
        );
        load();
        await Promise.all([fetch(path), fetch(path)]);
        const [a, b] = requests();
        expect(a.segment_id).toBe(b.segment_id);
        resource.recordPerformanceEntries([timing(a.segment_id!)]);
        expectUnpaired(resources()[0]);
    });

    test('does not share IDs between app monitors', async () => {
        load();
        const other = new ResourcePlugin(performanceConfig);
        other.load({ ...xRayOnContext, applicationId: 'other' });
        await fetch(path);
        const id = requests()[0].segment_id!;
        other.recordPerformanceEntries([timing(id)]);
        other.disable();
        resource.recordPerformanceEntries([timing(id)]);
        expectUnpaired(resources()[0]);
        expect(resources()[1]).toMatchObject({ segment_id: id });
    });

    test('expires pending IDs and drops the oldest when flooded', async () => {
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        load();
        for (let i = 0; i < 65; i++) {
            await fetch(path);
        }
        const ids = requests().map((event) => event.segment_id!);
        clock.mockReturnValue(29999);
        resource.recordPerformanceEntries([timing(ids[0]), timing(ids[1])]);
        expectUnpaired(resources()[0]);
        expect(resources()[1]).toMatchObject({ segment_id: ids[1] });
        clock.mockReturnValue(30000);
        resource.recordPerformanceEntries([timing(ids[64])]);
        expectUnpaired(resources()[2]);
    });

    test('clears pending IDs when the resource plugin is disabled', async () => {
        load();
        await fetch(path);
        resource.disable();
        resource.enable();
        resource.recordPerformanceEntries([timing(requests()[0].segment_id!)]);
        expectUnpaired(resources()[0]);
    });

    test('leaves correlation off by default even when fetch resources are included', async () => {
        resource = new ResourcePlugin({ ignore: () => false });
        load();
        await fetch(path);
        resource.recordPerformanceEntries([timing(requests()[0].segment_id!)]);
        expectUnpaired(resources()[0]);
    });

    test('does not accept a trace that was never propagated', async () => {
        fetchPlugin = new FetchPlugin({ recordAllRequests: true });
        load();
        await fetch(path);
        resource.recordPerformanceEntries([timing(requests()[0].segment_id!)]);
        expectUnpaired(resources()[0]);
    });

    test('a network error keeps its HTTP and trace IDs without a resource echo', async () => {
        mockFetch.mockRejectedValueOnce(new Error('offline'));
        load();
        await expect(fetch(path)).rejects.toThrow('offline');
        expect(requests()[0]).toMatchObject({
            trace_id: traces()[0].trace_id,
            segment_id: traces()[0].subsegments![0].id,
            error: { message: 'offline' }
        });
        resource.recordPerformanceEntries([timing('', { serverTiming: [] })]);
        expectUnpaired(resources()[0]);
    });
});
