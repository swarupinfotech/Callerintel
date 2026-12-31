import type { AuthChannel } from '../types/auth';

export interface OtpSendRequest {
  /** Normalized destination: E.164 phone number or lowercase email address. */
  destination: string;
  channel: AuthChannel;
}

export interface OtpSendResult {
  challengeId: string;
  /** Optional ISO-8601 expiry returned by the provider. */
  expiresAt?: string;
  /** Only the development provider supplies this. Never returned by the HTTP provider. */
  developmentCode?: string;
}

export interface OtpVerifyRequest {
  destination: string;
  challengeId: string;
  code: string;
}

export interface OtpVerifyResult {
  verified: boolean;
}

/**
 * Authorized OTP delivery and verification provider. The toolkit never creates
 * its own production OTP transport; deployments must configure an approved
 * SMS/email authentication provider over HTTP.
 */
export interface OtpAuthProvider {
  readonly name: string;
  readonly kind: 'http' | 'development';
  sendOtp(input: OtpSendRequest): Promise<OtpSendResult>;
  verifyOtp(input: OtpVerifyRequest): Promise<OtpVerifyResult>;
}
