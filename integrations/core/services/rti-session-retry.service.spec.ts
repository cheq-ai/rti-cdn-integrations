import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { RTISessionRetryService, type RetriedRequest } from './rti-session-retry.service';
import { Mode } from '../models/mode.model';
import type { Config } from '../models/config.interface';
import type { RTISessionRetrySettings, ValidMark } from '../models/interstitial.model';
import type { RTIRequest } from '../models/rti-request.model';
import type { RTIResponse } from '../models/rti-response.model';

// The waits: recorded, not waited. Pause itself is tested in pause.spec.ts.
const mocks = vi.hoisted(() => ({
  wait: vi.fn(),
  within: vi.fn(),
}));

vi.mock('./pause', () => ({
  Pause: vi.fn().mockImplementation(function () { return { wait: mocks.wait, within: mocks.within }; }),
}));

// RTI's answer: suspicious unless said otherwise, with metadata.sessionFound. Only the fields the retry reads.
const answer = (sessionFound: boolean | null, { verdict = 'suspicious', rayId = 'ray-2' } = {}): RTIResponse => ({
  metadata: { version: '4.1', sessionFound },
  decision: { verdict, ruleName: null },
  classification: { code: 0 },
  ids: { rayId },
  cheqDetection: { reasons: [] },
} as unknown as RTIResponse);

const PAYLOAD = { tagHash: 't', apiKey: 'k' } as RTIRequest;
const MARK: ValidMark = { firstRayId: 'ray-1', forThisPage: true };

// The reload of the interstitial page: a mark for this page, a page load. The 3.5 seconds started 100 ms ago.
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

// The shipped setting: interstitial.rtiSessionRetry.
const SHIPPED: RTISessionRetrySettings = { tries: 6, waitMs: 350 };

// A retry over a fake RTI service. Without `settings`: the shipped ones.
const build = (config: Partial<Config> = {}, ...given: [RTISessionRetrySettings | undefined] | []) => {
  const settings = given.length === 0 ? SHIPPED : given[0];
  const fullConfig = { mode: Mode.BLOCKING, apiKey: 'k', tagHash: 't', ...config } as Config;
  const callRTI = vi.fn<(payload: RTIRequest) => Promise<RTIResponse>>();
  const onError = vi.fn();
  const retry = new RTISessionRetryService({ callRTI }, settings, fullConfig);
  return { retry, callRTI, onError };
};

beforeEach(() => {
  mocks.wait.mockReset().mockResolvedValue(undefined);
  mocks.within.mockReset().mockImplementation((_ms: number, work: Promise<unknown>) => work);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RTISessionRetryService.callRTI: when it asks again', () => {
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

  test('asks again also without the tag\'s _cq_pvid cookie in the payload', async () => {
    // Arrange
    const { retry, callRTI } = build();
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(true));

    // Act
    await retry.callRTI({ ...PAYLOAD, pvidCookie: undefined }, reload(), vi.fn());

    // Assert
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['RTI has the session', {}, answer(true)],
    ['there is no mark', { mark: undefined }, EARLY],
    ['the mark is for another page', { mark: { ...MARK, forThisPage: false } }, EARLY],
    ['the request is not a page load', { pageLoad: false }, EARLY],
    ['RTI says benign', {}, answer(false, { verdict: 'benign' })],
    ['RTI says malicious', {}, answer(false, { verdict: 'malicious' })],
  ])('gives the first answer, with no wait and no extra call, when %s', async (_, overrides: Partial<RetriedRequest>, firstAnswer) => {
    // Arrange
    const { retry, callRTI } = build();
    callRTI.mockResolvedValueOnce(firstAnswer);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(overrides), vi.fn());

    // Assert
    expect(result).toBe(firstAnswer);
    expect(mocks.wait).not.toHaveBeenCalled();
    expect(callRTI.mock.calls).toEqual([[PAYLOAD]]);
  });

  test.each([
    ['true', () => true],
    ['a Promise of true', async () => true],
  ])('gives the first answer, with no wait and no extra call, when skipRetry gives %s (a reply to the challenge page, or the page after a solved one)', async (_, skipRetry) => {
    // Arrange
    const { retry, callRTI } = build();
    callRTI.mockResolvedValueOnce(EARLY);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload({ skipRetry }), vi.fn());

    // Assert
    expect(result).toBe(EARLY);
    expect(mocks.wait).not.toHaveBeenCalled();
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('asks again when skipRetry gives false', async () => {
    // Arrange
    const { retry, callRTI } = build();
    const found = answer(true, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload({ skipRetry: () => false }), vi.fn());

    // Assert
    expect(result).toBe(found);
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['RTI has the session', {}, answer(true)],
    ['there is no mark', { mark: undefined }, EARLY],
    ['RTI says malicious', {}, answer(false, { verdict: 'malicious' })],
  ])('does not call skipRetry when it would not ask again anyway: %s', async (_, overrides: Partial<RetriedRequest>, firstAnswer) => {
    // Arrange
    const { retry, callRTI } = build();
    const skipRetry = vi.fn(() => true);
    callRTI.mockResolvedValueOnce(firstAnswer);

    // Act
    await retry.callRTI(PAYLOAD, reload({ ...overrides, skipRetry }), vi.fn());

    // Assert
    expect(skipRetry).not.toHaveBeenCalled();
  });

  test.each([
    ['tries is 0', { tries: 0, waitMs: 350 }],
    ['there are no settings (the interstitial is off)', undefined],
  ])('gives the first answer, with no wait and no extra call, when %s', async (_, settings) => {
    // Arrange
    const { retry, callRTI } = build({}, settings);
    callRTI.mockResolvedValueOnce(EARLY);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(EARLY);
    expect(mocks.wait).not.toHaveBeenCalled();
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

describe('RTISessionRetryService.callRTI: the extra calls', () => {
  test('with the shipped { tries: 6, waitMs: 350 }: up to six waits of 350 ms', async () => {
    // Arrange
    const { retry, callRTI } = build();
    const sixth = answer(false, { rayId: 'ray-8' });
    callRTI.mockResolvedValueOnce(EARLY)
      .mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(false))
      .mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(sixth)
      .mockResolvedValueOnce(answer(true));

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert: the sixth extra answer comes back, and there is no seventh extra call
    expect(result).toBe(sixth);
    expect(mocks.wait.mock.calls).toEqual([[350], [350], [350], [350], [350], [350]]);
    expect(callRTI).toHaveBeenCalledTimes(7);
  });

  test('with { tries: 1, waitMs: 300 }: one wait of 300 ms and one extra call, also when RTI has no session', async () => {
    // Arrange
    const { retry, callRTI } = build({}, { tries: 1, waitMs: 300 });
    const extra = answer(false, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(extra);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(extra);
    expect(mocks.wait.mock.calls).toEqual([[300]]);
    expect(callRTI).toHaveBeenCalledTimes(2);
  });

  test('a waitMs longer than the 3.5 seconds: no try fits, so the first answer comes back', async () => {
    // Arrange
    const { retry, callRTI } = build({}, { tries: 3, waitMs: 10000 });
    callRTI.mockResolvedValueOnce(EARLY);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(EARLY);
    expect(mocks.wait).not.toHaveBeenCalled();
    expect(callRTI).toHaveBeenCalledOnce();
  });

  test('RTI has the session at the first extra call: one wait, one extra call with the same payload', async () => {
    // Arrange
    const { retry, callRTI, onError } = build();
    const found = answer(true, { rayId: 'ray-3' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), onError);

    // Assert
    expect(result).toBe(found);
    expect(mocks.wait.mock.calls).toEqual([[350]]);
    expect(mocks.within).toHaveBeenCalledOnce();
    expect(callRTI.mock.calls).toEqual([[PAYLOAD], [PAYLOAD]]);
    expect(onError).not.toHaveBeenCalled();
  });

  test('RTI has the session only at the third extra call: three waits and three extra calls', async () => {
    // Arrange
    const { retry, callRTI } = build();
    const found = answer(true, { rayId: 'ray-5' });
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(null))
      .mockResolvedValueOnce(found);

    // Act
    const result = await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(result).toBe(found);
    expect(mocks.wait.mock.calls).toEqual([[350], [350], [350]]);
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
      // A wait moves the clock, as a real wait does.
      mocks.wait.mockImplementation(async (ms: number) => { vi.setSystemTime(Date.now() + ms); });
    });

    test('a first call of 3200 ms leaves no room for a try', async () => {
      // Arrange
      const { retry, callRTI } = build();
      callRTI.mockResolvedValue(answer(false));

      // Act
      await retry.callRTI(PAYLOAD, reload({ startedAt: Date.now() - 3200 }), vi.fn());

      // Assert
      expect(mocks.wait).not.toHaveBeenCalled();
      expect(callRTI).toHaveBeenCalledOnce();
    });

    test('a first call of 1500 ms leaves room for five tries, and each extra call gets the time that is left', async () => {
      // Arrange
      const { retry, callRTI } = build();
      callRTI.mockResolvedValue(answer(false));

      // Act
      await retry.callRTI(PAYLOAD, reload({ startedAt: Date.now() - 1500 }), vi.fn());

      // Assert
      expect(mocks.wait).toHaveBeenCalledTimes(5);
      expect(callRTI).toHaveBeenCalledTimes(6);
      expect(mocks.within.mock.calls.map(([ms]) => ms)).toEqual([1650, 1300, 950, 600, 250]);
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
    const { retry, callRTI, onError } = build();
    mocks.within.mockResolvedValueOnce(undefined);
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
    const { retry, callRTI } = build({ debug: true }, { tries: 3, waitMs: 350 });
    const noMetadata = { ...answer(false), metadata: undefined } as unknown as RTIResponse;
    callRTI.mockResolvedValueOnce(EARLY).mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(noMetadata)
      .mockResolvedValueOnce(answer(true));
    mocks.within.mockImplementationOnce((_ms, work) => work).mockImplementationOnce((_ms, work) => work).mockResolvedValueOnce(undefined);

    // Act
    await retry.callRTI(PAYLOAD, reload(), vi.fn());

    // Assert
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'interstitial: no tag session on the reload, try 1 of 3 after 350 ms: sessionFound=false',
      'interstitial: no tag session on the reload, try 2 of 3 after 350 ms: sessionFound=null',
      'interstitial: no tag session on the reload, try 3 of 3 after 350 ms: no answer in time',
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
});
