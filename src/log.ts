// Logging. stdout belongs to the MCP protocol, so everything goes to stderr.

export type Logger = (message: string) => void;

export const stderrLog: Logger = (message) => {
	process.stderr.write(`notor-mcp: ${message}\n`);
};

export const silentLog: Logger = () => {};
