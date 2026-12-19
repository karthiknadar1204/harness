export function formatCents(amount) {
  const value = Math.abs(amount);
  const units = Math.trunc(value / 100);
  const fraction = value % 100;
  return `${amount < 0 ? "-" : ""}$${units}.${fraction}`;
}
