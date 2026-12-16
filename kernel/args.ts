// A command line's flags, read the same way everywhere.

/** A flag's value, or undefined when the flag is not there. */
export const argValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

/** Every value a repeatable flag was given, in the order they were written. */
export const argValues = (args: string[], name: string): string[] =>
  args.flatMap((arg, index) => (arg === name && args[index + 1] !== undefined ? [args[index + 1]] : []));

/** Whether a switch is there. */
export const hasFlag = (args: string[], name: string): boolean => args.includes(name);
