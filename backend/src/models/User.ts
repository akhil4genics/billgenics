import mongoose, { Schema, Document, Model } from 'mongoose';

export enum ELoginActivityStatus {
  SUCCESS = 'success',
  FAILURE = 'failure',
  LOCKED = 'locked',
  CHALLENGED = 'challenged',
  CHALLENGE_PASSED = 'challenge_passed',
  CHALLENGE_FAILED = 'challenge_failed',
}

export interface ILoginActivityEntry {
  ipAddress?: string;
  country?: string;
  userAgent?: string;
  status: ELoginActivityStatus;
  timestamp: Date;
}

/** Password lockout + sign-in audit trail. Written only with atomic updates (lib/loginSecurity.ts). */
export interface ILoginSecurity {
  failedLoginAttempts: number;
  lockedUntil?: Date | null;
  recentActivity: ILoginActivityEntry[];
}

/**
 * One-time-code challenge state, shared by sign-in (loginSession.mfaChallenge) and by
 * step-up confirmation of security changes (mfa.stepUpChallenge).
 */
export interface IMfaChallenge {
  /** Sign-in challenges are bound to the jti of the challengeToken held by the browser; step-up challenges have none. */
  jti: string | null;
  createdAt: Date;
  expiresAt: Date;
  attempts: number;
  emailCodeHash: string | null;
  emailCodeExpiresAt: Date | null;
  emailCodeSentAt: Date | null;
  emailSends: number;
}

export interface ITotpConfig {
  /** AES-256-GCM ciphertext of the TOTP seed (lib/mfaCrypto). Only loaded with MFA_SECRET_SELECT. */
  secretEnc: string;
  enabledAt: Date;
  /** Highest TOTP step accepted so far, so a code is never accepted twice. */
  lastUsedStep: number | null;
}

export interface IPendingTotp {
  secretEnc: string;
  createdAt: Date;
}

export interface IUserMfa {
  totp: ITotpConfig | null;
  /** Authenticator enrolment in progress (awaiting the first valid code). Only loaded with MFA_SECRET_SELECT. */
  pendingTotp: IPendingTotp | null;
  emailEnabled: boolean;
  /** HMACs of the unused backup codes. Absent until first issued; only loaded with MFA_SECRET_SELECT. */
  backupCodeHashes?: string[];
  /** Set after too many wrong codes; blocks every MFA verification until it passes. */
  lockedUntil: Date | null;
  stepUpChallenge: IMfaChallenge | null;
}

export interface ITrustedDevice {
  tokenHash: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
}

export interface ILoginSession {
  sessionToken?: string | null;
  sessionExpiresAt?: Date | null;
  registrationCode?: string | null;
  registrationCodeExpiresAt?: Date | null;
  passwordResetCode?: string | null;
  passwordResetCodeExpiresAt?: Date | null;
  loginSessionExpiresAt?: Date | null;
  loginSessionToken?: string;
  loggedInAt?: Date | null;
  mfaChallenge?: IMfaChallenge | null;
  /** jti of the last redeemed login ticket — tickets are single-use. */
  lastLoginTicketJti?: string | null;
}

export interface IUser extends Document {
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  password: string;
  activated: boolean;
  userVerified: boolean;
  adminUser: boolean;
  /** Admin deactivation — blocks sign-in and every data endpoint, independently of email verification. */
  disabled: boolean;
  name: string;
  loginSession: ILoginSession;
  loginSecurity: ILoginSecurity;
  mfa: IUserMfa;
  /** Browsers that may skip the second factor (30 days). */
  trustedDevices: ITrustedDevice[];
  dismissedRecurringSuggestions: string[];
  createdAt: Date;
  updatedAt: Date;
}

const LoginActivitySchema = new Schema<ILoginActivityEntry>(
  {
    ipAddress: { type: String },
    country: { type: String },
    userAgent: { type: String },
    status: { type: String, enum: Object.values(ELoginActivityStatus), required: true },
    timestamp: { type: Date, default: Date.now, required: true },
  },
  { _id: false }
);

const LoginSecuritySchema = new Schema<ILoginSecurity>(
  {
    failedLoginAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    recentActivity: { type: [LoginActivitySchema], default: [] },
  },
  { _id: false }
);

/**
 * Opt-in projection for the MFA secrets, which are `select: false` below so the many code paths
 * that load a User for other reasons never see them. Every MFA code path must load with this.
 *
 *  - `select: false` on a field nested in a single subdocument (mfa.totp.secretEnc) and on
 *    subdocument / array paths (mfa.pendingTotp, mfa.backupCodeHashes) is honoured by plain
 *    find/findOne/findById, and this '+path' string re-includes all three.
 *  - An explicit inclusive `.select('mfa')` also returns the secrets. Don't select `mfa` that way.
 *  - MFA writes go through dotted atomic `$set/$pull/$inc` (services/mfa.service.ts), never
 *    `doc.save()`. Two schema choices exist purely so that `save()` from an unrelated code path
 *    (password reset, email verification) stays safe on a doc loaded without this select:
 *    `secretEnc` is not `required` (subdocument validation still runs and the unselected field
 *    would fail it), and `backupCodeHashes` has `default: undefined` (Mongoose marks a non-null
 *    default applied at hydration as dirty and would `$set` `[]` over the real codes).
 */
export const MFA_SECRET_SELECT = '+mfa.totp.secretEnc +mfa.pendingTotp +mfa.backupCodeHashes';

const MfaChallengeSchema = new Schema<IMfaChallenge>(
  {
    jti: { type: String, default: null },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    emailCodeHash: { type: String, default: null },
    emailCodeExpiresAt: { type: Date, default: null },
    emailCodeSentAt: { type: Date, default: null },
    emailSends: { type: Number, default: 0 },
  },
  { _id: false }
);

const TotpSchema = new Schema<ITotpConfig>(
  {
    // Not `required`: see MFA_SECRET_SELECT. Always written together with enabledAt via $set.
    secretEnc: { type: String, select: false },
    enabledAt: { type: Date, required: true },
    lastUsedStep: { type: Number, default: null },
  },
  { _id: false }
);

const PendingTotpSchema = new Schema<IPendingTotp>(
  {
    secretEnc: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { _id: false }
);

const MfaSchema = new Schema<IUserMfa>(
  {
    totp: { type: TotpSchema, default: null },
    pendingTotp: { type: PendingTotpSchema, default: null, select: false },
    emailEnabled: { type: Boolean, default: false },
    // `default: undefined` (no implicit []): see MFA_SECRET_SELECT.
    backupCodeHashes: { type: [String], default: undefined, select: false },
    lockedUntil: { type: Date, default: null },
    stepUpChallenge: { type: MfaChallengeSchema, default: null },
  },
  { _id: false }
);

const TrustedDeviceSchema = new Schema<ITrustedDevice>(
  {
    tokenHash: { type: String, required: true },
    createdAt: { type: Date, required: true },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { _id: false }
);

const LoginSessionSchema = new Schema<ILoginSession>(
  {
    sessionToken: { type: String, default: null },
    sessionExpiresAt: { type: Date, default: null },
    registrationCode: { type: String, default: null },
    registrationCodeExpiresAt: { type: Date, default: null },
    passwordResetCode: { type: String, default: null },
    passwordResetCodeExpiresAt: { type: Date, default: null },
    loginSessionExpiresAt: { type: Date, default: null },
    loginSessionToken: { type: String, default: '' },
    loggedInAt: { type: Date, default: null },
    mfaChallenge: { type: MfaChallengeSchema, default: null },
    lastLoginTicketJti: { type: String, default: null },
  },
  { _id: false }
);

const UserSchema = new Schema<IUser>(
  {
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    password: { type: String, required: true },
    activated: { type: Boolean, default: false },
    userVerified: { type: Boolean, default: false },
    adminUser: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    name: { type: String, required: true, trim: true },
    loginSession: { type: LoginSessionSchema, default: () => ({}) },
    loginSecurity: { type: LoginSecuritySchema, default: () => ({}) },
    mfa: { type: MfaSchema, default: () => ({}) },
    trustedDevices: { type: [TrustedDeviceSchema], default: [] },
    dismissedRecurringSuggestions: { type: [String], default: [] },
  },
  {
    timestamps: true,
  }
);

const User: Model<IUser> = mongoose.models.User || mongoose.model<IUser>('User', UserSchema);

export default User;
