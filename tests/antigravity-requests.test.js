import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { Readable } from 'stream';

const mockConfigureTLSSidecar = jest.fn((requestOptions) => requestOptions);
const mockGetProviderPoolManager = jest.fn(() => null);

jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: (...args) => mockConfigureTLSSidecar(...args),
    getProxyConfigForProvider: jest.fn(() => null),
    getGoogleAuthProxyConfig: jest.fn(() => null),
    isTLSSidecarEnabledForProvider: jest.fn(() => true)
}));

jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: (...args) => mockGetProviderPoolManager(...args)
}));

jest.mock('../src/utils/tls-sidecar.js', () => ({ getTLSSidecar: () => null }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/ui-modules/auth.js', () => ({}));

import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';

const DAILY_URL = 'https://daily.example.test';
const PROD_URL = 'https://prod.example.test';

function createService(config = {}, { mockRequest = true } = {}) {
    const service = new AntigravityApiService({
        MODEL_PROVIDER: 'gemini-antigravity',
        ANTIGRAVITY_BASE_URL_DAILY: DAILY_URL,
        REQUEST_MAX_RETRIES: 0,
        REQUEST_BASE_DELAY: 0,
        ...config
    });
    service.baseURLs = [DAILY_URL, PROD_URL];
    if (mockRequest) {
        service.authClient.request = jest.fn();
        service.authClient.transporter.request = jest.fn();
    }
    service.authClient.credentials = { access_token: 'test-access-token' };
    return service;
}

function requestOptionsFor(service, urlSuffix) {
    return service.authClient.request.mock.calls
        .map(([requestOptions]) => requestOptions)
        .find(({ url }) => url.endsWith(urlSuffix));
}

describe('Antigravity bounded JSON requests', () => {
    beforeEach(() => {
        mockConfigureTLSSidecar.mockReset();
        mockConfigureTLSSidecar.mockImplementation((requestOptions) => requestOptions);
        mockGetProviderPoolManager.mockClear();
    });

    test('uses the metadata timeout and sidecar for project and model discovery', async () => {
        const service = createService({ ANTIGRAVITY_METADATA_TIMEOUT_MS: 4321 });
        service.authClient.transporter.request.mockResolvedValueOnce({ data: { email: 'node@example.test' } });
        service.authClient.request
            .mockResolvedValueOnce({ data: { cloudaicompanionProject: 'discovered-project' } })
            .mockResolvedValueOnce({ data: { models: { 'gemini-3-flash': {} } } });

        await expect(service.discoverProjectAndModels()).resolves.toBe('discovered-project');

        const loadOptions = requestOptionsFor(service, ':loadCodeAssist');
        const modelOptions = requestOptionsFor(service, ':fetchAvailableModels');
        const tokenInfoOptions = service.authClient.transporter.request.mock.calls[0][0];
        expect(loadOptions).toEqual(expect.objectContaining({ timeout: 4321, retry: false }));
        expect(tokenInfoOptions).toEqual(expect.objectContaining({
            url: service.authClient.endpoints.tokenInfoUrl,
            method: 'POST',
            timeout: 4321,
            retry: false,
            responseType: 'json',
            headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' })
        }));
        expect(modelOptions).toEqual(expect.objectContaining({ timeout: 4321, retry: false }));
        expect(mockConfigureTLSSidecar).toHaveBeenCalledTimes(3);
        expect(mockConfigureTLSSidecar).toHaveBeenCalledWith(loadOptions, expect.any(Object), 'gemini-antigravity');
        expect(mockConfigureTLSSidecar).toHaveBeenCalledWith(tokenInfoOptions, expect.any(Object), 'gemini-antigravity');
        expect(mockConfigureTLSSidecar).toHaveBeenCalledWith(modelOptions, expect.any(Object), 'gemini-antigravity');
    });

    test('uses bounded defaults for metadata and generation requests', async () => {
        const service = createService();
        service.authClient.request
            .mockResolvedValueOnce({ data: { ok: true } })
            .mockResolvedValueOnce({ data: { response: { candidates: [] } } });

        await service.callApi('loadCodeAssist', {});
        await service.callApi('generateContent', {});

        expect(requestOptionsFor(service, ':loadCodeAssist')).toEqual(expect.objectContaining({
            timeout: 15000,
            retry: false
        }));
        expect(requestOptionsFor(service, ':generateContent')).toEqual(expect.objectContaining({
            timeout: 120000,
            retry: false
        }));
    });

    test('applies the metadata timeout and sidecar to usage and quota calls', async () => {
        const service = createService({ ANTIGRAVITY_METADATA_TIMEOUT_MS: 7654 });
        service.projectId = 'existing-project';
        service.isInitialized = true;
        service.authClient.request
            .mockResolvedValueOnce({
                data: {
                    groups: [{
                        displayName: 'Claude and GPT models',
                        buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.75 }]
                    }]
                }
            })
            .mockResolvedValueOnce({ data: { models: { 'gemini-3-flash': {} } } });

        await service.getUsageLimits();

        const modelsOptions = requestOptionsFor(service, ':fetchAvailableModels');
        const quotaOptions = requestOptionsFor(service, ':retrieveUserQuotaSummary');
        expect(modelsOptions).toEqual(expect.objectContaining({ timeout: 7654, retry: false }));
        expect(quotaOptions).toEqual(expect.objectContaining({ timeout: 7654, retry: false }));
        expect(mockConfigureTLSSidecar).toHaveBeenCalledTimes(2);
    });

    test('falls through to the next endpoint after a transient network error', async () => {
        const service = createService();
        const networkError = Object.assign(new Error('temporary network failure'), { code: 'ECONNRESET' });
        service.authClient.request
            .mockRejectedValueOnce(networkError)
            .mockResolvedValueOnce({ data: { ok: true } });

        await expect(service.callApi('loadCodeAssist', {})).resolves.toEqual({ ok: true });

        expect(service.authClient.request).toHaveBeenCalledTimes(2);
        expect(service.authClient.request.mock.calls.map(([options]) => options.url)).toEqual([
            `${DAILY_URL}/v1internal:loadCodeAssist`,
            `${PROD_URL}/v1internal:loadCodeAssist`
        ]);
        expect(service.authClient.request.mock.calls.every(([options]) => options.retry === false)).toBe(true);
    });

    test('does not retry timed-out endpoints after the configured zero-retry budget', async () => {
        const service = createService();
        const timeoutError = Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' });
        service.authClient.request
            .mockRejectedValueOnce(timeoutError)
            .mockRejectedValueOnce(timeoutError);

        await expect(service.callApi('loadCodeAssist', {})).rejects.toBe(timeoutError);

        expect(service.authClient.request).toHaveBeenCalledTimes(2);
        expect(service.authClient.request.mock.calls.map(([options]) => options.url)).toEqual([
            `${DAILY_URL}/v1internal:loadCodeAssist`,
            `${PROD_URL}/v1internal:loadCodeAssist`
        ]);
    });

    test('aborts a stalled Gaxios transport at the overall request deadline', async () => {
        const service = createService({
            ANTIGRAVITY_METADATA_TIMEOUT_MS: 10,
            REQUEST_MAX_RETRIES: 0
        }, { mockRequest: false });
        service.baseURLs = [DAILY_URL];
        let transportSignal;

        // node-fetch 3 rejects AbortSignal.timeout() with AbortError/type=aborted,
        // rather than exposing the signal reason (TimeoutError) on the rejection.
        const fetchImplementation = jest.fn((_url, { signal }) => {
            transportSignal = signal;
            return new Promise((_resolve, reject) => {
                const abort = () => {
                    const error = new Error('The operation was aborted.');
                    error.name = 'AbortError';
                    error.type = 'aborted';
                    reject(error);
                };
                if (signal.aborted) {
                    abort();
                } else {
                    signal.addEventListener('abort', abort, { once: true });
                }
            });
        });
        service.authClient.transporter.defaults.fetchImplementation = fetchImplementation;

        await expect(service.callApi('loadCodeAssist', {})).rejects.toMatchObject({ code: 'ETIMEDOUT' });
        expect(fetchImplementation).toHaveBeenCalledTimes(1);
        expect(transportSignal.aborted).toBe(true);
        expect(transportSignal.reason).toMatchObject({ code: 'ETIMEDOUT' });
    });

    test('preserves the SSE query in the target URL when the sidecar rewrites the transport URL', async () => {
        const service = createService({}, { mockRequest: false });
        service.baseURLs = [DAILY_URL];
        mockConfigureTLSSidecar.mockImplementation((requestOptions) => {
            requestOptions.headers['X-Target-Url'] = requestOptions.url;
            requestOptions.url = 'http://127.0.0.1:9090';
            return requestOptions;
        });

        let sidecarRequestUrl;
        let upstreamTargetUrl;
        service.authClient.transporter.defaults.fetchImplementation = jest.fn(async (url, options) => {
            sidecarRequestUrl = url.toString();
            upstreamTargetUrl = options.headers.get('x-target-url');
            return {
                status: 200,
                statusText: 'OK',
                headers: new Headers({ 'content-type': 'text/event-stream' }),
                body: Readable.from([
                    `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }] }})}\n\n`
                ])
            };
        });

        const frames = [];
        for await (const frame of service.streamApi('streamGenerateContent', {})) {
            frames.push(frame);
        }

        expect(frames).toHaveLength(1);
        expect(new URL(sidecarRequestUrl).searchParams.get('alt')).toBeNull();
        expect(new URL(upstreamTargetUrl).searchParams.get('alt')).toBe('sse');
    });

    test('bounds a never-settling OAuth request and tries each endpoint only once', async () => {
        const service = createService({
            ANTIGRAVITY_METADATA_TIMEOUT_MS: 5,
            REQUEST_MAX_RETRIES: 3
        });
        service.authClient.request = jest.fn(() => new Promise(() => {}));

        await expect(service.callApi('loadCodeAssist', {})).rejects.toMatchObject({ code: 'ETIMEDOUT' });

        expect(service.authClient.request).toHaveBeenCalledTimes(2);
        expect(service.authClient.request.mock.calls.map(([options]) => options.url)).toEqual([
            `${DAILY_URL}/v1internal:loadCodeAssist`,
            `${PROD_URL}/v1internal:loadCodeAssist`
        ]);
    });

    test('continues project discovery when optional token metadata never settles', async () => {
        const service = createService({ ANTIGRAVITY_METADATA_TIMEOUT_MS: 5 });
        service.callApi = jest.fn(async () => ({ cloudaicompanionProject: 'discovered-project' }));
        service.authClient.transporter.request = jest.fn(() => new Promise(() => {}));
        service.fetchAvailableModels = jest.fn(async () => {});

        await expect(service.discoverProjectAndModels()).resolves.toBe('discovered-project');

        expect(service.authClient.transporter.request).toHaveBeenCalledTimes(1);
        const [tokenInfoOptions] = service.authClient.transporter.request.mock.calls[0];
        expect(tokenInfoOptions.signal.aborted).toBe(true);
        expect(service.fetchAvailableModels).toHaveBeenCalledTimes(1);
    });
});
