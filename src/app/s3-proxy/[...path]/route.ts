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

    // Security fix: enforce server-configured S3 endpoint allowlist to prevent SSRF
    if (!isAllowedS3Endpoint(endpoint)) {
        return new NextResponse("Forbidden S3 endpoint", { status: 403 });
    }

    // Reconstruct the path while preserving raw URL encoding from the incoming request path
    const rawPrefix = `/s3-proxy/${encodedEndpoint}/`;
    const rawPathname = req.nextUrl.pathname;
    const s3Path = rawPathname.startsWith(rawPrefix)
        ? rawPathname.slice(rawPrefix.length)
        : path.slice(1).map((seg) => encodeURIComponent(seg)).join('/');
    const searchParams = req.nextUrl.search; // Includes ?

    const cleanEndpoint = endpoint.replace(/\/+$/, '');
    const targetUrl = `${cleanEndpoint}/${s3Path}${searchParams}`;

    // Filter headers
    const headers = new Headers();
    req.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower !== 'host' && lower !== 'connection' && lower !== 'cookie') {
            headers.set(key, value);
        }
    });

    const fetchWithRetry = async (url: string) => {
        try {
            return await fetch(url, {
                method: req.method,
                headers: headers,
                signal: req.signal,
            });
        } catch (e: unknown) {
            const err = e as { cause?: { code?: string }; message?: string };
            if ((err?.cause?.code === 'ECONNREFUSED' || err?.message?.includes('ECONNREFUSED')) &&
                (url.includes('localhost') || url.includes('127.0.0.1'))) {
                const newUrl = url.replace(/localhost|127\.0\.0\.1/, 'host.docker.internal');
                return await fetch(newUrl, {
                    method: req.method,
                    headers: headers,
                    signal: req.signal,
                });
            }
            throw e;
        }
    };

    try {
        const response = await fetchWithRetry(targetUrl);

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
