import crypto from 'crypto';
import config from '@/config/config';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // Recommended 96-bit IV for GCM

function getDerivedKey(): Buffer {
    const raw = config.TWO_FACTOR.ENCRYPTION_KEY;
    if (!raw) {
        throw new Error('TWO_FACTOR_ENCRYPTION_KEY is not configured');
    }
    return crypto.createHash('sha256').update(raw).digest();
}

/**
 * Encrypts a sensitive string using AES-256-GCM.
 * Returns base64 parts formatted as: `${iv}:${authTag}:${ciphertext}`
 */
export function encryptSecret(plaintext: string): string {
    const key = getDerivedKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

    let ciphertext = cipher.update(plaintext, 'utf8', 'base64');
    ciphertext += cipher.final('base64');
    const authTag = cipher.getAuthTag();

    return `${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext}`;
}

/**
 * Decrypts a string produced by `encryptSecret`.
 */
export function decryptSecret(encryptedValue: string): string {
    const parts = encryptedValue.split(':');
    if (parts.length !== 3) {
        throw new Error('Invalid encrypted secret format');
    }

    const [ivB64, authTagB64, ciphertext] = parts;
    if (!ivB64 || !authTagB64 || ciphertext === undefined) {
        throw new Error('Invalid encrypted secret payload');
    }

    const key = getDerivedKey();
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(authTagB64, 'base64');

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertext, 'base64', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

export default {
    encryptSecret,
    decryptSecret,
};
