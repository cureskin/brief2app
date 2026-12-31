// Quoting a value for a POSIX shell command line. A leaf module: the run wrapper, the telemetry env and the setup status fix commands share it.

/** Always single-quoted: any string, including quotes and spaces, reaches the shell as one word. */
export const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** A word for a command line shown to a person: left as is when it needs no quoting (paths, flags), single-quoted otherwise. */
export const shArg = (value) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(String(value)) ? String(value) : shQuote(value));
