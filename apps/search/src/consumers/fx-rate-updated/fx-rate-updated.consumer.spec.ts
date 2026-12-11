import { handleFxRateUpdated } from './fx-rate-updated.consumer';
import { envelopeOf, fxRateUpdated } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleFxRateUpdated', () => {
  it('should pass the base currency and its rates, without the as_of timestamps', async () => {
    const writer = new RecordingWriter();
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', fxRateUpdated()), writer);

    expect(writer.calls).toEqual([
      {
        method: 'applyFxRates',
        args: [
          'USD',
          [
            { currency_code: 'THB', rate: '36.50000000' },
            { currency_code: 'JPY', rate: '150.00000000' },
            { currency_code: 'SGD', rate: '1.35000000' },
          ],
        ],
      },
    ]);
  });

  it('should drop currencies outside the V1 set and a rate onto the base itself', async () => {
    const writer = new RecordingWriter();
    const payload = fxRateUpdated({
      base_currency: 'THB',
      rates: [
        { currency_code: 'USD', rate: '0.02857143', as_of: '2026-12-07T00:00:00.000Z' },
        { currency_code: 'EUR', rate: '0.02600000', as_of: '2026-12-07T00:00:00.000Z' },
        { currency_code: 'THB', rate: '1.00000000', as_of: '2026-12-07T00:00:00.000Z' },
      ],
    });
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', payload), writer);
    expect(writer.calls).toEqual([{ method: 'applyFxRates', args: ['THB', [{ currency_code: 'USD', rate: '0.02857143' }]] }]);
  });

  it('should do nothing when no usable rate remains', async () => {
    const writer = new RecordingWriter();
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', fxRateUpdated({ rates: [] })), writer);
    expect(writer.calls).toEqual([]);
  });
});
