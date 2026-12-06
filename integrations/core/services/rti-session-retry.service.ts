// cspell:ignore pvid
import { ActionStrategy } from "../models/action-strategy.model";
import { Config } from "../models/config.interface";
import { SessionRetrySettings, ValidMark } from "../models/interstitial.model";
import { RTIRequest } from "../models/rti-request.model";
import { RTIResponse } from "../models/rti-response.model";
import { Pause } from "./pause";
import { RTIHelperService } from "./rti-helper.service";

/** Total time for the first RTI call, the waits and the extra calls. Fits a function with a 5 second limit. */
const DEADLINE_MS = 3500;

/** What the retry needs to know about the request, besides its payload. */
export interface RetriedRequest {
  /** The request's valid mark, if it has one. */
  mark: ValidMark | undefined;
  method: string;
  path: string;
  pageLoad: boolean;
  /** When the CDN started on the RTI call (Date.now()). The 3.5 seconds count from here. */
  startedAt: number;
}

/**
 * Calls RTI for a request. The interstitial page reloads about a second after it is served, and RTI can need longer
 * to learn the tag's new session. So when the reload has no tag session yet, it waits and asks RTI again, a few times.
 */
export class SessionRetryService {
  readonly #tries: number;
  readonly #waitMs: number;
  readonly #config: Config;
  readonly #helper: RTIHelperService;
  readonly #callRTI: (payload: RTIRequest) => Promise<RTIResponse>;
  readonly #pause: Pause;

  /**
   * @param config for `debug`
   * @param helper turns RTI's answer into an action and a strategy
   * @param callRTI the CDN's own call to RTI
   * @param settings the checked interstitial.sessionRetry. `undefined` while the interstitial is off: no extra call.
   * @param pause the waiting. A test gives its own.
   */
  constructor(config: Config, helper: RTIHelperService, callRTI: (payload: RTIRequest) => Promise<RTIResponse>,
    settings: SessionRetrySettings | undefined, pause: Pause = new Pause()) {
    this.#tries = settings?.tries ?? 0;
    this.#waitMs = settings?.waitMs ?? 0;
    this.#config = config;
    this.#helper = helper;
    this.#callRTI = callRTI;
    this.#pause = pause;
  }

  /**
   * Calls RTI. If this is a reload that came before RTI knows the tag's session, asks RTI again and gives the last
   * answer. Otherwise gives the first answer. An error of the first call is thrown, as from the CDN's own call.
   * @param payload the payload. An extra call sends the same one.
   * @param request the mark, method, path, whether it is a page load, and the start time
   * @param onError gets an error of an extra call. No more tries are made after it, and the last good answer is given.
   */
  async callRTI(payload: RTIRequest, request: RetriedRequest, onError: (e: unknown) => void | Promise<void>): Promise<RTIResponse> {
    const first = await this.#callRTI(payload);
    if (!this.#isReloadBeforeSession(first, payload, request)) {
      return first;
    }
    return (await this.#askAgain(payload, request, onError)) ?? first;
  }

  /**
   * True for the reload of the interstitial page when the tag ran (its _cq_pvid cookie is there) but RTI has no session
   * yet. A visitor whose tag did not run is not kept waiting. Always false with `tries` 0. An answer that cannot be read
   * gives false: the caller then meets it as before.
   */
  #isReloadBeforeSession(rtiResponse: RTIResponse, payload: RTIRequest, request: RetriedRequest): boolean {
    if (this.#tries === 0 || request.mark?.forThisPage !== true || !payload.pvidCookie
      || rtiResponse?.metadata?.sessionFound === true) {
      return false;
    }
    try {
      return this.#strategy(rtiResponse, request) === ActionStrategy.INTERSTITIAL;
    } catch {
      return false;
    }
  }

  /**
   * Asks RTI again with the same payload, up to `tries` times, waiting `waitMs` before each.
   * Stops when RTI has the session, the verdict changes, a call fails, or time runs out (DEADLINE_MS).
   * Gives the last answer, or `undefined` if there is none.
   */
  async #askAgain(payload: RTIRequest, request: RetriedRequest, onError: (e: unknown) => void | Promise<void>): Promise<RTIResponse | undefined> {
    let latest: RTIResponse | undefined;
    try {
      for (let attempt = 1; attempt <= this.#tries; attempt++) {
        // Time left for RTI's answer after this wait.
        const leftMs = DEADLINE_MS - (Date.now() - request.startedAt) - this.#waitMs;
        if (leftMs <= 0) {
          break;
        }
        await this.#pause.wait(this.#waitMs);
        const rtiResponse = await this.#pause.within(leftMs, this.#callRTI(payload));
        if (this.#config.debug) {
          console.log(`interstitial: no tag session on the reload, try ${attempt} of ${this.#tries} after ${this.#waitMs} ms: ${rtiResponse ? `sessionFound=${rtiResponse.metadata?.sessionFound ?? null}` : "no answer in time"}`);
        }
        if (!rtiResponse) {
          break;
        }
        const strategy = this.#strategy(rtiResponse, request);
        latest = rtiResponse;
        if (strategy !== ActionStrategy.INTERSTITIAL || rtiResponse.metadata?.sessionFound === true) {
          break;
        }
      }
    } catch (e) {
      await onError(e);
    }
    return latest;
  }

  /** The strategy RTI's answer gives this request. The retry runs only while the interstitial is on. */
  #strategy(rtiResponse: RTIResponse, request: RetriedRequest): ActionStrategy | null {
    const action = this.#helper.getAction(rtiResponse);
    return this.#helper.getStrategyForRequest(action, request.method, request.path, request.pageLoad, true).strategy;
  }
}
