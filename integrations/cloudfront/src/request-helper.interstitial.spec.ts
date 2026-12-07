// cspell:ignore gclid duid pvid siteverify
// The passive interstitial in the Lambda: the strategy INTERSTITIAL, the line for MONITORING mode, the outcome lines,
// the empty 403 for a prefetch, the mark (_cq_it) on the reload and "cookie" mode. Core is real (RTIHelperService,
// InterstitialService, the page). Only RTI (callRTI) and the RTI logger are mocks, so nothing reaches CHEQ's services.
// request-helper reads config.interstitial once, when it loads, so each test loads a fresh copy against its own config.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { CloudFrontRequest, CloudFrontRequestEvent, CloudFrontRequestResult, CloudFrontResultResponse } from 'aws-lambda';
import { createHmac } from 'node:crypto';
import { Mode } from '../../core/models/mode.model';
import { Action } from '../../core/models/action.model';
import { ActionStrategy } from '../../core/models/action-strategy.model';
import type { RTIRequest } from '../../core/models/rti-request.model';
import { buildRTIResponse } from '../../core/testing/rti-response.fixture';
import { CONSOLE_LINE, CONSOLE_TAG_HASH } from '../../core/testing/interstitial.fixture';
import type { CloudfrontConfig } from './config';
import { createTurnstileChallenge } from './turnstile-challenge-example';

const mocks = vi.hoisted(() => ({
    callRTI: vi.fn(),
    loggerInfo: vi.fn().mockResolvedValue(undefined),
    loggerError: vi.fn().mockResolvedValue(undefined),
    // The wait before the second RTI call: recorded, not waited. `within` gives the call as it is.
    pauseWait: vi.fn().mockResolvedValue(undefined),
    pauseWithin: vi.fn((ms: number, work: Promise<unknown>) => work),
}));

vi.mock('../package.json', () => ({ name: 'test', version: '1.0.0' }));

// Pass-through spy on createHmac, so a test can make the mark's signing fail once.
vi.mock('node:crypto', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:crypto')>();
    return { ...actual, createHmac: vi.fn(actual.createHmac) };
});

vi.mock('../../core/services/rti-https.service', () => ({
    RTIHttpsService: vi.fn().mockImplementation(function () { return { callRTI: mocks.callRTI }; }),
}));

vi.mock('../../core/services/pause', () => ({
    Pause: vi.fn().mockImplementation(function () { return { wait: mocks.pauseWait, within: mocks.pauseWithin }; }),
}));

vi.mock('../../core/services/rti-https-logger.service', () => ({
    RTIHttpsLoggerService: vi.fn().mockImplementation(function () { return { info: mocks.loggerInfo, error: mocks.loggerError }; }),
}));

type RequestHelper = typeof import('./request-helper');
type Handle = RequestHelper['handle'];

const BASE_CONFIG = {
    mode: Mode.BLOCKING,
    apiKey: 'k',
    tagHash: CONSOLE_TAG_HASH,
    keepHeadersNames: [] as string[],
    interstitial: { enabled: true, tag: CONSOLE_LINE },
};

// The src of the tag line. The page's script sets it on the <script> element it builds, so it is in the page.
const TAG_SRC = /src="([^"]+)"/.exec(CONSOLE_LINE)![1];

// The page load, the page and its reload.
const PAGE_URL = 'https://example.com/sofas?gclid=abc';

const SHOWN = 'interstitial: shown, rayId=ray-1, verdict=suspicious, reasons=4,7, request=req-cf';
const WOULD_SHOW = 'interstitial: would-show, rayId=ray-1, verdict=suspicious, reasons=4,7, request=req-cf';

// The reload line for the mark of the page (firstRayId ray-1): `outcome` and the answer of RTI call 2.
const reloadLine = (outcome: string, sessionFound: boolean | null, { verdict = 'suspicious', rayId = 'ray-2' } = {}) =>
    `interstitial: ${outcome}, firstRayId=ray-1, rayId=${rayId}, verdict=${verdict}, reasons=4,7, sessionFound=${sessionFound}, request=req-cf2`;

// The viewer-request limit for an answer that a Lambda@Edge function makes, headers and body together (AWS docs,
// "Restrictions on the size of the generated response", read on 2026-12-02).
const VIEWER_REQUEST_ANSWER_LIMIT_BYTES = 40 * 1024;

// A fresh copy of request-helper, loaded against the base config with `config` over it, and the InterstitialService
// class of the same copy, for a spy on its prototype.
// vi.importActual, not import(): the package compiles with module es2015, which has no dynamic import.
const loadHandler = async (config: Record<string, unknown> = {}) => {
    vi.resetModules();
    vi.doMock('./config', () => ({ config: { ...BASE_CONFIG, ...config } }));
    const { handle, RequestType } = await vi.importActual<RequestHelper>('./request-helper');
    const { InterstitialService } = await vi.importActual<typeof import('../../core/services/interstitial.service')>('../../core/services/interstitial.service');
    return { handle, RequestType, InterstitialService };
};

// The base config's interstitial block with `settings` over it.
const interstitial = (settings: Record<string, unknown>) => ({ interstitial: { ...BASE_CONFIG.interstitial, ...settings } });

interface EventOptions {
    uri?: string;
    querystring?: string;
    method?: string;
    clientIp?: string;
    requestId?: string;
}

// A CloudFront event with `headers` (name and value) as its request headers.
function buildEvent(headers: Record<string, string>, { uri = '/sofas', querystring = 'gclid=abc', method = 'GET', clientIp = '203.0.113.7', requestId = 'req-cf' }: EventOptions = {}): CloudFrontRequestEvent {
    const cfHeaders: CloudFrontRequest['headers'] = {};
    for (const [name, value] of Object.entries(headers)) {
        cfHeaders[name.toLowerCase()] = [{ key: name, value }];
    }
    return {
        Records: [{
            cf: {
                config: { distributionDomainName: 'xxx.cloudfront.net', distributionId: 'DIST123', eventType: 'viewer-request', requestId },
                request: { clientIp, method, uri, querystring, headers: cfHeaders },
            },
        }],
    } as CloudFrontRequestEvent;
}

// A page load: a browser asks for a page. `headers` go over the browser's headers.
const pageLoad = (headers: Record<string, string> = {}, options: EventOptions = {}) => buildEvent({
    Host: 'example.com',
    'Sec-Fetch-Dest': 'document',
    'User-Agent': 'e2e-browser',
    Referer: 'https://www.google.com/search?q=x',
    ...headers,
}, options);

// The reload of the page: the same URL, the same client, a new request id, the mark that the page's script wrote, and
// the tag's cookies (_cq_duid, _cq_s and a new _cq_pvid). Its Referer is the page's own URL, as Chrome sends it on a
// script's reload. `headers` go over these.
const reload = (mark: string, headers: Record<string, string> = {}, options: EventOptions = {}) => buildEvent({
    Host: 'example.com',
    'Sec-Fetch-Dest': 'document',
    'User-Agent': 'e2e-browser',
    Referer: PAGE_URL,
    Cookie: `_cq_duid=d1; _cq_s=s1; _cq_pvid=pv2; _cq_it=${mark}`,
    ...headers,
}, { requestId: 'req-cf2', ...options });

const requestOf = (event: CloudFrontRequestEvent): CloudFrontRequest => event.Records[0].cf.request;

// The first value of a header of a request or of an answer.
const header = (holder: { headers?: CloudFrontRequest['headers'] }, name: string): string | undefined => holder.headers?.[name]?.[0]?.value;

// The mark that the page's script writes: the markValue of the script values at the end of the page.
const markOf = (body: string): string => /"markValue":"([^"]+)"/.exec(body)![1];

// The payload of RTI call `call` (0 is the first).
const rtiPayload = (call: number): RTIRequest => mocks.callRTI.mock.calls[call][0];

// The x-cheq-original-referer among the headers that RTI call `call` got, if any.
const rtiOriginalReferer = (call: number): string | undefined => rtiPayload(call).endUserParams.headers?.['x-cheq-original-referer'];

// RTI's answer: suspicious, ray id ray-1, reasons 4 and 7, and metadata.sessionFound.
const rtiAnswer = (sessionFound: boolean | null, overrides: Parameters<typeof buildRTIResponse>[0] = {}) => {
    const answer = buildRTIResponse({ verdict: 'suspicious', rayId: 'ray-1', reasons: [4, 7], ...overrides });
    return { ...answer, metadata: { ...answer.metadata!, sessionFound } };
};

// RTI's answer to the reload: ray id ray-2.
const reloadAnswer = (sessionFound: boolean | null, overrides: Parameters<typeof buildRTIResponse>[0] = {}) =>
    rtiAnswer(sessionFound, { rayId: 'ray-2', ...overrides });

// A config.challenge that answers with its own page.
const CAPTCHA_PAGE: CloudFrontResultResponse = { status: '403', body: '<html>captcha</html>' };
const captchaPage = () => vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async () => CAPTCHA_PAGE);

// Forwarded: the function gave the request back, with RTI's verdict on it.
const expectForwardedWithVerdict = (result: CloudFrontRequestResult, event: CloudFrontRequestEvent, verdict = 'suspicious') => {
    expect(result).toBe(requestOf(event));
    expect(header(requestOf(event), 'x-cheq-rti-result')).toContain(`verdict=${verdict}`);
};

// The interstitial page: its status, its three headers in CloudFront's shape, the ray id of RTI and the tag's src.
// Gives the page's HTML.
const expectInterstitialPage = (result: CloudFrontRequestResult, status = '403', rayId = 'ray-1'): string => {
    const answer = result as CloudFrontResultResponse;
    expect(answer.status).toBe(status);
    expect(answer.headers).toEqual({
        'content-type': [{ key: 'Content-Type', value: 'text/html;charset=UTF-8' }],
        'cache-control': [{ key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate' }],
        'x-robots-tag': [{ key: 'X-Robots-Tag', value: 'noindex' }],
    });
    expect(answer.body).toContain(`Ray ID: ${rayId}`);
    expect(answer.body).toContain(TAG_SRC);
    return answer.body!;
};

// The 403 block page of core, with RTI's ray id.
const expectBlockPage = (result: CloudFrontRequestResult, rayId = 'ray-2') => {
    const answer = result as CloudFrontResultResponse;
    expect(answer.status).toBe('403');
    expect(answer.body).toContain('Access Denied');
    expect(answer.body).toContain(rayId);
};

// The empty 403 for a prefetch: no body, the request ids and no-store.
const expectPrefetchForbidden = (result: CloudFrontRequestResult, rayId = 'ray-1') => {
    const answer = result as CloudFrontResultResponse;
    expect(answer.status).toBe('403');
    expect(answer.body).toBeUndefined();
    expect(header(answer, 'x-cheq-id')).toBe(rayId);
    expect(header(answer, 'cache-control')).toBe('no-store, no-cache, must-revalidate');
};

// The lines that request-helper wrote to the console.
const consoleLines = (log: { mock: { calls: unknown[][] } }): string[] => log.mock.calls.map(([line]) => String(line));

// Serves the page to `event` (RTI call 1 answers ray-1, suspicious, sessionFound null), and gives the mark that the
// page's script writes.
async function markFromPage(handle: Handle, requestType: number, event = pageLoad()): Promise<string> {
    mocks.callRTI.mockResolvedValueOnce(rtiAnswer(null));
    return markOf(expectInterstitialPage(await handle(event, requestType)));
}

// The first load of the module graph is slow (seconds on a busy machine): it happens here, with a long timeout, not in
// the 5 s of a test, so each test only loads request-helper again.
beforeAll(async () => {
    await loadHandler();
    vi.doUnmock('./config');
    vi.resetModules();
}, 60_000);

let expectError = false;
let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    vi.clearAllMocks();
    expectError = false;
    // Also drops an answer for one call that a failed test did not use.
    mocks.callRTI.mockReset();
    mocks.callRTI.mockResolvedValue(rtiAnswer(null));
    // The cold-start warnings are tested in request-helper.startup.spec.ts: kept out of the output here.
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    try {
        if (!expectError) {
            expect(consoleError).not.toHaveBeenCalled();
            expect(mocks.loggerError).not.toHaveBeenCalled();
        }
    } finally {
        // Also when the guard fails: spies, timers and the config mock must not leak into the next test.
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.doUnmock('./config');
        vi.resetModules();
    }
});

describe('the interstitial in BLOCKING mode', () => {
    it('a page load that RTI wants challenged, sessionFound null, gets the interstitial page; config.challenge is not called; one shown line goes to the RTI logger', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({ challenge });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(challenge).not.toHaveBeenCalled();
        expect(mocks.loggerInfo.mock.calls).toEqual([[SHOWN]]);
        expect(rtiPayload(0).customId3).toBeUndefined();
    });

    it.each([
        ['CHEQ\'s look (the logo is inline in the page)', {}],
        ['the longest logoUrl, headline and message the settings allow', { logoUrl: `https://www.example.com/${'l'.repeat(170)}.svg`, headline: 'H'.repeat(60), message: 'M'.repeat(160) }],
    ])('the page with its headers stays far below the 40 KB that a viewer-request answer may have: %s', async (_, look) => {
        // Arrange: a long ray id and a long Referer on top
        const { handle, RequestType } = await loadHandler(interstitial(look));
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(null, { rayId: 'r'.repeat(200) }));

        // Act
        const answer = await handle(pageLoad({ Referer: `https://example.com/${'p'.repeat(600)}` }), RequestType.VIEWER_REQUEST) as CloudFrontResultResponse;

        // Assert
        expect(answer.status).toBe('403');
        const bytes = Buffer.byteLength(answer.body!) + Buffer.byteLength(JSON.stringify(answer.headers));
        expect(bytes).toBeLessThan(VIEWER_REQUEST_ANSWER_LIMIT_BYTES / 2);
    });

    it('at origin-request the same page load gets the same page', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();

        // Act
        const result = await handle(pageLoad(), RequestType.ORIGIN_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(consoleWarn).not.toHaveBeenCalled();
    });

    it('at origin-request, a GET with neither Sec-Fetch-Dest nor Accept counts as a page load: it gets the page, and one warning names the origin request policy', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const bare = () => buildEvent({ Host: 'example.com', 'User-Agent': 'e2e-browser' });

        // Act
        const first = await handle(bare(), RequestType.ORIGIN_REQUEST);
        const second = await handle(bare(), RequestType.ORIGIN_REQUEST);

        // Assert: both get the page, and the warning comes once per cold start
        expectInterstitialPage(first);
        expectInterstitialPage(second);
        expect(consoleWarn).toHaveBeenCalledOnce();
        expect(consoleWarn).toHaveBeenCalledWith('[config] a GET that RTI wants challenged has no Sec-Fetch-Dest and no Accept header, so it is handled as a page load and gets the interstitial. At origin-request the origin request policy must forward both headers (see "Which request gets a page" in the README)');
    });

    it('with statusCode 200 the interstitial page comes with status 200', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ statusCode: 200 }));

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result, '200');
    });

    it('sessionFound true and onSecondVerdict ALLOW (the default): forwarded with x-cheq-rti-result, and no line (no mark)', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('sessionFound true and onSecondVerdict BLOCK: the 403 block page', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ onSecondVerdict: Action.BLOCK }));
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-1');
    });

    it.each([
        ['onSecondVerdict BLOCK with blockingStrategy REDIRECT', { ...interstitial({ onSecondVerdict: Action.BLOCK }), blockingStrategy: ActionStrategy.REDIRECT }],
        ['onSecondVerdict REDIRECT', interstitial({ onSecondVerdict: Action.REDIRECT })],
    ])('sessionFound true and %s: a 302 to redirectLocation, never cached', async (_, config) => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ ...config, redirectLocation: 'https://shop.example/blocked' });
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));

        // Act
        const answer = await handle(pageLoad(), RequestType.VIEWER_REQUEST) as CloudFrontResultResponse;

        // Assert
        expect(answer.status).toBe('302');
        expect(header(answer, 'location')).toBe('https://shop.example/blocked');
        expect(header(answer, 'x-cheq-id')).toBe('ray-1');
        expect(header(answer, 'x-cheq-cdn-request-id')).toBe('req-cf');
        expect(header(answer, 'cache-control')).toBe('no-store, no-cache, must-revalidate');
    });

    it('sessionFound true and onSecondVerdict CHALLENGE: config.challenge gets the request, and its page is the answer, whatever challengingStrategy says', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({
            ...interstitial({ onSecondVerdict: Action.CHALLENGE }), challenge, challengingStrategy: ActionStrategy.ACCESS_DENIED,
        });
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(challenge).toHaveBeenCalledOnce();
        expect(challenge.mock.calls[0][0]).toBe(requestOf(event));
    });

    it('sessionFound true and onSecondVerdict CHALLENGE without config.challenge: forwarded with x-cheq-rti-result', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ onSecondVerdict: Action.CHALLENGE }));
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
    });

    it('sessionFound true and onSecondVerdict CHALLENGE with a valid session (validateChallenge gives true): forwarded with x-cheq-rti-result', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({
            ...interstitial({ onSecondVerdict: Action.CHALLENGE }), challenge, validateChallenge: async () => true,
        });
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(challenge).not.toHaveBeenCalled();
    });

    it('when config.challenge throws after onSecondVerdict CHALLENGE, the request is forwarded without the verdict, as the CAPTCHA does without the interstitial', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler({
            ...interstitial({ onSecondVerdict: Action.CHALLENGE }),
            challenge: async () => { throw new Error('challenge failed'); },
        });
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(requestOf(event));
        expect(header(requestOf(event), 'x-cheq-rti-result')).toBeUndefined();
        expect(mocks.loggerError).toHaveBeenCalledWith("Challenge error handling request 'req-cf': challenge failed");
    });

    it.each([
        ['a script\'s fetch (Sec-Fetch-Dest: empty)', { 'Sec-Fetch-Dest': 'empty' }, 'GET'],
        ['a HEAD', {}, 'HEAD'],
        ['a POST', {}, 'POST'],
    ])('%s is not a page load: forwarded with the verdict, no page and no line', async (_, headers, method) => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const event = pageLoad(headers, { method });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('a POST that a rule of actionOnSuspicious sends to the CAPTCHA still gets the CAPTCHA while the interstitial is on', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({
            challenge, actionOnSuspicious: { rules: [{ path: '^/sofas$', methods: ['POST'], action: Action.CHALLENGE }] },
        });

        // Act
        const result = await handle(pageLoad({}, { method: 'POST' }), RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
    });

    it.each([
        ['ALLOW: forwarded with the verdict', Action.ALLOW],
        ['BLOCK: the block page', Action.BLOCK],
        ['CHALLENGE: the interstitial page', Action.CHALLENGE],
    ])('a rule of actionOnSuspicious that covers the GET page load decides. %s', async (_, action) => {
        // Arrange
        const { handle, RequestType } = await loadHandler({
            actionOnSuspicious: { rules: [{ path: '^/sofas$', methods: ['GET'], action }] },
        });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        if (action === Action.ALLOW) {
            expectForwardedWithVerdict(result, event);
        } else if (action === Action.BLOCK) {
            expectBlockPage(result, 'ray-1');
        } else {
            expectInterstitialPage(result);
        }
    });

    it('a page load that RTI wants blocked gets the block page, not the interstitial', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(null, { verdict: 'malicious' }));

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-1');
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('a benign page load is forwarded with the verdict, with no page and no line', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(null, { verdict: 'benign' }));
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event, 'benign');
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('challengingStrategy ACCESS_DENIED is not used while the interstitial is on: the page load gets the interstitial page', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ challengingStrategy: ActionStrategy.ACCESS_DENIED });

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
    });

    it('a reply to the CAPTCHA (isChallengeResponse gives true) goes to config.challenge, which answers it', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({ challenge, isChallengeResponse: () => true });

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('with logOutcomes false and debug on, no line goes to the RTI logger, and the console has the shown line', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType } = await loadHandler({ ...interstitial({ logOutcomes: false }), debug: true });

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
        expect(consoleLines(log)).toContain(SHOWN);
        expect(consoleLines(log)).toContain('action strategy: INTERSTITIAL (4), actionOnSuspicious: none (undefined), method: GET, pageLoad: true');
    });

    it('when the page cannot be built (the HMAC throws once), the request is forwarded with x-cheq-rti-result, and the error is logged', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler();
        vi.mocked(createHmac).mockImplementationOnce(() => { throw new Error('hmac failed'); });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerError).toHaveBeenCalledWith("Interstitial error handling request 'req-cf': hmac failed");
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('with logErrors false an error of the interstitial goes to the console only', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ logErrors: false });
        vi.mocked(createHmac).mockImplementationOnce(() => { throw new Error('hmac failed'); });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(consoleError).toHaveBeenCalledOnce();
        expect(mocks.loggerError).not.toHaveBeenCalled();
        consoleError.mockClear();
    });

    it('RTI\'s answer without cheqDetection: the page is the answer, and the shown line has reasons=', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const { cheqDetection: _cheqDetection, ...answer } = rtiAnswer(null);
        mocks.callRTI.mockResolvedValueOnce(answer);

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(mocks.loggerInfo.mock.calls).toEqual([['interstitial: shown, rayId=ray-1, verdict=suspicious, reasons=, request=req-cf']]);
    });

    it('the shown line cannot change what the request gets: RTI\'s reasons are text, not a list, so the line fails; the error is logged, and the page load still gets the page', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler();
        mocks.callRTI.mockResolvedValueOnce({ ...rtiAnswer(null), cheqDetection: { reasons: 'not-a-list' } });

        // Act
        const result = await handle(pageLoad(), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(mocks.loggerError).toHaveBeenCalledOnce();
        expect(mocks.loggerError.mock.calls[0][0]).toContain("Interstitial error handling request 'req-cf'");
    });

    it('the forward outcome of decide (only a spy gives it for a page load): forwarded with the verdict, and debug says why', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType, InterstitialService } = await loadHandler({ debug: true });
        vi.spyOn(InterstitialService.prototype, 'decide').mockReturnValue({ kind: 'forward', reason: 'not-a-page-load' });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(consoleLines(log)).toContain('interstitial: forward, not-a-page-load');
    });

    it('the forward outcome of decide with debug off: forwarded with the verdict, and nothing is written to the console', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType, InterstitialService } = await loadHandler();
        vi.spyOn(InterstitialService.prototype, 'decide').mockReturnValue({ kind: 'forward', reason: 'not-a-page-load' });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(log).not.toHaveBeenCalled();
    });

    it.each([
        ['enabled is false', interstitial({ enabled: false })],
        ['the tag line is still REPLACE_ME', interstitial({ tag: 'REPLACE_ME' })],
        ['there is no interstitial block', { interstitial: undefined }],
    ])('with the interstitial off (%s), a page load with a _cq_it cookie is handled as before: config.challenge gets it, and no HMAC is made', async (_, config) => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({ ...config, challenge });
        vi.mocked(createHmac).mockClear();

        // Act
        const result = await handle(pageLoad({ Cookie: '_cq_it=abc|1.sig|ray|tag|' }), RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(createHmac).not.toHaveBeenCalled();
        expect(rtiPayload(0).customId3).toBeUndefined();
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });
});

describe('the interstitial in MONITORING mode', () => {
    it('a page load that would get the page is forwarded with the verdict, and one would-show line goes to the RTI logger', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ mode: Mode.MONITORING });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo.mock.calls).toEqual([[WOULD_SHOW]]);
    });

    it('with logOutcomes false no would-show line goes to the RTI logger', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ mode: Mode.MONITORING, ...interstitial({ logOutcomes: false }) });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it.each([
        ['a benign answer', {}, rtiAnswer(null, { verdict: 'benign' }), 'benign'],
        ['a malicious answer', {}, rtiAnswer(null, { verdict: 'malicious' }), 'malicious'],
        ['a request that is not a page load', { 'Sec-Fetch-Dest': 'empty' }, rtiAnswer(null), 'suspicious'],
        ['a visitor whose tag session RTI has', {}, rtiAnswer(true), 'suspicious'],
        ['a prefetch', { 'Sec-Purpose': 'prefetch' }, rtiAnswer(null), 'suspicious'],
    ])('for %s no would-show line is sent, and the request is forwarded', async (_, headers, answer, verdict) => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ mode: Mode.MONITORING });
        mocks.callRTI.mockResolvedValueOnce(answer);
        const event = pageLoad(headers);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event, verdict);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('the reload with a valid mark for its page: forwarded with the verdict; RTI gets customId3; no would-show line and no reload line', async () => {
        // Arrange: the mark comes from a BLOCKING copy with the same apiKey
        const blocking = await loadHandler();
        const mark = await markFromPage(blocking.handle, blocking.RequestType.VIEWER_REQUEST);
        mocks.loggerInfo.mockClear();
        const { handle, RequestType } = await loadHandler({ mode: Mode.MONITORING });
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('when decide throws, the request is forwarded with the verdict, and the error is logged', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType, InterstitialService } = await loadHandler({ mode: Mode.MONITORING });
        vi.spyOn(InterstitialService.prototype, 'decide').mockImplementation(() => { throw new Error('decide failed'); });
        const event = pageLoad();

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerError).toHaveBeenCalledWith("Interstitial error handling request 'req-cf': decide failed");
    });
});

describe('a prefetch of a page that would get the interstitial', () => {
    it.each([
        ['Sec-Purpose: prefetch', { 'Sec-Purpose': 'prefetch' }],
        ['Purpose: prefetch', { Purpose: 'prefetch' }],
    ])('%s gets an empty 403 with the request ids, no page, no shown line, and debug says so', async (_, headers) => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType } = await loadHandler({ debug: true });

        // Act
        const result = await handle(pageLoad(headers), RequestType.VIEWER_REQUEST);

        // Assert
        expectPrefetchForbidden(result);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
        expect(consoleLines(log)).toContain('prefetch: an empty 403 in place of the interstitial');
    });

    it('with debug off, the prefetch gets the same empty 403, and nothing is written to the console', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType } = await loadHandler();

        // Act
        const result = await handle(pageLoad({ 'Sec-Purpose': 'prefetch' }), RequestType.VIEWER_REQUEST);

        // Assert
        expectPrefetchForbidden(result);
        expect(log).not.toHaveBeenCalled();
    });

    it('with sessionFound true and onSecondVerdict CHALLENGE, the CAPTCHA case answers the prefetch itself: its empty 403, config.challenge not called', async () => {
        // Arrange
        const challenge = captchaPage();
        const { handle, RequestType } = await loadHandler({ ...interstitial({ onSecondVerdict: Action.CHALLENGE }), challenge });
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));

        // Act
        const result = await handle(pageLoad({ 'Sec-Purpose': 'prefetch' }), RequestType.VIEWER_REQUEST);

        // Assert
        expectPrefetchForbidden(result);
        expect(challenge).not.toHaveBeenCalled();
    });
});

describe('the mark (_cq_it) on the reload', () => {
    it.each([
        ['viewer-request', 'VIEWER_REQUEST'],
        ['origin-request', 'ORIGIN_REQUEST'],
    ] as const)('at %s, the reload with sessionFound true: forwarded with the verdict; RTI and the origin get customId3 and the original Referer; the reload line says second-verdict:ALLOW', async (_, trigger) => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType[trigger]);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType[trigger]);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
        expect(rtiOriginalReferer(1)).toBe('https://www.google.com/');
        expect(requestOf(event).headers['x-cheq-original-referer']).toEqual([{ key: 'x-cheq-original-referer', value: 'https://www.google.com/' }]);
        expect(mocks.loggerInfo.mock.calls).toEqual([[SHOWN], [reloadLine('second-verdict:ALLOW', true)]]);
    });

    it('at origin-request without the viewer\'s Host (the function sees the origin\'s host name): the mark is still valid and RTI gets customId3, but the reload\'s Referer is not seen as the page itself, so no original Referer is added', async () => {
        // Arrange: the origin request policy does not forward Host, so both requests carry the origin's host name
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.ORIGIN_REQUEST, pageLoad({ Host: 'origin.internal.example' }));
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, { Host: 'origin.internal.example' });

        // Act
        const result = await handle(event, RequestType.ORIGIN_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine('no-session:ALLOW', false)]);
    });

    it('the mark is found when the browser sends its cookies in two Cookie headers', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);
        requestOf(event).headers['cookie'] = [{ key: 'Cookie', value: '_cq_duid=d1; _cq_pvid=pv2' }, { key: 'Cookie', value: `_cq_it=${mark}` }];

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
    });

    it('the reload, sessionFound false: forwarded with the verdict; the reload line says no-session:ALLOW', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine('no-session:ALLOW', false)]);
    });

    it.each([
        ['onSessionNotFound BLOCK, sessionFound false', interstitial({ onSessionNotFound: Action.BLOCK }), false, 'no-session:BLOCK'],
        ['onSessionNotFound BLOCK, sessionFound missing', interstitial({ onSessionNotFound: Action.BLOCK }), null, 'no-session:BLOCK'],
        ['onSecondVerdict BLOCK, sessionFound true', interstitial({ onSecondVerdict: Action.BLOCK }), true, 'second-verdict:BLOCK'],
    ])('the reload with %s: the 403 block page, and its reload line', async (_, config, sessionFound, outcome) => {
        // Arrange
        const { handle, RequestType } = await loadHandler(config);
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(sessionFound));

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine(outcome, sessionFound)]);
    });

    it.each([
        ['benign: forwarded, the line says passed', { verdict: 'benign' as const }, 'passed'],
        ['malicious: the block page, the line says blocked', { verdict: 'malicious' as const }, 'blocked'],
        ['a code of redirectTTCodes: a 302, the line says redirected', { verdict: 'benign' as const, code: 7 }, 'redirected'],
    ])('on the reload RTI says %s', async (_, overrides, outcome) => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ redirectTTCodes: [7], redirectLocation: 'https://shop.example/blocked' });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true, overrides));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        if (outcome === 'passed') {
            expectForwardedWithVerdict(result, event, 'benign');
        } else if (outcome === 'blocked') {
            expectBlockPage(result);
        } else {
            expect((result as CloudFrontResultResponse).status).toBe('302');
        }
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine(outcome, true, { verdict: overrides.verdict })]);
    });

    it.each([
        ['another IP address', {}, { clientIp: '198.51.100.9' }],
        ['another User-Agent', { 'User-Agent': 'another-browser' }, {}],
    ])('a mark sent from %s is not valid: suspicious without a tag session, it gets the page again, and RTI gets no customId3', async (_, headers, options) => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, headers, options);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result, '403', 'ray-2');
        expect(rtiPayload(1).customId3).toBeUndefined();
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
    });

    it('with binding { ip: "none", userAgent: true } a mark is valid from another IP address', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ binding: { ip: 'none', userAgent: true } }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, {}, { clientIp: '198.51.100.9' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
    });

    it('a mark with another signature is not valid: the page again, and no line about the mark', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        const forged = mark.replace(/\.[0-9a-f]{32}\|/, `.${'0'.repeat(32)}|`);
        mocks.loggerInfo.mockClear();
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));

        // Act
        const result = await handle(reload(forged), RequestType.VIEWER_REQUEST);

        // Assert
        expect(forged).not.toBe(mark);
        expectInterstitialPage(result, '403', 'ray-2');
        expect(mocks.loggerInfo.mock.calls).toEqual([['interstitial: shown, rayId=ray-2, verdict=suspicious, reasons=4,7, request=req-cf2']]);
    });

    it('a mark is accepted until maxWaitMs plus 70 seconds after the page was served, and not after', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));

        // Act: one millisecond before the end, and one after it (maxWaitMs is 5000 by default)
        vi.setSystemTime(new Date('2026-12-02T10:01:14.999Z'));
        const inTime = reload(mark);
        const inTimeResult = await handle(inTime, RequestType.VIEWER_REQUEST);
        vi.setSystemTime(new Date('2026-12-02T10:01:15.001Z'));
        const tooLate = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(inTimeResult, inTime);
        expectInterstitialPage(tooLate, '403', 'ray-2');
    });

    it('the mark on another path of the site, sessionFound false: the no-session action (forwarded), no interstitial, no customId3, no original Referer, no reload line', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.loggerInfo.mockClear();
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, {}, { uri: '/sofas/' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBeUndefined();
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });

    it('the mark on its page with a Referer of its own (another page of the site): RTI gets customId3, and no original Referer is added', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true));
        const event = reload(mark, { Referer: 'https://example.com/other' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
    });

    it('a config.originalReferer that gives https://partner.example/ wins over the mark\'s Referer', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler({ originalReferer: () => 'https://partner.example/' });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(header(requestOf(event), 'x-cheq-original-referer')).toBe('https://partner.example/');
        expect(rtiOriginalReferer(1)).toBe('https://partner.example/');
    });

    it('an x-cheq-original-referer that the client sends is removed: without a mark the origin and RTI get none', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        mocks.callRTI.mockResolvedValueOnce(rtiAnswer(true));
        const event = pageLoad({ 'x-cheq-original-referer': 'https://evil.example/' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
        expect(rtiOriginalReferer(0)).toBeUndefined();
    });

    it('onSecondVerdict CHALLENGE on the reload: config.challenge gets the request with the mark\'s original Referer', async () => {
        // Arrange
        const seen: (string | undefined)[] = [];
        const challenge = vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async (request) => {
            seen.push(header(request, 'x-cheq-original-referer'));
            return CAPTCHA_PAGE;
        });
        const { handle, RequestType } = await loadHandler({ ...interstitial({ onSecondVerdict: Action.CHALLENGE }), challenge });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true));

        // Act
        const result = await handle(reload(mark, { 'x-cheq-original-referer': 'https://evil.example/' }), RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(seen).toEqual(['https://www.google.com/']);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine('second-verdict:CHALLENGE', true)]);
    });

    it('the page, then the CAPTCHA of the Turnstile example (onSecondVerdict CHALLENGE): the reload gets the CAPTCHA page, and it carries the mark\'s original Referer', async () => {
        // Arrange
        const turnstile = createTurnstileChallenge({
            siteKey: 'site-key', secretKey: 'turnstile-secret', sessionSigningSecret: 'signing-secret', sessionTtlSeconds: 300,
        });
        const { handle, RequestType } = await loadHandler({ ...interstitial({ onSecondVerdict: Action.CHALLENGE }), ...turnstile });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(true));

        // Act
        const answer = await handle(reload(mark), RequestType.VIEWER_REQUEST) as CloudFrontResultResponse;

        // Assert
        expect(answer.status).toBe('403');
        expect(answer.body).toContain('cf-turnstile');
        expect(answer.body).toContain('<input type="hidden" name="original_referer" value="https://www.google.com/">');
    });

    it('when the HMAC throws while the mark is read, the error is logged, RTI is called, and the request is handled as one without a mark', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        vi.mocked(createHmac).mockImplementationOnce(() => { throw new Error('hmac failed'); });

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.callRTI).toHaveBeenCalledTimes(2);
        expect(rtiPayload(1).customId3).toBeUndefined();
        expectInterstitialPage(result, '403', 'ray-2');
        expect(mocks.loggerError).toHaveBeenCalledWith("Interstitial error handling request 'req-cf2': hmac failed");
    });

    it('the reload line cannot change what the request gets: RTI\'s reasons are text, so the line fails; the error is logged once, and the request still gets the 403 block page of onSecondVerdict BLOCK', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler(interstitial({ onSecondVerdict: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce({ ...reloadAnswer(true), cheqDetection: { reasons: 'not-a-list' } });

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result);
        expect(mocks.loggerError).toHaveBeenCalledOnce();
        expect(mocks.loggerError.mock.calls[0][0]).toContain("Interstitial error handling request 'req-cf2'");
    });

    it('the reload as a prefetch, sessionFound false: the no-session action, as a visit gets (forwarded); no empty 403 and no reload line', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.loggerInfo.mockClear();
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, { 'Sec-Purpose': 'prefetch' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.loggerInfo).not.toHaveBeenCalled();
    });
});

describe('a reload that comes before RTI knows the tag session (up to 6 more RTI calls, 350 ms apart)', () => {
    // RTI's answer to an extra call: suspicious, with its own ray id.
    const laterAnswer = (rayId: string, sessionFound: boolean | null, overrides: Parameters<typeof buildRTIResponse>[0] = {}) =>
        rtiAnswer(sessionFound, { rayId, ...overrides });

    // The reload line with the ray id of an extra call.
    const lineOf = (rayId: string, outcome: string, sessionFound: boolean | null, verdict = 'suspicious') =>
        reloadLine(outcome, sessionFound, { rayId, verdict });

    it('RTI has the session at the first extra call: one wait of 350 ms, one extra call with the same payload, and the visitor gets onSecondVerdict (forwarded), not the block of onSessionNotFound', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false)).mockResolvedValueOnce(laterAnswer('ray-3', true));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.pauseWait.mock.calls).toEqual([[350]]);
        expect(mocks.pauseWithin).toHaveBeenCalledOnce();
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
        expect(rtiPayload(2)).toBe(rtiPayload(1));
        expect(rtiPayload(2).customId3).toBe('interstitial:ray-1');
        expect(header(requestOf(event), 'x-cheq-rti-result')).toContain('"rayId":"ray-3"');
        expect(mocks.loggerInfo.mock.calls).toEqual([[SHOWN], [lineOf('ray-3', 'second-verdict:ALLOW', true)]]);
    });

    it('RTI has the session only at the third extra call: three waits, three extra calls, and the visitor gets onSecondVerdict', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false))
            .mockResolvedValueOnce(laterAnswer('ray-3', false))
            .mockResolvedValueOnce(laterAnswer('ray-4', null))
            .mockResolvedValueOnce(laterAnswer('ray-5', true));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(mocks.pauseWait.mock.calls).toEqual([[350], [350], [350]]);
        expect(mocks.callRTI).toHaveBeenCalledTimes(5);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([lineOf('ray-5', 'second-verdict:ALLOW', true)]);
    });

    it('RTI has no session at any of the six extra calls: onSessionNotFound decides on the last answer, and RTI is not asked a seventh time', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false))
            .mockResolvedValueOnce(laterAnswer('ray-3', false))
            .mockResolvedValueOnce(laterAnswer('ray-4', false))
            .mockResolvedValueOnce(laterAnswer('ray-5', false))
            .mockResolvedValueOnce(laterAnswer('ray-6', false))
            .mockResolvedValueOnce(laterAnswer('ray-7', false))
            .mockResolvedValueOnce(laterAnswer('ray-8', false))
            .mockResolvedValueOnce(laterAnswer('ray-9', true));

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-8');
        expect(mocks.pauseWait).toHaveBeenCalledTimes(6);
        expect(mocks.callRTI).toHaveBeenCalledTimes(8);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([lineOf('ray-8', 'no-session:BLOCK', false)]);
    });

    it.each([
        ['benign: forwarded, and the line says passed', 'benign' as const, 'passed'],
        ['malicious: the block page, and the line says blocked', 'malicious' as const, 'blocked'],
    ])('an extra call says %s, and no more calls are made', async (_, verdict, outcome) => {
        // Arrange: no session in that answer, so only the new verdict stops the tries
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(null)).mockResolvedValueOnce(laterAnswer('ray-3', false, { verdict }));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        if (verdict === 'benign') {
            expectForwardedWithVerdict(result, event, 'benign');
        } else {
            expectBlockPage(result, 'ray-3');
        }
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([lineOf('ray-3', outcome, false, verdict)]);
    });

    it.each([
        ['RTI has the session at the first call', (mark: string) => reload(mark), reloadAnswer(true)],
        ['the mark is for another path', (mark: string) => reload(mark, {}, { uri: '/sofas/' }), reloadAnswer(false)],
        ['the request is not a page load', (mark: string) => reload(mark, { 'Sec-Fetch-Dest': 'empty' }), reloadAnswer(false)],
        ['RTI says benign', (mark: string) => reload(mark), reloadAnswer(false, { verdict: 'benign' })],
    ])('no wait and no extra call when %s', async (_, request, answer) => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(answer);

        // Act
        await handle(request(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.pauseWait).not.toHaveBeenCalled();
        expect(mocks.callRTI).toHaveBeenCalledTimes(2);
    });

    it('no wait and no extra call for a reply to the CAPTCHA page: config.challenge answers it at once', async () => {
        // Arrange: the CAPTCHA came after the interstitial (onSessionNotFound: CHALLENGE). Its form goes back to the same
        // page within the mark's 60 seconds, so the reply carries the mark for this page. config.challenge answers a reply
        // whatever RTI says, so asking RTI again would only make the visitor wait.
        const challenge = captchaPage();
        const isChallengeResponse = vi.fn((request: CloudFrontRequest) => request.querystring.includes('cf-turnstile-response='));
        const { handle, RequestType } = await loadHandler({
            ...interstitial({ onSessionNotFound: Action.CHALLENGE }),
            challenge,
            isChallengeResponse,
        });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        isChallengeResponse.mockClear();
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark, {}, { querystring: 'original_url=%2Fsofas%3Fgclid%3Dabc&cf-turnstile-response=tok' });

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(challenge).toHaveBeenCalledOnce();
        expect(mocks.pauseWait).not.toHaveBeenCalled();
        expect(mocks.callRTI).toHaveBeenCalledTimes(2);
        // Asked by the retry, and the reply check gets the same answer.
        expect(isChallengeResponse).toHaveBeenCalledOnce();
        // Only the retry is skipped: the mark still counts for the payload.
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
    });

    describe('a visitor who already passed the CAPTCHA (validateChallenge gives true), like the page after a solved one', () => {
        // The CAPTCHA came after the interstitial: the 302 after the solve goes back to the same page within the mark's
        // 60 seconds, with the session cookie.
        const passedCaptcha = (onSessionNotFound: Action, validateChallenge: NonNullable<CloudfrontConfig['validateChallenge']>) => loadHandler({
            ...interstitial({ onSessionNotFound }),
            challenge: captchaPage(),
            validateChallenge,
            isChallengeResponse: (request: CloudFrontRequest) => request.querystring.includes('cf-turnstile-response='),
        });

        it('no wait and no extra call when the visitor is let through either way (onSessionNotFound CHALLENGE, which the session waives): forwarded with the first answer', async () => {
            // Arrange
            const validateChallenge = vi.fn(async () => true);
            const { handle, RequestType } = await passedCaptcha(Action.CHALLENGE, validateChallenge);
            const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
            mocks.callRTI.mockResolvedValue(reloadAnswer(false));
            const event = reload(mark);

            // Act
            const result = await handle(event, RequestType.VIEWER_REQUEST);

            // Assert
            expectForwardedWithVerdict(result, event);
            expect(mocks.pauseWait).not.toHaveBeenCalled();
            expect(mocks.callRTI).toHaveBeenCalledTimes(2);
            expect(header(requestOf(event), 'x-cheq-rti-result')).toContain('"rayId":"ray-2"');
        });

        it('asks again when the visitor could get another answer (onSessionNotFound BLOCK), without asking for the session', async () => {
            // Arrange
            const validateChallenge = vi.fn(async () => true);
            const { handle, RequestType } = await passedCaptcha(Action.BLOCK, validateChallenge);
            const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
            mocks.callRTI.mockResolvedValue(reloadAnswer(false));

            // Act
            await handle(reload(mark), RequestType.VIEWER_REQUEST);

            // Assert
            expect(mocks.pauseWait).toHaveBeenCalledTimes(6);
            expect(validateChallenge).not.toHaveBeenCalled();
        });

        it('a validateChallenge that throws: the error is logged as an interstitial error, and RTI is asked again as before', async () => {
            // Arrange: only the retry's check throws; the CAPTCHA's own check after it gives false
            expectError = true;
            const validateChallenge = vi.fn<NonNullable<CloudfrontConfig['validateChallenge']>>()
                .mockRejectedValueOnce(new Error('session check failed'))
                .mockResolvedValue(false);
            const { handle, RequestType } = await passedCaptcha(Action.CHALLENGE, validateChallenge);
            const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
            mocks.callRTI.mockResolvedValue(reloadAnswer(false));

            // Act
            const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

            // Assert
            expect(result).toBe(CAPTCHA_PAGE);
            expect(mocks.pauseWait).toHaveBeenCalledTimes(6);
            expect(mocks.loggerError).toHaveBeenCalledWith("Interstitial error handling request 'req-cf2': session check failed");
        });
    });

    it('asks again also when the tag wrote no _cq_pvid', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false)).mockResolvedValueOnce(laterAnswer('ray-3', true));

        // Act
        await handle(reload(mark, { Cookie: `_cq_it=${mark}` }), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.pauseWait.mock.calls).toEqual([[350]]);
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
    });

    it('no wait for a page load without a mark: it gets the page at once', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler();

        // Act
        const result = await handle(pageLoad({ Cookie: '_cq_pvid=pv1' }), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result);
        expect(mocks.pauseWait).not.toHaveBeenCalled();
        expect(mocks.callRTI).toHaveBeenCalledOnce();
    });

    it('with rtiSessionRetry { tries: 1, waitMs: 300 }: one wait of 300 ms and one extra call, also when RTI has no session', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ rtiSessionRetry: { tries: 1, waitMs: 300 } }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));

        // Act
        await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.pauseWait.mock.calls).toEqual([[300]]);
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
    });

    it('with rtiSessionRetry tries 0: no wait and no extra call', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(interstitial({ rtiSessionRetry: { tries: 0, waitMs: 350 } }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));

        // Act
        await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.pauseWait).not.toHaveBeenCalled();
        expect(mocks.callRTI).toHaveBeenCalledTimes(2);
    });

    it('no wait in MONITORING mode', async () => {
        // Arrange: the mark comes from a BLOCKING copy with the same apiKey
        const blocking = await loadHandler();
        const mark = await markFromPage(blocking.handle, blocking.RequestType.VIEWER_REQUEST);
        const { handle, RequestType } = await loadHandler({ mode: Mode.MONITORING });
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false));

        // Act
        await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expect(mocks.pauseWait).not.toHaveBeenCalled();
        expect(mocks.callRTI).toHaveBeenCalledTimes(2);
    });

    describe('the 3.5 seconds for the first call, the waits and the extra calls', () => {
        // The clock moves only where a test says so: the reload's RTI call takes `firstCallMs`, and each wait its 350 ms.
        const slowFirstCall = (firstCallMs: number) => {
            mocks.callRTI.mockImplementationOnce(async () => {
                vi.setSystemTime(Date.now() + firstCallMs);
                return reloadAnswer(false);
            });
            mocks.pauseWait.mockImplementation(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
        };

        afterEach(() => {
            mocks.pauseWait.mockReset();
            mocks.pauseWait.mockResolvedValue(undefined);
        });

        it('a first call of 3200 ms leaves no room for a try: no wait, and the first answer decides', async () => {
            // Arrange
            vi.useFakeTimers({ toFake: ['Date'] });
            const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
            const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
            slowFirstCall(3200);

            // Act
            const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

            // Assert
            expectBlockPage(result);
            expect(mocks.pauseWait).not.toHaveBeenCalled();
            expect(mocks.callRTI).toHaveBeenCalledTimes(2);
        });

        it('a first call of 1500 ms leaves room for five tries, and each call gets the time that is left', async () => {
            // Arrange
            vi.useFakeTimers({ toFake: ['Date'] });
            const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
            const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
            slowFirstCall(1500);
            mocks.callRTI.mockResolvedValue(laterAnswer('ray-3', false));

            // Act
            const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

            // Assert: 3500 - 1500 - 350 = 1650 ms for the first extra call, then 350 ms less each time, none for a sixth
            expectBlockPage(result, 'ray-3');
            expect(mocks.pauseWait).toHaveBeenCalledTimes(5);
            expect(mocks.pauseWithin.mock.calls.map(([ms]) => ms)).toEqual([1650, 1300, 950, 600, 250]);
            expect(mocks.callRTI).toHaveBeenCalledTimes(7);
        });
    });

    it('an extra call fails: the error is logged, no more calls are made, and the first answer decides', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false)).mockRejectedValueOnce(new Error('request error: timeout'));

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-2');
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
        expect(mocks.loggerError).toHaveBeenCalledWith("Interstitial error handling request 'req-cf2': request error: timeout");
        expect(mocks.loggerInfo.mock.calls[1]).toEqual([reloadLine('no-session:BLOCK', false)]);
    });

    it('the second extra call fails after the first gave an answer without a session: that first extra answer decides', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false))
            .mockResolvedValueOnce(laterAnswer('ray-3', false))
            .mockRejectedValueOnce(new Error('request error: timeout'));

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-3');
        expect(mocks.callRTI).toHaveBeenCalledTimes(4);
        expect(mocks.loggerError).toHaveBeenCalledOnce();
    });

    it('an extra call gives no answer in time: no more calls are made, the first answer decides, and debug says so', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType } = await loadHandler({ ...interstitial({ onSessionNotFound: Action.BLOCK }), debug: true });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false)).mockResolvedValueOnce(laterAnswer('ray-3', true));
        mocks.pauseWithin.mockResolvedValueOnce(undefined);

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-2');
        expect(mocks.callRTI).toHaveBeenCalledTimes(3);
        expect(consoleLines(log)).toContain('interstitial: no tag session on the reload, try 1 of 6 after 350 ms: no answer in time');
    });

    it('an extra answer that cannot be read (no decision): the error is logged, and the first answer decides', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler(interstitial({ onSessionNotFound: Action.BLOCK }));
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false)).mockResolvedValueOnce({ metadata: { sessionFound: true } });

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectBlockPage(result, 'ray-2');
        expect(mocks.loggerError).toHaveBeenCalledOnce();
    });

    it('with debug on, one line per try says what RTI found', async () => {
        // Arrange
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const { handle, RequestType } = await loadHandler({ debug: true });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false))
            .mockResolvedValueOnce(laterAnswer('ray-3', null))
            .mockResolvedValueOnce(laterAnswer('ray-4', true));

        // Act
        await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        const tries = consoleLines(log).filter(line => line.includes('no tag session on the reload'));
        expect(tries).toEqual([
            'interstitial: no tag session on the reload, try 1 of 6 after 350 ms: sessionFound=null',
            'interstitial: no tag session on the reload, try 2 of 6 after 350 ms: sessionFound=true',
        ]);
    });
});

describe('"cookie" mode (originalRefererVia "cookie")', () => {
    const cookieMode = (settings: Record<string, unknown> = {}) => interstitial({ originalRefererVia: 'cookie', ...settings });

    it('the page gives its script the original Referer, for _cq_ref', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(cookieMode());

        // Act
        const body = expectInterstitialPage(await handle(pageLoad(), RequestType.VIEWER_REQUEST));

        // Assert
        expect(body).toContain('"referer":"https://www.google.com/"');
    });

    it('the reload: forwarded without x-cheq-original-referer, to RTI and to the origin; RTI gets customId3', async () => {
        // Arrange
        const { handle, RequestType } = await loadHandler(cookieMode());
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expectForwardedWithVerdict(result, event);
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
        expect(rtiOriginalReferer(1)).toBeUndefined();
        expect(rtiPayload(1).customId3).toBe('interstitial:ray-1');
    });

    it('onSessionNotFound CHALLENGE on the reload: config.challenge gets the request with x-cheq-original-referer during the call only; RTI gets none, and the header is off the request after the call', async () => {
        // Arrange
        const seen: (string | undefined)[] = [];
        const challenge = vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async (request) => {
            seen.push(header(request, 'x-cheq-original-referer'));
            return CAPTCHA_PAGE;
        });
        const { handle, RequestType } = await loadHandler({ ...cookieMode({ onSessionNotFound: Action.CHALLENGE }), challenge });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(seen).toEqual(['https://www.google.com/']);
        expect(rtiOriginalReferer(1)).toBeUndefined();
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
    });

    it.each([
        ['the same request', (request: CloudFrontRequest) => request],
        ['a copy of the request with its own headers', (request: CloudFrontRequest) => ({ ...request, headers: { ...request.headers } })],
    ])('when config.challenge returns %s to send on, the origin does not get x-cheq-original-referer', async (_, answer) => {
        // Arrange
        const challenge = vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async (request) => answer(request));
        const { handle, RequestType } = await loadHandler({ ...cookieMode({ onSessionNotFound: Action.CHALLENGE }), challenge });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST) as CloudFrontRequest;

        // Assert
        expect(result.uri).toBe('/sofas');
        expect(result.headers['x-cheq-original-referer']).toBeUndefined();
    });

    it('when config.challenge throws, the header is off the request that is forwarded', async () => {
        // Arrange
        expectError = true;
        const { handle, RequestType } = await loadHandler({
            ...cookieMode({ onSessionNotFound: Action.CHALLENGE }),
            challenge: async () => { throw new Error('challenge failed'); },
        });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(requestOf(event));
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
    });

    it('a block verdict shown as a CAPTCHA (blockingStrategy CAPTCHA) on the reload: config.challenge gets the mark\'s original Referer during the call', async () => {
        // Arrange
        const seen: (string | undefined)[] = [];
        const challenge = vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async (request) => {
            seen.push(header(request, 'x-cheq-original-referer'));
            return CAPTCHA_PAGE;
        });
        const { handle, RequestType } = await loadHandler({ ...cookieMode(), challenge, blockingStrategy: ActionStrategy.CAPTCHA });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValueOnce(reloadAnswer(false, { verdict: 'malicious' }));
        const event = reload(mark);

        // Act
        const result = await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(result).toBe(CAPTCHA_PAGE);
        expect(seen).toEqual(['https://www.google.com/']);
        expect(requestOf(event).headers['x-cheq-original-referer']).toBeUndefined();
    });

    it('a config.originalReferer that gives https://partner.example/ wins over the mark: config.challenge and RTI get that value, and nothing is kept', async () => {
        // Arrange
        const seen: (string | undefined)[] = [];
        const challenge = vi.fn<NonNullable<CloudfrontConfig['challenge']>>(async (request) => {
            seen.push(header(request, 'x-cheq-original-referer'));
            return CAPTCHA_PAGE;
        });
        const { handle, RequestType } = await loadHandler({
            ...cookieMode({ onSessionNotFound: Action.CHALLENGE }), challenge, originalReferer: () => 'https://partner.example/',
        });
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        const event = reload(mark);

        // Act
        await handle(event, RequestType.VIEWER_REQUEST);

        // Assert
        expect(seen).toEqual(['https://partner.example/']);
        expect(rtiOriginalReferer(1)).toBe('https://partner.example/');
        expect(header(requestOf(event), 'x-cheq-original-referer')).toBe('https://partner.example/');
    });

    it('the page gets the kept Referer when the request has no x-cheq-original-referer (decide shows the page only without a valid mark, so a spy makes it answer "show" for the reload)', async () => {
        // Arrange
        const { handle, RequestType, InterstitialService } = await loadHandler(cookieMode());
        const mark = await markFromPage(handle, RequestType.VIEWER_REQUEST);
        mocks.callRTI.mockResolvedValue(reloadAnswer(false));
        vi.spyOn(InterstitialService.prototype, 'decide').mockReturnValue({ kind: 'show' });
        const page = vi.spyOn(InterstitialService.prototype, 'page');

        // Act
        const result = await handle(reload(mark), RequestType.VIEWER_REQUEST);

        // Assert
        expectInterstitialPage(result, '403', 'ray-2');
        expect(page.mock.calls[0][2]).toBe('https://www.google.com/');
    });
});
