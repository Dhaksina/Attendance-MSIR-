/**
 * Deterministic currency utilities using integer paise math to eliminate IEEE-754 float drift.
 */

export const toPaise = (amountInRupees: number): number => {
  if (!Number.isFinite(amountInRupees)) return 0;
  return Math.round(amountInRupees * 100);
};

export const fromPaise = (paise: number): number => {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
};

export const roundINR = (amount: number): number => {
  return fromPaise(toPaise(amount));
};

export const addINR = (...amounts: number[]): number => {
  const totalPaise = amounts.reduce((sum, val) => sum + toPaise(val || 0), 0);
  return fromPaise(totalPaise);
};

export const subtractINR = (a: number, b: number): number => {
  return fromPaise(toPaise(a || 0) - toPaise(b || 0));
};

export const multiplyINR = (rate: number, quantity: number): number => {
  if (!Number.isFinite(rate) || !Number.isFinite(quantity)) return 0;
  return fromPaise(Math.round(toPaise(rate) * quantity));
};

export const formatINR = (amount: number): string => {
  const safe = roundINR(amount || 0);
  return `₹${safe.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};
