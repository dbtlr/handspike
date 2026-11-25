/**
 * A first module, so the format check, lint, type check, and test suite have
 * something to run. Remove this package when the first real one lands.
 */
export function greet(name: string): string {
  return `Hello, ${name}.`;
}

export function probe(): void {
  debugger;
}
