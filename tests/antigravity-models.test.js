import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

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

import { PROVIDER_MODELS } from '../src/providers/provider-models.js';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { PROVIDER_MAPPINGS } from '../src/utils/provider-utils.js';
import { serviceInstances } from '../src/providers/adapter.js';

describe('Antigravity health-check model defaults and migration', () => {
    test('uses a catalog-supported default for Antigravity node and health-check configuration', () => {
        const antigravityMapping = PROVIDER_MAPPINGS.find(
            mapping => mapping.providerType === 'gemini-antigravity'
        );

        expect(antigravityMapping.defaultCheckModel).toBe('gemini-3-flash');
        expect(PROVIDER_MODELS['gemini-antigravity']).toContain(antigravityMapping.defaultCheckModel);
        expect(ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS['gemini-antigravity'])
            .toBe(antigravityMapping.defaultCheckModel);
    });

    test('migrates only obsolete Antigravity health-check models and persists the pool config', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-check-model-'));
        const poolsFilePath = path.join(tempDir, 'provider_pools.json');
        const oldBareModel = 'gemini-2.5-computer-use';
        const oldPreviewModel = 'gemini-2.5-computer-use-preview-10-2025';
        const providerPools = {
            'gemini-antigravity': [
                { uuid: 'antigravity-bare', checkModelName: oldBareModel },
                { uuid: 'antigravity-preview', checkModelName: oldPreviewModel },
                { uuid: 'antigravity-custom', checkModelName: 'gemini-3.5-flash-high' },
                { uuid: 'antigravity-similar', checkModelName: `${oldPreviewModel}-custom` }
            ],
            'gemini-antigravity-account-2': [
                { uuid: 'antigravity-suffixed', checkModelName: oldPreviewModel }
            ],
            'gemini-cli-oauth': [
                { uuid: 'gemini-cli-old-model', checkModelName: oldBareModel }
            ]
        };

        await fs.writeFile(poolsFilePath, JSON.stringify(providerPools, null, 2));

        const providerPoolManager = new ProviderPoolManager(providerPools, {
            globalConfig: { PROVIDER_POOLS_FILE_PATH: poolsFilePath },
            saveDebounceTime: 60_000
        });

        try {
            expect(providerPoolManager.providerStatus['gemini-antigravity'].map(provider => provider.config.checkModelName))
                .toEqual(['gemini-3-flash', 'gemini-3-flash', 'gemini-3.5-flash-high', `${oldPreviewModel}-custom`]);
            expect(providerPoolManager.providerStatus['gemini-antigravity-account-2'][0].config.checkModelName)
                .toBe('gemini-3-flash');
            expect(providerPoolManager.providerStatus['gemini-cli-oauth'][0].config.checkModelName).toBe(oldBareModel);

            await providerPoolManager._flushPendingSaves();

            const savedPools = JSON.parse(await fs.readFile(poolsFilePath, 'utf8'));
            expect(savedPools['gemini-antigravity'][0].checkModelName).toBe('gemini-3-flash');
            expect(savedPools['gemini-antigravity'][1].checkModelName).toBe('gemini-3-flash');
            expect(savedPools['gemini-antigravity-account-2'][0].checkModelName).toBe('gemini-3-flash');
            expect(savedPools['gemini-cli-oauth'][0].checkModelName).toBe(oldBareModel);
        } finally {
            if (providerPoolManager.saveTimer) {
                clearTimeout(providerPoolManager.saveTimer);
            }
            await fs.rm(tempDir, { recursive: true, force: true });
        }
    });

    test('lists only live-returned non-disabled Antigravity models with agy/ prefix when MODEL_LIST_PROVIDERS is set', async () => {
        const providerPools = {
            'gemini-antigravity': [
                { uuid: 'agy-healthy', isHealthy: true, isDisabled: false },
                { uuid: 'agy-unhealthy', isHealthy: false, isDisabled: false }
            ],
            'openai-codex-oauth': [
                { uuid: 'cdx-1', isHealthy: true, isDisabled: false }
            ],
            'openai-custom-workbuddy': [
                { uuid: 'wb-1', isHealthy: true, isDisabled: false }
            ]
        };

        const healthyAdapter = {
            antigravityApiService: {
                tierId: 'Antigravity Starter Quota(free)',
                availableModelsSource: 'upstream'
            },
            listModels: jest.fn(async () => ({
                models: [
                    { name: 'models/gemini-4-hydrogen' },
                    { name: 'models/gemini-4-hydrogen-high' },
                    { name: 'models/gemini-4-neon-disabled' },
                    { name: 'models/gemini-claude-opus-5-5-disabled' },
                    { name: 'models/gemini-3-flash' }
                ]
            }))
        };
        const unhealthyAdapter = {
            antigravityApiService: { tierId: undefined, availableModelsSource: 'unknown' },
            listModels: jest.fn(async () => {
                throw new Error('should not query unhealthy account');
            })
        };

        const healthyKey = 'gemini-antigravityagy-healthy';
        const unhealthyKey = 'gemini-antigravityagy-unhealthy';
        serviceInstances[healthyKey] = healthyAdapter;
        serviceInstances[unhealthyKey] = unhealthyAdapter;

        const providerPoolManager = new ProviderPoolManager(providerPools, {
            globalConfig: {
                PROVIDER_ALIASES: {
                    agy: 'gemini-antigravity',
                    cdx: 'openai-codex-oauth',
                    wb: 'openai-custom-workbuddy'
                },
                MODEL_LIST_PROVIDERS: ['gemini-antigravity']
            }
        });

        try {
            const listed = await providerPoolManager.getAllAvailableModels();
            expect(listed.map(item => item.id)).toEqual([
                'agy/gemini-3-flash',
                'agy/gemini-4-hydrogen',
                'agy/gemini-4-hydrogen-high'
            ]);
            expect(unhealthyAdapter.listModels).not.toHaveBeenCalled();

            const fullCatalog = await providerPoolManager.getAllAvailableModels(null, { includeUnavailable: true });
            expect(fullCatalog.some(item => item.provider === 'openai-codex-oauth')).toBe(true);
            expect(fullCatalog.some(item => item.id === 'agy/gemini-4-neon')).toBe(true);
        } finally {
            delete serviceInstances[healthyKey];
            delete serviceInstances[unhealthyKey];
            if (providerPoolManager.saveTimer) {
                clearTimeout(providerPoolManager.saveTimer);
            }
        }
    });
});
