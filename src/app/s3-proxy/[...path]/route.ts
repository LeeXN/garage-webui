import { NextRequest, NextResponse } from 'next/server';
import { Buffer } from 'buffer';
import { isAllowedS3Endpoint } from '@/lib/search-auth';

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
    const { path } = await params;

    if (!path || path.length < 2) {
        return new NextResponse("Invalid path", { status: 400 });
    }

    const encodedEndpoint = path[0];
    let endpoint: string;
    try {
        endpoint = Buffer.from(encodedEndpoint, 'base64url').toString('utf-8');
    } catch {
        return new NextResponse("Invalid endpoint encoding", { status: 400 });
    }

    // Security fix: strictly enforce server-configured S3 endpoint allowlist (no implicit host rewrites)
    if (!isAllowedS3Endpoint(endpoint)) {
        return new NextResponse("Forbidden S3 endpoint", { status: 403 });
    }

    const rawPrefix = `/s3-proxy/${encodedEndpoint}/`;
    const rawPathname = req.nextUrl.pathname;
    const s3Path = rawPathname.startsWith(rawPrefix)
        ? rawPathname.slice(rawPrefix.length)
        : path.slice(1).map((seg) => encodeURIComponent(seg)).join('/');
    const searchParams = req.nextUrl.search;

    const cleanEndpoint = endpoint.replace(/\/+$/, '');
    const targetUrl = `${cleanEndpoint}/${s3Path}${searchParams}`;

    const headers = new Headers();
    req.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower !== 'host' && lower !== 'connection' && lower !== 'cookie') {
            headers.set(key, value);
        }
    });

    try {
        // Disable automatic redirects to prevent SSRF via 3xx redirects to internal hosts
        const response = await fetch(targetUrl, {
            method: req.method,
            headers: headers,
            redirect: 'manual',
            signal: req.signal,
        });

        // Do not proxy upstream redirects to untrusted targets
        if (response.status >= 300 && response.status < 400) {
            return new NextResponse("Upstream redirect blocked", { status: 502 });
        }

        const newHeaders = new Headers(response.headers);
        newHeaders.set('Cache-Control', 'private, no-store');
        newHeaders.set('X-Content-Type-Options', 'nosniff');

        return new NextResponse(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: newHeaders
        });
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : 'Unknown error';
        console.error("S3 Proxy error:", msg);
        return new NextResponse("Proxy error", { status: 502 });
    }
}
