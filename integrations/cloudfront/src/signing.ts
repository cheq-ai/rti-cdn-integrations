// Signing for the interstitial's mark cookie (_cq_it). The Cloudflare Worker has the same two in its own signing.ts.
import { createHmac } from 'node:crypto';
import { CloudFrontRequest } from 'aws-lambda/common/cloudfront';
import { ClientBinding } from '../../core/models/interstitial.model';
import { sessionBindingKey } from './turnstile-challenge-example';

export class MarkSigning {
    /**
     * HMAC-SHA256 of `message`, keyed with `secret`, as its first 32 hex characters. The Cloudflare Worker makes the
     * same value, so a mark means the same on both CDNs.
     */
    async hmacHex32(secret: string, message: string): Promise<string> {
        return createHmac('sha256', secret).update(message).digest('hex').slice(0, 32);
    }

    /**
     * Which client a mark belongs to: its IP and User-Agent, as `binding` says. Built the way the CAPTCHA binds its
     * session (sessionBindingKey), so both treat an address the same way.
     */
    bindingKey(binding: ClientBinding, request: CloudFrontRequest): string {
        return sessionBindingKey({ sessionBinding: binding }, request);
    }
}
