// cspell:ignore cheq duid pvid siteverify
import { CloudFrontRequestEvent, CloudFrontRequestResult } from 'aws-lambda';
import { config } from './config';
import { RTIHttpsLoggerService } from "../../core/services/rti-https-logger.service";
import { RTIHttpsService } from "../../core/services/rti-https.service";
import { RTIHelperService } from "../../core/services/rti-helper.service";
import { name, version } from "../package.json";
import { RequestHeaders, RTIRequest } from "../../core/models/rti-request.model";
import { CloudFrontHeaders, CloudFrontRequest, CloudFrontResultResponse } from 'aws-lambda/common/cloudfront';
import { Action } from '../../core/models/action.model';
import { ActionStrategy } from '../../core/models/action-strategy.model';
import { Mode } from '../../core/models/mode.model';
import { Ids, RTIResponse } from '../../core/models/rti-response.model';
import { generateDefaultBlockPage } from '../../core/helpers/block-page-helpers';
import { randomUUID } from 'node:crypto';
import { stringifyRedactedEvent } from './log-redaction';
import { ResponseHeaders } from './response-headers';
import { RTIStatelessUtils } from '../../core/services/rti-stateless-utils';
import { InterstitialService } from '../../core/services/interstitial.service';
import { InterstitialFacts, InterstitialRequest, ValidMark } from '../../core/models/interstitial.model';
import { PageLoadHeaders } from '../../core/models/page-load-headers.model';
import { MarkSigning } from './signing';
import { RTISessionRetryService } from '../../core/services/rti-session-retry.service';

export enum RequestType {
  VIEWER_REQUEST,
  ORIGIN_REQUEST,
}

const logger = new RTIHttpsLoggerService(`${name}-${version}`, config);
const rtiHelperService = new RTIHelperService(config);
const rtiService = new RTIHttpsService(config);
const markSigning = new MarkSigning();
// The passive interstitial (README, "Interstitial"). Reads its settings once, here.
const interstitialService = new InterstitialService(config, (key, message) => markSigning.hmacHex32(key, message));

// Set only by us (a solved CAPTCHA, or the interstitial's mark), never by the client.
const ORIGINAL_REFERER_HEADER = RTIStatelessUtils.ORIGINAL_REFERER_HEADER;

// The outcome word in the reload line, per RTI action. CHALLENGE gets its word in interstitialStrategy.
const RELOAD_OUTCOMES: Partial<Record<Action, string>> = {
    [Action.ALLOW]: "passed",
    [Action.BLOCK]: "blocked",
    [Action.REDIRECT]: "redirected",
};

// Our block, 404 and redirect answers, and the empty 403 for a prefetch, are never cached.
const responseHeaders = new ResponseHeaders();

// Asks RTI again when the reload comes before RTI knows the tag's session (core: RTISessionRetryService).
const rtiSessionRetry = new RTISessionRetryService(rtiService, interstitialService.settings?.rtiSessionRetry, config);

// Our answer to the request. `undefined` in its place means: send the request on with the verdict.
type Answered = { result: CloudFrontRequestResult };

// Once per cold start: each mistake the check finds in actionOnSuspicious, so it can be fixed. A mistake reported here
// does not stop the Lambda (a shape TypeScript refuses, forced past it, can make the check itself throw: see
// ActionOnSuspicious in core). A wrong method key in methods is not used, and a value that is not an Action counts as
// ALLOW; in a rule, a bad regex never matches and a misspelled method is never matched, so the next rule or the
// method's default applies, and that can be BLOCK.
for (const problem of rtiHelperService.validateActionOnSuspicious()) {
    console.warn(`[config] ${problem} (see "actionOnSuspicious" in the README)`);
}

// Once per cold start: without isChallengeResponse a reply to the challenge page is not recognized, so in BLOCKING
// mode it is handled like any request (e.g. forwarded with the form fields when RTI allows it).
if (config.challenge && !config.isChallengeResponse) {
    console.warn("[challenge] config.isChallengeResponse is not set: replies to the challenge page are not recognized (see Implementing a Custom Challenge in the README)");
}

// Once per cold start: one warning per problem in config.interstitial.
for (const problem of interstitialService.problems) {
    console.warn(`[interstitial] ${problem} (see "Interstitial" in the README)`);
}

// The warning about missing page-load headers was logged in this cold start (see handle). Set by the first
// origin-request GET that RTI wants challenged, that gets a page (the CAPTCHA or the interstitial), has neither
// Sec-Fetch-Dest nor Accept and is not a prefetch. It holds nothing of that request.
let pageLoadHeadersWarned = false;

export const handle = async (event: CloudFrontRequestEvent, requestType: RequestType): Promise<CloudFrontRequestResult> => {
    //debugger; // Pause for breakpoints when using SAM - remove for production
    const isDebugEnabled = config.debug;

    if (isDebugEnabled) {
        // event.Records?.[0]?.cf?.config?.requestId is the unique request id generated by CloudFront for each request 
        // and can be used for tracking\debugging (The x-amz-cf-id header in the request represents this id).
        const requestTypeStr = requestType === RequestType.VIEWER_REQUEST ? "Viewer" : requestType === RequestType.ORIGIN_REQUEST ? "Origin" : "Unknown";
        // Redacted: cookie values, the session token and credentials never reach the log (the event is not changed).
        console.log(`Original CF Event (${requestTypeStr} Request Flow): ${stringifyRedactedEvent(event, rtiHelperService)}`);
    }

    // Safe: CloudFront always provides exactly one record with this structure when invoking Lambda@Edge.
    // Would only throw if invoked directly (not via CloudFront), which should not happen in production.
    // The original request, as the visitor's browser sent it. Checked by RTI and for a session, and forwarded to the origin.
    const cfRequest : CloudFrontRequest = event.Records[0].cf.request;

    // A client must not be able to hand the origin its own verdict: on paths that return without one (ignored
    // path, RTI error, challenge error) its copy would reach the origin. CloudFront lowercases header names.
    delete cfRequest.headers["x-cheq-rti-result"];
    // Same for the original Referer: only we set it, never the client.
    delete cfRequest.headers[ORIGINAL_REFERER_HEADER];
    restoreOriginalReferer(cfRequest);

    // Whether the request is a reply to the challenge page. Asked only where it matters, at most once: the retry may ask
    // first (see the RTI call), then the reply check below or the outer catch get the same answer.
    let challengeReply: boolean | undefined;
    const isChallengeReply = async () => challengeReply ??= await shouldAnswerChallengeReply(event, cfRequest);
    try {
        // Filter out ignored paths. A valid challenge session does not skip RTI: it is checked only when RTI
        // asks for a CAPTCHA (below), so the request still gets a verdict and the x-cheq-rti-result header.
        const requestURL = getRequestUrl(cfRequest);

        if (rtiHelperService.shouldIgnore(requestURL.pathname)) {
            return cfRequest;
        }

        // Whether the request is a page load, worked out once, before RTI is called.
        // Header names are in lower case, and a header sent more than once comes as several values (AWS docs,
        // "Lambda@Edge event structure"): they are joined with ", ", as for the JA3 header below.
        const headerValue = (name: string) => cfRequest.headers[name]?.map((kv) => kv.value).join(', ');
        const pageLoadHeaders: PageLoadHeaders = {
            secFetchDest: headerValue("sec-fetch-dest"),
            accept: headerValue("accept"),
            secPurpose: headerValue("sec-purpose"),
            purpose: headerValue("purpose"),
        };
        const pageLoad = rtiHelperService.isPageLoad(cfRequest.method, pageLoadHeaders);

        // The interstitial's mark cookie (_cq_it), read before RTI is called.
        const mark = interstitialService.on ? await readMark(event, cfRequest, requestURL, pageLoad) : undefined;
        // "cookie" mode: keep the mark's original Referer here, for a CAPTCHA on this request only.
        const keptReferer = mark?.referer !== undefined && interstitialService.settings!.originalRefererVia === "cookie"
            && !cfRequest.headers[ORIGINAL_REFERER_HEADER] ? mark.referer : undefined;

        // Build RTI request payload
        const startRTI = Date.now();

        const fetchedHeaders = getHeaders(config.keepHeadersNames, cfRequest.headers);
        // Several Cookie headers are joined with "; ", the cookie separator (", " would glue two cookies together).
        const cookieHeader = cfRequest.headers["cookie"]?.map((kv) => kv.value).join('; ') || "";
        const { duidCookie, pvidCookie, sCookie } = rtiHelperService.parseCookies(cookieHeader);
        let payload: RTIRequest = {
            tagHash: config.tagHash,
            apiKey: config.apiKey,
            // isHeaderNamesOrdered is unknown so kept empty
            channel: "cloudfront-cdn-integration",
            customId1: rtiHelperService.getEventType(requestURL.pathname, cfRequest.method),
            customId2: getCfRequestId(event), // set the cloudfront request id for monitoring
            // A valid mark for this page: the ray id of RTI call 1, so the two calls can be joined.
            customId3: mark?.forThisPage ? `interstitial:${mark.firstRayId}` : undefined,
            endUserParams: {
                clientIp: cfRequest.clientIp,
                requestUrl: requestURL.href,
                headerNames: Object.keys(fetchedHeaders).filter(x => fetchedHeaders[x]).join(","),
                method: cfRequest.method,
                headers: fetchedHeaders,
            },
            duidCookie: duidCookie, // Relevant for API version 4.0 and above
            pvidCookie: pvidCookie, // Relevant for API version 4.0 and above
            sCookie: sCookie,       // Relevant for API version 4.1 and above
        };

        // Add JA3 and JA4 fingerprints if available. 
        // These headers are injected by CloudFront at the viewer request stage, 
        // so they will only be available in origin request stage and not in viewer request stage.
        
        // @ts-ignore: This specific line is known to be safe
        payload.endUserParams.headers.cheq_ja3 = cfRequest.headers["cloudfront-viewer-ja3-fingerprint"]?.map((kv) => kv.value).join(', ') || undefined;
        // @ts-ignore: This specific line is known to be safe
        payload.endUserParams.headers.cheq_ja4 = cfRequest.headers["cloudfront-viewer-ja4-fingerprint"]?.map((kv) => kv.value).join(', ') || undefined;

        if (isDebugEnabled) {
            // Redacted like the event (headers.cookie holds the whole Cookie header unless keepHeadersNames drops it).
            // duidCookie, pvidCookie and sCookie stay: they are CHEQ's own ids, needed to debug RTI.
            console.log(`RTI Request payload: ${rtiHelperService.stringifyRedactedPayload(payload)}`);
        }

        // Call RTI service. A reload that came before RTI knows the tag's session asks RTI again (rtiSessionRetry). When the
        // CAPTCHA came after the interstitial, its reply and the page after the solve go back to the same page within the
        // mark's 60 seconds, so they carry the mark too. Neither is asked again: config.challenge answers a reply whatever
        // RTI says (below), and a visitor who passed the CAPTCHA is let through either way (passedChallenge).
        const rtiResponse = await rtiSessionRetry.callRTI(payload,
            { mark, method: cfRequest.method, path: requestURL.pathname, pageLoad, startedAt: startRTI,
              skipRetry: async () => await isChallengeReply() || await passedChallenge(event, cfRequest) },
            (e) => logInterstitialError(event, e));

        if (isDebugEnabled) {
            console.log(`RTI Response: ${JSON.stringify(rtiResponse)}`);
        }

        if (config.telemetry) {
            await logger.info(`rti_duration: ${Date.now() - startRTI}`);
        }

        // Get action from RTI response and handle accordingly
        const action = rtiHelperService.getAction(rtiResponse);

        if (isDebugEnabled) {
            const actionName = Action[action];
            console.log(`action upon response: ${actionName ? `${actionName} (${action})` : action}`);
        }

        // MONITORING mode: no request gets the interstitial, but a line says when a page load would get it.
        if (interstitialService.on && config.mode === Mode.MONITORING) {
            await logWouldShow(event, cfRequest, requestURL, rtiResponse, pageLoad, pageLoadHeaders, mark);
        }

        // RTI's action as a strategy. When RTI says CHALLENGE and the strategy is CAPTCHA, the CAPTCHA page is not the
        // answer for every request (see "Which request gets a page" in the README): a rule of config.actionOnSuspicious
        // that covers the request decides first, then a page load gets the page, and any other request follows the
        // default of its method there (ALLOW when not set: forwarded with x-cheq-rti-result). A request RTI wants
        // blocked is handled as before, also with blockingStrategy: CAPTCHA.
        // A page load is a GET for a document: Sec-Fetch-Dest decides, else Accept. The prefetch of a page is a page
        // load too: it gets an empty 403 in place of the challenge page (in the CAPTCHA branch below). When a GET has
        // neither Sec-Fetch-Dest nor Accept, it counts as a page load, as before this version. At viewer-request the
        // function gets the headers the client sent, at origin-request those of the request that CloudFront sends to
        // the origin: the example events in AWS docs, "Lambda@Edge event structure", show this. Which viewer headers
        // the origin request carries is set by the origin request policy and the cache key of the cache policy (AWS
        // docs, "Control origin requests with a policy"; legacy cache settings: see the README), so there they must
        // include Sec-Fetch-Dest and Accept (the warning below says so once per cold start).
        // While the interstitial is on, a page load gets the interstitial page instead (see interstitialStrategy).
        const { strategy: actionStrategy, actionOnSuspicious } = rtiHelperService.getStrategyForRequest(action, cfRequest.method, requestURL.pathname, pageLoad, interstitialService.on);

        // Every value as its name and its raw value. Cannot throw: a value with no name (null, undefined, an unknown number)
        // reads as "none" next to the raw value. actionOnSuspicious is set only when it decided (a rule or a method's
        // default, on the CAPTCHA strategy), for a GET or HEAD too. pageLoad is the isPageLoad answer passed to
        // getStrategyForRequest.
        if (isDebugEnabled && action !== Action.ALLOW) {
            console.log(`action strategy: ${ActionStrategy[actionStrategy ?? -1] ?? "none"} (${actionStrategy}), actionOnSuspicious: ${Action[actionOnSuspicious ?? -1] ?? "none"} (${actionOnSuspicious}), method: ${cfRequest.method}, pageLoad: ${pageLoad}`);
        }

        // The reply to a challenge page is a new request with a new verdict. Whatever that verdict (ALLOW, CAPTCHA) and
        // whatever session the visitor has, config.challenge answers it (the Turnstile example verifies the token and
        // redirects to original_url). Forwarded instead, the origin would get the form fields in place of the visitor's query string.
        // Checked before the session waiver (two tabs, Back, refresh). Only for ALLOW or CAPTCHA (isChallengeReplyAllowed):
        // any other strategy (blocks, 404s, redirects) is enforced as usual.
        // A CAPTCHA can come after the interstitial, so INTERSTITIAL counts too.
        if (rtiHelperService.isChallengeReplyAllowed(actionStrategy) && await isChallengeReply()) {
            if (isDebugEnabled) {
                console.log("challenge reply, passing it to challenge");
            }
            return await answerChallengeReply(event, cfRequest, rtiResponse, (headers) => setHeaders(headers, rtiResponse));
        }

        // Once per cold start: an origin-request GET that RTI wants challenged, with neither Sec-Fetch-Dest nor Accept,
        // counted as a page load above. The origin request policy is the place to fix it. Only while the CAPTCHA is on
        // (config.challenge is set), and not for a prefetch: without a challenge the GET is forwarded, and a prefetch
        // gets an empty 403 below, so "gets the challenge page" would not be true.
        // The interstitial page gets the same warning.
        // A reply to the challenge page does not count: it returned above, whatever isPageLoad said.
        const pageInPlay = actionStrategy === ActionStrategy.INTERSTITIAL ? "interstitial"
            : actionStrategy === ActionStrategy.CAPTCHA && config.challenge ? "challenge page" : undefined;
        if (!pageLoadHeadersWarned && pageInPlay && requestType === RequestType.ORIGIN_REQUEST
            && cfRequest.method.toUpperCase() === 'GET' && action === Action.CHALLENGE
            && !rtiHelperService.hasPageLoadHeaders(pageLoadHeaders)
            && !rtiHelperService.isPrefetch(pageLoadHeaders)) {
            pageLoadHeadersWarned = true;
            console.warn(`[config] a GET that RTI wants challenged has no Sec-Fetch-Dest and no Accept header, so it is handled as a page load and gets the ${pageInPlay}. At origin-request the origin request policy must forward both headers (see "Which request gets a page" in the README)`);
        }

        // The reload line for ALLOW, BLOCK or REDIRECT. For CHALLENGE it is sent in interstitialStrategy.
        const reloadOutcome = RELOAD_OUTCOMES[action];
        if (reloadOutcome !== undefined) {
            await sendReloadLine(event, reloadOutcome, mark, pageLoad, pageLoadHeaders, rtiResponse);
        }

        // If action is not allow, return the corresponding response to client based on action strategy
        if (action !== Action.ALLOW) {
            const answered = actionStrategy === ActionStrategy.INTERSTITIAL
                ? await interstitialStrategy(event, cfRequest, requestURL, rtiResponse, pageLoad, pageLoadHeaders, mark, keptReferer)
                : await carryOutStrategy(actionStrategy, event, cfRequest, rtiResponse, pageLoadHeaders, keptReferer);
            if (answered) {
                return answered.result;
            }
        }

        // The request is sent on (ALLOW, or nothing answered it above): pass headers
        setHeaders(cfRequest.headers, rtiResponse);

        // Known limit, not fixed here: when actionOnSuspicious lets a suspicious request through (a script's fetch of a
        // page, say), the site's answer reaches the browser as the site sent it. This function runs on the request
        // (viewer-request or origin-request) and never sees that answer, so it cannot mark an HTML answer no-store as the
        // Cloudflare Worker does (keepOutOfBrowserCache in integrations/cloudflare/src/index.ts). A browser that keeps the
        // page can show it later for a link click, a redirect or Back without a request, and the CAPTCHA never comes (seen
        // with the Worker in Chromium 131 and Firefox 132 on 2026-11-23). A fix needs a response trigger (viewer-response
        // or origin-response), which this integration does not have: README, "Which request gets a page", Known limits.
        return cfRequest;
    } catch (e) {
        const cfRequestId = getCfRequestId(event);
        console.error(`Error handling request '${cfRequestId}':`, e);
        if (config.logErrors !== false) {
            await logger.error(`Error handling request '${cfRequestId}': ${rtiHelperService.errorMessage(e)}`);
        }

        // The request could not be evaluated (RTI error or timeout, a malformed RTI response, any other error before the
        // decision): a reply is still answered by config.challenge, or the origin would get the form fields. There is no
        // verdict, so it gets a stand-in response and no addRtiResultHeader.
        if (await isChallengeReply()) {
            return await answerChallengeReply(event, cfRequest, await rtiFailureResponse(event));
        }
    }

    return cfRequest;
};

/**
 * Answers the request as the strategy says: block page, 404, redirect or CAPTCHA.
 * `undefined` means no answer: handle sends the request on with the verdict.
 * `keptReferer`: the original Referer kept in "cookie" mode, for the CAPTCHA.
 */
async function carryOutStrategy(strategy: ActionStrategy | null, event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest, rtiResponse: RTIResponse, pageLoadHeaders: PageLoadHeaders, keptReferer: string | undefined): Promise<Answered | undefined> {
    switch (strategy) {
        case ActionStrategy.ACCESS_DENIED:
            return { result: blockPage('403', 'Access Denied', event, rtiResponse) };
        case ActionStrategy.NOT_FOUND:
            return { result: blockPage('404', 'Not Found', event, rtiResponse) };
        case ActionStrategy.REDIRECT:
            return { result: redirectAnswer(event, rtiResponse) };
        case ActionStrategy.CAPTCHA:
            try {
                if (config.challenge) {
                    // A visitor who already solved the challenge (valid _cq_se session) is not challenged
                    // again: forward with the real verdict. Only the CAPTCHA is waived, never a block,
                    // 404 or redirect. If validateChallenge throws, the catch below fails open.
                    if (await isValidChallenge(cfRequest, config.debug)) {
                        if (config.debug) {
                            console.log("valid challenge session, waiving CAPTCHA");
                        }
                        return undefined;
                    }
                    // This branch gets a GET page load, a request that a rule or a method's default of
                    // actionOnSuspicious sends to the CAPTCHA, and a GET or HEAD that RTI wants blocked with
                    // blockingStrategy: CAPTCHA (see "Which request gets a page" in the README).
                    // Also after the interstitial, when its decision is CHALLENGE.
                    // A prefetch (Sec-Purpose or Purpose contains prefetch) gets an empty 403 in place of the
                    // challenge page: MDN's "Speculation Rules API" says a page answered with a status outside
                    // 200 to 299 is not prefetched or prerendered, so the browser does not keep this page.
                    // Nobody ran this in a browser here. The owner's decision of 2026-11-23.
                    // Known limit, not fixed on purpose (the owner's decision of 2026-11-23): a page that a
                    // site names in <link rel="prefetch"> is asked for with Sec-Fetch-Dest: empty. Where that
                    // header reaches this function, it is not a page load and, as shipped, does not get here:
                    // it is forwarded with the verdict (the JSDoc of RTIStatelessUtils.isPrefetch; README,
                    // "Known limits", which also says what happens at origin-request without that header).
                    if (rtiHelperService.isPrefetch(pageLoadHeaders)) {
                        if (config.debug) {
                            console.log("prefetch: an empty 403 in place of the challenge page");
                        }
                        return { result: prefetchForbidden(event, rtiResponse) };
                    }
                    // On a request with no body (GET, HEAD), the request is challenged in place (forward to the original requested page).
                    // On a request with a body (POST, PUT, PATCH, DELETE, OPTIONS), the visitor is redirected to the page they came from (the Referer, same site only) or to the site's home page if there is no usable Referer.
                    // The body is not kept (this is why we redirect to the Referer): the visitor can resubmit it after solving the challenge.
                    const afterChallengeRequest = rtiHelperService.isBodylessMethod(cfRequest.method) ? cfRequest : refererAfterChallengeRequest(cfRequest);
                    // "cookie" mode: put the kept original Referer on the request for this call only, so the
                    // CAPTCHA page can carry it. It comes off again below, so the origin does not get it.
                    const refererForCall = keptReferer !== undefined && afterChallengeRequest === cfRequest;
                    if (refererForCall) {
                        cfRequest.headers[ORIGINAL_REFERER_HEADER] = [{ key: ORIGINAL_REFERER_HEADER, value: keptReferer }];
                    }
                    try {
                        // Awaited here, so a rejection is caught below.
                        const result = await config.challenge(afterChallengeRequest, rtiResponse, (headers) => setHeaders(headers, rtiResponse));
                        if (refererForCall && isRequestToForward(result)) {
                            delete result.headers[ORIGINAL_REFERER_HEADER];
                        }
                        return { result };
                    } finally {
                        if (refererForCall) {
                            delete cfRequest.headers[ORIGINAL_REFERER_HEADER];
                        }
                    }
                }
                return undefined;
            } catch (e) {
                await logChallengeError(event, e);
                return { result: cfRequest };
            }
        default:
            return undefined;
    }
}

// True when config.challenge returned a request to send on, not a response.
function isRequestToForward(result: CloudFrontRequestResult): result is CloudFrontRequest {
    return typeof result === 'object' && result !== null && 'uri' in result && typeof result.headers === 'object' && result.headers !== null;
}

/**
 * A page load that RTI wants challenged while the interstitial is on. InterstitialService.decide picks one of:
 * - forward: send the request on with the verdict.
 * - show: the interstitial page (a prefetch gets an empty 403 instead).
 * - act: do onSecondVerdict or onSessionNotFound. CHALLENGE here means the CAPTCHA.
 * An error is logged, and the request is sent on with the verdict.
 */
async function interstitialStrategy(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest, requestURL: URL, rtiResponse: RTIResponse, pageLoad: boolean, pageLoadHeaders: PageLoadHeaders, mark: ValidMark | undefined, keptReferer: string | undefined): Promise<Answered | undefined> {
    try {
        const outcome = interstitialService.decide(interstitialFacts(rtiResponse, pageLoad, mark));
        switch (outcome.kind) {
            case "forward":
                if (config.debug) {
                    console.log(`interstitial: forward, ${outcome.reason}`);
                }
                return undefined;
            case "act": {
                // second-verdict:<Action> (RTI has the tag's session) or no-session:<Action>.
                await sendReloadLine(event, `${outcome.reason}:${Action[outcome.action]}`, mark, pageLoad, pageLoadHeaders, rtiResponse);
                const strategy = outcome.action === Action.CHALLENGE ? ActionStrategy.CAPTCHA : rtiHelperService.getActionStrategy(outcome.action);
                return await carryOutStrategy(strategy, event, cfRequest, rtiResponse, pageLoadHeaders, keptReferer);
            }
            case "show": {
                // A prefetch gets an empty 403, with no mark and no log line.
                if (rtiHelperService.isPrefetch(pageLoadHeaders)) {
                    if (config.debug) {
                        console.log("prefetch: an empty 403 in place of the interstitial");
                    }
                    return { result: prefetchForbidden(event, rtiResponse) };
                }
                // The original Referer for the page to carry: from the request, else the one kept in "cookie" mode.
                const carriedReferer = cfRequest.headers[ORIGINAL_REFERER_HEADER]?.[0]?.value ?? keptReferer;
                const page = await interstitialService.page(interstitialRequest(cfRequest, requestURL, pageLoad), rtiResponse.ids.rayId, carriedReferer);
                const result: CloudFrontResultResponse = {
                    status: String(page.status),
                    headers: responseHeaders.fromPlain(page.headers),
                    body: page.body,
                };
                // An error in the log line must not lose the page.
                try {
                    await sendOutcomeLine(shownLine("shown", rtiResponse, event));
                } catch (e) {
                    await logInterstitialError(event, e);
                }
                return { result };
            }
        }
    } catch (e) {
        await logInterstitialError(event, e);
        return undefined;
    }
}

// MONITORING mode: nobody gets the page. Logs "would-show" when this page load would get it in BLOCKING mode.
async function logWouldShow(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest, requestURL: URL, rtiResponse: RTIResponse, pageLoad: boolean, pageLoadHeaders: PageLoadHeaders, mark: ValidMark | undefined): Promise<void> {
    try {
        const enforced = rtiHelperService.getEnforcedAction(rtiResponse);
        if (enforced === Action.CHALLENGE
            && rtiHelperService.getStrategyForRequest(enforced, cfRequest.method, requestURL.pathname, pageLoad, interstitialService.on).strategy === ActionStrategy.INTERSTITIAL
            && interstitialService.decide(interstitialFacts(rtiResponse, pageLoad, mark)).kind === "show"
            && !rtiHelperService.isPrefetch(pageLoadHeaders)) {
            await sendOutcomeLine(shownLine("would-show", rtiResponse, event));
        }
    } catch (e) {
        await logInterstitialError(event, e);
    }
}

// What InterstitialService.decide needs to know about the request.
function interstitialFacts(rtiResponse: RTIResponse, pageLoad: boolean, mark: ValidMark | undefined): InterstitialFacts {
    return {
        // Good bots (Google, Bing) are not checked here: RTI should give them a benign verdict. If it does not, fix
        // that in the policy screen of the CHEQ console.
        pageLoad,
        sessionFound: rtiResponse.metadata?.sessionFound ?? null,
        validMark: mark !== undefined,
    };
}

/**
 * The request's valid mark (_cq_it), or `undefined`. In "header" mode it also puts the mark's original Referer on
 * the request as x-cheq-original-referer, for RTI and the origin. An error is logged and counts as no mark.
 */
async function readMark(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest, requestURL: URL, pageLoad: boolean): Promise<ValidMark | undefined> {
    try {
        const mark = await interstitialService.readMark(interstitialRequest(cfRequest, requestURL, pageLoad));
        if (mark?.referer !== undefined && interstitialService.settings!.originalRefererVia === "header" && !cfRequest.headers[ORIGINAL_REFERER_HEADER]) {
            cfRequest.headers[ORIGINAL_REFERER_HEADER] = [{ key: ORIGINAL_REFERER_HEADER, value: mark.referer }];
        }
        return mark;
    } catch (e) {
        await logInterstitialError(event, e);
        return undefined;
    }
}

// The reload line is only for BLOCKING mode, a page load, a mark for this page, and not a prefetch.
function shouldSendReloadLine(mark: ValidMark, pageLoad: boolean, pageLoadHeaders: PageLoadHeaders): boolean {
    return config.mode === Mode.BLOCKING && pageLoad && mark.forThisPage && !rtiHelperService.isPrefetch(pageLoadHeaders);
}

// Sends the reload line if the request gets one. An error here is logged and changes nothing else.
async function sendReloadLine(event: CloudFrontRequestEvent, outcome: string, mark: ValidMark | undefined, pageLoad: boolean, pageLoadHeaders: PageLoadHeaders, rtiResponse: RTIResponse): Promise<void> {
    try {
        if (mark !== undefined && shouldSendReloadLine(mark, pageLoad, pageLoadHeaders)) {
            await sendOutcomeLine(reloadLine(outcome, mark, rtiResponse, event));
        }
    } catch (e) {
        await logInterstitialError(event, e);
    }
}

// The reload line for `outcome`. The first ray id comes from the mark, so it can be joined to the shown line.
function reloadLine(outcome: string, mark: ValidMark, rtiResponse: RTIResponse, event: CloudFrontRequestEvent): string {
    return `interstitial: ${outcome}, firstRayId=${mark.firstRayId}, rayId=${rtiResponse.ids.rayId}, verdict=${rtiResponse.decision.verdict}, reasons=${reasons(rtiResponse)}, sessionFound=${rtiResponse.metadata?.sessionFound ?? null}, request=${getCfRequestId(event)}`;
}

// The request as InterstitialService needs it.
function interstitialRequest(cfRequest: CloudFrontRequest, requestURL: URL, pageLoad: boolean): InterstitialRequest {
    return {
        url: requestURL.href,
        // Several Cookie headers are joined with "; ", as for RTI's payload.
        cookie: cfRequest.headers["cookie"]?.map((kv) => kv.value).join('; ') ?? "",
        referer: cfRequest.headers["referer"]?.[0]?.value ?? null,
        bindingKey: markSigning.bindingKey(interstitialService.settings!.binding, cfRequest),
        pageLoad,
    };
}

// The line for a page load that gets the interstitial ("shown"), or would get it in MONITORING mode ("would-show").
function shownLine(kind: "shown" | "would-show", rtiResponse: RTIResponse, event: CloudFrontRequestEvent): string {
    return `interstitial: ${kind}, rayId=${rtiResponse.ids.rayId}, verdict=${rtiResponse.decision.verdict}, reasons=${reasons(rtiResponse)}, request=${getCfRequestId(event)}`;
}

// RTI's reason codes for an outcome line, joined with ",". "" when RTI gives none.
function reasons(rtiResponse: RTIResponse): string {
    return rtiResponse.cheqDetection?.reasons?.join(",") ?? "";
}

// Sends one interstitial log line: to the RTI logger (unless logOutcomes is false), and to the console in debug
// mode. We wait for the logger, because a Lambda cannot log after it answered.
async function sendOutcomeLine(line: string): Promise<void> {
    if (config.debug) {
        console.log(line);
    }
    if (interstitialService.settings!.logOutcomes) {
        await logger.info(line);
    }
}

// Logs an error of the interstitial's code for the request, like logChallengeError.
async function logInterstitialError(event: CloudFrontRequestEvent, e: unknown) {
    const cfRequestId = getCfRequestId(event);
    console.error(`Interstitial error handling request '${cfRequestId}':`, e);
    if (config.logErrors !== false) {
        await logger.error(`Interstitial error handling request '${cfRequestId}': ${rtiHelperService.errorMessage(e)}`);
    }
}

// A reply goes to config.challenge in BLOCKING mode only: MONITORING never changes a response. config.isChallengeResponse
// is customer code: only a synchronous `true` counts (an async detector's Promise is no reply), and if it throws, the
// request is handled as no reply and the error is logged. It must never throw out of here: this also runs in the outer
// catch, where a throw would fail the whole request.
async function shouldAnswerChallengeReply(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest): Promise<boolean> {
    if (config.mode !== Mode.BLOCKING || !config.challenge || !config.isChallengeResponse) {
        return false;
    }
    try {
        return config.isChallengeResponse(cfRequest) === true;
    } catch (e) {
        const cfRequestId = getCfRequestId(event);
        console.error(`Challenge reply check error handling request '${cfRequestId}':`, e);
        if (config.logErrors !== false) {
            await logger.error(`Challenge reply check error handling request '${cfRequestId}': ${rtiHelperService.errorMessage(e)}`);
        }
        return false;
    }
}

// Passes a challenge reply to config.challenge. If it throws, the request is forwarded (fail open): the origin gets the
// reply as it is, the token and form fields in place of the visitor's query string. The Turnstile example never throws
// here (it answers its own errors like a siteverify outage), so this is the last resort for a custom challenge.
async function answerChallengeReply(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest, rtiResponse: RTIResponse, addRtiResultHeader?: (headers: CloudFrontHeaders) => void): Promise<CloudFrontRequestResult> {
    try {
        return await config.challenge!(cfRequest, rtiResponse, addRtiResultHeader);
    } catch (e) {
        await logChallengeError(event, e);
        return cfRequest;
    }
}

// Stands in for the RTI response when the request could not be evaluated (see the outer catch in handle), so a
// challenge reply can still be answered. It is NOT an RTI answer: there is no verdict, classification or other data,
// only ids, and the cast hides that from the type.
// - ids.rayId is the CloudFront request id, not an RTI ray id. challenge needs a non-empty, unique id: the Turnstile
//   example signs the session with it and stores it in the _cq_se cookie (validateChallenge rejects an empty one, so ''
//   would issue a session that never works). It is never compared with RTI. Never request_id from the query: the client
//   controls that, and it would end up in the Set-Cookie header.
// - A CloudFront request id that is not a plain id (cookie separators, spaces: our own on_error_request_id fallback),
//   empty, too long or not unique (the constant unknown_request_id) is replaced by a random one, and logged with both
//   values so it can be traced. CloudFront does not document the id's characters, so this is checked, not assumed.
// - ids.customParam2 is the real CloudFront request id, as customId2 is in the RTI payload of the normal flow.
async function rtiFailureResponse(event: CloudFrontRequestEvent): Promise<RTIResponse> {
    const cfRequestId = getCfRequestId(event);
    let rayId = cfRequestId;
    if (!/^[A-Za-z0-9_=.-]{1,200}$/.test(cfRequestId) || cfRequestId === "unknown_request_id") {
        rayId = `cf-fallback-${randomUUID()}`;
        const message = `RTI failed and the CloudFront request id ${JSON.stringify(cfRequestId)} is not usable as the stand-in rayId, using ${rayId}`;
        console.warn(`[challenge] ${message}`);
        if (config.logErrors !== false) {
            await logger.error(message);
        }
    }
    const ids: Ids = {
        rayId,
        pageViewId: null, duid: null, uniqueVisitId: null,
        customParam1: null, customParam2: cfRequestId, customParam3: null, customParam4: null,
    };
    return { ids } as RTIResponse;
}

async function logChallengeError(event: CloudFrontRequestEvent, e: unknown) {
    const cfRequestId = getCfRequestId(event);
    console.error(`Challenge error handling request '${cfRequestId}':`, e);
    if (config.logErrors !== false) {
        await logger.error(`Challenge error handling request '${cfRequestId}': ${rtiHelperService.errorMessage(e)}`);
    }
}

async function isValidChallenge(cfRequest : CloudFrontRequest, isDebugEnabled: boolean | undefined): Promise<boolean> {
    const validChallenge = await config.validateChallenge?.(cfRequest, isDebugEnabled) ?? false;
    return validChallenge;
}

// For the retry (rtiSessionRetry): true when the visitor already passed the CAPTCHA (validateChallenge) and the
// interstitial's settings let such a visitor through whatever RTI says about the tag's session, so asking RTI again
// cannot change what they get. validateChallenge is asked only then. An error is logged and counts as false: the retry
// then runs as before.
async function passedChallenge(event: CloudFrontRequestEvent, cfRequest: CloudFrontRequest): Promise<boolean> {
    if (!config.challenge || !interstitialService.forwardsSessionHolders()) {
        return false;
    }
    try {
        return await isValidChallenge(cfRequest, config.debug);
    } catch (e) {
        await logInterstitialError(event, e);
        return false;
    }
}

function getRequestUrl(cfRequest : CloudFrontRequest): URL {
    const host = (cfRequest.headers["host"]?.map((kv) => kv.value) || "").join(', ');

    let url = `https://${host}${cfRequest.uri}`;

    if (cfRequest.querystring) {
        url += `?${cfRequest.querystring}`;
    }

    return new URL(url);
}

function setHeaders(headers: CloudFrontHeaders, rtiResponse: RTIResponse) {
    // Add RTI result header to the request that will be sent to the origin. 
    // This can be used by the origin for debugging, logging, or making decisions based on the RTI result.
    // On the request to the origin it is only visible in the browser if the origin echoes it back. It is also passed to
    // config.challenge as addRtiResultHeader: the Turnstile example adds it to the 302 after a solved challenge, which the browser does see.

    headers["x-cheq-rti-result"] = [{ key: 'x-cheq-rti-result', value: rtiHelperService.buildRtiResultHeader(rtiResponse) }];
}

function getHeaders(keepHeadersNames: string[], headers: CloudFrontHeaders): RequestHeaders {
    const result: RequestHeaders = {};
    const headerKeys = keepHeadersNames && keepHeadersNames.length > 0 ? keepHeadersNames : Object.keys(headers);
    
    for (const headerName of headerKeys) {
        const headerValues = headers[headerName];
        if (headerValues) {
            // Repeated values are joined with ", ", except Cookie: a client (e.g. over HTTP/2) can split its cookies over
            // several Cookie headers, and ", " would glue the last cookie of one to the first of the next ("a=1, b=2"
            // reads as cookie a with the value "1, b=2"). Cookies are separated by "; ", as in the handler's own parsing.
            const separator = headerName.toLowerCase() === 'cookie' ? '; ' : ', ';
            result[headerName] = headerValues.map((kv) => kv.value).join(separator);
        }
    }
    
    return result;
}

/**
 * The request the visitor makes after passing the challenge, when a request with a body is challenged (actionOnSuspicious CHALLENGE):
 * a GET for the page the visitor came from (the Referer, same host only), so after solving they are back on the form
 * and can send it again. Without a usable Referer (none, another site, or not a URL), a GET for the site's home page
 * ("/"): an address on another site is never used, so the CAPTCHA can't be turned into an open redirect.
 * The body is not kept, and neither is x-cheq-original-referer: the CAPTCHA page takes that header first, and the form
 * page carries its own Referer (README, "The original Referer"). The real request is not changed: it is still the one
 * checked for a session, and it keeps x-cheq-original-referer.
 */
function refererAfterChallengeRequest(request: CloudFrontRequest): CloudFrontRequest {
    const { body: _body, ...withoutBody } = request;
    const referer = rtiHelperService.sameSiteReferer(request.headers['referer']?.[0]?.value, request.headers['host']?.[0]?.value);
    // A new headers object for the GET: the spread above copies only a reference to the request's headers object.
    // Deleting x-cheq-original-referer from that object would take it off the real request too, which is forwarded
    // when config.challenge throws.
    const headers = { ...request.headers };
    delete headers[ORIGINAL_REFERER_HEADER];
    return { ...withoutBody, method: 'GET', uri: referer?.path ?? '/', querystring: referer?.query ?? '', headers };
}

// After a solved CAPTCHA: where the visitor came from before it, as x-cheq-original-referer for RTI and the origin.
// An error only means no header: the request goes on.
function restoreOriginalReferer(request: CloudFrontRequest): void {
    if (!config.originalReferer) {
        return;
    }
    try {
        const referer = config.originalReferer(request);
        if (referer) {
            request.headers[ORIGINAL_REFERER_HEADER] = [{ key: ORIGINAL_REFERER_HEADER, value: referer }];
        }
    } catch (e) {
        console.error(`[challenge] originalReferer failed, forwarding without ${ORIGINAL_REFERER_HEADER}: ${rtiHelperService.errorMessage(e)}`);
    }
}

// Our redirect: a 302 to config.redirectLocation, with the request ids, never cached.
function redirectAnswer(event: CloudFrontRequestEvent, rtiResponse: RTIResponse): CloudFrontResultResponse {
    return {
        status: '302',
        headers: {
            'x-cheq-cdn-request-id': [{ key: 'x-cheq-cdn-request-id', value: getCfRequestId(event) }],
            'x-cheq-id': [{ key: 'x-cheq-id', value: rtiResponse.ids.rayId }],
            'x-cheq-page-view-id': [{ key: 'x-cheq-page-view-id', value: rtiResponse.ids.pageViewId ?? '' }],
            location: [{ key: 'location', value: config.redirectLocation || "https://www.cheq.ai/" }],
            ...responseHeaders.noStore(),
        },
    };
}

// The answer to a prefetch in place of the challenge page or the interstitial: a 403 with no body, and the
// headers of our redirect without Location (the request ids, and no caching).
function prefetchForbidden(event: CloudFrontRequestEvent, rtiResponse: RTIResponse): CloudFrontResultResponse {
    return {
        status: '403',
        headers: {
            'x-cheq-cdn-request-id': [{ key: 'x-cheq-cdn-request-id', value: getCfRequestId(event) }],
            'x-cheq-id': [{ key: 'x-cheq-id', value: rtiResponse.ids.rayId }],
            'x-cheq-page-view-id': [{ key: 'x-cheq-page-view-id', value: rtiResponse.ids.pageViewId ?? '' }],
            ...responseHeaders.noStore(),
        },
    };
}

// Our own 403 or 404 page for a blocked request.
function blockPage(status: '403' | '404', title: string, event: CloudFrontRequestEvent, rtiResponse: RTIResponse): CloudFrontResultResponse {
    return {
        status,
        headers: responseHeaders.html(),
        body: generateDefaultBlockPage(status, title, rtiResponse.ids, getCfRequestId(event)),
    };
}

function getCfRequestId(event: CloudFrontRequestEvent): string {
    try {
        // This id is represented by CloudFront as x-amz-cf-id header in the request and can  be used for tracking\debugging.
        const cfRequestId = event.Records?.[0]?.cf?.config?.requestId ?? "unknown_request_id";
        return cfRequestId;
    } catch (e) {
        const err: Error = e as Error;
        return `on_error_request_id (${err.message})`;
    }
}
