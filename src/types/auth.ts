export const SCOPES = ['search', 'bulk', 'history', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export const USER_ROLES = ['user', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export type AuthChannel = 'sms' | 'email';

export interface PublicUser {
  id: number;
  identifierMasked: string;
  role: UserRole;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SessionInfo {
  expiresAt: string;
}

export interface AuthenticatedSession {
  user: PublicUser;
  expiresAt: string;
  tokenHash: string;
}

export interface LoginRequestResult {
  challengeId: string;
  expiresAt: string;
  channel: AuthChannel;
  destinationMasked: string;
  message: string;
  /**
   * Present only when the non-production development OTP provider is active.
   * Production configuration rejects that provider.
   */
  developmentCode?: string;
}

export interface LoginVerifyResult {
  token: string;
  tokenType: 'Bearer';
  expiresAt: string;
  user: PublicUser;
}

export interface ApiKeyDefinition {
  id: string;
  secret: string;
  scopes: Scope[];
}

/** Public API-key metadata. Secret material and hashes are never included. */
export interface ApiKeyMetadata {
  id: string;
  name: string;
  scopes: Scope[];
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** Returned only once, immediately after creation or rotation. */
export interface CreatedApiKey extends ApiKeyMetadata {
  secret: string;
}

export interface Principal {
  type: 'apiKey' | 'user';
  /** Stable pseudonymous identifier used for history ownership and quotas. */
  id: string;
  scopes: Scope[];
  keyId?: string;
  /** Owning account for user sessions and account-owned API keys. */
  userId?: number;
  /** Billing account (`user:<id>`) whose subscription governs monthly quota/rates. */
  billingAccountId?: string;
  identifierMasked?: string;
  /** Only present for browser/CLI session principals; never logged. */
  sessionHash?: string;
}

export function scopesForRole(role: UserRole): Scope[] {
  return role === 'admin' ? ['search', 'bulk', 'history', 'admin'] : ['search', 'bulk', 'history'];
}
