/**
 * Sync files that exist in the primary S3 bucket but are missing in Postgres (`files` table).
 * Inserts rows with bulk writes in the File.model format.
 *
 * Usage (from FileFlowBe/):
 *   bun run src/scripts/sync-storage-to-db.ts --owner=<userId> --dry-run
 *   bun run src/scripts/sync-storage-to-db.ts --owner=<userId>
 *   bun run src/scripts/sync-storage-to-db.ts --owner-email=admin@example.com --prefix=videos/ --parent=<folderId>
 *
 * Flags:
 *   --owner=<uuid> | --owner-email=<email>   (required) user who will own the records
 *   --parent=<uuid>                          folder to put records in (default: root)
 *   --prefix=<path/>                         only sync keys under this prefix (default: whole bucket)
 *   --access=public|private|protected        access level (default: protected)
 *   --batch=<n>                              rows per bulk insert (default: 500)
 *   --dry-run                                list what would be inserted, write nothing
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import db from '@/config/database';
import { AccessLevel } from '@/models/File.model';
import { syncStorageToDatabase } from '@/services/storage-sync.service';

const args = process.argv.slice(2);
const getArg = (name: string) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const hasFlag = (name: string) => args.includes(`--${name}`);

async function resolveOwnerId(): Promise<string> {
    const ownerId = getArg('owner');
    if (ownerId) return ownerId;
    const email = getArg('owner-email');
    if (email) {
        const user = await db.User.findOne({ where: { email }, attributes: ['id'] });
        if (!user) throw new Error(`No user with email ${email}`);
        return user.id as string;
    }
    throw new Error('Missing --owner=<userId> or --owner-email=<email>');
}

async function main() {
    try {
        const ownerId = await resolveOwnerId();
        const access = getArg('access') as AccessLevel | undefined;
        if (access && !Object.values(AccessLevel).includes(access)) {
            throw new Error(`Invalid --access, use one of: ${Object.values(AccessLevel).join(', ')}`);
        }
        const dryRun = hasFlag('dry-run');

        console.log(`\n🔄 Syncing storage -> database${dryRun ? ' (dry run)' : ''}`);
        const report = await syncStorageToDatabase({
            ownerId,
            parentId: getArg('parent') || null,
            prefix: getArg('prefix') || undefined,
            accessLevel: access,
            batchSize: Number(getArg('batch')) || 500,
            dryRun,
            log: console.log,
        });

        console.log('\n📊 Summary');
        console.log(`   Scanned objects : ${report.scanned}`);
        console.log(`   Already in DB   : ${report.alreadyInDb}`);
        console.log(`   Skipped (dirs)  : ${report.skipped}`);
        if (dryRun) console.log(`   Would insert    : ${report.wouldInsert?.length ?? 0}`);
        else console.log(`   Inserted        : ${report.inserted}`);
        console.log(`   Failed          : ${report.failed.length}`);
        console.log(`   Duration        : ${(report.durationMs / 1000).toFixed(1)}s`);

        const outFile = path.join(process.cwd(), 'logs', `storage-sync-${Date.now()}.json`);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
        console.log(`\n💾 Report saved to ${outFile}`);

        await db.connection.close();
        process.exit(report.failed.length ? 1 : 0);
    } catch (error) {
        console.error('\n💥 Sync failed:', (error as Error).message);
        await db.connection.close().catch(() => { });
        process.exit(1);
    }
}

main();
