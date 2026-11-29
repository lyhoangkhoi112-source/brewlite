const SIZE_PRICE_ADJUSTMENT = 7_000;

export function getSizePriceAdjustment(
  size: string | null | undefined,
  category?: string | null,
) {
  if (category === 'TOPPING') return 0;
  if (size === 'S') return -SIZE_PRICE_ADJUSTMENT;
  if (size === 'L') return SIZE_PRICE_ADJUSTMENT;
  return 0;
}

export function getSizedUnitPrice(
  basePrice: number,
  size: string | null | undefined,
  category?: string | null,
) {
  return basePrice + getSizePriceAdjustment(size, category);
}
