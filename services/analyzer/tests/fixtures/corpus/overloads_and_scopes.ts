export function parseValue(input: string): string;
export function parseValue(input: number): number;
export function parseValue(input: string | number): string | number {
  if (typeof input === "string") {
    const localItem = input.trim();
    return localItem;
  }
  if (typeof input === "number") {
    const localItem = input.toFixed(2);
    return localItem;
  }
  return input;
}

export default function () {
  return 42;
}
