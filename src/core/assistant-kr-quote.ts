// The C1 reply parser uses the same decimal and UTF-16 boundaries. Checking the
// trusted owner turn here ties the incoming measurement to the persisted reference.
const decimal = /^([+-]?)(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

function decimalIdentity(literal: string): string | undefined {
  const match = decimal.exec(literal);
  if (!match) return undefined;
  const [, sign, integer = '', fraction = '', exponent = '0'] = match;
  if (!integer && !fraction) return undefined;
  const digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits.charAt(end - 1) === '0') end--;
  const significant = digits.slice(0, end);
  const power = Number(exponent) - fraction.length + digits.length - end;
  return `${sign === '-' ? '-' : ''}${significant}e${String(power)}`;
}

export function matchesOwnerMeasurement(
  text: string,
  { start, end }: { readonly start: number; readonly end: number },
  value: number,
): boolean {
  if (
    end > text.length ||
    /[\d.eE+-]/.test(text.charAt(start - 1)) ||
    (text.charAt(start - 1) === ',' && /\d/.test(text.charAt(start - 2))) ||
    /^(?:\d|[.,]\d|[eE][+-]?\d)/.test(text.slice(end))
  ) {
    return false;
  }
  const literal = text.slice(start, end);
  return (
    Number(literal) === value &&
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    decimalIdentity(literal) === decimalIdentity(String(value))
  );
}
