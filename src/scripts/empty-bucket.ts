/**
 * Empty an S3-compatible storage bucket (DELETES EVERY OBJECT – IRREVERSIBLE).
 *
 * Uses the same credentials as:
 *   - primary   -> src/config/s3.config.ts            (S3_* env vars)
 *   - secondary -> src/config/s3-secondary.config.ts  (SECONDARY_S3_* env vars)
 *
 * Usage (from FileFlowBe/):
 *   bun run src/scripts/empty-bucket.ts --target=primary --dry-run
 *   bun run src/scripts/empty-bucket.ts --target=primary
 *   bun run src/scripts/empty-bucket.ts --target=secondary --prefix=videos/
 *   bun run src/scripts/empty-bucket.ts --target=all --yes
 *
 * Flags:
 *   --target=primary|secondary|all  (required) which bucket(s) to empty
 *   --prefix=<path/>                only delete keys under this prefix (default: whole bucket)
 *   --dry-run                       only list/count what would be deleted
 *   --yes                           skip the interactive "type the bucket name" confirmation
 *   --bypass-governance             send BypassGovernanceRetention (for Object Lock in GOVERNANCE mode)
 *
 * Removes everything that blocks bucket deletion:
 *   - current objects (incl. directory markers ending in "/")
 *   - old object versions and delete markers (if versioning was ever enabled)
 *   - incomplete / aborted multipart uploads
 */
import 'dotenv/config';
import {
    S3Client,
    ListObjectsV2Command,
    DeleteObjectsCommand,
    ListMultipartUploadsCommand,
    AbortMultipartUploadCommand,
    ListObjectVersionsCommand,
    GetBucketVersioningCommand,
    type ObjectIdentifier,
} from '@aws-sdk/client-s3';
import readline from 'readline';
import config from '@/config/config';

interface BucketTarget {
    label: string;
    bucket: string;
    client: S3Client;
}

const args = process.argv.slice(2);
const getArg = (name: string) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const hasFlag = (name: string) => args.includes(`--${name}`);

const TARGET = getArg('target');
const PREFIX = getArg('prefix') || undefined;
const DRY_RUN = hasFlag('dry-run');
const SKIP_CONFIRM = hasFlag('yes');
const BYPASS_GOVERNANCE = hasFlag('bypass-governance');
const DELETE_BATCH_SIZE = 1000; // S3 DeleteObjects max

function buildPrimary(): BucketTarget {
    return {
        label: 'primary',
        bucket: config.S3.BUCKET_NAME,
        client: new S3Client({
            endpoint: config.S3.ENDPOINT,
            region: config.S3.REGION,
            credentials: {
                accessKeyId: config.S3.TOKEN_ID,
                secretAccessKey: config.S3.SECRET_KEY,
            },
            forcePathStyle: true,
        }),
    };
}

function buildSecondary(): BucketTarget {
    return {
        label: 'secondary',
        bucket: process.env.SECONDARY_S3_BUCKET_NAME!,
        client: new S3Client({
            endpoint: process.env.SECONDARY_S3_ENDPOINT!,
            region: process.env.SECONDARY_S3_REGION || 'auto',
            credentials: {
                accessKeyId: process.env.SECONDARY_S3_TOKEN_ID!,
                secretAccessKey: process.env.SECONDARY_S3_SECRET_KEY!,
            },
            forcePathStyle: true,
        }),
    };
}

function ask(question: string): Promise<string> {
    // Bun: closing a readline interface on stdin can terminate the process silently,
    // so prefer Bun's synchronous global prompt() when available.
    const bunPrompt = (globalThis as { prompt?: (msg?: string) => string | null }).prompt;
    if (typeof bunPrompt === 'function' && typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
        return Promise.resolve((bunPrompt(question) ?? '').trim());
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, answer => {
        rl.close();
        resolve(answer.trim());
    }));
}

function formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

/** Count everything (incl. hidden data) so the user knows what is about to be removed. */
async function scan({ client, bucket }: BucketTarget) {
    let count = 0;
    let size = 0;
    let token: string | undefined;
    do {
        const res = await client.send(new ListObjectsV2Command({
            Bucket: bucket, Prefix: PREFIX, MaxKeys: 1000, ContinuationToken: token,
        }));
        for (const obj of res.Contents ?? []) {
            count++;
            size += obj.Size ?? 0;
        }
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    let versions = 0;
    let versionSize = 0;
    let deleteMarkers = 0;
    try {
        let keyMarker: string | undefined;
        let versionIdMarker: string | undefined;
        do {
            const res = await client.send(new ListObjectVersionsCommand({
                Bucket: bucket, Prefix: PREFIX, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker,
            }));
            for (const v of res.Versions ?? []) {
                versions++;
                versionSize += v.Size ?? 0;
            }
            deleteMarkers += res.DeleteMarkers?.length ?? 0;
            keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
            versionIdMarker = res.IsTruncated ? res.NextVersionIdMarker : undefined;
        } while (keyMarker);
    } catch (e) {
        console.warn('   ⚠️  Could not list object versions:', (e as Error).message);
    }

    let uploads = 0;
    try {
        let keyMarker: string | undefined;
        let uploadIdMarker: string | undefined;
        do {
            const res = await client.send(new ListMultipartUploadsCommand({
                Bucket: bucket, Prefix: PREFIX, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker,
            }));
            uploads += res.Uploads?.length ?? 0;
            keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
            uploadIdMarker = res.IsTruncated ? res.NextUploadIdMarker : undefined;
        } while (keyMarker);
    } catch (e) {
        console.warn('   ⚠️  Could not list multipart uploads:', (e as Error).message);
    }

    try {
        const v = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
        console.log(`   🔁 Versioning: ${v.Status ?? 'never enabled'}`);
    } catch { /* not supported */ }

    return { count, size, versions, versionSize, deleteMarkers, uploads };
}

/** Delete every object version and delete marker (needed if versioning was ever enabled). */
async function deleteAllVersions({ client, bucket }: BucketTarget) {
    let deleted = 0;
    let failed = 0;

    while (true) {
        const res = await client.send(new ListObjectVersionsCommand({
            Bucket: bucket, Prefix: PREFIX, MaxKeys: DELETE_BATCH_SIZE,
        }));
        const ids: ObjectIdentifier[] = [
            ...(res.Versions ?? []).map(v => ({ Key: v.Key!, VersionId: v.VersionId })),
            ...(res.DeleteMarkers ?? []).map(m => ({ Key: m.Key!, VersionId: m.VersionId })),
        ].slice(0, DELETE_BATCH_SIZE);
        if (ids.length === 0) break;

        const out = await client.send(new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: ids, Quiet: true },
            ...(BYPASS_GOVERNANCE ? { BypassGovernanceRetention: true } : {}),
        }));

        const errors = out.Errors ?? [];
        failed += errors.length;
        deleted += ids.length - errors.length;
        errors.slice(0, 5).forEach(e => console.error(`   ❌ ${e.Key} (${e.VersionId}): ${e.Code} ${e.Message}`));
        console.log(`   🗑️  Deleted ${deleted} versions/delete markers so far${failed ? ` (${failed} failed)` : ''}`);

        if (errors.length === ids.length) {
            console.error('   ⚠️  Entire batch failed (Object Lock / retention?), stopping.');
            break;
        }
    }
    return { deleted, failed };
}

async function deleteAllObjects({ client, bucket }: BucketTarget) {
    let deleted = 0;
    let failed = 0;

    // Always list from the start: deleted keys disappear, so re-listing is safe and simple.
    while (true) {
        const res = await client.send(new ListObjectsV2Command({
            Bucket: bucket, Prefix: PREFIX, MaxKeys: DELETE_BATCH_SIZE,
        }));
        const keys = (res.Contents ?? []).map(o => o.Key!).filter(Boolean);
        if (keys.length === 0) break;

        const out = await client.send(new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
        }));

        const errors = out.Errors ?? [];
        failed += errors.length;
        deleted += keys.length - errors.length;
        errors.slice(0, 5).forEach(e => console.error(`   ❌ ${e.Key}: ${e.Code} ${e.Message}`));
        console.log(`   🗑️  Deleted ${deleted} objects so far${failed ? ` (${failed} failed)` : ''}`);

        // Avoid an infinite loop if every key in the batch keeps failing.
        if (errors.length === keys.length) {
            console.error('   ⚠️  Entire batch failed, stopping.');
            break;
        }
    }
    return { deleted, failed };
}

/** Incomplete multipart uploads (e.g. aborted video uploads) consume storage but aren't listed as objects. */
async function abortMultipartUploads({ client, bucket }: BucketTarget) {
    let aborted = 0;
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    do {
        const res = await client.send(new ListMultipartUploadsCommand({
            Bucket: bucket, Prefix: PREFIX, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker,
        }));
        for (const u of res.Uploads ?? []) {
            try {
                await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: u.Key!, UploadId: u.UploadId! }));
                aborted++;
            } catch (e) {
                console.error(`   ❌ Failed to abort upload ${u.Key}:`, (e as Error).message);
            }
        }
        keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
        uploadIdMarker = res.IsTruncated ? res.NextUploadIdMarker : undefined;
    } while (keyMarker);
    return aborted;
}

async function emptyBucket(target: BucketTarget) {
    if (!target.bucket) {
        console.error(`❌ [${target.label}] bucket name is not configured in env, skipping.`);
        return;
    }

    console.log(`\n🪣  [${target.label}] bucket: ${target.bucket}${PREFIX ? `  prefix: ${PREFIX}` : ''}`);
    const s = await scan(target);
    console.log(`   📊 Current objects: ${s.count} (${formatBytes(s.size)})`);
    console.log(`   📊 All versions: ${s.versions} (${formatBytes(s.versionSize)}), delete markers: ${s.deleteMarkers}`);
    console.log(`   📊 Incomplete multipart uploads: ${s.uploads}`);

    if (DRY_RUN) {
        console.log('   🔍 Dry run – nothing deleted.');
        return;
    }

    if (!SKIP_CONFIRM) {
        const answer = await ask(`   ⚠️  This will PERMANENTLY delete ${PREFIX ? `everything under "${PREFIX}"` : 'ALL data'} in "${target.bucket}".\n   Type the bucket name to confirm: `);
        if (answer !== target.bucket) {
            console.log('   ⏭️  Confirmation did not match, skipping.');
            return;
        }
    }

    const start = Date.now();
    const { deleted, failed } = await deleteAllObjects(target);

    let versionsDeleted = 0;
    let versionsFailed = 0;
    try {
        ({ deleted: versionsDeleted, failed: versionsFailed } = await deleteAllVersions(target));
    } catch (e) {
        console.warn('   ⚠️  Could not delete object versions:', (e as Error).message);
    }

    let aborted = 0;
    try {
        aborted = await abortMultipartUploads(target);
    } catch (e) {
        console.warn('   ⚠️  Could not list multipart uploads:', (e as Error).message);
    }

    console.log(`   ✅ Done in ${((Date.now() - start) / 1000).toFixed(1)}s – deleted: ${deleted}, failed: ${failed}, versions/markers deleted: ${versionsDeleted}, failed: ${versionsFailed}, multipart uploads aborted: ${aborted}`);

    const after = await scan(target);
    const remaining = after.count + after.versions + after.deleteMarkers + after.uploads;
    console.log(remaining === 0
        ? '   🎉 Bucket is completely empty (console count may lag 15–20 min).'
        : `   ⚠️  Still remaining – objects: ${after.count}, versions: ${after.versions}, delete markers: ${after.deleteMarkers}, uploads: ${after.uploads}`);
}

async function main() {
    if (!TARGET || !['primary', 'secondary', 'all'].includes(TARGET)) {
        console.error('Usage: bun run src/scripts/empty-bucket.ts --target=primary|secondary|all [--prefix=folder/] [--dry-run] [--yes]');
        process.exit(1);
    }

    const targets: BucketTarget[] = [];
    if (TARGET === 'primary' || TARGET === 'all') targets.push(buildPrimary());
    if (TARGET === 'secondary' || TARGET === 'all') targets.push(buildSecondary());

    try {
        for (const target of targets) {
            await emptyBucket(target);
        }
        console.log('\n✨ Finished.');
        process.exit(0);
    } catch (error) {
        console.error('\n💥 Failed:', error);
        process.exit(1);
    }
}

main();
