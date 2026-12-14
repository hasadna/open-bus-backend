export function isValidIsraeliId(id: string): boolean {
  if (!/^[0-9]{9}$/u.test(id) || id === '000000000') return false;

  const sum = [...id].reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}
