import { isEventEnvelope, validateEnvelope, type EventEnvelope } from './event-envelope';

const valid: EventEnvelope<{ orderId: string }> = {
  event_id: '019268ab-0000-7000-8000-000000000001',
  event_type: 'order.finalized',
  event_version: 1,
  occurred_at: '2026-09-02T14:30:00.000Z',
  correlation_id: '019268ab-0000-7000-8000-000000000002',
  payload: { orderId: 'o-1' },
};

describe('EventEnvelope', () => {
  describe('validateEnvelope', () => {
    it('should accept an envelope carrying all six fields', () => {
      expect(validateEnvelope(valid)).toEqual([]);
      expect(isEventEnvelope(valid)).toBe(true);
    });

    it.each(['event_id', 'event_type', 'event_version', 'occurred_at', 'correlation_id', 'payload'])(
      'should report a missing %s',
      (field) => {
        const copy: Record<string, unknown> = { ...valid };
        delete copy[field];

        expect(validateEnvelope(copy)).toEqual([`missing ${field}`]);
      },
    );

    it('should reject a non-object', () => {
      expect(validateEnvelope('x')).toEqual(['envelope must be an object']);
      expect(validateEnvelope(null)).toEqual(['envelope must be an object']);
    });

    it('should reject malformed field values', () => {
      const problems = validateEnvelope({ ...valid, event_id: '', event_version: 0, occurred_at: '2026-09-02 14:30' });

      expect(problems).toEqual([
        'event_id must be a non-empty string',
        'event_version must be an integer >= 1',
        'occurred_at must be ISO 8601 UTC with milliseconds',
      ]);
    });

    it('should reject an offset timestamp', () => {
      expect(isEventEnvelope({ ...valid, occurred_at: '2026-09-02T14:30:00.000+07:00' })).toBe(false);
    });
  });
});
