/**
 * The label a buyer sees next to a variant ("Black / M"). It has no column of its own: it is stored as
 * `attributes.variantLabel` in the JSONB (ADR-0002). Null when the key is absent, empty or not text.
 */
export function readVariantLabel(attributes: unknown): string | null {
  if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) {
    return null;
  }
  const label = (attributes as Record<string, unknown>)['variantLabel'];
  return typeof label === 'string' && label.trim().length > 0 ? label : null;
}
