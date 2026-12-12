import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';

import { OBJECT_STORAGE, ObjectStorageError, SELLER_CLAIMS_READER, logoObjectKey, type ObjectStorage, type SellerClaimsReader } from '@lib/contracts';
import { RateLimiter } from '@lib/platform/redis';
import { ServiceBusyError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError, UnprocessableError } from '@lib/shared';

import type { ProfileDto, UpdateProfileDto } from './dto/profile.dto';
import { ImageProcessingUnavailableError, processLogo, UndecodableImageError } from './logo-processor';
import { INVALID_LOGO_MESSAGE } from './logo-upload.interceptor';
import { BUSY_RETRY_AFTER_SECONDS, IDENTITY_CLOCK, LOGO_PROCESS_CONCURRENCY, LOGO_PROCESS_QUEUE_LIMIT, LOGO_USER_RATE_LIMIT, type IdentityClock } from '../../config/identity.options';
import { buildAccessClaims } from '../../domain/access-claims';
import { declaredTypeMatches, detectLogoFormat, LOGO_MAX_BYTES } from '../../domain/logo-image';
import { NOT_B2B_BUSINESS_FIELDS_MESSAGE, NOT_B2B_LOGO_MESSAGE, type ProfilePatch, type ProfileRecord } from '../../domain/profile';
import { PROFILE_REPOSITORY, type IProfileRepository } from '../../domain/repositories/profile.repository.interface';
import { Semaphore, SemaphoreQueueFullError } from '../../domain/semaphore';

export interface UploadedLogo {
  buffer: Buffer;
  mimetype: string;
}

/**
 * Errors that prove the swap transaction did not commit: our own refusal, a constraint violation (23xxx), a lock timeout (55P03), a deadlock
 * victim (40P01) or a cancelled statement (57014). Anything else (connection reset, timeout on the socket) is ambiguous.
 */
function isPreCommitFailure(error: unknown): boolean {
  if (error instanceof UnprocessableError) return true;
  const e = error as { code?: unknown; driverError?: { code?: unknown } } | null;
  const code = typeof e?.code === 'string' ? e.code : typeof e?.driverError?.code === 'string' ? e.driverError.code : '';
  return code.startsWith('23') || code === '55P03' || code === '40P01' || code === '57014';
}

/** One name per failure, for log lines: the class of the error, never its message (a message can carry a key or a URL). */
const errorClass = (error: unknown): string => (error instanceof ObjectStorageError ? `ObjectStorageError:${error.reason}` : error instanceof Error ? error.name : 'unknown');

/**
 * api-design/profile.md "Get own profile", "Update profile", "Upload business logo". The user is always the token `sub`.
 * `accountType` is read from the row, not from the token, for every decision here. It is branding only (BRD 12 #2): nothing
 * outside this file and the profile row reads it, and no price, cart or invoice path does.
 */
@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);

  private readonly imageLane = new Semaphore(LOGO_PROCESS_CONCURRENCY, LOGO_PROCESS_QUEUE_LIMIT);

  constructor(
    @Inject(PROFILE_REPOSITORY) private readonly repository: IProfileRepository,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(SELLER_CLAIMS_READER) private readonly sellers: SellerClaimsReader,
    private readonly limiter: RateLimiter,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
  ) {}

  async getProfile(userId: string): Promise<ProfileDto> {
    const record = await this.repository.findProfile(userId);
    if (record === null) {
      // A valid token for a deleted account: the same answer as no token.
      throw new UnauthorizedError('Authentication required.');
    }
    return this.toDto(record);
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<ProfileDto> {
    const patch: ProfilePatch = {};
    if (dto.fullName !== undefined) patch.fullName = dto.fullName;
    if (dto.preferredCurrency !== undefined) patch.preferredCurrency = dto.preferredCurrency;
    if (dto.businessName !== undefined) patch.businessName = dto.businessName;
    const outcome = await this.repository.updateProfile(userId, patch, this.clock());
    if (outcome.kind === 'NOT_FOUND') {
      throw new UnauthorizedError('Authentication required.');
    }
    if (outcome.kind === 'NOT_B2B') {
      throw new UnprocessableError(NOT_B2B_BUSINESS_FIELDS_MESSAGE);
    }
    return this.toDto(outcome.profile);
  }

  /**
   * Order: B2B check (422) -> per-user budget -> file checks (400) -> decode and re-encode -> put the NEW key -> swap the key in
   * the database under the per-user lock -> delete the OLD object. The new object exists before the row points at it, and the
   * old one is removed only after the commit, so a failure at any step leaves the row pointing at an object that exists. An
   * orphan (a put whose swap failed, an old object whose delete failed) is possible but harmless: it is never referenced.
   */
  async uploadLogo(userId: string, file: UploadedLogo | undefined): Promise<{ businessLogoUrl: string }> {
    const record = await this.repository.findProfile(userId);
    if (record === null) {
      throw new UnauthorizedError('Authentication required.');
    }
    if (record.accountType !== 'B2B') {
      throw new UnprocessableError(NOT_B2B_LOGO_MESSAGE);
    }
    await this.spendUploadBudget(userId);
    if (file === undefined || file.buffer.length === 0 || file.buffer.length > LOGO_MAX_BYTES) {
      throw new BadRequestException(INVALID_LOGO_MESSAGE);
    }
    const format = detectLogoFormat(file.buffer);
    if (format === null || !declaredTypeMatches(file.mimetype, format)) {
      throw new BadRequestException(INVALID_LOGO_MESSAGE);
    }
    const stored = await this.processBounded(userId, file.buffer, format);
    const key = logoObjectKey(userId, format.ext);
    await this.putOrThrow(key, stored, format.mime);

    let previousKey: string | null;
    try {
      const swapped = await this.repository.swapLogoKey(userId, key, this.clock());
      if (swapped.kind !== 'SWAPPED') {
        // The catch below deletes the new object: UnprocessableError is a known pre-commit refusal.
        throw new UnprocessableError(NOT_B2B_LOGO_MESSAGE);
      }
      previousKey = swapped.previousKey;
    } catch (error) {
      // Delete the new object only when the failure is known to have happened BEFORE the commit. A dropped connection or a timeout is
      // ambiguous: the commit may have succeeded and the row may already point at this key, so deleting would break the logo. An
      // orphan object is harmless (never referenced); a dangling key is not.
      if (isPreCommitFailure(error)) {
        await this.deleteQuietly(key);
      } else if (!(error instanceof UnprocessableError)) {
        this.logger.error(`Logo key swap failed, new object left in place: ${errorClass(error)}`);
      }
      throw error;
    }
    if (previousKey !== null && previousKey !== key) {
      if (previousKey.startsWith(`logos/${userId}/`)) {
        // Off the response path: the client does not wait for storage to clean up. Errors are swallowed and logged by class inside.
        void this.deleteQuietly(previousKey);
      } else {
        // The stored key is not under this user's prefix (corrupt or tampered row): never delete another account's object.
        this.logger.error('Logo delete skipped: stored key is outside the user prefix');
      }
    }
    return { businessLogoUrl: await this.presignOrThrow(key) };
  }

  private async toDto(record: ProfileRecord): Promise<ProfileDto> {
    const seller = record.roles.includes('SELLER') ? await this.sellers.findByUserId(record.id) : null;
    // The same derivation as the access token: the two can never disagree on a seller's standing.
    const claims = buildAccessClaims({ id: record.id, roles: record.roles, emailVerified: record.emailVerified, accountType: record.accountType }, seller);
    const isB2B = record.accountType === 'B2B';
    return {
      id: record.id,
      email: record.email,
      fullName: record.fullName,
      roles: record.roles,
      emailVerified: record.emailVerified,
      accountType: record.accountType === 'B2B' ? 'B2B' : 'B2C',
      sellerKycStatus: claims.seller_kyc_status,
      sellerSuspensionStatus: claims.seller_suspension_status,
      preferredCurrency: record.preferredCurrency,
      businessName: isB2B ? record.businessName : null,
      businessLogoUrl: isB2B && record.businessLogoStorageKey !== null ? await this.presignQuietly(record.businessLogoStorageKey) : null,
    };
  }

  /** A profile read must not fail because MinIO is down: the URL is null and the failure is logged by class. */
  private async presignQuietly(key: string): Promise<string | null> {
    try {
      return await this.storage.presignGet('userAssets', key);
    } catch (error) {
      this.logger.warn(`Logo presign failed: ${errorClass(error)}`);
      return null;
    }
  }

  private async presignOrThrow(key: string): Promise<string> {
    try {
      return await this.storage.presignGet('userAssets', key);
    } catch (error) {
      this.logger.error(`Logo presign failed after the key was saved: ${errorClass(error)}`);
      throw new ServiceUnavailableError('The logo was saved but its link could not be made. Reload your profile.');
    }
  }

  private async putOrThrow(key: string, body: Buffer, contentType: string): Promise<void> {
    try {
      await this.storage.put('userAssets', key, body, contentType);
    } catch (error) {
      this.logger.error(`Logo put failed: ${errorClass(error)}`);
      throw new ServiceUnavailableError('The logo could not be stored. Try again shortly.');
    }
  }

  private async deleteQuietly(key: string): Promise<void> {
    try {
      await this.storage.delete('userAssets', key);
    } catch (error) {
      this.logger.warn(`Logo delete failed: ${errorClass(error)}`);
    }
  }

  private async processBounded(userId: string, input: Buffer, format: NonNullable<ReturnType<typeof detectLogoFormat>>): Promise<Buffer> {
    try {
      return await this.imageLane.run(() => processLogo(input, format));
    } catch (error) {
      if (error instanceof SemaphoreQueueFullError) {
        // Nothing was processed: give the user's upload budget back, so a busy server does not eat their 10 per hour.
        await this.releaseUploadBudget(userId);
        throw new ServiceBusyError(BUSY_RETRY_AFTER_SECONDS);
      }
      if (error instanceof UndecodableImageError) {
        throw new BadRequestException(INVALID_LOGO_MESSAGE);
      }
      if (error instanceof ImageProcessingUnavailableError) {
        this.logger.error(`Logo processing unavailable: ${error.causeClass}`);
        await this.releaseUploadBudget(userId);
        throw new ServiceUnavailableError('Image processing is unavailable. Try again shortly.');
      }
      throw error;
    }
  }

  private async releaseUploadBudget(userId: string): Promise<void> {
    try {
      await this.limiter.release(`rl:profile-logo:user:${userId}`);
    } catch {
      // The budget simply stays spent; nothing to tell the client.
    }
  }

  private async spendUploadBudget(userId: string): Promise<void> {
    let decision;
    try {
      decision = await this.limiter.consume(`rl:profile-logo:user:${userId}`, LOGO_USER_RATE_LIMIT.limit, LOGO_USER_RATE_LIMIT.windowSeconds);
    } catch {
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    if (!decision.allowed) {
      throw new TooManyRequestsError('Too many uploads. Try again later.', decision.retryAfterSeconds);
    }
  }
}
