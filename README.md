# Garage WebUI

A modern, feature-rich Web UI for [Garage S3](https://garagehq.deuxfleurs.fr/), built with Next.js.

## Garage Version Compatibility & Branches

Because Garage evolves its Admin API across minor and major releases, **`main` always tracks the latest supported Garage release**, while each Garage API generation is preserved on a dedicated maintenance branch (`garage-v*`) and release tags (`v<garage-version>-YYYYMMDD`):

| Garage Version | Recommended Branch | Release Tag(s) | Admin API & Feature Notes |
|----------------|--------------------|----------------|---------------------------|
| **v2.5.0 – v2.6.0** *(Latest supported)* | `main` *(maintenance branch `garage-v2.5` created on release)* | *(pending release)* | Garage `v2.6.0` has no Admin API schema changes vs `v2.5.0`; migrates Buckets & Keys pages to server-paginated `/v2/ListBucketsInfo` and `/v2/ListKeysInfo` (inclusive keyset pagination), surfaces `NodeResp.resyncQueueLen` and node `connectionParameters` (region, S3/K2V endpoints, addressing style). Note: Garage `v2.5.0+` restricts S3 BucketLifecycle calls to keys with `owner` permission. Backward-compatible with v2.1–v2.4. |
| **v2.4.0 – v2.4.1** | `garage-v2.4` | `v2.4.1-20261214` | Garage `v2.4.1` has no Admin API changes vs `v2.4.0`; structured layout preview/apply computation statistics (`PreviewClusterLayoutChanges` / `ApplyClusterLayout`), staged role & parameter diff warnings, node `draining` status & `metadataPartition` disk usage, and zero-permission local-alias handling (#1498). |
| **v2.3.x** | `garage-v2.3` | `v2.3.0-20261214` | Admin API CORS & Lifecycle rules (with expiration deletion confirmation), Website routing rules, structured `GetClusterStatistics`, structured `GetNodeStatistics` (block manager & table stats). |
| **v2.1.x – v2.2.x** | `garage-v2.1` | `v2.1.0-20261214` | Garage `v2.2.0` has no Admin API v2 schema changes vs `v2.1.0`; includes recursive object search & optional SQLite FTS5 indexing. |
| **v2.1.0** *(Legacy tag)* | `garage-v2.1` | `v2.1.0-20251211` | Initial Garage `v2.1.0` WebUI release (prior to recursive object search). |
| **v3.0.x** | *(Tracked via Issue [#5](https://github.com/LeeXN/garage-webui/issues/5))* | — | Upcoming dedicated adaptation branch (`garage-v3.0`). |

> Maintenance branches (`garage-v*`) receive essential bug fixes and security fixes without backporting newer Garage API features. If you run a pinned Garage version in production, checkout the matching `garage-v*` branch or pull the matching release tag.


## Quick Start

### Using Docker

Build the image locally:

```bash
make build
# or
docker build -t garage-webui .
# or using Docker hub image
docker pull leex2019/garage-webui:latest
```

Run the container:

```bash
docker run -itd \
  --name garage-webui \
  -p 3000:3000 \
  -e GARAGE_API_BASE_URL="http://your-garage-endpoint:3903" \
  -e GARAGE_ADMIN_TOKEN="your-admin-token" \
  -e S3_API_ENDPOINT="http://your-garage-endpoint:3900" \
  -e SHARE_ENCRYPTION_SECRET="$(openssl rand -base64 32)" \
  leex2019/garage-webui:latest
```

### Local Development

> **Prerequisite:** Node.js **24+** is required (uses built-in `node:sqlite` with FTS5).

1. Install dependencies:
   ```bash
   make install
   # or
   npm install
   ```

2. Run the development server:
   ```bash
   export GARAGE_API_BASE_URL="http://your-garage-endpoint:3903"
   export GARAGE_ADMIN_TOKEN="your-admin-token"
   export S3_API_ENDPOINT="http://your-garage-endpoint:3900"
   export SHARE_ENCRYPTION_SECRET=$(openssl rand -base64 32)
   # then
   make dev
   # or
   npm run dev
   ```

3. Open [http://localhost:3000](http://localhost:3000) with your browser.

## Configuration

The application can be configured using environment variables:

| Variable | Description | Required |
|----------|-------------|----------|
| `GARAGE_ADMIN_TOKEN` | The admin token for your Garage instance. Required for Admin features and resolving physical bucket IDs for search indexing. | Yes (for Admin) |
| `GARAGE_API_BASE_URL` | The URL of your Garage Admin API (e.g., `http://localhost:3903`). | Yes |
| `S3_API_ENDPOINT` | The S3 API endpoint (e.g., `http://localhost:3900`). Used for S3 operations and endpoint allowlisting. | Yes |
| `ALLOWED_S3_ENDPOINTS` | Optional comma-separated list of additional trusted S3 endpoint origins allowed for proxy/API requests. | No |
| `SHARE_ENCRYPTION_SECRET` | A secret string used to encrypt share tokens and sign search cursors. Should be a long, random string. | No (Defaults to dev secret) |
| `SEARCH_INDEX_ENABLED` | Set to `true` to enable optional per-bucket SQLite FTS5 search indexes. | No (`false`) |
| `SEARCH_INDEX_DIR` | Persistent directory where per-bucket SQLite search indexes are stored. | No (`/data/search-index`) |
| `SEARCH_INDEX_CONFIG_FILE` | Path to JSON config file specifying buckets and read-only keys for the background index worker. | No |
| `SEARCH_INDEX_REFRESH_INTERVAL` | Default refresh interval in seconds for indexed buckets. | No (`3600`) |
| `SEARCH_INDEX_MAX_STALE_SECONDS` | Max age in seconds before an index is considered stale and falls back to live scan. | No (`7200`) |
| `SEARCH_INDEX_LIST_REQUESTS_PER_SECOND` | Rate limit for background `ListObjectsV2` requests during index builds. | No (`5`) |
| `SEARCH_SCAN_MAX_PAGES_PER_REQUEST` | Max S3 pages scanned per live-scan HTTP request. | No (`10`) |
| `SEARCH_SCAN_TIMEOUT_MS` | Time budget in milliseconds per live-scan HTTP request. | No (`5000`) |

### Recursive Object Search & Optional SQLite Index

The Bucket Browser includes recursive filename search (case-insensitive substring matching, scoped to either the entire bucket or the current folder, with direct streaming downloads):

- **Default (Live Scan)**: Works out of the box for any bucket using budgeted, flat `ListObjectsV2` pagination with signed continuation cursors.
- **Optional Persistent SQLite FTS5 Index** (recommended for buckets with 100k–1M+ objects): Run the bundled standalone index worker (`node scripts/index-worker.mjs`) sharing the `SEARCH_INDEX_DIR` volume and a read-only `SEARCH_INDEX_CONFIG_FILE`.

> **Security & Deployment Constraints for Persistent Indexing:**
> - **Single-Cluster Endpoint Alignment**: `GARAGE_API_BASE_URL` (Admin API) and `S3_API_ENDPOINT` (internal S3 API) configured on both WebUI and `index-worker` must point to the **same** Garage cluster. Always configure `S3_API_ENDPOINT` explicitly when enabling indexing, and do not allow WebUI or worker to fall back to arbitrary client-supplied endpoints.
> - **Dedicated Single-Bucket Read-Only Keys**: Each indexed bucket in `SEARCH_INDEX_CONFIG_FILE` must use its own dedicated Access Key granted **only** `read` permission on that single physical `bucketId` (no `write`, `owner`, or `createBucket` permissions, and no read access to other buckets). Do not broaden a worker key's permissions while indexing is active; the worker refuses to build if any of these checks fail.

```json
{
  "buckets": [
    {
      "bucketId": "<64-char-physical-bucket-id>",
      "bucketName": "backups",
      "accessKeyId": "<read-only-key-id>",
      "secretAccessKey": "<read-only-secret>",
      "refreshIntervalSeconds": 3600,
      "enabled": true
    }
  ]
}
```

Example Docker Compose snippet:

```yaml
services:
  garage-webui:
    image: leex2019/garage-webui:latest
    environment:
      GARAGE_API_BASE_URL: http://garage:3903
      GARAGE_ADMIN_TOKEN: ${GARAGE_ADMIN_TOKEN}
      S3_API_ENDPOINT: http://garage:3900
      SEARCH_INDEX_ENABLED: "true"
      SEARCH_INDEX_DIR: /data/search-index
      SEARCH_INDEX_CONFIG_FILE: /run/secrets/search-index.json
    volumes:
      - ./search-index:/data/search-index
      - ./search-index.json:/run/secrets/search-index.json:ro

  garage-search-worker:
    image: leex2019/garage-webui:latest
    command: ["node", "scripts/index-worker.mjs"]
    environment:
      GARAGE_API_BASE_URL: http://garage:3903
      GARAGE_ADMIN_TOKEN: ${GARAGE_ADMIN_TOKEN}
      S3_API_ENDPOINT: http://garage:3900
      SEARCH_INDEX_ENABLED: "true"
      SEARCH_INDEX_DIR: /data/search-index
      SEARCH_INDEX_CONFIG_FILE: /run/secrets/search-index.json
    volumes:
      - ./search-index:/data/search-index
      - ./search-index.json:/run/secrets/search-index.json:ro
```

### Cluster Layout Operations (Garage Operational Constraint)

Within a single WebUI page, cluster layout actions (`UpdateClusterLayout`, `PreviewClusterLayoutChanges`, `ApplyClusterLayout`, and `RevertClusterLayout`) are serialized with an in-page lock and verified against the latest staged snapshot before applying or reverting.

> **Important:** Because Garage's Admin API does not provide a distributed lock across independent clients, **do not run concurrent cluster layout modifications from multiple browser tabs, multiple WebUI instances, or `garage layout` CLI sessions at the same time**. Always perform cluster layout edits sequentially from one operator session and wait for node `Draining` and `Resync Queue` synchronization to complete before shutting down removed or gateway-converted nodes.

## Features

### Authentication
Support for both Admin Token login and S3 Access Key login.

| Admin Login | S3 Login |
|-------------|----------|
| ![Login](pictures/login.png) | ![S3 Login](pictures/s3-login.png) |

### Dashboard & Cluster Status
Monitor your Garage cluster health and status.

| Admin Dashboard | Cluster Status |
|-----------------|----------------|
| ![Dashboard](pictures/admin-dashboard.png) | ![Cluster](pictures/cluster.png) |

### Bucket Management
Create, browse, and configure buckets.

| Bucket List | Bucket Settings |
|-------------|-----------------|
| ![Bucket List](pictures/bucket-list.png) | ![Settings](pictures/bucket-settings.png) |

| File Browser | CORS & S3 Config |
|--------------|------------------|
| ![Upload](pictures/bucket-upload-file.png) | ![Config](pictures/bucket-con-s3.png) |

### Access Control
Manage Access Keys and permissions.

| Keys Management | Create Key |
|-----------------|------------|
| ![Keys](pictures/keys-settings.png) | ![Create Key](pictures/create-keys.png) |

### S3 User Features
Specialized view for S3 users with permission-aware interfaces.

| S3 Bucket List | Create Permission | Read-Only View |
|----------------|-------------------|----------------|
| ![S3 List](pictures/s3-buckets-list.png) | ![Create Perm](pictures/s3-buckets-list-with-create-bucket-permission.png) | ![Read Only](pictures/s3-readonly-bucket.png) |

### Sharing (Experimental)
Share buckets and manage shared access.

| Share Buckets | Manage Shares |
|---------------|---------------|
| ![Share](pictures/share-buckets.png) | ![Manage](pictures/shared-manage.png) |

### Node Management
Edit node roles and configuration.

![Edit Node](pictures/edit-node-role.png)

## Build Formats

- **Docker Image**: Production-ready standalone image (approx. 100MB).
- **Node.js**: Standard Next.js build (
> garage-webui@0.1.0 build
> next build

   ▲ Next.js 16.0.8 (Turbopack)
   - Experiments (use with caution):
     · middlewareClientMaxBodySize: "5000mb"
     · serverActions

   Creating an optimized production build ...
 ✓ Compiled successfully in 4.8s
   Running TypeScript ...).
