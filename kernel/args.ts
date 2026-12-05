// A CLI argument's value, or undefined when the flag is not there.

export const argValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
