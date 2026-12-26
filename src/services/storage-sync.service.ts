import path from 'path';
import { Op, literal } from 'sequelize';
import db from '@/config/database';
import s3Service, { FolderNameEnum } from '@/config/s3.config';
import { AccessLevel, type FileCreationAttributes, type IFileInfo } from '@/models/File.model';

/**
 * Sync objects that exist in the primary S3 bucket but have no matching row in
 * `files` (matched on file_info->>'storage_path'). Missing objects are inserted
 * with bulk writes in the same shape the upload flow produces.
 */

export interface StorageSyncOptions {
    /** User who will own the created records (required: owner_id is NOT NULL). */
    ownerId: string;
    /** Folder (files.id) to place records in; null/undefined = root. */
    parentId?: string | null;
    /** Only sync keys under this prefix, e.g. "videos/". Default: whole bucket. */
    prefix?: string;
    /** Optional explicit list of S3 keys to sync (instead of scanning the bucket/prefix). */
    keys?: string[];
    /** Only report what would be inserted. */
    dryRun?: boolean;
    /** Access level for created records. */
    accessLevel?: AccessLevel;
    /** Rows per bulk INSERT. */
    batchSize?: number;
    /** Parallel HEAD requests used to read content-type / original name. */
    headConcurrency?: number;
    /** Optional progress logger. */
    log?: (msg: string) => void;
}

export interface StorageSyncReport {
    scanned: number;
    alreadyInDb: number;
    skipped: number;
    inserted: number;
    failed: Array<{ key: string; error: string }>;
    wouldInsert?: string[];
    durationMs: number;
}

const LIST_PAGE_SIZE = 1000;

const MIME_BY_EXT: Record<string, string> = {
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.heic': 'image/heic',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain', '.csv': 'text/csv',
    '.json': 'application/json', '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const guessMime = (key: string) => MIME_BY_EXT[path.extname(key).toLowerCase()] || 'application/octet-stream';

/** "My_Video_1734612345678_123456789.mp4" -> "My_Video.mp4" (strip upload unique suffix). */
const nameFromKey = (key: string) => {
    const base = path.basename(key);
    const ext = path.extname(base);
    const stem = path.basename(base, ext).replace(/_\d{10,}_\d+$/, '');
    return `${stem || 'file'}${ext}`;
};

/** Keep within the 255-char column and make unique inside the target folder. */
const uniqueName = (desired: string, taken: Set<string>) => {
    const ext = path.extname(desired);
    const stem = path.basename(desired, ext).slice(0, 255 - ext.length - 8);
    let candidate = `${stem}${ext}`;
    for (let i = 1; taken.has(candidate.toLowerCase()); i++) candidate = `${stem} (${i})${ext}`;
    taken.add(candidate.toLowerCase());
    return candidate;
};

/** Run async fn over items with limited concurrency, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]!);
        }
    });
    await Promise.all(workers);
    return out;
}

/** Return the subset of keys that already have a row (including soft-deleted rows in trash). */
async function findExistingKeys(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await db.File.findAll({
        attributes: [[literal(`file_info->>'storage_path'`), 'storage_path']],
        where: {
            is_folder: false,
            [Op.and]: [literal(`file_info->>'storage_path' IN (${keys.map(k => db.connection.escape(k)).join(',')})`)],
        },
        paranoid: false,
        raw: true,
    }) as unknown as Array<{ storage_path: string }>;
    return new Set(rows.map(r => r.storage_path));
}

export async function syncStorageToDatabase(opts: StorageSyncOptions): Promise<StorageSyncReport> {
    const {
        ownerId,
        parentId = null,
        prefix,
        keys,
        dryRun = false,
        accessLevel = AccessLevel.PROTECTED,
        batchSize = 500,
        headConcurrency = 10,
        log = () => { },
    } = opts;

    const start = Date.now();
    const report: StorageSyncReport = {
        scanned: 0, alreadyInDb: 0, skipped: 0, inserted: 0, failed: [],
        ...(dryRun ? { wouldInsert: [] } : {}),
        durationMs: 0,
    };

    // Validate owner / parent folder up front
    const owner = await db.User.findByPk(ownerId, { attributes: ['id'] });
    if (!owner) throw new Error(`Owner user not found: ${ownerId}`);
    if (parentId) {
        const parent = await db.File.findOne({ where: { id: parentId, owner_id: ownerId, is_folder: true } });
        if (!parent) throw new Error(`Parent folder not found for this owner: ${parentId}`);
    }

    // Names already used in the target folder (unique: parent_id, name, owner_id, is_folder)
    const existingNames = await db.File.findAll({
        attributes: ['name'],
        where: { owner_id: ownerId, parent_id: parentId, is_folder: false },
        paranoid: false,
        raw: true,
    });
    const takenNames = new Set(existingNames.map(f => f.name.toLowerCase()));

    const normalizedPrefix = prefix ? prefix.replace(/\/+$/, '') : undefined;

    const processBatch = async (objects: Array<{ key: string; size?: number; lastModified?: Date }>, strictHead: boolean) => {
        const existing = await findExistingKeys(objects.map(o => o.key));
        const missing = objects.filter(o => !existing.has(o.key));
        report.alreadyInDb += objects.length - missing.length;

        if (missing.length === 0) return;

        if (dryRun) {
            report.wouldInsert!.push(...missing.map(m => m.key));
            return;
        }

        // HEAD only the missing objects to get content-type and original filename
        const rows = await mapLimit(missing, headConcurrency, async (obj): Promise<FileCreationAttributes | null> => {
            let contentType: string | undefined;
            let originalName: string | undefined;
            let size = obj.size ?? 0;
            let lastModified = obj.lastModified;
            try {
                const meta = await s3Service.getMetadata(obj.key);
                contentType = meta.contentType;
                originalName = meta.metadata?.originalname || meta.metadata?.originalName;
                size = meta.contentLength ?? size;
                lastModified = meta.lastModified ?? lastModified;
            } catch (e) {
                log(`   ⚠️  HEAD failed for ${obj.key}: ${(e as Error).message}`);
                if (strictHead) {
                    report.failed.push({ key: obj.key, error: (e as Error).message });
                    return null;
                }
            }

            const fileInfo: IFileInfo = {
                file_type: contentType && contentType !== 'application/octet-stream' ? contentType : guessMime(obj.key),
                file_size: size,
                storage_path: obj.key,
            };

            return {
                owner_id: ownerId,
                parent_id: parentId,
                name: uniqueName(originalName?.trim() || nameFromKey(obj.key), takenNames),
                is_folder: false,
                access_level: accessLevel,
                file_info: fileInfo,
                tags: [],
                metadata: { synced_from_storage: true, synced_at: new Date().toISOString(), ...(lastModified ? { last_modified: lastModified } : {}) },
            };
        });

        const valid = rows.filter((r): r is FileCreationAttributes => r !== null);

        // Bulk insert in chunks, each in its own transaction
        for (let i = 0; i < valid.length; i += batchSize) {
            const chunk = valid.slice(i, i + batchSize);
            try {
                await db.connection.transaction(async (transaction) => {
                    await db.File.bulkCreate(chunk, { transaction, validate: false, returning: false });
                });
                report.inserted += chunk.length;
                log(`   ✅ Inserted ${chunk.length} rows (total ${report.inserted})`);
            } catch (e) {
                // Chunk failed: retry row-by-row so one bad row doesn't drop the whole batch
                log(`   ⚠️  Bulk insert failed (${(e as Error).message}), retrying rows individually`);
                for (const row of chunk) {
                    try {
                        await db.File.create(row);
                        report.inserted++;
                    } catch (err) {
                        report.failed.push({ key: row.file_info!.storage_path, error: (err as Error).message });
                    }
                }
            }
        }
    };

    if (Array.isArray(keys) && keys.length > 0) {
        const uniqueKeys = Array.from(new Set(keys.map(k => k.trim()).filter(Boolean)));
        const validKeys = uniqueKeys.filter(k => {
            const skip = k.endsWith('/');
            if (skip) report.skipped++;
            return !skip;
        });
        report.scanned = validKeys.length;
        log(`🎯 Syncing ${validKeys.length} explicitly selected keys`);
        for (let i = 0; i < validKeys.length; i += LIST_PAGE_SIZE) {
            const slice = validKeys.slice(i, i + LIST_PAGE_SIZE).map(key => ({ key }));
            await processBatch(slice, true);
        }
    } else {
        let continuationToken: string | undefined;
        let page = 0;

        do {
            page++;
            const list = await s3Service.listFiles(normalizedPrefix as FolderNameEnum | undefined, LIST_PAGE_SIZE, continuationToken);
            continuationToken = list.isTruncated ? list.nextContinuationToken : undefined;

            // Ignore directory markers and empty placeholder objects
            const objects = list.files.filter(f => {
                const skip = !f.key || f.key.endsWith('/');
                if (skip) report.skipped++;
                return !skip;
            });
            report.scanned += objects.length;

            log(`📄 Page ${page}: ${objects.length} objects`);
            await processBatch(objects, false);
        } while (continuationToken);
    }

    report.durationMs = Date.now() - start;
    return report;
}

export default { syncStorageToDatabase };
