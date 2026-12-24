// Self-contained browser module. The server still validates the submitted number.
export function formatPhone(raw: string): string {
  const number = raw.replace(/[ ()-]/g, '');
  if (!/^\+\d*$/.test(number)) return raw;
  if (!number.startsWith('+7')) return number.replace(/(\d{3})(?=\d)/g, '$1 ');
  const groups = [number.slice(0, 2), number.slice(2, 5), number.slice(5, 8),
    number.slice(8, 10), number.slice(10, 12), number.slice(12)];
  return groups.reduce((result, part, index) =>
    part ? result + (index === 3 || index === 4 ? '-' : ' ') + part : result);
}

// Limit edits only. Never truncate a saved phone when displaying it.
export function formatPhoneInput(raw: string): string {
  const number = raw.replace(/[ ()-]/g, '');
  if (!/^\+?\d*$/.test(number)) return raw;
  const limit = number.startsWith('+7') ? 12 : number.startsWith('+') ? 16 : 15;
  return formatPhone(number.slice(0, limit));
}

function attachPhoneFormat(input: HTMLInputElement): void {
  // Delete an adjacent digit as well when the caret is next to a separator.
  input.addEventListener('beforeinput', event => {
    const pos = input.selectionStart;
    if (pos === null || pos !== input.selectionEnd) return;
    if (event.inputType === 'deleteContentBackward' && /[ -]/.test(input.value.charAt(pos - 1))) {
      input.setSelectionRange(pos - 2, pos);
    } else if (event.inputType === 'deleteContentForward' && /[ -]/.test(input.value.charAt(pos))) {
      input.setSelectionRange(pos, pos + 2);
    }
  });

  function refresh() {
    const raw = input.value;
    const formatted = formatPhoneInput(raw);
    if (formatted === raw) return;
    const prefix = raw.slice(0, input.selectionStart ?? raw.length).replace(/[ ()-]/g, '');
    const caret = formatPhone(prefix).length;
    input.value = formatted;
    input.setSelectionRange(caret, caret);
  }
  input.addEventListener('input', refresh);
  input.value = formatPhone(input.value);
}

if (typeof document !== 'undefined') {
  document.querySelectorAll<HTMLInputElement>('input[type="tel"]').forEach(attachPhoneFormat);
}
