/** US-B-01: 8 to 128 characters with at least one letter and one number. The cap bounds the argon2 input. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_LETTER_PATTERN = /\p{L}/u;
export const PASSWORD_DIGIT_PATTERN = /\p{Nd}/u;

export function isAcceptablePassword(password: string): boolean {
  return (
    password.length >= PASSWORD_MIN_LENGTH &&
    password.length <= PASSWORD_MAX_LENGTH &&
    PASSWORD_LETTER_PATTERN.test(password) &&
    PASSWORD_DIGIT_PATTERN.test(password)
  );
}

/** Stored lower-case and trimmed: the unique index is on LOWER(email) and the login throttle keys on lower(trim(email)). */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
