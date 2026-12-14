# Garage WebUI

A modern, feature-rich Web UI for [Garage S3](https://garagehq.deuxfleurs.fr/), built with Next.js.

## Why Garage WebUI? (vs. Garage v2.6+ Built-in WebAdmin)

Starting with **Garage `v2.6.0`**, Garage ships a built-in **WebAdmin** interface directly on the Admin API port (`3903`) for core cluster operations (cluster status, layout editing, buckets/keys, and maintenance tasks). Built-in WebAdmin is convenient when you only need an Admin-API console with zero extra containers.

**Garage WebUI** is designed for teams, backup operators, and multi-tenant deployments that need **full S3 object management, end-user access, million-scale search, cross-version support, and stronger operational safety guardrails**:

| Capability | Garage v2.6+ Built-in WebAdmin | Garage WebUI |
|------------|--------------------------------|--------------|
| **S3 Access Key Login (Non-Admin Tenants)** | Admin Token only | Dual mode: **Admin Token** + **S3 Access Key** (permission-aware Read/Write/Owner UI) |
| **Object Browser, Upload, Download & Sharing** | Not included (Admin API only) | Full paginated object browser (>1,000 items), browser uploads with speed/progress, streaming Range downloads, S3 Object Tagging (`v3.0+`), and encrypted temporary bucket shares |
| **Million-Scale Recursive Object Search** | Not included | Flat budgeted recursive filename search out of the box + optional persistent **SQLite FTS5** index worker (tested at **100k–1M+ objects across 64k+ directories**, sub-second queries without Elasticsearch/Redis, live S3 auth on every query) |
| **Destructive-Change Safety Guardrails** | Basic Admin API forms | Expiration Lifecycle rules default `Disabled` with deletion risk confirmation & pre-save snapshot verification; Cluster Layout in-page mutex lock, removed/`Storage→Gateway` diff warnings & stale snapshot blocking; non-destructive S3 CORS merge; `v3.0-beta1` Website 4-path verification |
| **Garage Version Coverage** | `v2.6.0+` only | Single `:latest` image supports **`v2.1.0 – v2.6.0` & `v3.0.0-beta1`** with automatic version detection and graceful degradation, plus pinned `garage-v*` maintenance branches |
| **Network & Security Isolation** | Exposed directly on Admin port (`3903`) | Separate BFF/proxy container; S3 users never need access to Admin port `3903`, with server-side S3 endpoint allowlisting (SSRF protection) and single-use download tickets |

## Garage Version Compatibility, Branches & Docker Tags

Because Garage evolves its Admin API across minor and major releases, **`main` (Docker tag `:latest`) always tracks the latest supported Garage release while maintaining full runtime backward compatibility with Garage `v2.1.0 – v2.6.0`**. Previous Garage API generations are also preserved on dedicated maintenance branches (`garage-v*`), Git release tags (`v<garage-version>-YYYYMMDD`), and Docker Hub tags (`leex2019/garage-webui:<tag>`):

| Garage Version | Recommended Branch | Git Release Tag | Docker Hub Tag(s) | Admin API & Feature Notes |
|----------------|--------------------|-----------------|-------------------|---------------------------|
| **v3.0.0-beta1** *(Latest — pre-release)* | `main` *(no separate `garage-v3.0` branch until a newer breaking line)* | `v3.0.0-beta1-20261215` *(Pre-release)* | `latest`, `main`, `3.0.0-beta1-20261215` | Unified `BucketWebsiteAccess` object (disabling website preserves documents & routing rules per Garage #1547, with 4-path beta1 `errorDocument` verification), Bucket Anonymous HTTP Read Access (6 read-only endpoints + `*`, preserving CLI-configured inactive ops), Bucket Tags (Admin API vs S3 10-tag limit noted), S3 Object Tagging (`Get/Put/DeleteObjectTagging`) with stale-snapshot protection, removal of deprecated `freeform` statistics & `LocalGetNodeInfoResponse.isUp`. **Backward-compatible with `v2.1 – v2.6`.** *(Prometheus note: Garage `v3.0+` prefixes metrics with `garage_`; WebUI proxies `/metrics` without parsing metric names.)* |
| **v2.5.0 – v2.6.0** *(Latest stable)* | `garage-v2.5` | `v2.6.0-20261214` | `2.6.0-20261214`, `garage-v2.5` | Garage `v2.6.0` has no Admin API schema changes vs `v2.5.0`; server-paginated `/v2/ListBucketsInfo` and `/v2/ListKeysInfo` (inclusive keyset pagination), `NodeResp.resyncQueueLen`, and node `connectionParameters` (region, S3/K2V endpoints, addressing style). Note: Garage `v2.5.0+` restricts S3 BucketLifecycle calls to keys with `owner` permission. Backward-compatible with `v2.1 – v2.4`. |
| **v2.4.0 – v2.4.1** | `garage-v2.4` | `v2.4.1-20261214` | `2.4.1-20261214`, `garage-v2.4` | Garage `v2.4.1` has no Admin API changes vs `v2.4.0`; structured layout preview/apply computation statistics (`PreviewClusterLayoutChanges` / `ApplyClusterLayout`), staged role & parameter diff warnings, node `draining` status & `metadataPartition` disk usage, and zero-permission local-alias handling (#1498). |
| **v2.3.x** | `garage-v2.3` | `v2.3.0-20261214` | `2.3.0-20261214`, `garage-v2.3` | Admin API CORS & Lifecycle rules (with expiration deletion confirmation), Website routing rules, structured `GetClusterStatistics`, structured `GetNodeStatistics` (block manager & table stats). |
| **v2.1.x – v2.2.x** | `garage-v2.1` | `v2.1.0-20261214` | `2.1.0-20261214` | Garage `v2.2.0` has no Admin API v2 schema changes vs `v2.1.0`; includes recursive object search & optional SQLite FTS5 indexing. |
| **v2.1.0** *(Legacy tag)* | `garage-v2.1` | `v2.1.0-20251211` | `2.1.0-20251211` | Initial Garage `v2.1.0` WebUI release (prior to recursive object search). |

### Backward Compatibility & Choosing a Tag

**Is `main` / `:latest` compatible with older Garage versions?**
**Yes.** The latest WebUI (`main` / `leex2019/garage-webui:latest`) automatically detects the connected node's Garage version via `GetNodeInfo?node=self` (with response-shape fallback) and gracefully adapts at runtime across every Garage release from `v2.1.0` through `v3.0.0-beta1`:
- **`v2.1 – v2.2`**: Automatically falls back from `GetClusterStatistics`, `ListBucketsInfo`, `ListKeysInfo`, Admin CORS/Lifecycle, Website Routing Rules, and `v3.0` features; recursive search, SQLite indexing, and object browsing work fully.
- **`v2.3 – v2.4`**: Uses structured cluster/node stats, Admin CORS/Lifecycle, Website Routing Rules, and `v2.4` layout preview/apply stats while falling back from `v2.5` bulk list endpoints and hiding `v3.0`-only panels.
- **`v2.5 – v2.6`**: Uses all `v2.5/v2.6` server-paginated Bulk APIs, `resyncQueueLen`, and `connectionParameters`; opening Object Tags cleanly reports `NotImplemented` (`v3.0.0+` required).
- **`v3.0.0-beta1`**: Enables unified `websiteAccess`, read-only Anonymous HTTP Access, Bucket Tags, and S3 Object Tagging.

**Which Docker tag should you pull?**
- **Manage mixed-version clusters or test `v3.0.0-beta1`**: Use `leex2019/garage-webui:latest` (or pin `leex2019/garage-webui:3.0.0-beta1-20261215`).
- **Frozen stable production on Garage `v2.5 – v2.6`** *(no `v3.0-beta` changes)*: Pin `leex2019/garage-webui:2.6.0-20261214` (or `garage-v2.5`).
- **Frozen production on older Garage lines**: Pin the matching release tag (`2.4.1-20261214`, `2.3.0-20261214`, or `2.1.0-20261214`) or checkout the corresponding `garage-v*` branch.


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
| `GARAGE_METRICS_TOKEN` | Optional bearer token used when proxying Garage's `/metrics` endpoint. | No |
| `GARAGE_API_BASE_URL` | The URL of your Garage Admin API (e.g., `http://localhost:3903`). | Yes |
| `S3_API_ENDPOINT` | The S3 API endpoint (e.g., `http://localhost:3900`). Used for S3 operations and endpoint allowlisting. | Yes |
| `S3_API_REGION` | Default S3 region used by WebUI S3 clients and presigned URLs. | No (`garage`) |
| `NEXT_PUBLIC_GARAGE_WEBSITE_DOMAIN` | Website root domain suffix displayed for bucket static website URLs. | No (`.web.garage.tld`) |
| `ALLOWED_S3_ENDPOINTS` | Optional comma-separated list of additional trusted S3 endpoint origins allowed for proxy/API requests. | No |
| `SHARE_ENCRYPTION_SECRET` | A secret string used to encrypt share tokens and sign search cursors. Should be a long, random string. | No (Defaults to dev secret) |
| `SEARCH_CURSOR_SECRET` | Optional dedicated HMAC secret for signing search cursors and download refs (falls back to `SHARE_ENCRYPTION_SECRET`). | No |
| `SEARCH_INDEX_ENABLED` | Set to `true` to enable optional per-bucket SQLite FTS5 search indexes. | No (`false`) |
| `SEARCH_INDEX_DIR` | Persistent directory where per-bucket SQLite search indexes are stored. | No (`/data/search-index`) |
| `SEARCH_INDEX_CONFIG_FILE` | Path to JSON config file specifying buckets and read-only keys for the background index worker. | No |
| `SEARCH_INDEX_REFRESH_INTERVAL` | Default refresh interval in seconds for indexed buckets. | No (`3600`) |
| `SEARCH_INDEX_MAX_STALE_SECONDS` | Max age in seconds before an index is considered stale and falls back to live scan. | No (`7200`) |
| `SEARCH_INDEX_LIST_REQUESTS_PER_SECOND` | Rate limit for background `ListObjectsV2` requests during index builds. | No (`5`) |
| `SEARCH_SCAN_MAX_PAGES_PER_REQUEST` | Max S3 pages scanned per live-scan HTTP request. | No (`10`) |
| `SEARCH_SCAN_TIMEOUT_MS` | Time budget in milliseconds per live-scan HTTP request. | No (`5000`) |
| `S3_LIST_ENRICH_TIMEOUT_MS` | Request-wide time budget in milliseconds for enriching S3 user bucket usage stats from the primary cluster's Admin API. | No (`5000`) |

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
Monitor your Garage cluster health, capacity, rebalancing activity, and client endpoints:
- **Dashboard (`/`)**: Structured cluster statistics (`GetClusterStatistics` on Garage `v2.3+`, avoiding N+1 bucket queries), usable storage & metadata space summary, and live node status badges including **`Draining`** (`v2.4+`) and non-zero **`Resync`** queue counts (`v2.5+`).
- **Cluster Management (`/cluster`)**:
  - **Client Connection Parameters** card (`v2.5+`) displaying S3 region, S3/K2V endpoints, and addressing style with the reporting node identified.
  - Node table with **Data Disk**, **Metadata Disk** (`v2.4+`), **Block Manager / Resync Queue** (`v2.3+` / `v2.5+`), and **`Draining`** status badges.
  - **Node Details & Statistics** modal showing per-node connection parameters, block manager metrics (`rcEntries`, `resyncQueueLen`, `resyncErrors`), and metadata table queues (`v2.3+`).
  - **Cluster Layout Preview / Apply / Revert** workflow (`v2.4+`): structured `ComputationStat` preview & post-apply summaries, explicit staged role & parameter diff highlighting removed nodes and `Storage → Gateway` demotions, post-apply rebalancing notices, and in-page mutual exclusion with snapshot verification.

| Admin Dashboard | Cluster Status |
|-----------------|----------------|
| ![Dashboard](pictures/admin-dashboard.png) | ![Cluster](pictures/cluster.png) |

### Bucket Management
Create, browse, search, and configure buckets:
- **Paginated Bucket List (`/buckets`)**: Server-side inclusive keyset pagination (`25 / 50 / 100` per page) using `GET /v2/ListBucketsInfo` on Garage `v2.5+` (with per-page fallback on `v2.1 – v2.4`). Pagination is live (not snapshot-isolated), so concurrent additions/deletions may shift page boundaries. Unavailable stats render as `—` rather than `0`.
- **Object Browser (`/buckets/[bucketName]/browse`)**: Directory browsing with pagination (>1,000 objects), streaming uploads/downloads, **S3 Object Tagging** (`v3.0+`, up to 10 key-value tags per object with pre-save stale-snapshot protection from directory or search rows), and **recursive filename search** (live budgeted scan + optional persistent SQLite FTS5 index for 100k–1M+ objects).
- **Admin Bucket Settings (`/buckets/[bucketName]/settings`)**: Quotas, global aliases, key permissions (with **`Local alias only (no permissions)`** badges for Garage `v2.4+` #1498), **Admin CORS rules**, **Lifecycle expiration rules** (disabled by default with explicit deletion risk confirmation and pre-save snapshot verification), **Website access & routing rules** (preserves documents & routing rules when toggled off on Garage `v3.0+`, with `v3.0.0-beta1` `errorDocument` preservation verification; warns before clearing on `v2.x`), **Anonymous HTTP Read Access** (`v3.0+`, scoped to the 6 read-only S3 operations executable anonymously in `v3.0.0-beta1` plus `*` wildcard, preserving & surfacing any CLI-configured inactive operations), and **Bucket Tags** (`v3.0+`, with clear distinction between Garage `v3.0.0-beta1`'s S3 10-tag limit and Admin API).

| Bucket List | Bucket Settings |
|-------------|-----------------|
| ![Bucket List](pictures/bucket-list.png) | ![Settings](pictures/bucket-settings.png) |

| File Browser | CORS & S3 Config |
|--------------|------------------|
| ![Upload](pictures/bucket-upload-file.png) | ![Config](pictures/bucket-con-s3.png) |

### Access Control
Manage Access Keys and bucket permissions:
- **Paginated Access Keys (`/keys`)**: Server-side inclusive keyset pagination (`25 / 50 / 100` per page) using `GET /v2/ListKeysInfo` on Garage `v2.5+` (with fallback to `/v2/ListKeys` on `v2.1 – v2.4`), surfacing key permissions (`Create Bucket` badge, active authorized bucket count) and expiration status (`Active` / `Expired`).
- **Key Settings (`/keys/[keyId]/settings`)**: Edit key name, `Create Bucket` permission, and per-bucket `Read / Write / Owner` checkboxes with local alias visibility and zero-permission local-alias badges (`v2.4+`).

| Keys Management | Create Key |
|-----------------|------------|
| ![Keys](pictures/keys-settings.png) | ![Create Key](pictures/create-keys.png) |

### S3 User Features
Specialized permission-aware interface for S3 Access Key logins:
- Paginated authorized bucket list (`25 / 50 / 100` per page) with bounded-budget, on-demand per-page stats enrichment (restricted strictly to the authenticated key's authorized buckets on the primary cluster; unavailable stats display as `—`).
- Recursive object search & streaming downloads using live S3 credential verification.
- Object tagging dialog (`v3.0+`): inspect object tags with Read permission and add/edit/delete up to 10 tags with Write permission (gracefully reports when connected to Garage `< v3.0`).
- Bucket CORS configuration (non-destructive merge preserving third-party rules) and usage/quota view.
- *Note (Garage `v2.5.0+`)*: S3 `(Put/Get/Delete)BucketLifecycle` API calls require `owner` permission on the target bucket.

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

- **Docker Image**: Multi-stage production-ready standalone image (`node:24-alpine`, approx. 100MB).
- **Node.js**: Standard Next.js standalone build (`npm run build`, requires Node.js 24+).
