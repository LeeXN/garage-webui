import { NextRequest, NextResponse } from 'next/server';
import {
    S3Client,
    ListObjectsV2Command,
    DeleteObjectCommand,
    GetObjectCommand,
    PutObjectCommand,
    PutBucketCorsCommand,
    GetBucketCorsCommand,
    ListBucketsCommand,
    CreateBucketCommand,
    HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
    acquireScanSlot,
    computeCursorScopeHash,
    getCursorTtlMs,
    getTrustedClusterId,
    resolveIndexScope,
    resolvePhysicalBucketId,
    resolveTrustedS3Endpoint,
    SearchAuthError,
    signSearchCursor,
    verifyAdminToken,
    verifyS3ReadAccess,
    verifySearchCursor,
    type IndexCursorPayload,
    type ScanCursorPayload,
} from "@/lib/search-auth";
import { clampPageSize, foldName, scanBucketObjects } from "@/lib/s3-search";
import {
    getIndexStatusForScope,
    isIndexQueryable,
    isSearchIndexEnabled,
    markIndexDirtyForScope,
    searchIndexedObjects,
} from "@/lib/search-index";
import { createDownloadTicket } from "@/lib/download-ticket";

const PRIVATE_NO_STORE = {
    "Cache-Control": "private, no-store",
};

function sanitizeErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return "Internal S3 error";
}

export async function POST(req: NextRequest) {
    try {
        const text = await req.text();
        if (!text) {
            return NextResponse.json({ error: "Empty request body" }, { status: 400, headers: PRIVATE_NO_STORE });
        }
        const body = JSON.parse(text);
        const { action, config, params = {} } = body;

        if (!config || !config.accessKeyId || !config.secretAccessKey) {
            // Never log credentials or full config object
            console.error("Missing S3 configuration for action:", typeof action === "string" ? action : "unknown");
            return NextResponse.json({ error: "Missing S3 configuration" }, { status: 400, headers: PRIVATE_NO_STORE });
        }

        // Enforce trusted server-side S3 endpoint allowlist (prevents SSRF)
        const internalEndpoint = resolveTrustedS3Endpoint(
            process.env.S3_API_ENDPOINT ? undefined : config?.endpoint
        );
        const publicEndpoint = config?.endpoint
            ? resolveTrustedS3Endpoint(config.endpoint)
            : internalEndpoint;

        const s3Region = process.env.S3_API_REGION || config?.region || "garage";

        const client = new S3Client({
            region: s3Region,
            endpoint: internalEndpoint,
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
            },
            forcePathStyle: true,
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
        });

        // Client for generating presigned URLs that the browser will use
        const signingClient = new S3Client({
            region: s3Region,
            endpoint: publicEndpoint,
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
            },
            forcePathStyle: true,
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
        });

        let result: unknown;

        switch (action) {
            case "getKeyPermissions": {
                const adminTokenForKey = process.env.GARAGE_ADMIN_TOKEN;
                if (!adminTokenForKey) {
                    result = { createBucket: false };
                } else {
                    try {
                        // Prove the caller holds a valid secret for this key first
                        await client.send(new ListBucketsCommand({}));
                        const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                        const keyRes = await fetch(`${garageEndpoint}/v2/GetKeyInfo?id=${encodeURIComponent(config.accessKeyId)}`, {
                            headers: { "Authorization": `Bearer ${adminTokenForKey}` }
                        });

                        if (keyRes.ok) {
                            const keyData = await keyRes.json();
                            result = { createBucket: keyData.permissions?.createBucket || false };
                        } else {
                            result = { createBucket: false };
                        }
                    } catch {
                        result = { createBucket: false };
                    }
                }
                break;
            }

            case "listBuckets": {
                const listBucketsCmd = new ListBucketsCommand({});
                const bucketsData = await client.send(listBucketsCmd);
                const buckets = bucketsData.Buckets?.map(b => ({
                    id: b.Name,
                    globalAlias: b.Name,
                    name: b.Name,
                    creationDate: b.CreationDate,
                    objects: 0,
                    bytes: 0,
                    quotas: { maxSize: null, maxObjects: null }
                })) || [];

                const adminTokenForList = process.env.GARAGE_ADMIN_TOKEN;
                if (adminTokenForList) {
                    try {
                        const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                        const adminListRes = await fetch(`${garageEndpoint}/v2/ListBuckets`, {
                            headers: { "Authorization": `Bearer ${adminTokenForList}` }
                        });

                        if (adminListRes.ok) {
                            const adminBuckets = await adminListRes.json();
                            const aliasToId = new Map<string, string>();
                            adminBuckets.forEach((b: { id: string; globalAliases?: string[] }) => {
                                b.globalAliases?.forEach((a: string) => aliasToId.set(a, b.id));
                                aliasToId.set(b.id, b.id);
                            });

                            const chunkSize = 5;
                            for (let i = 0; i < buckets.length; i += chunkSize) {
                                const chunk = buckets.slice(i, i + chunkSize);
                                await Promise.all(chunk.map(async (b) => {
                                    const id = b.name ? aliasToId.get(b.name) : undefined;
                                    if (id) {
                                        try {
                                            const infoRes = await fetch(`${garageEndpoint}/v2/GetBucketInfo?id=${encodeURIComponent(id)}`, {
                                                headers: { "Authorization": `Bearer ${adminTokenForList}` }
                                            });
                                            if (infoRes.ok) {
                                                const info = await infoRes.json();
                                                b.objects = info.objects;
                                                b.bytes = info.bytes;
                                                b.quotas = info.quotas;
                                            }
                                        } catch { /* ignore individual failures */ }
                                    }
                                }));
                            }
                        }
                    } catch (e) {
                        console.warn("Failed to enrich bucket list with admin stats:", sanitizeErrorMessage(e));
                    }
                }

                result = buckets;
                break;
            }

            case "createBucket": {
                if (!params.bucket) throw new Error("Bucket name is required");
                await client.send(new CreateBucketCommand({ Bucket: params.bucket }));
                result = { success: true };
                break;
            }

            case "getBucketInfo": {
                await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);

                const adminToken = process.env.GARAGE_ADMIN_TOKEN;
                if (!adminToken) {
                    throw new Error("Admin token not configured on server");
                }

                const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                const lookupQuery = resolved
                    ? `id=${encodeURIComponent(resolved.bucketId)}`
                    : `globalAlias=${encodeURIComponent(params.bucket)}`;

                const infoRes = await fetch(`${garageEndpoint}/v2/GetBucketInfo?${lookupQuery}`, {
                    headers: { "Authorization": `Bearer ${adminToken}` }
                });

                if (!infoRes.ok) {
                    const infoResId = await fetch(`${garageEndpoint}/v2/GetBucketInfo?id=${encodeURIComponent(params.bucket)}`, {
                        headers: { "Authorization": `Bearer ${adminToken}` }
                    });
                    if (!infoResId.ok) {
                        throw new Error("Failed to fetch bucket info from Garage Admin API");
                    }
                    result = await infoResId.json();
                } else {
                    result = await infoRes.json();
                }
                break;
            }

            case "check-permissions": {
                const perms = {
                    read: false,
                    write: false,
                    owner: false
                };

                // 1. Always verify S3 credentials live with Garage S3 before trusting Admin API lookup!
                let credentialsVerified = false;
                try {
                    await client.send(new ListObjectsV2Command({ Bucket: params.bucket, MaxKeys: 1 }));
                    perms.read = true;
                    credentialsVerified = true;
                } catch (e: unknown) {
                    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
                    // AccessDenied (not InvalidAccessKeyId / SignatureDoesNotMatch) means Garage verified
                    // the signature, e.g., a Write-Only key on this bucket.
                    if (err?.name === "AccessDenied") {
                        credentialsVerified = true;
                    } else if (err?.name === "InvalidAccessKeyId" || err?.name === "SignatureDoesNotMatch") {
                        result = { read: false, write: false, owner: false };
                        break;
                    }
                }

                // 2. Only if S3 credentials were cryptographically accepted by Garage may we read exact flags from Admin API
                if (credentialsVerified && process.env.GARAGE_ADMIN_TOKEN) {
                    const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                    if (resolved) {
                        result = resolved.permissions;
                        break;
                    }
                }

                if (!credentialsVerified) {
                    result = { read: false, write: false, owner: false };
                    break;
                }

                // Fallback S3 checks when Admin Token is not configured
                try {
                    await client.send(new GetBucketCorsCommand({ Bucket: params.bucket }));
                    perms.owner = true;
                } catch (e: unknown) {
                    const err = e as { name?: string };
                    if (err?.name === "NoSuchCORSConfiguration") {
                        perms.owner = true;
                    }
                }

                // Cannot safely dry-run PutObject without Admin API; keep UI usable for verified keys
                perms.write = true;
                result = perms;
                break;
            }

            case "list": {
                const delimiter = params.delimiter === undefined ? "/" : (params.delimiter || undefined);
                const listCmd = new ListObjectsV2Command({
                    Bucket: params.bucket,
                    Prefix: params.prefix,
                    Delimiter: delimiter,
                    MaxKeys: params.maxKeys || 1000,
                    ContinuationToken: params.continuationToken
                });
                const data = await client.send(listCmd);
                result = {
                    Contents: data.Contents?.map(c => ({
                        Key: c.Key,
                        Size: c.Size,
                        LastModified: c.LastModified,
                        ETag: c.ETag
                    })),
                    CommonPrefixes: data.CommonPrefixes?.map(p => ({
                        Prefix: p.Prefix
                    })),
                    NextContinuationToken: data.NextContinuationToken,
                    IsTruncated: data.IsTruncated
                };
                break;
            }

            case "search": {
                const bucket = typeof params.bucket === "string" ? params.bucket : "";
                const prefix = typeof params.prefix === "string" ? params.prefix : "";
                const query = typeof params.query === "string" ? params.query : "";
                const requestedMode: "auto" | "index" | "scan" =
                    params.mode === "index" || params.mode === "scan" ? params.mode : "auto";
                const limit = clampPageSize(params.limit);
                const rawCursor = typeof params.cursor === "string" && params.cursor ? params.cursor : null;

                if (!bucket) {
                    return NextResponse.json({ error: "Bucket is required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }
                if (!query) {
                    return NextResponse.json({ error: "Search query is required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }

                // 1. Live S3 authorization check on EVERY search page
                await verifyS3ReadAccess(client, bucket, prefix || undefined, req.signal);

                const foldedQuery = foldName(query);
                const scope = isSearchIndexEnabled()
                    ? await resolveIndexScope(config.accessKeyId, bucket, req.signal)
                    : null;
                const indexStatus = scope
                    ? getIndexStatusForScope(scope)
                    : {
                        enabled: isSearchIndexEnabled(),
                        state: "disabled" as const,
                        activeGeneration: null,
                        indexedObjects: 0,
                        updatedAt: null,
                        lastError: null,
                        dirty: false,
                        stale: false,
                    };

                const indexSummary = {
                    enabled: indexStatus.enabled,
                    state: indexStatus.state,
                    indexedObjects: indexStatus.indexedObjects,
                    updatedAt: indexStatus.updatedAt,
                    dirty: indexStatus.dirty,
                    stale: indexStatus.stale,
                };

                // Determine whether to attempt SQLite index search
                let useIndex =
                    requestedMode !== "scan" &&
                    scope !== null &&
                    isIndexQueryable(indexStatus);

                let decodedIndexCursor: IndexCursorPayload | null = null;
                let decodedScanCursor: ScanCursorPayload | null = null;

                if (rawCursor) {
                    const indexScopeHash = scope
                        ? computeCursorScopeHash({
                            kind: "index",
                            accessKeyId: config.accessKeyId,
                            bucket,
                            bucketId: scope.bucketId,
                            prefix,
                            foldedQuery,
                        })
                        : null;
                    const scanScopeHash = computeCursorScopeHash({
                        kind: "scan",
                        accessKeyId: config.accessKeyId,
                        bucket,
                        prefix,
                        foldedQuery,
                    });

                    // Verify cursor against its declared mode
                    let verified = false;
                    if (indexScopeHash && requestedMode !== "scan") {
                        try {
                            const p = verifySearchCursor(rawCursor, indexScopeHash, "index");
                            decodedIndexCursor = p as IndexCursorPayload;
                            useIndex = true;
                            verified = true;
                        } catch (e) {
                            if (requestedMode === "index") throw e;
                        }
                    }
                    if (!verified) {
                        const p = verifySearchCursor(rawCursor, scanScopeHash, "scan");
                        decodedScanCursor = p as ScanCursorPayload;
                        useIndex = false;
                    }
                }

                if (useIndex && scope) {
                    const idxRes = searchIndexedObjects({
                        scope,
                        query,
                        prefix,
                        limit,
                        generation: decodedIndexCursor?.generation || indexStatus.activeGeneration || undefined,
                        lastId: decodedIndexCursor?.lastId || 0,
                    });

                    if (idxRes.ok) {
                        const indexScopeHash = computeCursorScopeHash({
                            kind: "index",
                            accessKeyId: config.accessKeyId,
                            bucket,
                            bucketId: scope.bucketId,
                            prefix,
                            foldedQuery,
                        });
                        const nextCursor =
                            !idxRes.complete && idxRes.nextLastId !== null
                                ? signSearchCursor({
                                    version: 1,
                                    kind: "index",
                                    scopeHash: indexScopeHash,
                                    generation: idxRes.generation,
                                    lastId: idxRes.nextLastId,
                                    expiresAt: Date.now() + getCursorTtlMs(),
                                })
                                : null;

                        return NextResponse.json(
                            {
                                mode: "index",
                                items: idxRes.items,
                                nextCursor,
                                complete: idxRes.complete,
                                scannedObjects: idxRes.scannedObjects,
                                index: indexSummary,
                            },
                            { headers: PRIVATE_NO_STORE }
                        );
                    }

                    // If caller was paginating a specific index generation that disappeared, ask to restart
                    if (decodedIndexCursor) {
                        return NextResponse.json(
                            { error: "Index generation expired during pagination; please re-run your search" },
                            { status: 409, headers: PRIVATE_NO_STORE }
                        );
                    }

                    // Otherwise gracefully degrade to live S3 scan
                    console.warn("Search index unreadable, degrading to live scan:", idxRes.reason);
                }

                // Live S3 recursive scan fallback / explicit scan mode
                const releaseSlot = acquireScanSlot(config.accessKeyId);
                try {
                    const scanRes = await scanBucketObjects(client, {
                        bucket,
                        prefix,
                        query,
                        limit,
                        cursor: decodedScanCursor,
                        signal: req.signal,
                    });

                    const scanScopeHash = computeCursorScopeHash({
                        kind: "scan",
                        accessKeyId: config.accessKeyId,
                        bucket,
                        prefix,
                        foldedQuery,
                    });
                    const nextCursor = !scanRes.complete
                        ? signSearchCursor({
                            version: 1,
                            kind: "scan",
                            scopeHash: scanScopeHash,
                            pageToken: scanRes.nextPageToken,
                            lastConsumedKey: scanRes.lastConsumedKey,
                            scannedObjects: scanRes.scannedObjects,
                            expiresAt: Date.now() + getCursorTtlMs(),
                        })
                        : null;

                    return NextResponse.json(
                        {
                            mode: "scan",
                            items: scanRes.items,
                            nextCursor,
                            complete: scanRes.complete,
                            scannedObjects: scanRes.scannedObjects,
                            pagesScanned: scanRes.pagesScanned,
                            index: indexSummary,
                        },
                        { headers: PRIVATE_NO_STORE }
                    );
                } finally {
                    releaseSlot();
                }
            }

            case "search-index-status": {
                if (!params.bucket) {
                    return NextResponse.json({ error: "Bucket is required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }
                // Live S3 read check before disclosing index metadata (e.g. object count)
                await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);

                if (!isSearchIndexEnabled()) {
                    return NextResponse.json(
                        {
                            enabled: false,
                            state: "disabled",
                            indexedObjects: 0,
                            updatedAt: null,
                            dirty: false,
                            stale: false,
                        },
                        { headers: PRIVATE_NO_STORE }
                    );
                }

                const scope = await resolveIndexScope(config.accessKeyId, params.bucket, req.signal);
                if (!scope) {
                    return NextResponse.json(
                        {
                            enabled: true,
                            state: "disabled",
                            indexedObjects: 0,
                            updatedAt: null,
                            dirty: false,
                            stale: false,
                        },
                        { headers: PRIVATE_NO_STORE }
                    );
                }

                const status = getIndexStatusForScope(scope);
                return NextResponse.json(
                    {
                        enabled: status.enabled,
                        state: status.state,
                        indexedObjects: status.indexedObjects,
                        updatedAt: status.updatedAt,
                        dirty: status.dirty,
                        stale: status.stale,
                    },
                    { headers: PRIVATE_NO_STORE }
                );
            }

            case "search-index-refresh": {
                if (!params.bucket) {
                    return NextResponse.json({ error: "Bucket is required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }
                if (!isSearchIndexEnabled()) {
                    return NextResponse.json({ error: "Search index is disabled on this server" }, { status: 400, headers: PRIVATE_NO_STORE });
                }

                // Require a live-verified Garage Admin token (ordinary S3 users cannot trigger rebuilds)
                const isAdmin = await verifyAdminToken(req.headers.get("authorization"), req.signal);
                if (!isAdmin) {
                    return NextResponse.json({ error: "Admin authorization required to refresh search index" }, { status: 403, headers: PRIVATE_NO_STORE });
                }

                await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);
                const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                if (!resolved) {
                    return NextResponse.json({ error: "Could not resolve physical bucket ID" }, { status: 400, headers: PRIVATE_NO_STORE });
                }

                const scope = { clusterId: getTrustedClusterId(), bucketId: resolved.bucketId };
                markIndexDirtyForScope(scope, "admin-refresh");
                const status = getIndexStatusForScope(scope);
                return NextResponse.json(
                    {
                        requested: true,
                        status: {
                            enabled: status.enabled,
                            state: status.state,
                            indexedObjects: status.indexedObjects,
                            updatedAt: status.updatedAt,
                            dirty: status.dirty,
                            stale: status.stale,
                        },
                    },
                    { headers: PRIVATE_NO_STORE }
                );
            }

            case "search-index-mark-dirty": {
                if (!params.bucket) {
                    return NextResponse.json({ error: "Bucket is required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }
                if (!isSearchIndexEnabled()) {
                    return NextResponse.json({ marked: false }, { headers: PRIVATE_NO_STORE });
                }
                // Verify caller actually has access (prefer HeadObject on uploaded key if provided)
                if (typeof params.key === "string" && params.key) {
                    await client.send(
                        new HeadObjectCommand({ Bucket: params.bucket, Key: params.key }),
                        { abortSignal: req.signal }
                    );
                } else {
                    await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);
                }

                const scope = await resolveIndexScope(config.accessKeyId, params.bucket, req.signal);
                if (scope) {
                    const status = getIndexStatusForScope(scope);
                    if (status.state !== "disabled") {
                        markIndexDirtyForScope(scope, "webui-upload");
                        return NextResponse.json({ marked: true }, { headers: PRIVATE_NO_STORE });
                    }
                }
                return NextResponse.json({ marked: false }, { headers: PRIVATE_NO_STORE });
            }

            case "download-ticket": {
                if (!params.bucket || !params.key) {
                    return NextResponse.json({ error: "Bucket and key are required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }
                // Verify caller S3 read access before issuing a download ticket
                await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);

                let expectedBucketId: string | undefined;
                if (params.indexed || process.env.GARAGE_ADMIN_TOKEN) {
                    const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                    if (resolved) {
                        expectedBucketId = resolved.bucketId;
                    } else if (params.indexed) {
                        return NextResponse.json(
                            { error: "Unable to verify physical bucket identity for indexed download" },
                            { status: 409, headers: PRIVATE_NO_STORE }
                        );
                    }
                }

                const { ticket, expiresAt } = createDownloadTicket({
                    bucket: params.bucket,
                    key: params.key,
                    etag: typeof params.etag === "string" && params.etag ? params.etag : undefined,
                    endpoint: internalEndpoint,
                    region: s3Region,
                    accessKeyId: config.accessKeyId,
                    secretAccessKey: config.secretAccessKey,
                    expectedBucketId,
                });

                return NextResponse.json(
                    { url: `/api/s3/download/${ticket}`, expiresAt },
                    { headers: PRIVATE_NO_STORE }
                );
            }

            case "delete": {
                const delCmd = new DeleteObjectCommand({
                    Bucket: params.bucket,
                    Key: params.key
                });
                await client.send(delCmd);

                // Best-effort dirty notification for indexed buckets
                if (isSearchIndexEnabled()) {
                    try {
                        const scope = await resolveIndexScope(config.accessKeyId, params.bucket, req.signal);
                        if (scope) {
                            const status = getIndexStatusForScope(scope);
                            if (status.state !== "disabled") {
                                markIndexDirtyForScope(scope, "webui-delete");
                            }
                        }
                    } catch {
                        // non-fatal
                    }
                }

                result = { success: true };
                break;
            }

            case "presign-get": {
                const getCmd = new GetObjectCommand({
                    Bucket: params.bucket,
                    Key: params.key
                });
                const rawGetUrl = await getSignedUrl(signingClient, getCmd, { expiresIn: 3600 });
                const getUrlObj = new URL(rawGetUrl);
                const encodedEndpoint = Buffer.from(publicEndpoint).toString('base64url');
                const proxyGetUrl = `/s3-proxy/${encodedEndpoint}${getUrlObj.pathname}${getUrlObj.search}`;
                result = { url: proxyGetUrl };
                break;
            }

            case "presign-put": {
                const putCmd = new PutObjectCommand({
                    Bucket: params.bucket,
                    Key: params.key,
                    ContentType: params.contentType
                });
                const rawPutUrl = await getSignedUrl(signingClient, putCmd, { expiresIn: 3600 });
                result = { url: rawPutUrl };
                break;
            }

            case "configure-cors": {
                const corsCmd = new PutBucketCorsCommand({
                    Bucket: params.bucket,
                    CORSConfiguration: {
                        CORSRules: [
                            {
                                AllowedHeaders: ["*"],
                                AllowedMethods: ["GET", "PUT", "POST", "DELETE", "HEAD"],
                                AllowedOrigins: params.origins || ["*"],
                                ExposeHeaders: ["ETag"],
                                MaxAgeSeconds: 3000
                            }
                        ]
                    }
                });
                await client.send(corsCmd);
                result = { success: true };
                break;
            }

            case "get-cors": {
                try {
                    const getCorsCmd = new GetBucketCorsCommand({
                        Bucket: params.bucket
                    });
                    const corsData = await client.send(getCorsCmd);
                    result = { rules: corsData.CORSRules };
                } catch (e: unknown) {
                    const err = e as { name?: string };
                    if (err?.name === 'NoSuchCORSConfiguration') {
                        result = { rules: null };
                    } else {
                        throw e;
                    }
                }
                break;
            }

            default:
                return NextResponse.json({ error: "Invalid action" }, { status: 400, headers: PRIVATE_NO_STORE });
        }

        return NextResponse.json(result, { headers: PRIVATE_NO_STORE });

    } catch (error: unknown) {
        if (error instanceof SearchAuthError) {
            return NextResponse.json(
                { error: error.message, code: error.code },
                { status: error.status, headers: PRIVATE_NO_STORE }
            );
        }
        const err = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
        console.error("S3 Proxy Error:", err?.name || "Error", sanitizeErrorMessage(error));
        const status = err?.$metadata?.httpStatusCode;
        return NextResponse.json(
            { error: sanitizeErrorMessage(error) },
            { status: status && status >= 400 && status < 600 ? status : 500, headers: PRIVATE_NO_STORE }
        );
    }
}
