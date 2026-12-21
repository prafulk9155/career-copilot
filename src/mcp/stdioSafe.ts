// MUST be the first import of the MCP server.
// MCP over stdio uses STDOUT for protocol messages; any console.log would corrupt them.
// So route all logging to STDERR, keep dotenv quiet, and run from the project root
// (Claude Desktop starts the server from its own folder).
import path from "node:path";
import { fileURLToPath } from "node:url";

console.log = console.error;
console.info = console.error;
process.env.DOTENV_CONFIG_QUIET = "true";
process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
