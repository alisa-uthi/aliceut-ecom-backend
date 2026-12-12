import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { RateLimit } from '@lib/platform/redis';
import { ApiModuleTag, CurrentUser, ErrorEnvelopeDto, Roles, RolesGuard } from '@lib/shared';

import { AddressService } from './address.service';
import { AddressListResponseDto, AddressResponseDto, CreateAddressDto, UpdateAddressDto } from './dto/address.dto';
import { PROFILE_RATE_LIMIT } from '../../config/identity.options';

/**
 * api-design/profile.md saved addresses. BUYER only (claims, no table read). The owner is the token `sub`; no route takes a user id,
 * and another account's address id is a 404.
 */
@ApiModuleTag('Profile')
@Controller('profile/addresses')
@Roles('BUYER')
@UseGuards(RolesGuard)
@RateLimit(PROFILE_RATE_LIMIT)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Missing, invalid or expired access token' })
@ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'The token has no BUYER role' })
@ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
export class AddressController {
  constructor(private readonly addresses: AddressService) {}

  @Get()
  @ApiOperation({ summary: 'List saved addresses', description: 'BUYER. Not paginated (the cap is 10). Default first, then oldest first. An account with none gets `{ "data": [] }`.' })
  @ApiOkResponse({ type: AddressListResponseDto })
  async listAddresses(@CurrentUser('sub') userId: string): Promise<AddressListResponseDto> {
    return { data: await this.addresses.list(userId) };
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({
    summary: 'Add a saved address',
    description: 'BUYER. At most 10 per account (422 "Address limit reached (max 10)"). The first address saved becomes the default; later ones are not and are promoted with the set-default route.',
  })
  @ApiCreatedResponse({ type: AddressResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Address limit reached (max 10)' })
  async createAddress(@CurrentUser('sub') userId: string, @Body() dto: CreateAddressDto): Promise<AddressResponseDto> {
    return { data: await this.addresses.create(userId, dto) };
  }

  @Patch(':addressId')
  @ApiOperation({ summary: 'Update a saved address', description: 'BUYER. At least one field. `isDefault` is not writable here. An address of another account is 404 (deliberately not 403).' })
  @ApiOkResponse({ type: AddressResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed, or an empty body' })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'Not found, or not this account\'s address' })
  async updateAddress(@CurrentUser('sub') userId: string, @Param('addressId') addressId: string, @Body() dto: UpdateAddressDto): Promise<AddressResponseDto> {
    return { data: await this.addresses.update(userId, addressId, dto) };
  }

  @Delete(':addressId')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delete a saved address',
    description: 'BUYER. The default address cannot be deleted while another one exists (409): set another default first. Deleting the only address is allowed and leaves no default; the next one created becomes the default.',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'Not found, or not this account\'s address' })
  @ApiConflictResponse({ type: ErrorEnvelopeDto, description: 'The row is the default and other addresses exist' })
  async deleteAddress(@CurrentUser('sub') userId: string, @Param('addressId') addressId: string): Promise<void> {
    await this.addresses.remove(userId, addressId);
  }

  @Patch(':addressId/default')
  @ApiOperation({ summary: 'Make an address the default', description: 'BUYER. Atomic: the old default is cleared and the new one set in one transaction, so an account never has zero or two defaults.' })
  @ApiOkResponse({ type: AddressResponseDto })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'Not found, or not this account\'s address' })
  async setDefaultAddress(@CurrentUser('sub') userId: string, @Param('addressId') addressId: string): Promise<AddressResponseDto> {
    return { data: await this.addresses.setDefault(userId, addressId) };
  }
}
