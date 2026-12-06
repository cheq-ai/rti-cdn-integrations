// cspell:ignore pvid
import { Action } from "../models/action.model";
import { ActionStrategy } from "../models/action-strategy.model";
import { Config } from "../models/config.interface";
import { SessionRetrySettings, ValidMark } from "../models/interstitial.model";
import { RTIRequest } from "../models/rti-request.model";
import { RTIResponse } from "../models/rti-response.model";
import { Pause } from "./pause";
import { RTIHelperService } from "./rti-helper.service";

/** RTI's answer to an extra call, with the action and the strategy it gives this request. */
export interface LaterAnswer {
  rtiResponse: RTIResponse;
  action: Action;
  actionStrategy: ActionStrategy | null;
  actionOnSuspicious: Action | undefined;
}

/** What the retry needs to know about the request. */
export interface RetriedRequest {
  method: string;
  path: string;
  pageLoad: boolean;
}

/**
 * The interstitial page reloads about a second after it is served, and RTI can need longer to learn the tag's new
 * session. So when the reload has no tag session yet, we wait and ask RTI again, a few times.
 */
export class SessionRetryService {
  /** How many extra calls, at most (interstitial.sessionRetry.tries). 0: no extra call. */
  readonly tries: number;
  /** The wait before each extra call (interstitial.sessionRetry.waitMs). */
  readonly waitMs: number;
  /** Total time for the first RTI call, the waits and the extra calls. Fits a function with a 5 second limit. */
  readonly deadlineMs = 3500;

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
    this.tries = settings?.tries ?? 0;
    this.waitMs = settings?.waitMs ?? 0;
    this.#config = config;
    this.#helper = helper;
    this.#callRTI = callRTI;
    this.#pause = pause;
  }

  /**
   * True for the reload of the interstitial page when the tag ran (its _cq_pvid cookie is there) but RTI has no session
   * yet. A visitor whose tag did not run is not kept waiting. Always false with `tries` 0.
   */
  isReloadBeforeSession(strategy: ActionStrategy | null, mark: ValidMark | undefined, pvidCookie: string | undefined, rtiResponse: RTIResponse): boolean {
    return this.tries > 0 && strategy === ActionStrategy.INTERSTITIAL && mark?.forThisPage === true && Boolean(pvidCookie)
      && rtiResponse.metadata?.sessionFound !== true;
  }

  /**
   * Asks RTI again with the same payload, up to `tries` times, waiting `waitMs` before each.
   * Stops when RTI has the session, the verdict changes, a call fails, or time runs out (`deadlineMs`).
   * Returns the last answer, or `undefined` if there is none: the caller then keeps the first answer.
   * @param payload the payload of the first call
   * @param request the request's method, path, and whether it is a page load
   * @param spentMs how long the first RTI call took
   * @param onError gets an error of a try. No more tries are made after it.
   */
  async askAgain(payload: RTIRequest, request: RetriedRequest, spentMs: number, onError: (e: unknown) => void | Promise<void>): Promise<LaterAnswer | undefined> {
    const startedAt = Date.now() - spentMs;
    let latest: LaterAnswer | undefined;
    try {
      for (let attempt = 1; attempt <= this.tries; attempt++) {
        // Time left for RTI's answer after this wait.
        const leftMs = this.deadlineMs - (Date.now() - startedAt) - this.waitMs;
        if (leftMs <= 0) {
          break;
        }
        await this.#pause.wait(this.waitMs);
        const rtiResponse = await this.#pause.within(leftMs, this.#callRTI(payload));
        if (this.#config.debug) {
          console.log(`interstitial: no tag session on the reload, try ${attempt} of ${this.tries} after ${this.waitMs} ms: ${rtiResponse ? `sessionFound=${rtiResponse.metadata?.sessionFound ?? null}` : "no answer in time"}`);
        }
        if (!rtiResponse) {
          break;
        }
        const action = this.#helper.getAction(rtiResponse);
        // The retry runs only while the interstitial is on.
        const { strategy: actionStrategy, actionOnSuspicious } = this.#helper.getStrategyForRequest(action, request.method, request.path, request.pageLoad, true);
        latest = { rtiResponse, action, actionStrategy, actionOnSuspicious };
        if (actionStrategy !== ActionStrategy.INTERSTITIAL || rtiResponse.metadata?.sessionFound === true) {
          break;
        }
      }
    } catch (e) {
      await onError(e);
    }
    return latest;
  }
}
