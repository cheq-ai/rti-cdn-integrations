import { describe, it, expect } from 'vitest';
import type { CloudFrontRequest } from 'aws-lambda';
import { MarkSigning } from './signing';
import { ResponseHeaders } from './response-headers';
import { sessionBindingKey } from './turnstile-challenge-example';

const request = (clientIp: string, userAgent = 'Mozilla/5.0'): CloudFrontRequest => ({
    clientIp,
    method: 'GET',
    uri: '/page',
    querystring: '',
    headers: { 'user-agent': [{ key: 'User-Agent', value: userAgent }] },
});

describe('MarkSigning.hmacHex32', () => {
    it('gives the first 32 hex characters of HMAC-SHA256: the value the Cloudflare Worker\'s signing.spec.ts expects for the same input', async () => {
        // Act
        const signature = await new MarkSigning().hmacHex32('key', 'The quick brown fox jumps over the lazy dog');

        // Assert
        expect(signature).toBe('f7bc83f430538424b13298e6aa6fb143');
    });
});

describe('MarkSigning.bindingKey', () => {
    it.each([
        ['the IP and the User-Agent', { ip: 'exact', userAgent: true }, '["1.2.3.4","Mozilla/5.0"]'],
        ['only the User-Agent with ip "none"', { ip: 'none', userAgent: true }, '["","Mozilla/5.0"]'],
        ['only the IP with userAgent false', { ip: 'exact', userAgent: false }, '["1.2.3.4",""]'],
    ] as const)('binds %s', (_, binding, expected) => {
        // Act & Assert
        expect(new MarkSigning().bindingKey(binding, request('1.2.3.4'))).toBe(expected);
    });

    it('gives the key the CAPTCHA gives for the same binding, so every spelling of an IPv6 address is the same client', () => {
        // Arrange
        const binding = { ip: 'exact', userAgent: true } as const;
        const long = request('2001:0DB8:0:0:0:0:0:1');

        // Act
        const key = new MarkSigning().bindingKey(binding, long);

        // Assert
        expect(key).toBe('["2001:db8::1","Mozilla/5.0"]');
        expect(key).toBe(sessionBindingKey({ sessionBinding: binding }, long));
    });
});

describe('ResponseHeaders.fromPlain', () => {
    it('gives each header in CloudFront\'s shape: the name in lower case as the key of the map, and the name as written next to its value', () => {
        // Act
        const headers = new ResponseHeaders().fromPlain({ 'Content-Type': 'text/html;charset=UTF-8', 'X-Robots-Tag': 'noindex' });

        // Assert
        expect(headers).toEqual({
            'content-type': [{ key: 'Content-Type', value: 'text/html;charset=UTF-8' }],
            'x-robots-tag': [{ key: 'X-Robots-Tag', value: 'noindex' }],
        });
    });

    it('gives no headers for none', () => {
        expect(new ResponseHeaders().fromPlain({})).toEqual({});
    });
});
