import { NextRequest, NextResponse } from "next/server";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { buildContentDisposition, getDownloadTicket } from "@/lib/download-ticket";
import { resolvePhysicalBucketId } from "@/lib/search-auth";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ ticket: string }> }
) {
  const { ticket: ticketId } = await params;
  const ticket = getDownloadTicket(ticketId);

  if (!ticket) {
    return NextResponse.json(
      { error: "Download link is invalid or has expired" },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  // If this download was bound to a physical bucket ID (e.g. from persistent index),
  // re-verify the alias still points to the same physical bucket before streaming bytes.
  if (ticket.expectedBucketId) {
    const resolved = await resolvePhysicalBucketId(
      ticket.accessKeyId,
      ticket.bucket,
      req.signal
    );
    if (!resolved || resolved.bucketId !== ticket.expectedBucketId) {
      return NextResponse.json(
        { error: "Bucket alias no longer resolves to the expected bucket" },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
  }

  const rangeHeader = req.headers.get("range");
  if (rangeHeader && !/^bytes=\d*-\d*(,\s*\d*-\d*)*$/i.test(rangeHeader.trim())) {
    return NextResponse.json(
      { error: "Invalid Range header" },
      { status: 416, headers: NO_STORE_HEADERS }
    );
  }

  const client = new S3Client({
    region: ticket.region,
    endpoint: ticket.endpoint,
    credentials: {
      accessKeyId: ticket.accessKeyId,
      secretAccessKey: ticket.secretAccessKey,
    },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  try {
    const object = await client.send(
      new GetObjectCommand({
        Bucket: ticket.bucket,
        Key: ticket.key,
        IfMatch: ticket.etag || undefined,
        Range: rangeHeader || undefined,
      }),
      { abortSignal: req.signal }
    );

    if (!object.Body) {
      return NextResponse.json(
        { error: "Empty object body" },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const headers = new Headers(NO_STORE_HEADERS);
    headers.set("Content-Type", object.ContentType || "application/octet-stream");
    headers.set("Content-Disposition", buildContentDisposition(ticket.key));
    headers.set("Accept-Ranges", object.AcceptRanges || "bytes");

    if (object.ContentLength !== undefined) {
      headers.set("Content-Length", String(object.ContentLength));
    }
    if (object.ContentRange) {
      headers.set("Content-Range", object.ContentRange);
    }
    if (object.ETag) {
      headers.set("ETag", object.ETag);
    }
    if (object.LastModified) {
      headers.set("Last-Modified", object.LastModified.toUTCString());
    }

    const stream = object.Body.transformToWebStream();
    return new Response(stream, {
      status: object.ContentRange ? 206 : 200,
      headers,
    });
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    if (e?.name === "AbortError") {
      return new NextResponse(null, { status: 499, headers: NO_STORE_HEADERS });
    }
    const status = e?.$metadata?.httpStatusCode;
    if (status === 404 || e?.name === "NoSuchKey" || e?.name === "NotFound") {
      return NextResponse.json(
        { error: "Object not found" },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
    if (status === 403 || e?.name === "AccessDenied") {
      return NextResponse.json(
        { error: "Access denied" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    if (status === 412 || e?.name === "PreconditionFailed") {
      return NextResponse.json(
        { error: "Object was modified since search; please refresh and retry download" },
        { status: 412, headers: NO_STORE_HEADERS }
      );
    }
    if (status === 416 || e?.name === "InvalidRange") {
      return NextResponse.json(
        { error: "Requested range not satisfiable" },
        { status: 416, headers: NO_STORE_HEADERS }
      );
    }

    console.error("Download stream error:", e?.name || "UnknownError");
    return NextResponse.json(
      { error: "Failed to download object" },
      { status: 502, headers: NO_STORE_HEADERS }
    );
  }
}
