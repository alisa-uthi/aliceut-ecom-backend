import { BadRequestException } from '@nestjs/common';

import { ConflictError, NotFoundError, UnprocessableError } from '@lib/shared';

import { AddressService } from './address.service';
import type { AddressRecord } from '../../domain/address';

const USER = '019b1000-0000-7000-8000-000000000001';
const ADDRESS_ID = '019b1000-0000-7000-8000-0000000000a1';
const NOW = new Date('2026-01-01T00:00:00Z');
const ADDRESS: AddressRecord = { id: ADDRESS_ID, label: null, recipientName: 'A', addressLine1: 'L1', addressLine2: null, city: 'C', stateRegion: null, postalCode: '10110', countryCode: 'TH', isDefault: true };

function build() {
  const repo = {
    listAddresses: jest.fn(),
    createAddress: jest.fn(),
    updateAddress: jest.fn(),
    setDefaultAddress: jest.fn(),
    deleteAddress: jest.fn(),
  };
  const service = new AddressService(repo as never, () => NOW);
  return { service, repo };
}

const DTO = { recipientName: 'A', addressLine1: 'L1', city: 'C', postalCode: '10110', countryCode: 'TH' };

describe('AddressService', () => {
  it('should list the addresses of the given owner', async () => {
    const { service, repo } = build();
    repo.listAddresses.mockResolvedValue([ADDRESS]);

    await expect(service.list(USER)).resolves.toEqual([ADDRESS]);
    expect(repo.listAddresses).toHaveBeenCalledWith(USER);
  });

  it('should create with every optional field as null and the owner from the argument', async () => {
    const { service, repo } = build();
    repo.createAddress.mockResolvedValue({ kind: 'CREATED', address: ADDRESS });

    await expect(service.create(USER, DTO as never)).resolves.toBe(ADDRESS);
    expect(repo.createAddress).toHaveBeenCalledWith(USER, { label: null, recipientName: 'A', addressLine1: 'L1', addressLine2: null, city: 'C', stateRegion: null, postalCode: '10110', countryCode: 'TH' }, NOW);
  });

  it('should answer 422 with the spec message when the cap is reached', async () => {
    const { service, repo } = build();
    repo.createAddress.mockResolvedValue({ kind: 'LIMIT_REACHED' });

    await expect(service.create(USER, DTO as never)).rejects.toEqual(expect.objectContaining({ message: 'Address limit reached (max 10)' }));
    await expect(service.create(USER, DTO as never)).rejects.toBeInstanceOf(UnprocessableError);
  });

  it('should pass only the supplied fields on update, keeping an explicit null', async () => {
    const { service, repo } = build();
    repo.updateAddress.mockResolvedValue(ADDRESS);

    await service.update(USER, ADDRESS_ID, { city: 'New', addressLine2: null });

    expect(repo.updateAddress).toHaveBeenCalledWith(USER, ADDRESS_ID, { city: 'New', addressLine2: null }, NOW);
  });

  it('should refuse an empty update of the owner\'s own address with a 400, after the ownership read', async () => {
    const { service, repo } = build();
    repo.updateAddress.mockResolvedValue(ADDRESS);

    await expect(service.update(USER, ADDRESS_ID, {})).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.updateAddress).toHaveBeenCalledWith(USER, ADDRESS_ID, {}, NOW);
  });

  it('should answer 404, not 400, to an empty update of an address that is not the owner\'s', async () => {
    const { service, repo } = build();
    repo.updateAddress.mockResolvedValue(null);

    await expect(service.update(USER, ADDRESS_ID, {})).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each(['update', 'setDefault', 'remove'] as const)('should answer 404 for an address that is not this owner\'s on %s', async (method) => {
    const { service, repo } = build();
    repo.updateAddress.mockResolvedValue(null);
    repo.setDefaultAddress.mockResolvedValue(null);
    repo.deleteAddress.mockResolvedValue({ kind: 'NOT_FOUND' });
    const call = method === 'update' ? service.update(USER, ADDRESS_ID, { city: 'x' }) : service[method](USER, ADDRESS_ID);

    await expect(call).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each(['update', 'setDefault', 'remove'] as const)('should answer 404 for a malformed id on %s without querying', async (method) => {
    const { service, repo } = build();
    const call = method === 'update' ? service.update(USER, 'not-a-uuid', { city: 'x' }) : service[method](USER, 'not-a-uuid');

    await expect(call).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.updateAddress).not.toHaveBeenCalled();
    expect(repo.setDefaultAddress).not.toHaveBeenCalled();
    expect(repo.deleteAddress).not.toHaveBeenCalled();
  });

  it('should return the address that became the default', async () => {
    const { service, repo } = build();
    repo.setDefaultAddress.mockResolvedValue({ ...ADDRESS, isDefault: true });

    await expect(service.setDefault(USER, ADDRESS_ID)).resolves.toMatchObject({ isDefault: true });
  });

  it('should answer 409 with the spec message when deleting a default that has siblings', async () => {
    const { service, repo } = build();
    repo.deleteAddress.mockResolvedValue({ kind: 'DEFAULT_HAS_SIBLINGS' });

    await expect(service.remove(USER, ADDRESS_ID)).rejects.toEqual(expect.objectContaining({ message: 'Set another address as default before deleting this one.' }));
    await expect(service.remove(USER, ADDRESS_ID)).rejects.toBeInstanceOf(ConflictError);
  });

  it('should resolve on a delete', async () => {
    const { service, repo } = build();
    repo.deleteAddress.mockResolvedValue({ kind: 'DELETED' });

    await expect(service.remove(USER, ADDRESS_ID)).resolves.toBeUndefined();
  });
});
