// cspell:ignore pvid
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionRetryService } from './session-retry.service';
import { RTIHelperService } from './rti-helper.service';
import { Pause } from './pause';
import { Mode } from '../models/mode.model';
import { Action } from '../models/action.model';
import { ActionStrategy } from '../models/action-strategy.model';
import type { Config } from '../models/config.interface';
import type { SessionRetrySettings, ValidMark } from '../models/interstitial.model';
import type { RTIRequest } from '../models/rti-request.model';
import type { RTIResponse } from '../models/rti-response.model';

// RTI's answer: suspicious unless said otherwise, with metadata.sessionFound. Only the fields the retry reads.
const answer = (sessionFound: boolean | null, { verdict = 'suspicious', rayId = 'ray-2' } = {}): RTIResponse => ({
  metadata: { version: '4.1', sessionFound },
  decision: { verdict, ruleName: null },
  classification: { code: 0 },
  ids: { rayId },
  cheqDetection: { reasons: [] },
} as unknown as RTIResponse);

const PAYLOAD = { tagHash: 't', apiKey: 'k' } as RTIRequest;
const PAGE = { method: 'GET', path: '/sofas', pageLoad: true };
const MARK: ValidMark = { firstRayId: 'ray-1', forThisPage: true };

// The shipped setting: interstitial.sessionRetry.
const SHIPPED: SessionRetrySettings = { tries: 3, waitMs: 700 };

// A retry over a fake RTI and a fake pause that does not wait.
const build = (config: Partial<Config> = {}, settings: SessionRetrySettings | undefined = SHIPPED) => {
  const fullConfig = { mode: Mode.BLOCKING, apiKey: 'k', tagHash: 't', ...config } as Config;
  const callRTI = vi.fn<(payload: RTIRequest) => Promise<RTIResponse>>();
  const wait = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
  const within = vi.fn((_ms: number, work: Promise<unknown>) => work);
  const onError = vi.fn();
  const retry = new SessionRetryService(fullConfig, new RTIHelperService(fullConfig), callRTI, settings, { wait, within } as unknown as Pause);
  return { retry, callRTI, wait, within, onError };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SessionRetryService.isReloadBeforeSession', () => {
  const { retry } = build();

  test('true for the reload of the page with the tag cookie and no session', () => {
    expect(retry.isReloadBeforeSession(ActionStrategy.INTERSTITIAL, MARK, 'pv2', answer(false))).toBe(true);
    expect(retry.isReloadBeforeSession(ActionStrategy.INTERSTITIAL, MARK, 'pv2', answer(null))).toBe(true);
  });

  test.each([
    ['RTI has the session', ActionStrategy.INTERSTITIAL, MARK, 'pv2', answer(true)],
    ['the tag wrote no cookie', ActionStrategy.INTERSTITIAL, MARK, undefined, answer(false)],
    ['the tag cookie is empty', ActionStrategy.INTERSTITIAL, MARK, '', answer(false)],
    ['there is no mark', ActionStrategy.INTERSTITIAL, undefined, 'pv2', answer(false)],
    ['the mark is for another page', ActionStrategy.INTERSTITIAL, { ...MARK, forThisPage: false }, 'pv2', answer(false)],
    ['the strategy is not INTERSTITIAL', ActionStrategy.CAPTCHA, MARK, 'pv2', answer(false)],
    ['there is no strategy', null, MARK, 'pv2', answer(false)],
  ])('false when %s', (_, strategy, mark, pvid, response) => {
    expect(retry.isReloadBeforeSession(strategy, mark, pvid, response)).toBe(false);
  });

  test('false with tries 0', () => {
    const { retry } = build({}, { tries: 0, waitMs: 700 });
    expect(retry.isReloadBeforeSession(ActionStrategy.INTERSTITIAL, MARK, 'pv2', answer(false))).toBe(false);
  });

  test('false without settings (the interstitial is off): no tries', () => {
    const config = {} as Config;
    const retry = new SessionRetryService(config, new RTIHelperService(config), vi.fn(), undefined);
    expect(retry.isReloadBeforeSession(ActionStrategy.INTERSTITIAL, MARK, 'pv2', answer(false))).toBe(false);
    expect([retry.tries, retry.waitMs]).toEqual([0, 0]);
  });

  test('true when RTI gives no metadata', () => {
    const response = { ...answer(false), metadata: undefined } as unknown as RTIResponse;
    expect(retry.isReloadBeforeSession(ActionStrategy.INTERSTITIAL, MARK, 'pv2', response)).toBe(true);
  });
});

describe('SessionRetryService.askAgain', () => {
  test('takes tries and waitMs from the settings, and always stays inside 3.5 seconds', () => {
    const { retry } = build({}, { tries: 5, waitMs: 2000 });
    expect([retry.tries, retry.waitMs, retry.deadlineMs]).toEqual([5, 2000, 3500]);
  });

  test('with { tries: 1, waitMs: 300 }: one wait of 300 ms and one call, also when RTI has no session', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 1, waitMs: 300 });
    callRTI.mockResolvedValue(answer(false));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later?.rtiResponse.metadata?.sessionFound).toBe(false);
    expect(wait.mock.calls).toEqual([[300]]);
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('a waitMs longer than the 3.5 seconds: no try fits, so no wait and no call', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 3, waitMs: 10000 });

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later).toBeUndefined();
    expect(wait).not.toHaveBeenCalled();
    expect(callRTI).not.toHaveBeenCalled();
  });

  test('with tries 0: no wait, no call and no answer', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 0, waitMs: 700 });

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later).toBeUndefined();
    expect(wait).not.toHaveBeenCalled();
    expect(callRTI).not.toHaveBeenCalled();
  });

  test('RTI has the session at the first extra call: one wait, one call with the same payload', async () => {
    // Arrange
    const { retry, callRTI, wait, within, onError } = build();
    const found = answer(true, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(found);

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, onError);

    // Assert
    expect(later).toEqual({ rtiResponse: found, action: Action.CHALLENGE, actionStrategy: ActionStrategy.INTERSTITIAL, actionOnSuspicious: undefined });
    expect(wait.mock.calls).toEqual([[700]]);
    expect(within).toHaveBeenCalledOnce();
    expect(callRTI.mock.calls).toEqual([[PAYLOAD]]);
    expect(onError).not.toHaveBeenCalled();
  });

  test('RTI has the session only at the third extra call: three waits and three calls', async () => {
    // Arrange
    const { retry, callRTI, wait } = build();
    const found = answer(true, { rayId: 'ray-5' });
    callRTI.mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(null)).mockResolvedValueOnce(found);

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later?.rtiResponse).toBe(found);
    expect(wait.mock.calls).toEqual([[700], [700], [700]]);
    expect(callRTI).toHaveBeenCalledTimes(3);
  });

  test('RTI never has the session: the third answer comes back, and there is no fourth call', async () => {
    // Arrange
    const { retry, callRTI } = build();
    const third = answer(false, { rayId: 'ray-5' });
    callRTI.mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(third)
      .mockResolvedValueOnce(answer(true));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later?.rtiResponse).toBe(third);
    expect(callRTI).toHaveBeenCalledTimes(3);
  });

  test.each([
    ['benign', Action.ALLOW, null],
    ['malicious', Action.BLOCK, ActionStrategy.ACCESS_DENIED],
  ] as const)('a new verdict (%s) stops the tries', async (verdict, action, actionStrategy) => {
    // Arrange: no session in that answer, so only the new verdict stops the tries
    const { retry, callRTI } = build();
    callRTI.mockResolvedValue(answer(false, { verdict }));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(later).toMatchObject({ action, actionStrategy });
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('a request that is not a page load no longer gets the interstitial: the tries stop', async () => {
    // Arrange
    const { retry, callRTI } = build();
    callRTI.mockResolvedValue(answer(false));

    // Act
    const later = await retry.askAgain(PAYLOAD, { ...PAGE, pageLoad: false }, 100, vi.fn());

    // Assert
    expect(later?.actionStrategy).not.toBe(ActionStrategy.INTERSTITIAL);
    expect(callRTI).toHaveBeenCalledOnce();
  });

  describe('the 3.5 seconds for the first call, the waits and the extra calls', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    // A retry whose wait moves the clock, as a real wait does.
    const timed = () => {
      const built = build();
      built.wait.mockImplementation(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
      built.callRTI.mockResolvedValue(answer(false));
      return built;
    };

    test('a first call of 2800 ms leaves no room for a try', async () => {
      // Arrange
      const { retry, callRTI, wait } = timed();

      // Act
      const later = await retry.askAgain(PAYLOAD, PAGE, 2800, vi.fn());

      // Assert
      expect(later).toBeUndefined();
      expect(wait).not.toHaveBeenCalled();
      expect(callRTI).not.toHaveBeenCalled();
    });

    test('a first call of 1500 ms leaves room for two tries, and each call gets the time that is left', async () => {
      // Arrange
      const { retry, callRTI, wait, within } = timed();

      // Act
      await retry.askAgain(PAYLOAD, PAGE, 1500, vi.fn());

      // Assert
      expect(wait).toHaveBeenCalledTimes(2);
      expect(callRTI).toHaveBeenCalledTimes(2);
      expect(within.mock.calls.map(([ms]) => ms)).toEqual([1300, 600]);
    });
  });

  test('the first extra call fails: onError gets the error, and there is no answer', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const failure = new Error('RTI is down');
    callRTI.mockRejectedValueOnce(failure).mockResolvedValueOnce(answer(true));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, onError);

    // Assert
    expect(later).toBeUndefined();
    expect(onError.mock.calls).toEqual([[failure]]);
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('the second extra call fails: the first extra answer comes back', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const first = answer(false, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('RTI is down'));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, onError);

    // Assert
    expect(later?.rtiResponse).toBe(first);
    expect(onError).toHaveBeenCalledOnce();
  });

  test('an extra call gives no answer in time: no more calls', async () => {
    // Arrange
    const { retry, callRTI, within, onError } = build();
    within.mockResolvedValueOnce(undefined);
    callRTI.mockResolvedValue(answer(true));

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, onError);

    // Assert
    expect(later).toBeUndefined();
    expect(callRTI).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  test('an extra answer that cannot be read: onError gets the error', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    callRTI.mockResolvedValueOnce({ metadata: { sessionFound: true } } as RTIResponse);

    // Act
    const later = await retry.askAgain(PAYLOAD, PAGE, 100, onError);

    // Assert
    expect(later).toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
  });

  test('with debug on, one line per try says what RTI found', async () => {
    // Arrange
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { retry, callRTI, within } = build({ debug: true });
    const noMetadata = { ...answer(false), metadata: undefined } as unknown as RTIResponse;
    callRTI.mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(noMetadata).mockResolvedValueOnce(answer(true));
    within.mockImplementationOnce((_ms, work) => work).mockImplementationOnce((_ms, work) => work).mockResolvedValueOnce(undefined);

    // Act
    await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'interstitial: no tag session on the reload, try 1 of 3 after 700 ms: sessionFound=false',
      'interstitial: no tag session on the reload, try 2 of 3 after 700 ms: sessionFound=null',
      'interstitial: no tag session on the reload, try 3 of 3 after 700 ms: no answer in time',
    ]);
  });

  test('with debug off, nothing is written to the console', async () => {
    // Arrange
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { retry, callRTI } = build();
    callRTI.mockResolvedValue(answer(true));

    // Act
    await retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());

    // Assert
    expect(log).not.toHaveBeenCalled();
  });

  test('without a pause of its own, it really waits 700 ms before the call', async () => {
    // Arrange
    vi.useFakeTimers();
    const config = { mode: Mode.BLOCKING, apiKey: 'k', tagHash: 't' } as Config;
    const callRTI = vi.fn<(payload: RTIRequest) => Promise<RTIResponse>>().mockResolvedValue(answer(true));
    const retry = new SessionRetryService(config, new RTIHelperService(config), callRTI, SHIPPED);

    // Act
    const asking = retry.askAgain(PAYLOAD, PAGE, 100, vi.fn());
    await vi.advanceTimersByTimeAsync(699);
    const callsBefore = callRTI.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    const later = await asking;

    // Assert
    expect(callsBefore).toBe(0);
    expect(callRTI).toHaveBeenCalledOnce();
    expect(later?.rtiResponse.metadata?.sessionFound).toBe(true);
  });
});
