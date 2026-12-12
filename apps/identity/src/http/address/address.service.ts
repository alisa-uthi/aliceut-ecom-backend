import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import { ConflictError, isUuid, NotFoundError, UnprocessableError } from '@lib/shared';

import type { CreateAddressDto, UpdateAddressDto } from './dto/address.dto';
import { IDENTITY_CLOCK, type IdentityClock } from '../../config/identity.options';
import { ADDRESS_LIMIT_MESSAGE, ADDRESS_NOT_FOUND_MESSAGE, DELETE_DEFAULT_MESSAGE, type AddressRecord } from '../../domain/address';
import { PROFILE_REPOSITORY, type IProfileRepository } from '../../domain/repositories/profile.repository.interface';

const PATCH_FIELDS = ['label', 'recipientName', 'addressLine1', 'addressLine2', 'city', 'stateRegion', 'postalCode', 'countryCode'] as const;

/**
 * api-design/profile.md addresses (US-B-14). The owner is always the token `sub`, passed by the controller: no method takes a
 * user id from the request. An address that is absent OR belongs to another account is the same 404 (an id must not reveal that
 * it exists); this amends the spec's "403 not owner" on purpose. Nothing here logs an address.
 */
@Injectable()
export class AddressService {
  constructor(
    @Inject(PROFILE_REPOSITORY) private readonly repository: IProfileRepository,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
  ) {}

  list(userId: string): Promise<AddressRecord[]> {
    return this.repository.listAddresses(userId);
  }

  async create(userId: string, dto: CreateAddressDto): Promise<AddressRecord> {
    const outcome = await this.repository.createAddress(
      userId,
      {
        label: dto.label ?? null,
        recipientName: dto.recipientName,
        addressLine1: dto.addressLine1,
        addressLine2: dto.addressLine2 ?? null,
        city: dto.city,
        stateRegion: dto.stateRegion ?? null,
        postalCode: dto.postalCode,
        countryCode: dto.countryCode,
      },
      this.clock(),
    );
    if (outcome.kind === 'LIMIT_REACHED') {
      throw new UnprocessableError(ADDRESS_LIMIT_MESSAGE);
    }
    return outcome.address;
  }

  async update(userId: string, addressId: string, dto: UpdateAddressDto): Promise<AddressRecord> {
    const patch: Record<string, string | null> = {};
    for (const field of PATCH_FIELDS) {
      const value = dto[field];
      if (value !== undefined) {
        patch[field] = value;
      }
    }
    // Ownership first: an empty body against another account's id is a 404, like every other id route. An empty patch makes the
    // repository only read the row, so the check costs one SELECT.
    const address = isUuid(addressId) ? await this.repository.updateAddress(userId, addressId, patch, this.clock()) : null;
    if (address === null) {
      throw new NotFoundError(ADDRESS_NOT_FOUND_MESSAGE);
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException({ statusCode: 400, error: 'BAD_REQUEST', message: 'Validation failed', errors: [{ field: '', message: 'at least one address field is required' }] });
    }
    return address;
  }

  async setDefault(userId: string, addressId: string): Promise<AddressRecord> {
    const address = isUuid(addressId) ? await this.repository.setDefaultAddress(userId, addressId, this.clock()) : null;
    if (address === null) {
      throw new NotFoundError(ADDRESS_NOT_FOUND_MESSAGE);
    }
    return address;
  }

  async remove(userId: string, addressId: string): Promise<void> {
    const outcome = isUuid(addressId) ? await this.repository.deleteAddress(userId, addressId) : ({ kind: 'NOT_FOUND' } as const);
    if (outcome.kind === 'NOT_FOUND') {
      throw new NotFoundError(ADDRESS_NOT_FOUND_MESSAGE);
    }
    if (outcome.kind === 'DEFAULT_HAS_SIBLINGS') {
      throw new ConflictError(DELETE_DEFAULT_MESSAGE);
    }
  }
}
