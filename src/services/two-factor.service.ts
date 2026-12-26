import crypto from 'crypto';
import QRCode from 'qrcode';
import { generateSecret, generateURI, verify } from 'otplib';
import config from '@/config/config';
import redisConn from '@/config/redis.config';
import redisConstants from '@/global/redis-constants';
import { encryptSecret, decryptSecret } from '@/utils/encryption';

const SETUP_TTL_SECONDS = 10 * 60; // 10 minutes to finish scanning & verifying QR
const LOGIN_TOKEN_TTL_SECONDS = 5 * 60; // 5 minutes to enter 2FA code at login
const MAX_LOGIN_ATTEMPTS = 5;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_EPOCH_TOLERANCE_SECONDS = 30; // ±1 step (±30s) for minor clock drift
const BACKUP_CODE_COUNT = 8;
const LAST_STEP_TTL_SECONDS = 90; // Prevent reusing the same TOTP code across its tolerance window

export interface TwoFactorSetupPayload {
    qrCodeDataUrl: string;
    manualEntryKey: string;
    issuer: string;
    accountName: string;
    expiresInSeconds: number;
}

/** Normalize user-entered backup code (uppercase, strip hyphens/spaces). */
function normalizeBackupCode(code: string): string {
    return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Hash a backup code with HMAC-SHA256 keyed by the 2FA encryption key. */
function hashBackupCode(plainCode: string): string {
    const normalized = normalizeBackupCode(plainCode);
    const key = crypto
        .createHash('sha256')
        .update(`backup-codes:${config.TWO_FACTOR.ENCRYPTION_KEY}`)
        .digest();
    return crypto.createHmac('sha256', key).update(normalized).digest('hex');
}

/** Constant-time string comparison for hex digests. */
function safeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** Generate N readable single-use recovery codes (e.g. `ABCD-EF12`) and their hashes. */
export function generateBackupCodes(count: number = BACKUP_CODE_COUNT): {
    plainCodes: string[];
    hashedCodes: string[];
} {
    // Exclude visually ambiguous characters (0, O, 1, I)
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const plainCodes: string[] = [];
    const hashedCodes: string[] = [];

    for (let i = 0; i < count; i++) {
        const bytes = crypto.randomBytes(8);
        let raw = '';
        for (let j = 0; j < 8; j++) {
            raw += alphabet[bytes[j]! % alphabet.length];
        }
        const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
        plainCodes.push(formatted);
        hashedCodes.push(hashBackupCode(formatted));
    }

    return { plainCodes, hashedCodes };
}

/**
 * Checks if `inputCode` matches one of the stored hashed backup codes.
 * Returns `{ valid, remainingCodes }` with the consumed code removed when valid.
 */
export function consumeBackupCode(
    storedHashes: string[] | null | undefined,
    inputCode: string
): { valid: boolean; remainingCodes: string[] } {
    if (!Array.isArray(storedHashes) || storedHashes.length === 0) {
        return { valid: false, remainingCodes: [] };
    }

    const candidateHash = hashBackupCode(inputCode);
    const matchIndex = storedHashes.findIndex((h) => {
        try {
            return safeEqualHex(h, candidateHash);
        } catch {
            return false;
        }
    });

    if (matchIndex === -1) {
        return { valid: false, remainingCodes: storedHashes };
    }

    const remainingCodes = storedHashes.filter((_, idx) => idx !== matchIndex);
    return { valid: true, remainingCodes };
}

/**
 * Generate a fresh Base32 TOTP secret, build the standard `otpauth://` URI,
 * render a PNG QR data URL locally (no third-party QR services), and stash the
 * encrypted pending secret in Redis with a 10-minute TTL.
 */
export async function createSetupChallenge(
    userId: string,
    email: string
): Promise<TwoFactorSetupPayload> {
    const issuer = config.TWO_FACTOR.ISSUER || 'FileFlow';
    const secret = generateSecret();
    const otpauthUrl = generateURI({
        issuer,
        label: email,
        secret,
        algorithm: 'sha1',
        digits: 6,
        period: TOTP_PERIOD_SECONDS,
    });

    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
    });

    const client = redisConn.getClient();
    const setupKey = `${redisConstants.TWO_FACTOR_SETUP_PREFIX}${userId}`;
    await client.set(setupKey, encryptSecret(secret), 'EX', SETUP_TTL_SECONDS);

    return {
        qrCodeDataUrl,
        manualEntryKey: secret,
        issuer,
        accountName: email,
        expiresInSeconds: SETUP_TTL_SECONDS,
    };
}

/** Retrieve and decrypt the pending setup secret from Redis (if not expired). */
export async function getPendingSetupSecret(userId: string): Promise<string | null> {
    const client = redisConn.getClient();
    const setupKey = `${redisConstants.TWO_FACTOR_SETUP_PREFIX}${userId}`;
    const encrypted = await client.get(setupKey);
    if (!encrypted) return null;
    return decryptSecret(encrypted);
}

/** Delete the pending setup secret once setup is verified. */
export async function clearPendingSetupSecret(userId: string): Promise<void> {
    const client = redisConn.getClient();
    const setupKey = `${redisConstants.TWO_FACTOR_SETUP_PREFIX}${userId}`;
    await client.del(setupKey);
}

/** Verify a 6-digit TOTP code against a plaintext Base32 secret. */
export async function verifyTotpToken(
    plainSecret: string,
    code: string,
    userIdForReplayCheck?: string
): Promise<boolean> {
    const cleaned = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleaned)) {
        return false;
    }

    let afterTimeStep: number | undefined;
    const client = userIdForReplayCheck ? redisConn.getClient() : null;
    const lastStepKey = userIdForReplayCheck
        ? `${redisConstants.TWO_FACTOR_LAST_STEP_PREFIX}${userIdForReplayCheck}`
        : null;

    if (client && lastStepKey) {
        const storedStep = await client.get(lastStepKey);
        if (storedStep) {
            const parsed = Number(storedStep);
            if (Number.isFinite(parsed)) {
                afterTimeStep = parsed;
            }
        }
    }

    const result = await verify({
        secret: plainSecret,
        token: cleaned,
        epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS,
        period: TOTP_PERIOD_SECONDS,
        digits: 6,
        algorithm: 'sha1',
        ...(afterTimeStep !== undefined ? { afterTimeStep } : {}),
    });

    if (!result.valid) {
        return false;
    }

    // Record accepted time step to block replay within the same window
    if (client && lastStepKey && 'timeStep' in result && typeof result.timeStep === 'number') {
        await client.set(lastStepKey, String(result.timeStep), 'EX', LAST_STEP_TTL_SECONDS);
    } else if (client && lastStepKey) {
        const fallbackStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
        await client.set(lastStepKey, String(fallbackStep), 'EX', LAST_STEP_TTL_SECONDS);
    }

    return true;
}

/** Helper to verify against an encrypted secret stored in PostgreSQL. */
export async function verifyEncryptedTotp(
    encryptedSecret: string,
    code: string,
    userIdForReplayCheck?: string
): Promise<boolean> {
    const plainSecret = decryptSecret(encryptedSecret);
    return verifyTotpToken(plainSecret, code, userIdForReplayCheck);
}

/** Create a short-lived single-use login challenge token stored in Redis. */
export async function createLoginChallenge(userId: string): Promise<{
    mfaToken: string;
    expiresInSeconds: number;
}> {
    const mfaToken = crypto.randomBytes(32).toString('hex');
    const client = redisConn.getClient();
    await client.set(
        `${redisConstants.TWO_FACTOR_LOGIN_PREFIX}${mfaToken}`,
        userId,
        'EX',
        LOGIN_TOKEN_TTL_SECONDS
    );
    await client.set(
        `${redisConstants.TWO_FACTOR_ATTEMPTS_PREFIX}${mfaToken}`,
        '0',
        'EX',
        LOGIN_TOKEN_TTL_SECONDS
    );
    return { mfaToken, expiresInSeconds: LOGIN_TOKEN_TTL_SECONDS };
}

/** Look up the userId associated with an active `mfaToken`. */
export async function getLoginChallengeUserId(mfaToken: string): Promise<string | null> {
    const client = redisConn.getClient();
    return client.get(`${redisConstants.TWO_FACTOR_LOGIN_PREFIX}${mfaToken}`);
}

/**
 * Record a failed 2FA login attempt.
 * Invalidates the `mfaToken` once `MAX_LOGIN_ATTEMPTS` is reached.
 */
export async function recordFailedLoginAttempt(mfaToken: string): Promise<{
    attemptsRemaining: number;
    locked: boolean;
}> {
    const client = redisConn.getClient();
    const attemptsKey = `${redisConstants.TWO_FACTOR_ATTEMPTS_PREFIX}${mfaToken}`;
    const attempts = await client.incr(attemptsKey);
    const remaining = Math.max(0, MAX_LOGIN_ATTEMPTS - attempts);

    if (attempts >= MAX_LOGIN_ATTEMPTS) {
        await clearLoginChallenge(mfaToken);
        return { attemptsRemaining: 0, locked: true };
    }

    return { attemptsRemaining: remaining, locked: false };
}

/** Remove a login challenge token and its attempt counter from Redis. */
export async function clearLoginChallenge(mfaToken: string): Promise<void> {
    const client = redisConn.getClient();
    await client.del(
        `${redisConstants.TWO_FACTOR_LOGIN_PREFIX}${mfaToken}`,
        `${redisConstants.TWO_FACTOR_ATTEMPTS_PREFIX}${mfaToken}`
    );
}

export default {
    encryptSecret,
    decryptSecret,
    generateBackupCodes,
    consumeBackupCode,
    createSetupChallenge,
    getPendingSetupSecret,
    clearPendingSetupSecret,
    verifyTotpToken,
    verifyEncryptedTotp,
    createLoginChallenge,
    getLoginChallengeUserId,
    recordFailedLoginAttempt,
    clearLoginChallenge,
};
