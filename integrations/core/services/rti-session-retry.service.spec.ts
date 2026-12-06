// cspell:ignore pvid
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionRetryService, type RetriedRequest } from './session-retry.service';
import { RTIHelperService } from './rti-helper.service';
import { Pause } from './pause';
import { Mode } from '../models/mode.model';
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

// The reload's payload: it carries the tag's _cq_pvid cookie.
const PAYLOAD = { tagHash: 't', apiKey: 'k', pvidCookie: 'pv2' } as RTIRequest;
const MARK: ValidMark = { firstRayId: 'ray-1', forThisPage: true };

// The reload of the page: a mark for this page, a page load. The 3.5 seconds started 100 ms ago.
const reload = (overrides: Partial<RetriedRequest> = {}): RetriedRequest => ({
  mark: MARK,
  method: 'GET',
  path: '/sofas',
  pageLoad: true,
  startedAt: Date.now() - 100,
  ...overrides,
});

// RTI's first answer to the reload: no session yet.
const EARLY = answer(false, { rayId: 'ray-1' });

// The shipped setting: interstitial.sessionRetry.
const SHIPPED: SessionRetrySettings = { tries: 3, waitMs: 700 };

// A retry over a fake RTI and a fake pause that does not wait. Without `settings`: the shipped ones.
const build = (config: Partial<Config> = {}, ...given: [SessionRetrySettings | undefined] | []) => {
  const settings = given.length === 0 ? SHIPPED : given[0];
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

describe('SessionRetryService.callRTI: when it asks again', () => {
  test.each([
    ['RTI found no session', answer(false)],
    ['RTI does not say', answer(null)],
    ['RTI gives no metadata', { ...answer(false), metadata: undefined } as unknown as RTIResponse],
  ])('asks again when %s', async (_, firstAnswer) => {
    // Arrange
    const { retry, callRTI } = build();
    const found = answer(true, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(firstAnswer).mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(found);
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['RTI has the session', PAYLOAD, {}, answer(true)],
    ['the tag wrote no cookie', { ...PAYLOAD, pvidCookie: undefined }, {}, EARLY],
    ['the tag cookie is empty', { ...PAYLOAD, pvidCookie: '' }, {}, EARLY],
    ['there is no mark', PAYLOAD, { mark: undefined }, EARLY],
    ['the mark is for another page', PAYLOAD, { mark: { ...MARK, forThisPage: false } }, EARLY],
    ['the request is not a page load', PAYLOAD, { pageLoad: false }, EARLY],
    ['RTI says benign', PAYLOAD, {}, answer(false, { verdict: 'benign' })],
    ['RTI says malicious', PAYLOAD, {}, answer(false, { verdict: 'malicious' })],
  ])('gives the first answer, with no wait and no extra call, when %s', async (_, payload: RTIRequest, overrides: Partial<RetriedRequest>, firstAnswer) => {
    // Arrange
    const { retry, callRTI, wait } = build();
    callRTI.mockResolvedValueOnce(firstAnswer);

    // Act
    const result = await retry.callRTI(payload, reload(overrides), vi.fn());

    // Assert
    expect(result).toBe(firstAnswer);
    expect(wait).not.toHaveBeenCalled();
    expect(callRTI.mock.calls).toEqual([[payload]]);
  });

  test.each([
    ['tries is 0', { tries: 0, waitMs: 700 }],
    ['there are no settings (the interstitial is off)', undefined],
  ])('gives the first answer, with no wait and no extra call, when %s', async (_, settings) => {
    // Arrange
    const { retry, callRTI, wait } = build({}, settings);
    callRTI.mockResolvedValueOnce(EARLY);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(EARLY);
    expect(wait).not.toHaveBeenCalled();
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('gives a first answer that cannot be read as it is: the CDN then meets it as before', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const unreadable = { metadata: { sessionFound: false } } as RTIResponse;
    callRTI.mockResolvedValueOnce(unreadable);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(unreadable);
    expect(callRTI).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  test('an error of the first call is thrown, and onError does not get it', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    callRTI.mockRejectedValueOnce(new Error('RTI is down'));

    // Act & Assert
    await expect(retry.callRTI(PAYLOAD, reload(), onError)).rejects.toThrow('RTI is down');
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('SessionRetryService.callRTI: the extra calls', () => {
  test('takes tries and waitMs from the settings: { tries: 5, waitMs: 200 } makes five waits of 200 ms', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 5, waitMs: 200 });
    callRTI.mockResolvedValue(answer(false));

    // Act
    await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(wait.mock.calls).toEqual([[200], [200], [200], [200], [200]]);
    expect(callRTI).toHaveBeenCalledTimes(6);
  });

  test('with { tries: 1, waitMs: 300 }: one wait of 300 ms and one extra call, also when RTI has no session', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 1, waitMs: 300 });
    const extra = answer(false, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(extra);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(extra);
    expect(wait.mock.calls).toEqual([[300]]);
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test('a waitMs longer than the 3.5 seconds: no try fits, so the first answer comes back', async () => {
    // Arrange
    const { retry, callRTI, wait } = build({}, { tries: 3, waitMs: 10000 });
    callRTI.mockResolvedValueOnce(EARLY);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(EARLY);
    expect(wait).not.toHaveBeenCalled();
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('RTI has the session at the first extra call: one wait, one extra call with the same payload', async () => {
    // Arrange
    const { retry, callRTI, wait, within, onError } = build();
    const found = answer(true, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(found);
    expect(wait.mock.calls).toEqual([[700]]);
    expect(within).toHaveBeenCalledOnce();
    expect(callRTI.mock.calls).toEqual([[PAYLOAD], [PAYLOAD]]);
    expect(onError).not.toHaveBeenCalled();
  });

  test('RTI has the session only at the third extra call: three waits and three extra calls', async () => {
    // Arrange
    const { retry, callRTI, wait } = build();
    const found = answer(true, { rayId: 'ray-5' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(null))
      .mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(found);
    expect(wait.mock.calls).toEqual([[700], [700], [700]]);
    expect(callRTI).toHaveBeenCalledTimes(4);
  });

  test('RTI never has the session: the third extra answer comes back, and there is no fourth extra call', async () => {
    // Arrange
    const { retry, callRTI } = build();
    const third = answer(false, { rayId: 'ray-5' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(false))
      .mockResolvedValueOnce(third).mockResolvedValueOnce(answer(true));

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(third);
    expect(callRTI).toHaveBeenCalledTimes(4);
  });

  test.each(['benign', 'malicious'])('a new verdict (%s) stops the tries, and that answer comes back', async (verdict) => {
    // Arrange: no session in that answer, so only the new verdict stops the tries
    const { retry, callRTI } = build();
    const changed = answer(false, { verdict, rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValue(changed);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(changed);
    expect(callRTI).toHaveBeenCalledTimes(2);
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
      await retry.callRTI(PAYLOAD, reload({ startedAt: Date.now() - 2800 }), vi.fn());

      // Assert
      expect(wait).not.toHaveBeenCalled();
      expect(callRTI).toHaveBeenCalledOnce();
    });

    test('a first call of 1500 ms leaves room for two tries, and each extra call gets the time that is left', async () => {
      // Arrange
      const { retry, callRTI, wait, within } = timed();

      // Act
      await retry.callRTI(PAYLOAD, reload({ startedAt: Date.now() - 1500 }), vi.fn());

      // Assert
      expect(wait).toHaveBeenCalledTimes(2);
      expect(callRTI).toHaveBeenCalledTimes(3);
      expect(within.mock.calls.map(([ms]) => ms)).toEqual([1300, 600]);
    });
  });

  test('the first extra call fails: onError gets the error, and the first answer comes back', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const failure = new Error('RTI is down');
    callRTI.mockResolvedValueOnce(EARLY).mockRejectedValueOnce(failure).mockResolvedValueOnce(answer(true));

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(EARLY);
    expect(onError.mock.calls).toEqual([[failure]]);
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test('the second extra call fails: the first extra answer comes back', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const firstExtra = answer(false, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(firstExtra).mockRejectedValueOnce(new Error('RTI is down'));

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(firstExtra);
    expect(onError).toHaveBeenCalledOnce();
  });

  test('an extra call gives no answer in time: no more calls, and the first answer comes back', async () => {
    // Arrange
    const { retry, callRTI, within, onError } = build();
    within.mockResolvedValueOnce(undefined);
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValue(answer(true));

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(EARLY);
    expect(callRTI).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  test('an extra answer that cannot be read: onError gets the error, and the first answer comes back', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce({ metadata: { sessionFound: true } } as RTIResponse);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(EARLY);
    expect(onError).toHaveBeenCalledOnce();
  });

  test('with debug on, one line per try says what RTI found', async () => {
    // Arrange
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { retry, callRTI, within } = build({ debug: true });
    const noMetadata = { ...answer(false), metadata: undefined } as unknown as RTIResponse;
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(noMetadata)
      .mockResolvedValueOnce(answer(true));
    within.mockImplementationOnce((_ms, work) => work).mockImplementationOnce((_ms, work) => work).mockResolvedValueOnce(undefined);

    // Act
    await retry.callRTI(PAYLOAD, reload(), vi.fn());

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
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValue(answer(true));

    // Act
    await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(log).not.toHaveBeenCalled();
  });

  test('without a pause of its own, it really waits 700 ms before the extra call', async () => {
    // Arrange
    vi.useFakeTimers();
    const config = { mode: Mode.BLOCKING, apiKey: 'k', tagHash: 't' } as Config;
    const found = answer(true);
    const callRTI = vi.fn<(payload: RTIRequest) => Promise<RTIResponse>>().mockResolvedValueOnce(EARLY).mockResolvedValue(found);
    const retry = new SessionRetryService(config, new RTIHelperService(config), callRTI, SHIPPED);

    // Act
    const calling = retry.callRTI(PAYLOAD, reload(), vi.fn());
    await vi.advanceTimersByTimeAsync(699);
    const callsBefore = callRTI.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    const result = await calling;

    // Assert
    expect(callsBefore).toBe(1);
    expect(callRTI).toHaveBeenCalledTimes(2);
    expect(result).toBe(found);
  });
});
