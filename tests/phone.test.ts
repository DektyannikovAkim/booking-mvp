import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPhone, formatPhoneInput } from '../src/phone.js';
import { validatePhone } from '../src/domain.js';

test('phone grouping works during input and after pasting', () => {
  assert.equal(formatPhone(''), '');
  assert.equal(formatPhone('+7'), '+7');
  assert.equal(formatPhone('+79991'), '+7 999 1');
  assert.equal(formatPhone('+79999999999'), '+7 999 999-99-99');
  assert.equal(formatPhone('+7 (999) 123-45-67'), '+7 999 123-45-67');
});

test('formatting preserves international numbers and leaves invalid input for validation', () => {
  for (const phone of ['+79990000001', '+491234567890', '+123456789012345']) {
    const formatted = formatPhone(phone);
    assert.equal(formatPhone(formatted), formatted);
    assert.equal(validatePhone(formatted), phone);
  }
  assert.throws(() => validatePhone(formatPhone('+79991234x567')), { code: 'invalid_phone' });
});

test('phone input caps digits regardless of separators and server rejects invalid lengths', () => {
  assert.equal(formatPhoneInput('+7 999 999-99-99 999999'), '+7 999 999-99-99');
  assert.equal(formatPhoneInput('+7 (999) 123-45-6789'), '+7 999 123-45-67');
  assert.equal(formatPhoneInput('+12345678901234567'), '+123 456 789 012 345');
  for (const phone of ['+7999123456', '+799912345678', '+1234567890123456']) {
    assert.throws(() => validatePhone(phone), { code: 'invalid_phone' });
  }
});
