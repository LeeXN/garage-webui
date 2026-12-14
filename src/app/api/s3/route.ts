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
    GetObjectTaggingCommand,
    PutObjectTaggingCommand,
    DeleteObjectTaggingCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
    acquireScanSlot,
    computeCursorScopeHash,
    getAuthTimeoutMs,
    getCursorTtlMs,
    getTrustedClusterId,
    resolveIndexScope,
    resolvePhysicalBucketId,
    resolveTrustedS3Endpoint,
    SearchAuthError,
    signDownloadRef,
    signSearchCursor,
    verifyAdminToken,
    verifyDownloadRef,
    verifyS3ReadAccess,
    verifySearchCursorAuto,
    type IndexCursorPayload,
    type ScanCursorPayload,
} from "@/lib/search-auth";
import { clampPageSize, foldName, scanBucketObjects } from "@/lib/s3-search";
import {
    getIndexStatusForScope,
    isIndexQueryable,
    isSearchIndexEnabled,
    markIndexDirtyForScope,
    searchIndexedObjectsAsync,
} from "@/lib/search-index";
import { mergeS3WebUploadCorsRules } from "@/lib/garage-v23";
import { enrichS3BucketStats } from "@/lib/garage-v25";
import { normalizeObjectTagsInput } from "@/lib/garage-v30";
import { createDownloadTicket } from "@/lib/download-ticket";

function isNotImplementedS3Error(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const err = error as {
        name?: string;
        Code?: string;
        $metadata?: { httpStatusCode?: number };
    };
    return (
        err.$metadata?.httpStatusCode === 501 ||
        err.name === "NotImplemented" ||
        err.Code === "NotImplemented"
    );
}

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
            maxAttempts: 2,
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
        });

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
                        await client.send(new ListBucketsCommand({}));
                        const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                        const keyRes = await fetch(`${garageEndpoint}/v2/GetKeyInfo?id=${encodeURIComponent(config.accessKeyId)}`, {
                            headers: { "Authorization": `Bearer ${adminTokenForKey}` },
                            redirect: "manual",
                            signal: AbortSignal.timeout(getAuthTimeoutMs()),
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
                const bucketsData = await client.send(listBucketsCmd, {
                    abortSignal: req.signal,
                });
                const buckets = bucketsData.Buckets?.map(b => ({
                    id: b.Name,
                    globalAlias: b.Name,
                    name: b.Name,
                    creationDate: b.CreationDate,
                    // Keep null when stats are not yet fetched/available so UI renders "—" instead of misleading 0
                    objects: null as number | null,
                    bytes: null as number | null,
                    quotas: null as { maxSize: number | null; maxObjects: number | null } | null,
                })) || [];

                const adminTokenForList = process.env.GARAGE_ADMIN_TOKEN;
                if (adminTokenForList && buckets.length > 0) {
                    try {
                        const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                        const budgetMs = Math.max(
                            500,
                            Number(process.env.S3_LIST_ENRICH_TIMEOUT_MS || getAuthTimeoutMs())
                        );
                        const names = buckets
                            .map((b) => b.name)
                            .filter((n): n is string => typeof n === "string" && n.length > 0);
                        const { statsByName } = await enrichS3BucketStats({
                            bucketNames: names,
                            accessKeyId: config.accessKeyId,
                            internalEndpoint,
                            primaryS3Endpoint: process.env.S3_API_ENDPOINT || "http://localhost:3900",
                            adminBaseUrl: garageEndpoint,
                            adminToken: adminTokenForList,
                            budgetMs,
                            signal: req.signal,
                        });
                        for (const b of buckets) {
                            const stats = b.name ? statsByName[b.name] : undefined;
                            if (stats) {
                                b.objects = stats.objects;
                                b.bytes = stats.bytes;
                                b.quotas = stats.quotas;
                            }
                        }
                    } catch (e) {
                        console.warn("Failed to enrich bucket list with admin stats:", sanitizeErrorMessage(e));
                    }
                }

                result = buckets;
                break;
            }

            case "enrichBucketStats": {
                const requestedNames = Array.isArray(params?.bucketNames)
                    ? params.bucketNames
                          .filter((n: unknown): n is string => typeof n === "string" && n.length > 0)
                          .slice(0, 100)
                    : [];
                if (requestedNames.length === 0) {
                    result = { statsByName: {}, complete: true };
                    break;
                }
                // Verify S3 credentials & restrict enrichment strictly to S3-authorized buckets
                const listBucketsCmd = new ListBucketsCommand({});
                const bucketsData = await client.send(listBucketsCmd, {
                    abortSignal: req.signal,
                });
                const allowedNames = new Set(
                    (bucketsData.Buckets || [])
                        .map((b) => b.Name)
                        .filter((n): n is string => typeof n === "string" && n.length > 0)
                );
                const targetNames = requestedNames.filter((n: string) => allowedNames.has(n));

                const adminTokenForEnrich = process.env.GARAGE_ADMIN_TOKEN;
                if (!adminTokenForEnrich || targetNames.length === 0) {
                    result = { statsByName: {}, complete: targetNames.length === 0 };
                    break;
                }

                const garageEndpoint = (process.env.GARAGE_API_BASE_URL || "http://localhost:3903").replace(/\/+$/, "");
                const budgetMs = Math.max(
                    500,
                    Number(process.env.S3_LIST_ENRICH_TIMEOUT_MS || getAuthTimeoutMs())
                );
                result = await enrichS3BucketStats({
                    bucketNames: targetNames,
                    accessKeyId: config.accessKeyId,
                    internalEndpoint,
                    primaryS3Endpoint: process.env.S3_API_ENDPOINT || "http://localhost:3900",
                    adminBaseUrl: garageEndpoint,
                    adminToken: adminTokenForEnrich,
                    budgetMs,
                    signal: req.signal,
                });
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
                    headers: { "Authorization": `Bearer ${adminToken}` },
                    redirect: "manual",
                    signal: AbortSignal.timeout(getAuthTimeoutMs()),
                });

                if (!infoRes.ok) {
                    const infoResId = await fetch(`${garageEndpoint}/v2/GetBucketInfo?id=${encodeURIComponent(params.bucket)}`, {
                        headers: { "Authorization": `Bearer ${adminToken}` },
                        redirect: "manual",
                        signal: AbortSignal.timeout(getAuthTimeoutMs()),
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

                let credentialsVerified = false;
                try {
                    await client.send(
                        new ListObjectsV2Command({ Bucket: params.bucket, MaxKeys: 1 }),
                        { abortSignal: AbortSignal.timeout(getAuthTimeoutMs()) }
                    );
                    perms.read = true;
                    credentialsVerified = true;
                } catch (e: unknown) {
                    const err = e as { name?: string };
                    if (err?.name === "AccessDenied") {
                        credentialsVerified = true;
                    } else if (err?.name === "InvalidAccessKeyId" || err?.name === "SignatureDoesNotMatch") {
                        result = { read: false, write: false, owner: false };
                        break;
                    }
                }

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

                try {
                    await client.send(new GetBucketCorsCommand({ Bucket: params.bucket }));
                    perms.owner = true;
                } catch (e: unknown) {
                    const err = e as { name?: string };
                    if (err?.name === "NoSuchCORSConfiguration") {
                        perms.owner = true;
                    }
                }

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
                // Always attempt to resolve physical bucketId when Admin API is configured,
                // so BOTH index search AND live scan bind physical bucket identity.
                const resolvedBucket = await resolvePhysicalBucketId(config.accessKeyId, bucket, req.signal);
                const resolvedBucketId = resolvedBucket?.permissions.read ? resolvedBucket.bucketId : undefined;

                const scope =
                    isSearchIndexEnabled() && resolvedBucketId
                        ? { clusterId: getTrustedClusterId(), bucketId: resolvedBucketId }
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
                    bucketId: resolvedBucketId,
                    prefix,
                    foldedQuery,
                });

                let useIndex =
                    requestedMode !== "scan" &&
                    scope !== null &&
                    isIndexQueryable(indexStatus);

                let decodedIndexCursor: IndexCursorPayload | null = null;
                let decodedScanCursor: ScanCursorPayload | null = null;
                // Preserve initial session expiration across pages instead of extending infinitely
                let sessionExpiresAt = Date.now() + getCursorTtlMs();

                if (rawCursor) {
                    const verified = verifySearchCursorAuto(rawCursor, {
                        indexScopeHash,
                        scanScopeHash,
                    });
                    sessionExpiresAt = verified.expiresAt;
                    if (verified.kind === "index") {
                        // Enforce current index enablement and staleness policy on continued cursors
                        if (!scope || !indexStatus.enabled || indexStatus.state === "disabled") {
                            return NextResponse.json(
                                { error: "Search index has been disabled for this bucket; please start a new search", code: "INDEX_DISABLED" },
                                { status: 409, headers: PRIVATE_NO_STORE }
                            );
                        }
                        if (indexStatus.stale || indexStatus.state === "stale") {
                            return NextResponse.json(
                                { error: "Search index is stale; please re-run search using live scan", code: "INDEX_STALE" },
                                { status: 409, headers: PRIVATE_NO_STORE }
                            );
                        }
                        decodedIndexCursor = verified;
                        useIndex = true;
                    } else {
                        decodedScanCursor = verified;
                        useIndex = false;
                    }
                }

                if (useIndex && scope && indexScopeHash) {
                    const idxRes = await searchIndexedObjectsAsync({
                        scope,
                        query,
                        prefix,
                        limit,
                        generation: decodedIndexCursor?.generation || indexStatus.activeGeneration || undefined,
                        lastId: decodedIndexCursor?.lastId || 0,
                        signal: req.signal,
                    });

                    if (idxRes.ok) {
                        const firstPageCursor = signSearchCursor({
                            version: 1,
                            kind: "index",
                            scopeHash: indexScopeHash,
                            generation: idxRes.generation,
                            lastId: 0,
                            expiresAt: sessionExpiresAt,
                        });
                        const nextCursor =
                            !idxRes.complete && idxRes.nextLastId !== null
                                ? signSearchCursor({
                                    version: 1,
                                    kind: "index",
                                    scopeHash: indexScopeHash,
                                    generation: idxRes.generation,
                                    lastId: idxRes.nextLastId,
                                    expiresAt: sessionExpiresAt,
                                })
                                : null;

                        const signedItems = idxRes.items.map((item) => ({
                            ...item,
                            downloadRef: signDownloadRef({
                                bucketId: scope.bucketId,
                                key: item.Key,
                                etag: item.ETag,
                                accessKeyId: config.accessKeyId,
                                expiresAt: sessionExpiresAt,
                            }),
                        }));

                        return NextResponse.json(
                            {
                                mode: "index",
                                items: signedItems,
                                firstPageCursor,
                                nextCursor,
                                complete: idxRes.complete,
                                scannedObjects: idxRes.scannedObjects,
                                index: indexSummary,
                            },
                            { headers: PRIVATE_NO_STORE }
                        );
                    }

                    if (decodedIndexCursor) {
                        return NextResponse.json(
                            { error: "Index generation expired during pagination; please re-run your search" },
                            { status: 409, headers: PRIVATE_NO_STORE }
                        );
                    }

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

                    const firstPageCursor = signSearchCursor({
                        version: 1,
                        kind: "scan",
                        scopeHash: scanScopeHash,
                        scannedObjects: 0,
                        expiresAt: sessionExpiresAt,
                    });

                    const nextCursor = !scanRes.complete
                        ? signSearchCursor({
                            version: 1,
                            kind: "scan",
                            scopeHash: scanScopeHash,
                            pageToken: scanRes.nextPageToken,
                            lastConsumedKey: scanRes.lastConsumedKey,
                            scannedObjects: scanRes.scannedObjects,
                            expiresAt: sessionExpiresAt,
                        })
                        : null;

                    // Bind search-time physical bucketId into Live Scan items too whenever Admin API resolved it
                    const scanItems = resolvedBucketId
                        ? scanRes.items.map((item) => ({
                            ...item,
                            downloadRef: signDownloadRef({
                                bucketId: resolvedBucketId,
                                key: item.Key,
                                etag: item.ETag,
                                accessKeyId: config.accessKeyId,
                                expiresAt: sessionExpiresAt,
                            }),
                        }))
                        : scanRes.items;

                    return NextResponse.json(
                        {
                            mode: "scan",
                            items: scanItems,
                            firstPageCursor,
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
                markIndexDirtyForScope(scope, "admin-refresh", { force: true });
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

                // Require live S3 credential verification AND explicit write permission on the bucket
                if (typeof params.key === "string" && params.key) {
                    await client.send(
                        new HeadObjectCommand({ Bucket: params.bucket, Key: params.key }),
                        { abortSignal: AbortSignal.timeout(getAuthTimeoutMs()) }
                    );
                } else {
                    await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);
                }

                const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                if (!resolved || !resolved.permissions.write) {
                    return NextResponse.json(
                        { error: "Write permission required to notify index update" },
                        { status: 403, headers: PRIVATE_NO_STORE }
                    );
                }

                const scope = { clusterId: getTrustedClusterId(), bucketId: resolved.bucketId };
                const status = getIndexStatusForScope(scope);
                if (status.state !== "disabled") {
                    const writeRes = markIndexDirtyForScope(scope, "webui-upload", { force: false });
                    return NextResponse.json(
                        { marked: true, coalesced: writeRes.coalesced },
                        { headers: PRIVATE_NO_STORE }
                    );
                }
                return NextResponse.json({ marked: false }, { headers: PRIVATE_NO_STORE });
            }

            case "download-ticket": {
                if (!params.bucket || !params.key) {
                    return NextResponse.json({ error: "Bucket and key are required" }, { status: 400, headers: PRIVATE_NO_STORE });
                }

                await verifyS3ReadAccess(client, params.bucket, undefined, req.signal);

                let expectedBucketId: string | undefined;
                let expectedEtag = typeof params.etag === "string" && params.etag ? params.etag : undefined;

                // If downloadRef is supplied (or indexed download), verify search-time physical bucket identity
                if (typeof params.downloadRef === "string" && params.downloadRef) {
                    const ref = verifyDownloadRef(params.downloadRef, {
                        accessKeyId: config.accessKeyId,
                        key: params.key,
                        etag: expectedEtag,
                    });
                    const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                    if (!resolved || resolved.bucketId !== ref.bucketId) {
                        return NextResponse.json(
                            { error: "Bucket alias no longer points to the searched bucket; please re-run search" },
                            { status: 409, headers: PRIVATE_NO_STORE }
                        );
                    }
                    expectedBucketId = ref.bucketId;
                    if (!expectedEtag && ref.etag) {
                        expectedEtag = ref.etag;
                    }
                } else if (params.indexed || process.env.GARAGE_ADMIN_TOKEN) {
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

                // Pre-check object existence and ETag before issuing browser download ticket
                try {
                    const headRes = await client.send(
                        new HeadObjectCommand({
                            Bucket: params.bucket,
                            Key: params.key,
                            IfMatch: expectedEtag,
                        }),
                        { abortSignal: AbortSignal.timeout(getAuthTimeoutMs()) }
                    );
                    if (expectedEtag && headRes.ETag && headRes.ETag !== expectedEtag) {
                        return NextResponse.json(
                            { error: "Object was modified since search; please refresh and retry download" },
                            { status: 412, headers: PRIVATE_NO_STORE }
                        );
                    }
                } catch (headErr: unknown) {
                    const e = headErr as { name?: string; $metadata?: { httpStatusCode?: number } };
                    const status = e?.$metadata?.httpStatusCode;
                    if (status === 404 || e?.name === "NotFound" || e?.name === "NoSuchKey") {
                        return NextResponse.json(
                            { error: "Object no longer exists in bucket" },
                            { status: 404, headers: PRIVATE_NO_STORE }
                        );
                    }
                    if (status === 412 || e?.name === "PreconditionFailed") {
                        return NextResponse.json(
                            { error: "Object was modified since search; please refresh and retry download" },
                            { status: 412, headers: PRIVATE_NO_STORE }
                        );
                    }
                    if (status === 403 || e?.name === "AccessDenied") {
                        return NextResponse.json(
                            { error: "Access denied" },
                            { status: 403, headers: PRIVATE_NO_STORE }
                        );
                    }
                    throw headErr;
                }

                const { ticket, expiresAt } = createDownloadTicket({
                    bucket: params.bucket,
                    key: params.key,
                    etag: expectedEtag,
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

                if (isSearchIndexEnabled()) {
                    try {
                        const resolved = await resolvePhysicalBucketId(config.accessKeyId, params.bucket, req.signal);
                        if (resolved && resolved.permissions.write) {
                            const scope = { clusterId: getTrustedClusterId(), bucketId: resolved.bucketId };
                            const status = getIndexStatusForScope(scope);
                            if (status.state !== "disabled") {
                                markIndexDirtyForScope(scope, "webui-delete", { force: false });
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
                let existingRules: {
                    ID?: string;
                    AllowedHeaders?: string[];
                    AllowedMethods?: string[];
                    AllowedOrigins?: string[];
                    ExposeHeaders?: string[];
                    MaxAgeSeconds?: number;
                }[] = [];
                try {
                    const existing = await client.send(
                        new GetBucketCorsCommand({ Bucket: params.bucket })
                    );
                    if (Array.isArray(existing.CORSRules)) {
                        existingRules = existing.CORSRules;
                    }
                } catch (e: unknown) {
                    const err = e as {
                        name?: string;
                        Code?: string;
                        message?: string;
                        $metadata?: { httpStatusCode?: number };
                    };
                    const isNoSuchBucket =
                        err?.name === "NoSuchBucket" || err?.Code === "NoSuchBucket";
                    const isNoSuchCors =
                        !isNoSuchBucket &&
                        (err?.name === "NoSuchCORSConfiguration" ||
                            err?.Code === "NoSuchCORSConfiguration" ||
                            (typeof err?.message === "string" &&
                                err.message.includes("NoSuchCORSConfiguration")) ||
                            err?.$metadata?.httpStatusCode === 404);
                    if (!isNoSuchCors) {
                        throw e;
                    }
                }

                const mergedRules = mergeS3WebUploadCorsRules(
                    existingRules,
                    Array.isArray(params.origins) ? params.origins : ["*"]
                );
                const corsCmd = new PutBucketCorsCommand({
                    Bucket: params.bucket,
                    CORSConfiguration: {
                        CORSRules: mergedRules,
                    }
                });
                await client.send(corsCmd);
                result = { success: true, rules: mergedRules };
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
                    const err = e as {
                        name?: string;
                        Code?: string;
                        message?: string;
                        $metadata?: { httpStatusCode?: number };
                    };
                    const isNoSuchBucket =
                        err?.name === "NoSuchBucket" || err?.Code === "NoSuchBucket";
                    const isNoSuchCors =
                        !isNoSuchBucket &&
                        (err?.name === "NoSuchCORSConfiguration" ||
                            err?.Code === "NoSuchCORSConfiguration" ||
                            (typeof err?.message === "string" &&
                                err.message.includes("NoSuchCORSConfiguration")) ||
                            err?.$metadata?.httpStatusCode === 404);
                    if (isNoSuchCors) {
                        result = { rules: null };
                    } else {
                        throw e;
                    }
                }
                break;
            }

            case "getObjectTagging": {
                if (typeof params.bucket !== "string" || !params.bucket.trim() || typeof params.key !== "string" || params.key.length === 0) {
                    return NextResponse.json(
                        { error: "Missing bucket or object key" },
                        { status: 400, headers: PRIVATE_NO_STORE }
                    );
                }
                const signal = AbortSignal.any([req.signal, AbortSignal.timeout(getAuthTimeoutMs())]);
                try {
                    const tagRes = await client.send(
                        new GetObjectTaggingCommand({
                            Bucket: params.bucket,
                            Key: params.key,
                        }),
                        { abortSignal: signal }
                    );
                    const tags = (tagRes.TagSet ?? [])
                        .map((t) => ({ Key: t.Key ?? "", Value: t.Value ?? "" }))
                        .filter((t) => t.Key.length > 0);
                    result = { tags };
                } catch (e: unknown) {
                    if (isNotImplementedS3Error(e)) {
                        return NextResponse.json(
                            {
                                error: "Object tagging is not supported by this Garage server (requires Garage v3.0.0+).",
                                code: "NOT_IMPLEMENTED",
                            },
                            { status: 501, headers: PRIVATE_NO_STORE }
                        );
                    }
                    throw e;
                }
                break;
            }

            case "putObjectTagging": {
                if (typeof params.bucket !== "string" || !params.bucket.trim() || typeof params.key !== "string" || params.key.length === 0) {
                    return NextResponse.json(
                        { error: "Missing bucket or object key" },
                        { status: 400, headers: PRIVATE_NO_STORE }
                    );
                }
                const parsed = normalizeObjectTagsInput(params.tags);
                if (!parsed.ok) {
                    return NextResponse.json(
                        { error: parsed.error },
                        { status: 400, headers: PRIVATE_NO_STORE }
                    );
                }
                const signal = AbortSignal.any([req.signal, AbortSignal.timeout(getAuthTimeoutMs())]);
                try {
                    if (parsed.tags.length === 0) {
                        await client.send(
                            new DeleteObjectTaggingCommand({
                                Bucket: params.bucket,
                                Key: params.key,
                            }),
                            { abortSignal: signal }
                        );
                    } else {
                        await client.send(
                            new PutObjectTaggingCommand({
                                Bucket: params.bucket,
                                Key: params.key,
                                Tagging: { TagSet: parsed.tags },
                            }),
                            { abortSignal: signal }
                        );
                    }
                    result = { success: true, tags: parsed.tags };
                } catch (e: unknown) {
                    if (isNotImplementedS3Error(e)) {
                        return NextResponse.json(
                            {
                                error: "Object tagging is not supported by this Garage server (requires Garage v3.0.0+).",
                                code: "NOT_IMPLEMENTED",
                            },
                            { status: 501, headers: PRIVATE_NO_STORE }
                        );
                    }
                    throw e;
                }
                break;
            }

            case "deleteObjectTagging": {
                if (typeof params.bucket !== "string" || !params.bucket.trim() || typeof params.key !== "string" || params.key.length === 0) {
                    return NextResponse.json(
                        { error: "Missing bucket or object key" },
                        { status: 400, headers: PRIVATE_NO_STORE }
                    );
                }
                const signal = AbortSignal.any([req.signal, AbortSignal.timeout(getAuthTimeoutMs())]);
                try {
                    await client.send(
                        new DeleteObjectTaggingCommand({
                            Bucket: params.bucket,
                            Key: params.key,
                        }),
                        { abortSignal: signal }
                    );
                    result = { success: true, tags: [] };
                } catch (e: unknown) {
                    if (isNotImplementedS3Error(e)) {
                        return NextResponse.json(
                            {
                                error: "Object tagging is not supported by this Garage server (requires Garage v3.0.0+).",
                                code: "NOT_IMPLEMENTED",
                            },
                            { status: 501, headers: PRIVATE_NO_STORE }
                        );
                    }
                    throw e;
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
