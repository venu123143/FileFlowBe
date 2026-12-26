import {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    CreateMultipartUploadCommand,
    ListPartsCommand,
    UploadPartCommand,
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CopyObjectCommand,
    type PutObjectCommandInput,
    HeadObjectCommand,
    ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import config from "@/config/config";
import crypto from "crypto";
import constants from "@/global/constants";
import { type IFile } from "@/services/upload.service";
import slugify from "slugify"; // npm i slugify
import path from "path";

export interface ChunkMetadata {
    chunkNumber: number;
    totalChunks: number;
    fileSize: number;
    originalFileName: string;
    mimeType: string;
    checksum: string
}

export enum FolderNameEnum {
    FILES = "files",
    VIDEOS = "videos",
    IMAGES = "images",
    DOCUMENTS = "documents"
}

export class S3Service {
    private s3Client: S3Client;

    constructor() {
        this.s3Client = new S3Client({
            endpoint: config.S3.ENDPOINT,
            region: config.S3.REGION,
            credentials: {
                accessKeyId: config.S3.TOKEN_ID,
                secretAccessKey: config.S3.SECRET_KEY,
                // accountId: config.S3.ACCOUNT_ID
            },
            forcePathStyle: true,
        });
    }

    public buildCDNUrl(key: string): string {
        return `${config.S3.CDN_URL}/${key}`;
    }

    /**
     * Sanitizes metadata values to ensure they're valid for HTTP headers.
     * HTTP headers cannot contain certain characters like non-ASCII, control characters, etc.
     */
    private sanitizeMetadataValue(value: string): string {
        // Replace non-ASCII and control characters with safe equivalents
        // Keep only alphanumeric, spaces, hyphens, underscores, and periods
        return value
            .replace(/[^\x20-\x7E]/g, '') // Remove non-printable ASCII
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_') // Replace invalid chars with underscore
            .substring(0, 2000); // AWS metadata value limit is 2KB
    }

    private calculateChunkChecksum(chunkBuffer: Buffer<ArrayBuffer>): string {
        const hash = crypto.createHash('sha256');
        hash.update(chunkBuffer);
        return hash.digest('hex');
    }

    public async uploadFile(file: IFile): Promise<string> {
        // Sanitize original name for HTTP header compatibility
        const sanitizedOriginalName = this.sanitizeMetadataValue(file.originalName);

        const params: PutObjectCommandInput = {
            Bucket: config.S3.BUCKET_NAME,
            Key: `${FolderNameEnum.FILES}/${file.filename}`,
            Body: file.buffer,
            ContentType: file.mimetype,
            Metadata: {
                originalName: sanitizedOriginalName,
                uploadedAt: new Date().toISOString(),
                size: file.size.toString(),
            },
            CacheControl: 'public, max-age=31536000, immutable',
        };

        await this.s3Client.send(new PutObjectCommand(params));
        return `${FolderNameEnum.FILES}/${file.filename}`;
    }

    public async uploadBuffer(
        key: string,
        buffer: Buffer,
        fileName: string,
        mimeType: string,
        folder: FolderNameEnum = FolderNameEnum.FILES,
        cacheControl: string = 'public, max-age=31536000, immutable'
    ): Promise<string> {
        const path = `${folder}/${key}`;
        // Sanitize original name for HTTP header compatibility
        const sanitizedOriginalName = this.sanitizeMetadataValue(fileName);

        const params = {
            Bucket: config.S3.BUCKET_NAME,
            Key: path,
            Body: buffer,
            ContentType: mimeType,
            Metadata: {
                originalName: sanitizedOriginalName,
                uploadedAt: new Date().toISOString(),
                size: buffer.length.toString(),
            },
            CacheControl: cacheControl,
        };

        await this.s3Client.send(new PutObjectCommand(params));
        return this.buildCDNUrl(path);
    }

    public async uploadStream(
        key: string,
        stream: any,
        fileName: string,
        mimeType: string,
        size: number,
        folder: FolderNameEnum = FolderNameEnum.FILES,
        cacheControl: string = 'public, max-age=31536000, immutable'
    ): Promise<string> {
        const path = `${folder}/${key}`;
        const sanitizedOriginalName = this.sanitizeMetadataValue(fileName);

        const params = {
            Bucket: config.S3.BUCKET_NAME,
            Key: path,
            Body: stream,
            ContentType: mimeType,
            ContentLength: size, // Required for streaming
            Metadata: {
                originalName: sanitizedOriginalName,
                uploadedAt: new Date().toISOString(),
                size: size.toString(),
            },
            CacheControl: cacheControl,
        };

        await this.s3Client.send(new PutObjectCommand(params));
        return this.buildCDNUrl(path);
    }

    public async getFileUrl(key: string, expiresIn: number = 3600, downloadFileName?: string): Promise<string> {
        const safeName = downloadFileName
            ? path.basename(downloadFileName).replace(/["\r\n\\]/g, '_').trim() || 'download'
            : undefined;
        const command = new GetObjectCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            ...(safeName ? { ResponseContentDisposition: `attachment; filename="${safeName}"` } : {}),
        });
        return await getSignedUrl(this.s3Client, command, { expiresIn });
    }

    public async getMetadata(key: string) {
        const command = new HeadObjectCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
        });
        const response = await this.s3Client.send(command);
        return {
            contentType: response.ContentType,
            contentLength: response.ContentLength,
            cacheControl: response.CacheControl,
            lastModified: response.LastModified,
            metadata: response.Metadata,
            etag: response.ETag,
        };
    }

    public async updateObjectCacheControl(
        key: string,
        cacheControl: string = 'public, max-age=31536000, immutable',
        contentType?: string
    ): Promise<void> {
        const existing = await this.getMetadata(key);
        const encodedKey = key.split('/').map(encodeURIComponent).join('/');
        await this.s3Client.send(new CopyObjectCommand({
            Bucket: config.S3.BUCKET_NAME,
            CopySource: `${config.S3.BUCKET_NAME}/${encodedKey}`,
            Key: key,
            MetadataDirective: 'REPLACE',
            ContentType: contentType || existing.contentType || 'application/octet-stream',
            CacheControl: cacheControl,
            Metadata: existing.metadata,
        }));
    }

    public async deleteFile(key: string) {
        await this.s3Client.send(new DeleteObjectCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
        }));
        await this.purgeCDNCache([key]);
    }

    public async deleteFiles(keys: string[]) {
        if (keys.length === 0) return;
        const S3_DELETE_BATCH_SIZE = 1000;
        for (let i = 0; i < keys.length; i += S3_DELETE_BATCH_SIZE) {
            const batch = keys.slice(i, i + S3_DELETE_BATCH_SIZE);
            await this.s3Client.send(new DeleteObjectsCommand({
                Bucket: config.S3.BUCKET_NAME,
                Delete: {
                    Objects: batch.map(Key => ({ Key })),
                    Quiet: true,
                },
            }));
        }
        await this.purgeCDNCache(keys);
    }

    public async listFiles(folder?: FolderNameEnum, maxKeys: number = 1000, continuationToken?: string) {
        const command = new ListObjectsV2Command({
            Bucket: config.S3.BUCKET_NAME,
            Prefix: folder ? `${folder}/` : undefined,
            MaxKeys: maxKeys,
            ContinuationToken: continuationToken,
        });

        const response = await this.s3Client.send(command);
        return {
            files: response.Contents?.map(obj => ({
                key: obj.Key!,
                size: obj.Size!,
                lastModified: obj.LastModified!,
                etag: obj.ETag!,
                storageClass: obj.StorageClass,
                owner: obj.Owner ? {
                    displayName: obj.Owner.DisplayName,
                    id: obj.Owner.ID
                } : undefined,
                cdnUrl: this.buildCDNUrl(obj.Key!),
                // Include all other S3 properties
                ...(obj as any)
            })) || [],
            isTruncated: response.IsTruncated || false,
            nextContinuationToken: response.NextContinuationToken,
            keyCount: response.KeyCount,
            maxKeys: response.MaxKeys,
            prefix: response.Prefix,
            delimiter: response.Delimiter,
            encodingType: response.EncodingType,
            commonPrefixes: response.CommonPrefixes,
        };
    }

    public async getAllFiles(folder?: string, maxKeys: number = 100, continuationToken?: string) {
        // Convert string folder name to FolderNameEnum if provided
        const folderEnum = folder ? (folder as FolderNameEnum) : undefined;
        return await this.listFiles(folderEnum, maxKeys, continuationToken);
    }

    public async initiateMultipartUpload(fileName: string, mimeType: string): Promise<{ uploadId: string | undefined; key: string }> {
        const ext = path.extname(fileName);  // e.g. ".mp4"
        const nameWithoutExt = path.basename(fileName, ext);
        const safeName = slugify(nameWithoutExt, {
            replacement: "_",  // replace invalid chars with underscore
            remove: /[<>:"/\\|?*\x00-\x1F]/g, // remove invalid S3 header characters
            lower: false,
            strict: true
        }) || 'file';
        const uniqueSuffix = `${Date.now()}_${Math.round(Math.random() * 1e9)}`;
        const key = `${FolderNameEnum.VIDEOS}/${safeName}_${uniqueSuffix}${ext}`;
        const { UploadId } = await this.s3Client.send(new CreateMultipartUploadCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            ContentType: mimeType,
            Metadata: {
                originalName: this.sanitizeMetadataValue(fileName),
                uploadStarted: new Date().toISOString(),
            },
            CacheControl: 'public, max-age=31536000, immutable',
        }));

        return { uploadId: UploadId, key };
    }

    public async getUploadedParts(uploadId: string, key: string) {
        const response = await this.s3Client.send(new ListPartsCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            UploadId: uploadId,
        }));

        return {
            parts: response.Parts?.map(part => ({
                PartNumber: part.PartNumber!,
                ETag: part.ETag!,
                Size: part.Size!,
                LastModified: part.LastModified,
            })) || [],
            initiator: response.Initiator,
            owner: response.Owner,
            storageClass: response.StorageClass,
        };
    }

    public async uploadChunk(uploadId: string, key: string, chunkBuffer: Buffer<ArrayBuffer>, metadata: ChunkMetadata) {
        const checksum = this.calculateChunkChecksum(chunkBuffer);
        const response = await this.s3Client.send(new UploadPartCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            PartNumber: metadata.chunkNumber,
            UploadId: uploadId,
            Body: chunkBuffer,
        }));

        if (!response.ETag) throw new Error('Failed to upload chunk');

        return {
            ETag: response.ETag,
            PartNumber: metadata.chunkNumber,
            Checksum: checksum,
        };
    }

    public async completeMultipartUpload(uploadId: string, key: string, parts: { ETag: string; PartNumber: number }[]) {
        const response = await this.s3Client.send(new CompleteMultipartUploadCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: {
                Parts: parts.sort((a, b) => a.PartNumber - b.PartNumber),
            }
        }));
        return response.Location;
    }

    public async abortMultipartUpload(uploadId: string, key: string) {
        await this.s3Client.send(new AbortMultipartUploadCommand({
            Bucket: config.S3.BUCKET_NAME,
            Key: key,
            UploadId: uploadId
        }));
    }

    private async purgeCDNCache(keys: string[]) {
        const apiToken = config.CLOUDFLARE.API_TOKEN?.trim();
        const zoneId = config.CLOUDFLARE.ZONE_ID?.trim();
        if (!apiToken || !zoneId) {
            console.warn('[CDN] Cloudflare API credentials not configured — skipping cache purge');
            return;
        }
        if (keys.length === 0) return;

        // Cloudflare's purge_cache endpoint accepts at most 30 URLs per request.
        const CF_PURGE_BATCH_SIZE = 30;
        const urls = keys.map(key => this.buildCDNUrl(key));

        for (let i = 0; i < urls.length; i += CF_PURGE_BATCH_SIZE) {
            const batch = urls.slice(i, i + CF_PURGE_BATCH_SIZE);
            try {
                const response = await fetch(
                    `${constants.CLOUDFLARE_BASE_URL}/zones/${zoneId}/purge_cache`,
                    {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${apiToken}`,
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({ files: batch }),
                    }
                );

                const result = await response.json() as { success: boolean; errors?: unknown[] };
                if (!result.success) {
                    // Best-effort: S3 deletion already succeeded, so don't abort DB cleanup
                    console.warn(`[CDN] Cloudflare cache purge failed: ${JSON.stringify(result.errors)}`);
                    return;
                }
            } catch (err) {
                console.warn('[CDN] Cloudflare cache purge request error:', (err as Error).message);
                return;
            }
        }

        console.log(`[CDN] Cache purged successfully (${urls.length} URL(s))`);
    }
}


export default new S3Service()