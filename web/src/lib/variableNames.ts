/** The shape of a variable name (#2511), the twin of the server's `variable_names.py`: one
 *  definition, every check and token pattern derived. A variable name is also a template field,
 *  a playbook variable, an MCP server's variable reference and an automation's template value key. */

/** `variable_names.VARIABLE_NAME_MAX`. Raised from 32; every shorter name stays valid. */
export const VARIABLE_NAME_MAX = 64;

const BODY = `[a-z][a-z0-9_]{0,${VARIABLE_NAME_MAX - 1}}`;

/** A whole variable name. */
export const VARIABLE_NAME_RE = new RegExp(`^${BODY}$`);

/** `{{name}}` in a template body, global so it can be iterated; group 1 is the name. */
export const VARIABLE_TOKEN_RE = new RegExp(`\\{\\{(${BODY})\\}\\}`, "g");
