import { ActionStrategy } from "../models/action-strategy.model";
import { Config } from "../models/config.interface";
import { RTISessionRetrySettings, ValidMark } from "../models/interstitial.model";
import { RTIRequest } from "../models/rti-request.model";
import { RTIResponse } from "../models/rti-response.model";
import { Pause } from "./pause";
import { RTIHelperService } from "./rti-helper.service";
import { RTIServiceBase } from "./rti-service.base";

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
  /**
   * True when an extra call cannot change what the visitor gets, so none is made. Both come back to the same page within
   * the mark's 60 seconds: a reply to the challenge page (config.challenge answers it whatever RTI says), and the page
   * after a solved challenge (the visitor's session lets them through whatever RTI says about the tag's session, when
   * the settings allow it). Asked only when an extra call would be made. It must not throw.
   */
  skipRetry?: () => boolean | Promise<boolean>;
}

/**
 * Calls RTI for a request. The interstitial page reloads about a second after it is served, and RTI can need longer
 * to learn the tag's new session. So when the reload has no tag session yet, it waits and asks RTI again, a few times.
 */
export class RTISessionRetryService {
  readonly #rtiService: Pick<RTIServiceBase, "callRTI">;
  readonly #tries: number;
  readonly #waitMs: number;
  readonly #config: Config;
  readonly #helper: RTIHelperService;
  readonly #pause = new Pause();

  /**
   * @param rtiService the CDN's RTI service
   * @param settings the checked interstitial.rtiSessionRetry. `undefined` while the interstitial is off: no extra call.
   * @param config for the action of RTI's answer, and for `debug`
   */
  constructor(rtiService: Pick<RTIServiceBase, "callRTI">, settings: RTISessionRetrySettings | undefined, config: Config) {
    this.#rtiService = rtiService;
    this.#tries = settings?.tries ?? 0;
    this.#waitMs = settings?.waitMs ?? 0;
    this.#config = config;
    this.#helper = new RTIHelperService(config);
  }

  /**
   * Calls RTI. If this is the reload of the interstitial page and RTI has no tag session yet, asks RTI again and gives
   * the last answer. Otherwise gives the first answer. An error of the first call is thrown, as from the RTI service.
   * @param payload the payload. An extra call sends the same one.
   * @param request the mark, method, path, whether it is a page load, the start time, and whether an extra call could
   * change anything
   * @param onError gets an error of an extra call. No more tries are made after it, and the last good answer is given.
   */
  async callRTI(payload: RTIRequest, request: RetriedRequest, onError: (e: unknown) => void | Promise<void>): Promise<RTIResponse> {
    const first = await this.#rtiService.callRTI(payload);
    if (!this.#isRetryNeeded(first, request) || await request.skipRetry?.() === true) {
      return first;
    }
    return (await this.#askAgain(payload, request, onError)) ?? first;
  }

  /**
   * True for the reload of the interstitial page when RTI has no tag session yet. Always false with `tries` 0. An answer
   * that cannot be read gives false: the caller then meets it as before.
   */
  #isRetryNeeded(rtiResponse: RTIResponse, request: RetriedRequest): boolean {
    // The mark was made for this path: the interstitial was just shown for this page, and this is its reload.
    const wasInterstitialJustShownForThisPage = request.mark?.forThisPage === true;
    if (this.#tries === 0 || !wasInterstitialJustShownForThisPage || rtiResponse?.metadata?.sessionFound === true) {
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
        const rtiResponse = await this.#pause.within(leftMs, this.#rtiService.callRTI(payload));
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
