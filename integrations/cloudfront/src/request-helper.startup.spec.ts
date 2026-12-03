// What request-helper logs when it loads (once per cold start): the [config], [challenge] and [interstitial] warnings.
// Each test loads a fresh copy against its own config.
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { Mode } from '../../core/models/mode.model';
import { Action } from '../../core/models/action.model';
import { ActionStrategy } from '../../core/models/action-strategy.model';
import { CONSOLE_LINE, CONSOLE_TAG_HASH } from '../../core/testing/interstitial.fixture';

// vi.importActual, not import(): the package compiles with module es2015, which has no dynamic import.
const loadRequestHelper = async (config: Record<string, unknown>) => {
    vi.resetModules();
    vi.doMock('./config', () => ({ config: { apiKey: 'k', tagHash: 't', keepHeadersNames: [], ...config } }));
    await vi.importActual<typeof import('./request-helper')>('./request-helper');
};

// The first load of the module graph is slow. Done here, outside the tests' 5 s timeout: on a busy machine it timed
// out inside the first test, and its warning then landed in the next test's spy.
beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await loadRequestHelper({});
    vi.restoreAllMocks();
    vi.doUnmock('./config');
    vi.resetModules();
}, 60_000);

afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('./config');
    vi.resetModules();
});

describe('request-helper at load', () => {
    it.each([Mode.BLOCKING, Mode.MONITORING])('warns once when challenge is set without isChallengeResponse (mode %s)', async (mode) => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({ mode, challenge: vi.fn() });

        // Assert
        expect(warn).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('isChallengeResponse'));
    });

    it.each([
        ['challenge and isChallengeResponse are both set', { challenge: vi.fn(), isChallengeResponse: vi.fn() }],
        ['no challenge is set', {}],
        ['only isChallengeResponse is set', { isChallengeResponse: vi.fn() }],
    ])('does not warn when %s', async (_, config) => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({ mode: Mode.BLOCKING, ...config });

        // Assert
        expect(warn).not.toHaveBeenCalled();
    });

    it('warns once per actionOnSuspicious problem, pointing to "actionOnSuspicious" in the README', async () => {
        // Arrange: a method that is not one of the seven, a value that is not an Action, and a rule whose path is not a regex
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({
            mode: Mode.BLOCKING,
            actionOnSuspicious: { methods: { FETCH: Action.BLOCK, POST: 9 }, rules: [{ path: '[', action: Action.ALLOW }] },
        });

        // Assert
        expect(warn.mock.calls).toEqual([
            [`[config] actionOnSuspicious.methods: 'FETCH' is not one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS (see "actionOnSuspicious" in the README)`],
            ['[config] actionOnSuspicious.methods.POST: 9 is not an Action (see "actionOnSuspicious" in the README)'],
            [`[config] actionOnSuspicious.rules[0].path: '[' is not a valid regex (see "actionOnSuspicious" in the README)`],
        ]);
    });

    it('does not warn about a valid actionOnSuspicious', async () => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({
            mode: Mode.BLOCKING,
            actionOnSuspicious: { methods: { POST: Action.CHALLENGE }, rules: [{ path: '^/api/', action: Action.BLOCK }] },
        });

        // Assert
        expect(warn).not.toHaveBeenCalled();
    });

    it('does not warn about GET and HEAD in methods or in a rule', async () => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({
            mode: Mode.BLOCKING,
            actionOnSuspicious: {
                methods: { GET: Action.ALLOW, HEAD: Action.ALLOW },
                rules: [{ path: '^/api/', methods: ['GET'], action: Action.ALLOW }],
            },
        });

        // Assert
        expect(warn).not.toHaveBeenCalled();
    });

    it('warns once that the tag line is not set, for the interstitial block as config.ts ships it (enabled, tag REPLACE_ME)', async () => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({ mode: Mode.BLOCKING, interstitial: { enabled: true, tag: 'REPLACE_ME' } });

        // Assert
        expect(warn.mock.calls).toEqual([
            ['[interstitial] interstitial.tag is not set, the interstitial is off: paste the tag line from the CHEQ console (see "Interstitial" in the README)'],
        ]);
    });

    it.each([
        ['an interstitial block that is on, with the tag line of tagHash', { tagHash: CONSOLE_TAG_HASH, interstitial: { enabled: true, tag: CONSOLE_LINE } }],
        ['an interstitial block with enabled: false', { interstitial: { enabled: false, tag: 'REPLACE_ME' } }],
        ['a config without an interstitial block', {}],
    ])('does not warn about %s', async (_, config) => {
        // Arrange
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({ mode: Mode.BLOCKING, ...config });

        // Assert
        expect(warn).not.toHaveBeenCalled();
    });

    it('warns once per interstitial problem, after the [config] and [challenge] warnings, pointing to "Interstitial" in the README', async () => {
        // Arrange: a wrong maxWaitMs, a challengingStrategy that page loads no longer use, and one warning of each other kind
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Act
        await loadRequestHelper({
            mode: Mode.BLOCKING,
            tagHash: CONSOLE_TAG_HASH,
            challenge: vi.fn(),
            challengingStrategy: ActionStrategy.ACCESS_DENIED,
            actionOnSuspicious: { methods: { POST: 9 } },
            interstitial: { enabled: true, tag: CONSOLE_LINE, maxWaitMs: 10 },
        });

        // Assert
        expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
            '[config] actionOnSuspicious.methods.POST: 9 is not an Action (see "actionOnSuspicious" in the README)',
            expect.stringContaining('[challenge] config.isChallengeResponse is not set'),
            '[interstitial] interstitial.maxWaitMs: 10 is not a whole number from 1000 to 30000, using 5000 (see "Interstitial" in the README)',
            '[interstitial] challengingStrategy is set but not used for page loads while the interstitial is on (see "Interstitial" in the README)',
        ]);
    });
});
