import type { InferSchemaType } from "@/utils/validation";
import { type Context } from "hono";
import res from "@/utils/response";
import userDtoValidation from "@/validation/user.validation";
import userRepository from "@/repository/user.repository";
import userService from "@/services/user.service";
import twoFactorService from "@/services/two-factor.service";
import type { IUserAttributes } from "@/models/User.model";
import { getValidPinSession, getSessionData, removeSessionData, setSessionData, type PinSessionData } from "@/core/session";


/**
 * Signs up a user.
 * @param c - Hono context
 * @returns user created successfully
 */
const Signup = async (c: Context) => {
    try {
        // Get the validated phone number from the request
        type SendOtpBody = InferSchemaType<typeof userDtoValidation.signupValidation>;
        const { email, password, avatar_url, display_name } = c.get('validated') as SendOtpBody;
        // Check if user exists and account status
        const user = await userRepository.findUserByEmail(email);
        if (user) {
            return res.FailureResponse(c, 400, {
                message: "User already exists",
            });
        }

        // Hash the password
        const passwordHash = await userService.hashPassword(password);

        // Create user
        await userRepository.createUser(email, passwordHash, avatar_url, display_name);

        return res.SuccessResponse(c, 201, {
            message: "User created successfully",
            data: {},
        });
    } catch (error) {
        // Handle any errors with a failure response
        return res.FailureResponse(c, 500, {
            message: "Internal Server Error",
            error: error instanceof Error ? error.message : "Unknown error",
        });
    }
}

const Login = async (c: Context) => {
    try {
        type LoginBody = InferSchemaType<typeof userDtoValidation.loginValidation>;
        const { email, password } = c.get('validated') as LoginBody;

        // Check if user exists
        const user = await userRepository.findUserByEmail(email);
        if (!user) {
            return res.FailureResponse(c, 400, {
                message: "User not found",
            });
        }

        // Verify password
        const isPasswordCorrect = await userService.verifyPassword(password, user.password_hash);
        if (!isPasswordCorrect) {
            return res.FailureResponse(c, 400, {
                message: "Invalid password",
            });
        }

        // If 2FA is enabled on this account, return a short-lived challenge token instead of JWTs
        if (user.two_factor_enabled && user.two_factor_secret) {
            const challenge = await twoFactorService.createLoginChallenge(user.id);
            return res.SuccessResponse(c, 200, {
                message: "Two-factor authentication required",
                data: {
                    requires_two_factor: true,
                    mfa_token: challenge.mfaToken,
                    expires_in: challenge.expiresInSeconds,
                    email: user.email,
                },
            });
        }

        // Get metadata for token generation
        const ip = c.req.header("x-forwarded-for") || c.req.header("x-real-ip") || c.env?.ip;
        const userAgent = c.req.header("user-agent");

        // Generate session with refresh token
        const safeUser = userRepository.sanitizeUser(user);
        const session = await userService.generateSession(safeUser as unknown as IUserAttributes, { ip, userAgent });

        return res.SuccessResponse(c, 200, {
            message: "Login successful",
            data: {
                access_token: session.jwt_token,
                refresh_token: session.refresh_token,
                expires_at: session.expiresAt,
                refresh_expires_at: session.refreshExpiresAt,
                user: safeUser
            },
        });

    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const getAllUsers = async (c: Context) => {
    try {
        const validated = c.get('validatedQuery') as InferSchemaType<typeof userDtoValidation.getAllUsersValidation>;
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        const users = await userRepository.getAllUsers(validated, user.id);
        return res.SuccessResponse(c, 200, { message: "Users retrieved successfully", data: users });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const logout = async (c: Context) => {
    try {
        // Get user from context (set by auth middleware)
        const user = c.get('user');
        if (!user) {
            return res.FailureResponse(c, 401, {
                message: "User not authenticated.",
            });
        }

        // Get the session token from Authorization header
        const authorization = c.req.header("Authorization");
        const sessionToken = authorization!.split(" ")[1];
        if (!sessionToken) {
            return res.FailureResponse(c, 401, {
                message: "Session token not found.",
            });
        }

        // Perform logout (deactivate session in DB and remove from Redis)
        const logoutSuccess = await userService.logout(user.id, sessionToken, c.get('session_id'));

        if (!logoutSuccess) {
            return res.FailureResponse(c, 500, {
                message: "Logout failed. Please try again.",
            });
        }

        // Return success response for logout
        return res.SuccessResponse(c, 200, {
            message: "Logout successful",
            data: {
                user_id: user.id,
                email: user.email,
            },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const logoutAll = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        await userService.logoutAllSessions(user.id);
        return res.SuccessResponse(c, 200, { message: "Logout all sessions successful", data: {} });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const verifyPin = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        // Check if user has set a PIN
        if (!user.pin_hash) {
            return res.FailureResponse(c, 400, {
                message: "PIN not set. Please set your PIN first."
            });
        }

        type VerifyPinBody = InferSchemaType<typeof userDtoValidation.verifyPinValidation>;
        const { pin } = c.get('validated') as VerifyPinBody;

        // Verify the PIN
        const isPinCorrect = await userService.verifyPin(user, pin);
        if (!isPinCorrect) {
            return res.FailureResponse(c, 400, { message: "Invalid PIN" });
        }
        // Get session from context (set by session middleware)
        // The session middleware automatically reads from cookies and makes it available here
        const session = c.get('session');
        if (!session) {
            return res.FailureResponse(c, 500, { message: "Session not available" });
        }

        // Create session data as a single JSON object
        const sessionData = {
            user_id: user.id,
            email: user.email,
            pin_verified: true,
            verified_at: new Date().toISOString()
        };

        // Set session data - this will automatically save to cookie via hono-sessions
        await setSessionData(session, 'pin_session', sessionData);

        // The session middleware will automatically set the cookie in the response
        // The cookie name is 'fileflow_session' as defined in session.ts

        return res.SuccessResponse(c, 200, {
            message: "PIN verified successfully. Session created.",
            data: {
                user_id: user.id,
                email: user.email
            }
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const setPin = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        type SetPinBody = InferSchemaType<typeof userDtoValidation.setPinValidation>;
        const { pin } = c.get('validated') as SetPinBody;

        const pinSet = await userService.setPin(user.id, pin);

        if (!pinSet) {
            return res.FailureResponse(c, 500, { message: "Failed to set PIN. Please try again." });
        }

        return res.SuccessResponse(c, 200, {
            message: "PIN set successfully",
            data: {}
        });
    } catch (error) {
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const changePin = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }
        type ChangePinBody = InferSchemaType<typeof userDtoValidation.changePinValidation>;
        const { old_pin, new_pin } = c.get('validated') as ChangePinBody;
        const isPinCorrect = await userService.verifyPin(user, old_pin);
        if (!isPinCorrect) {
            return res.FailureResponse(c, 400, { message: "Invalid PIN" });
        }
        const pinChanged = await userService.setPin(user.id, new_pin);
        if (!pinChanged) {
            return res.FailureResponse(c, 500, { message: "Failed to change PIN. Please try again." });
        }
        return res.SuccessResponse(c, 200, { message: "PIN changed successfully", data: {} });
    }
    catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
}

const getSession = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }
        const session = c.get('session');
        if (!session) {
            return res.FailureResponse(c, 401, { message: "Session not available." });
        }
        const pinSession = await getValidPinSession(session);
        if (!pinSession) {
            return res.FailureResponse(c, 403, { message: "PIN not verified or session expired. Please verify your PIN to continue." });
        }
        return res.SuccessResponse(c, 200, { message: "Session retrieved successfully", data: { user: userRepository.sanitizeUser(user), session: pinSession } });
    } catch (error) {
        return res.FailureResponse(c, 500, { message: "Internal server error", error: error instanceof Error ? error.message : "Unknown error" });
    }
}


/**
 * POST /auth/user/revoke-session
 *
 * Clears the PIN session, re-locking private files. The login session is left
 * alone -- this is the counterpart to verifyPin, not a logout.
 *
 * Deliberately NOT behind pinSessionMiddleware: an already-expired session must
 * still be clearable (that middleware would answer 403 and leave the cookie in
 * place), and revoking twice is a no-op rather than an error.
 */
const revokeSession = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        const session = c.get('session');
        if (!session) {
            return res.FailureResponse(c, 401, { message: "Session not available." });
        }

        // Read the raw value rather than getValidPinSession: that helper deletes
        // an expired session as a side effect, and we only want to report whether
        // there was anything to revoke.
        const pinSession = await getSessionData<PinSessionData>(session, 'pin_session');

        await removeSessionData(session);

        return res.SuccessResponse(c, 200, {
            message: "PIN session revoked successfully",
            data: { was_active: Boolean(pinSession?.pin_verified) }
        });
    } catch (error) {
        return res.FailureResponse(c, 500, {
            message: "Internal server error",
            error: error instanceof Error ? error.message : "Unknown error"
        });
    }
}

/**
 * POST /auth/login/verify-2fa
 * Completes login for a 2FA-enabled user using either a 6-digit TOTP code or a single-use backup code.
 */
const verifyTwoFactorLogin = async (c: Context) => {
    try {
        type VerifyLoginBody = InferSchemaType<typeof userDtoValidation.verifyTwoFactorLoginValidation>;
        const { mfa_token, code } = c.get('validated') as VerifyLoginBody;

        const userId = await twoFactorService.getLoginChallengeUserId(mfa_token);
        if (!userId) {
            return res.FailureResponse(c, 401, {
                message: "2FA session expired. Please sign in again.",
            });
        }

        const user = await userRepository.findUserById(userId);
        if (!user || !user.two_factor_enabled || !user.two_factor_secret) {
            await twoFactorService.clearLoginChallenge(mfa_token);
            return res.FailureResponse(c, 401, {
                message: "Two-factor authentication is not active for this account.",
            });
        }

        const trimmed = code.trim();
        let isValid = false;
        let usedBackupCode = false;

        if (/^\d{6}$/.test(trimmed)) {
            isValid = await twoFactorService.verifyEncryptedTotp(user.two_factor_secret, trimmed, user.id);
        }

        if (!isValid) {
            const backup = twoFactorService.consumeBackupCode(user.two_factor_backup_codes, trimmed);
            if (backup.valid) {
                isValid = true;
                usedBackupCode = true;
                await userRepository.updateTwoFactorBackupCodes(user.id, backup.remainingCodes);
            }
        }

        if (!isValid) {
            const attempt = await twoFactorService.recordFailedLoginAttempt(mfa_token);
            return res.FailureResponse(c, 400, {
                message: attempt.locked
                    ? "Too many invalid attempts. Please sign in again."
                    : `Invalid verification code. ${attempt.attemptsRemaining} attempt(s) remaining.`,
                locked: attempt.locked,
                attempts_remaining: attempt.attemptsRemaining,
            });
        }

        // Single-use login challenge token
        await twoFactorService.clearLoginChallenge(mfa_token);

        const ip = c.req.header("x-forwarded-for") || c.req.header("x-real-ip") || c.env?.ip;
        const userAgent = c.req.header("user-agent");
        const safeUser = userRepository.sanitizeUser(user);
        const session = await userService.generateSession(safeUser as unknown as IUserAttributes, { ip, userAgent });

        return res.SuccessResponse(c, 200, {
            message: usedBackupCode
                ? "Login successful using a backup code"
                : "Login successful",
            data: {
                access_token: session.jwt_token,
                refresh_token: session.refresh_token,
                expires_at: session.expiresAt,
                refresh_expires_at: session.refreshExpiresAt,
                user: safeUser,
                used_backup_code: usedBackupCode,
            },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

/**
 * GET /auth/2fa/status
 * Returns whether 2FA is enabled for the current user and how many backup codes remain.
 */
const getTwoFactorStatus = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        const backupRemaining = Array.isArray(user.two_factor_backup_codes)
            ? user.two_factor_backup_codes.length
            : 0;

        return res.SuccessResponse(c, 200, {
            message: "2FA status retrieved successfully",
            data: {
                enabled: Boolean(user.two_factor_enabled),
                verified_at: user.two_factor_verified_at ?? null,
                backup_codes_remaining: user.two_factor_enabled ? backupRemaining : 0,
            },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

/**
 * POST /auth/2fa/setup
 * Generates a TOTP secret and QR code data URL and stores the pending secret in Redis (10 min).
 */
const setupTwoFactor = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        if (user.two_factor_enabled) {
            return res.FailureResponse(c, 400, {
                message: "Two-factor authentication is already enabled. Disable it first to reconfigure.",
            });
        }

        const setup = await twoFactorService.createSetupChallenge(user.id, user.email);

        return res.SuccessResponse(c, 200, {
            message: "Scan the QR code with your authenticator app and enter the 6-digit code to finish setup.",
            data: setup,
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

/**
 * POST /auth/2fa/verify-setup
 * Verifies the first 6-digit TOTP code against the pending setup secret, persists
 * the encrypted secret + 8 hashed backup codes, and returns the plain backup codes ONCE.
 */
const verifyTwoFactorSetup = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        if (user.two_factor_enabled) {
            return res.FailureResponse(c, 400, {
                message: "Two-factor authentication is already enabled.",
            });
        }

        type VerifySetupBody = InferSchemaType<typeof userDtoValidation.verifyTwoFactorSetupValidation>;
        const { code } = c.get('validated') as VerifySetupBody;

        const pendingSecret = await twoFactorService.getPendingSetupSecret(user.id);
        if (!pendingSecret) {
            return res.FailureResponse(c, 400, {
                message: "2FA setup session expired. Please start setup again.",
            });
        }

        const isValid = await twoFactorService.verifyTotpToken(pendingSecret, code);
        if (!isValid) {
            return res.FailureResponse(c, 400, {
                message: "Invalid 6-digit code. Please check your authenticator app clock and try again.",
            });
        }

        const { plainCodes, hashedCodes } = twoFactorService.generateBackupCodes(8);
        const encryptedSecret = twoFactorService.encryptSecret(pendingSecret);
        const verifiedAt = new Date();

        await userRepository.updateTwoFactorSettings(user.id, {
            two_factor_enabled: true,
            two_factor_secret: encryptedSecret,
            two_factor_backup_codes: hashedCodes,
            two_factor_verified_at: verifiedAt,
        });

        await twoFactorService.clearPendingSetupSecret(user.id);

        return res.SuccessResponse(c, 200, {
            message: "Two-factor authentication enabled successfully",
            data: {
                enabled: true,
                verified_at: verifiedAt,
                backup_codes: plainCodes,
                backup_codes_remaining: plainCodes.length,
            },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

/**
 * POST /auth/2fa/disable
 * Disables 2FA after confirming the user's current password AND a valid TOTP or backup code.
 */
const disableTwoFactor = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        if (!user.two_factor_enabled || !user.two_factor_secret) {
            return res.FailureResponse(c, 400, {
                message: "Two-factor authentication is not enabled.",
            });
        }

        type DisableBody = InferSchemaType<typeof userDtoValidation.disableTwoFactorValidation>;
        const { password, code } = c.get('validated') as DisableBody;

        const isPasswordCorrect = await userService.verifyPassword(password, user.password_hash);
        if (!isPasswordCorrect) {
            return res.FailureResponse(c, 400, { message: "Invalid password" });
        }

        const trimmed = code.trim();
        let isCodeValid = false;

        if (/^\d{6}$/.test(trimmed)) {
            isCodeValid = await twoFactorService.verifyEncryptedTotp(user.two_factor_secret, trimmed, user.id);
        }

        if (!isCodeValid) {
            const backup = twoFactorService.consumeBackupCode(user.two_factor_backup_codes, trimmed);
            isCodeValid = backup.valid;
        }

        if (!isCodeValid) {
            return res.FailureResponse(c, 400, { message: "Invalid authenticator or backup code" });
        }

        await userRepository.updateTwoFactorSettings(user.id, {
            two_factor_enabled: false,
            two_factor_secret: null,
            two_factor_backup_codes: null,
            two_factor_verified_at: null,
        });

        return res.SuccessResponse(c, 200, {
            message: "Two-factor authentication disabled successfully",
            data: { enabled: false, backup_codes_remaining: 0 },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

/**
 * POST /auth/2fa/backup-codes/regenerate
 * Replaces all existing backup codes after confirming current password + 6-digit TOTP code.
 */
const regenerateTwoFactorBackupCodes = async (c: Context) => {
    try {
        const user = c.get('user') as IUserAttributes;
        if (!user) {
            return res.FailureResponse(c, 401, { message: "User not authenticated." });
        }

        if (!user.two_factor_enabled || !user.two_factor_secret) {
            return res.FailureResponse(c, 400, {
                message: "Two-factor authentication is not enabled.",
            });
        }

        type RegenBody = InferSchemaType<typeof userDtoValidation.regenerateBackupCodesValidation>;
        const { password, code } = c.get('validated') as RegenBody;

        const isPasswordCorrect = await userService.verifyPassword(password, user.password_hash);
        if (!isPasswordCorrect) {
            return res.FailureResponse(c, 400, { message: "Invalid password" });
        }

        const isCodeValid = await twoFactorService.verifyEncryptedTotp(user.two_factor_secret, code, user.id);
        if (!isCodeValid) {
            return res.FailureResponse(c, 400, { message: "Invalid 6-digit authenticator code" });
        }

        const { plainCodes, hashedCodes } = twoFactorService.generateBackupCodes(8);
        await userRepository.updateTwoFactorBackupCodes(user.id, hashedCodes);

        return res.SuccessResponse(c, 200, {
            message: "Backup codes regenerated successfully",
            data: {
                backup_codes: plainCodes,
                backup_codes_remaining: plainCodes.length,
            },
        });
    } catch (error) {
        console.log(error);
        return res.FailureResponse(c, 500, { message: "Internal server error" });
    }
};

export default {
    Signup,
    Login,
    verifyTwoFactorLogin,
    getTwoFactorStatus,
    setupTwoFactor,
    verifyTwoFactorSetup,
    disableTwoFactor,
    regenerateTwoFactorBackupCodes,
    getAllUsers,
    logout,
    verifyPin,
    logoutAll,
    setPin,
    changePin,
    getSession,
    revokeSession
}