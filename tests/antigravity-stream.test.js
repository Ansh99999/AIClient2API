jest.mock('open', () => ({
    __esModule: true,
    default: jest.fn()
}));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(),
    getProxyConfigForProvider: jest.fn(),
    getGoogleAuthProxyConfig: jest.fn(),
    isTLSSidecarEnabledForProvider: jest.fn(() => false)
}));

import { PassThrough, Readable } from 'node:stream';
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';

const createService = (config = {}) => {
    const service = Object.create(AntigravityApiService.prototype);
    service.config = {
        ANTIGRAVITY_STREAM_FIRST_BYTE_TIMEOUT_MS: 80,
        ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS: 500,
        REQUEST_MAX_RETRIES: 0,
        REQUEST_BASE_DELAY: 0,
        ...config
    };
    return service;
};

const collect = async iterator => {
    const chunks = [];
    for await (const chunk of iterator) chunks.push(chunk);
    return chunks;
};

const usableFrame = {
    response: {
        candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }] } }]
    }
};

describe('Antigravity SSE stream parsing', () => {
    test('parses data lines without a space after the colon', async () => {
        const stream = Readable.from([`data:${JSON.stringify(usableFrame)}\n\n`]);

        await expect(collect(createService().parseSSEStream(stream))).resolves.toEqual([usableFrame]);
    });

    test('times out when heartbeats arrive but no usable frame ever does', async () => {
        const stream = new PassThrough();
        const service = createService({ ANTIGRAVITY_STREAM_FIRST_BYTE_TIMEOUT_MS: 70 });
        const heartbeat = setInterval(() => stream.write(': keepalive\n\n'), 5);
        const pending = collect(service.parseSSEStream(stream));

        try {
            await expect(pending).rejects.toMatchObject({ code: 'ETIMEDOUT' });
        } finally {
            clearInterval(heartbeat);
            if (!stream.destroyed) stream.destroy();
        }
    });

    test('ends on [DONE] after yielding the response, even if the connection stays open', async () => {
        const stream = new PassThrough();
        const pending = collect(createService().parseSSEStream(stream));

        stream.write(`data: ${JSON.stringify(usableFrame)}\n\n`);
        stream.write('data: [DONE]\n\n');

        try {
            await expect(pending).resolves.toEqual([usableFrame]);
        } finally {
            if (!stream.destroyed) stream.destroy();
        }
    });

    test.each([
        ['empty body', Readable.from([])],
        ['malformed body', Readable.from(['not an SSE frame\n'])]
    ])('rejects an HTTP 200 %s instead of silently returning no chunks', async (_label, stream) => {
        let caught;
        try {
            await collect(createService().parseSSEStream(stream));
        } catch (error) {
            caught = error;
        }

        expect(caught).toMatchObject({ code: 'ANTIGRAVITY_EMPTY_RESPONSE' });
        expect(caught.status ?? caught.response?.status).toBe(502);
    });

    test('recovers pretty-printed JSON when the response body reaches EOF', async () => {
        const body = JSON.stringify(usableFrame, null, 2);
        const stream = Readable.from([`${body}\n`]);

        await expect(collect(createService().parseSSEStream(stream))).resolves.toEqual([usableFrame]);
    });

    test('preserves a separate final usageMetadata frame after a model response', async () => {
        const usageFrame = {
            response: {
                usageMetadata: {
                    promptTokenCount: 11,
                    candidatesTokenCount: 3,
                    totalTokenCount: 14
                }
            }
        };
        const stream = Readable.from([
            `data: ${JSON.stringify(usableFrame)}\n\n`,
            `data: ${JSON.stringify(usageFrame)}\n\n`,
            'data: [DONE]\n\n'
        ]);

        await expect(collect(createService().parseSSEStream(stream)))
            .resolves.toEqual([usableFrame, usageFrame]);
    });

    test('does not retry after yielding a frame and then receiving a stream error', async () => {
        const stream = new PassThrough();
        const service = createService();
        service.baseURLs = ['https://primary.example', 'https://fallback.example'];
        service.userAgent = 'test';
        service._applySidecar = jest.fn();
        service.authClient = {
            request: jest.fn().mockResolvedValue({ status: 200, data: stream })
        };
        const chunks = [];
        const pending = (async () => {
            for await (const chunk of service.streamApi('streamGenerateContent', {})) chunks.push(chunk);
        })();
        const upstreamError = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });

        await new Promise(resolve => setImmediate(resolve));
        stream.write(`data: ${JSON.stringify(usableFrame)}\n\n`);
        await new Promise(resolve => setImmediate(resolve));
        stream.destroy(upstreamError);

        await expect(pending).rejects.toBe(upstreamError);
        expect(chunks).toEqual([usableFrame]);
        expect(service.authClient.request).toHaveBeenCalledTimes(1);
    });

    test('clears parser timers after [DONE] completes a response', async () => {
        jest.useFakeTimers();
        try {
            const stream = new PassThrough();
            const pending = collect(createService().parseSSEStream(stream));
            stream.write(`data: ${JSON.stringify(usableFrame)}\n\n`);
            stream.write('data: [DONE]\n\n');
            await expect(pending).resolves.toEqual([usableFrame]);
            expect(stream.destroyed).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    test('clears parser timers when the consumer stops after a response frame', async () => {
        jest.useFakeTimers();
        try {
            const stream = new PassThrough();
            const iterator = createService().parseSSEStream(stream);
            const next = iterator.next();
            stream.write(`data: ${JSON.stringify(usableFrame)}\n\n`);
            await expect(next).resolves.toEqual({ value: usableFrame, done: false });
            await iterator.return();
            expect(stream.destroyed).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    test('clears parser timers when an upstream error frame aborts parsing', async () => {
        jest.useFakeTimers();
        try {
            const stream = new PassThrough();
            const pending = collect(createService().parseSSEStream(stream));
            stream.write('data: {"error":{"message":"upstream failed","code":400}}\n\n');
            await expect(pending).rejects.toThrow('upstream failed');
            expect(stream.destroyed).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
